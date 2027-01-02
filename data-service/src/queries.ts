import type { ColumnDefinition, DatasetSummary, QueryFilter, QuerySpec } from '@sistem-informasi/shared';
import { HttpError } from './errors.js';
import { quote, type DB, type Row } from './store.js';

const SYSTEM_COLUMNS: Record<string, string> = { _rid: 'BIGINT', _version: 'BIGINT', _deleted: 'BOOLEAN', _updated_at: 'TIMESTAMP' };

function assertColumn(columns: ColumnDefinition[], col: string, masked: string[]): { type: string } {
  if (masked.includes(col)) throw new HttpError(403, `Kolom ${col} tersembunyi`);
  if (col in SYSTEM_COLUMNS) return { type: SYSTEM_COLUMNS[col] };
  const found = columns.find((c) => c.name === col && c.role !== 'ignore');
  if (!found) throw new HttpError(400, `Kolom ${col} tidak dikenal`);
  return { type: found.type };
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function typed(col: string, type: string): string {
  return `CAST(? AS ${type})`;
}

export async function getSetting(db: DB, key: string): Promise<string | null> {
  const rows = await db.all(`SELECT value FROM settings WHERE key = ?`, [key]);
  const v = rows[0]?.value;
  return v === undefined || v === null ? null : String(v);
}

export async function analysisMetrics(db: DB, columns: ColumnDefinition[]): Promise<{ columns: string[]; available: string[] }> {
  const available = columns.filter((c) => c.role === 'dimension').map((c) => c.name);
  const raw = await getSetting(db, 'analysis_metrics');
  let configured: string[] = [];
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      const values = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && 'columns' in parsed ? parsed.columns : [];
      if (Array.isArray(values)) configured = values.map(String).filter((name) => available.includes(name));
    } catch { configured = []; }
  }
  return { columns: configured.length ? configured : available.filter((name) => /status/i.test(name)), available };
}

export function statusPredicate(column: string, status: 'Belum' | 'Terisi'): string {
  const values = status === 'Belum' ? "'belum', 'belum terisi', 'belum diisi'" : "'terisi', 'sudah', 'sudah terisi', 'sudah diisi'";
  return `lower(trim(cast(${quote(column)} AS VARCHAR))) IN (${values})`;
}

export type CompiledFilters = { sql: string; params: unknown[] };

export async function compileFilters(db: DB, columns: ColumnDefinition[], filters: QueryFilter[], masked: string[] = []): Promise<CompiledFilters> {
  if (!filters.length) return { sql: 'TRUE', params: [] };
  let statusColumns: string[] | undefined;
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const filter of filters) {
    const { type } = assertColumn(columns, filter.col, masked);
    if (filter.op === 'eq' && (filter.value === 'Belum' || filter.value === 'Terisi')) {
      statusColumns ??= (await analysisMetrics(db, columns)).columns;
      if (statusColumns.includes(filter.col)) {
        parts.push(statusPredicate(filter.col, filter.value));
        continue;
      }
    }
    const q = quote(filter.col);
    switch (filter.op) {
      case 'eq': parts.push(`${q} = ${typed(filter.col, type)}`); params.push(filter.value); break;
      case 'neq': parts.push(`${q} <> ${typed(filter.col, type)}`); params.push(filter.value); break;
      case 'gt': parts.push(`${q} > ${typed(filter.col, type)}`); params.push(filter.value); break;
      case 'gte': parts.push(`${q} >= ${typed(filter.col, type)}`); params.push(filter.value); break;
      case 'lt': parts.push(`${q} < ${typed(filter.col, type)}`); params.push(filter.value); break;
      case 'lte': parts.push(`${q} <= ${typed(filter.col, type)}`); params.push(filter.value); break;
      case 'contains': {
        if (typeof filter.value !== 'string') throw new HttpError(400, 'Nilai contains harus teks');
        parts.push(`CAST(${q} AS VARCHAR) LIKE ? ESCAPE '\\'`); params.push('%' + escapeLike(filter.value) + '%'); break;
      }
      case 'in':
      case 'notIn': {
        const placeholders = filter.vals.map(() => typed(filter.col, type)).join(', ');
        parts.push(filter.op === 'in' ? `${q} IN (${placeholders})` : `${q} NOT IN (${placeholders})`);
        params.push(...filter.vals); break;
      }
      case 'between': {
        parts.push(`${q} BETWEEN ${typed(filter.col, type)} AND ${typed(filter.col, type)}`);
        params.push(filter.values[0], filter.values[1]); break;
      }
      case 'isNull': parts.push(`${q} IS NULL`); break;
      case 'isNotNull': parts.push(`${q} IS NOT NULL`); break;
    }
  }
  return { sql: parts.join(' AND '), params };
}

export async function aggregate(db: DB, ds: DatasetSummary, spec: QuerySpec, masked: string[] = []): Promise<Row[]> {
  if (!ds.dateColumn) throw new HttpError(400, 'Dataset tidak memiliki kolom tanggal');
  const dateCol = assertColumn(ds.columns, ds.dateColumn, masked);
  void dateCol;
  const groupTypes: string[] = [];
  for (const g of spec.groupBy) { assertColumn(ds.columns, g, masked); groupTypes.push(g); }
  if (new Set(spec.groupBy).size !== spec.groupBy.length) throw new HttpError(400, 'Kolom grup duplikat');
  const measureSql: string[] = [];
  for (const m of spec.measures) {
    let expr: string;
    if (m.fn === 'count') expr = 'CAST(count(*) AS DOUBLE)';
    else {
      if (!m.col) throw new HttpError(400, 'Kolom wajib untuk agregasi ini');
      const { type } = assertColumn(ds.columns, m.col, masked);
      if (type === 'DATE' || type === 'TIMESTAMP') expr = `${m.fn}(CAST(${quote(m.col)} AS TIMESTAMP))`;
      else if (m.fn === 'min' || m.fn === 'max') expr = `${m.fn}(${quote(m.col)})`;
      else expr = `${m.fn}(CAST(${quote(m.col)} AS DOUBLE))`;
    }
    measureSql.push(`${expr} AS ${quote(m.as)}`);
  }
  const compiled = await compileFilters(db, ds.columns, spec.filters, masked);
  const trunc = spec.grain === 'month' ? 'month' : 'day';
  const periodExpr = `CAST(date_trunc('${trunc}', CAST(${quote(ds.dateColumn)} AS DATE)) AS DATE)`;
  const groupExprs = spec.groupBy.map((g) => quote(g));
  const selectParts = [`${periodExpr} AS "period"`, ...groupExprs.map((g) => g), ...measureSql];
  const groupBy = [periodExpr, ...groupExprs].join(', ');
  const params: unknown[] = [spec.range.from, spec.range.to, ...compiled.params];
  const sql = `SELECT ${selectParts.join(', ')} FROM ${quote(ds.id)}
    WHERE NOT _deleted AND CAST(${quote(ds.dateColumn)} AS DATE) >= CAST(? AS DATE) AND CAST(${quote(ds.dateColumn)} AS DATE) <= CAST(? AS DATE)
      AND (${compiled.sql})
    GROUP BY ${groupBy}
    ORDER BY "period" ASC${groupExprs.length ? ', ' + groupExprs.join(', ') : ''}
    LIMIT ?`;
  params.push(spec.limit);
  const rows = await db.all(sql, params);
  return rows.map((row) => {
    const out: Row = { ...row };
    if (typeof out.period === 'string') out.period = out.period.slice(0, 10);
    return out;
  });
}
