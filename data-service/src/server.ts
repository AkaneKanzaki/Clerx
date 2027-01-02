import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  bulkDeleteSchema, bulkEditSchema, datasetIdParamSchema, querySpecSchema, restoreSchema,
  rollbackSchema, rowEditSchema, rowsRequestSchema,
  type ColumnDefinition, type DatasetSummary, type QueryFilter,
} from '@sistem-informasi/shared';
import { z } from 'zod';
import { HttpError } from './errors.js';
import { Store, dataset, emitChange, literal, normalizeTimestamp, quote, snapshot, viewerMasks, type DB, type Row, type User } from './store.js';
import { INTERNAL_USER, internalAccess, type InternalRequest } from './identity.js';
import { aggregate, analysisMetrics, compileFilters, getSetting, statusPredicate, type CompiledFilters } from './queries.js';
import { registerJobs } from './jobs.js';

export type CreateServiceOptions = {
  directory: string;
  memoryLimit?: string;
  threads?: number;
  origin?: string;
  maxUploadBytes?: number;
  maxWorkBytes?: number;
  maxQueuedJobs?: number;
  retentionHours?: number;
};
export type ServiceHandle = { app: Express; store: Store; close(): Promise<void> };

type Ctx = InternalRequest;

function ah(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => { fn(req, res, next).catch(next); };
}
function parseParam(value: unknown, fallback: unknown): unknown {
  if (value === undefined) return fallback;
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { throw new HttpError(400, 'Parameter JSON tidak valid'); }
}
function datePart(value: unknown): string {
  const s = String(value);
  return s.includes('T') ? s.slice(0, 10) : s.replace(' ', 'T').slice(0, 10);
}
function serializeValue(value: unknown, col: ColumnDefinition | undefined, masked: boolean): unknown {
  if (masked) return '***';
  if (value === null || value === undefined) return null;
  if (!col) return value;
  if (col.type === 'DATE') return datePart(value);
  if (col.type === 'TIMESTAMP') return normalizeTimestamp(value) ?? String(value);
  if (col.type === 'BOOLEAN') return Boolean(value);
  if (col.type === 'DOUBLE' || col.type === 'BIGINT') {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : value;
  }
  return String(value);
}
function serializeRow(row: Row, columns: ColumnDefinition[], masked: string[]): Row {
  const out: Row = {};
  if ('_rid' in row) out._rid = Number(row._rid);
  if ('_version' in row) out._version = Number(row._version);
  if ('_deleted' in row) out._deleted = Boolean(row._deleted);
  if ('_updated_at' in row) out._updated_at = normalizeTimestamp(row._updated_at) ?? row._updated_at;
  for (const col of columns) {
    if (col.role === 'ignore') continue;
    out[col.name] = serializeValue(row[col.name], col, masked.includes(col.name));
  }
  return out;
}
function columnType(columns: ColumnDefinition[], name: string): string {
  if (name === '_rid' || name === '_version') return 'BIGINT';
  if (name === '_deleted') return 'BOOLEAN';
  if (name === '_updated_at') return 'TIMESTAMP';
  const col = columns.find((c) => c.name === name && c.role !== 'ignore');
  if (!col) throw new HttpError(400, `Kolom ${name} tidak dikenal`);
  return col.type;
}
function validDateString(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
function convertValue(value: unknown, col: ColumnDefinition): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value === '') return null;
  switch (col.type) {
    case 'VARCHAR': return String(value);
    case 'BOOLEAN': {
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === '1') return true;
      if (value === 'false' || value === '0') return false;
      throw new HttpError(400, `Nilai ${col.name} harus boolean`);
    }
    case 'DOUBLE': {
      const n = typeof value === 'string' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new HttpError(400, `Nilai ${col.name} harus angka`);
      return n;
    }
    case 'BIGINT': {
      if (typeof value === 'number' && Number.isInteger(value)) return String(value);
      if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return value.trim();
      throw new HttpError(400, `Nilai ${col.name} harus bilangan bulat`);
    }
    case 'DATE': {
      if (typeof value !== 'string' || !validDateString(value)) throw new HttpError(400, `Nilai ${col.name} harus tanggal`);
      return value.slice(0, 10);
    }
    case 'TIMESTAMP': {
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new HttpError(400, `Nilai ${col.name} harus timestamp`);
      return new Date(value).toISOString();
    }
  }
}
function convertedChanges(ds: DatasetSummary, changes: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(changes)) {
    if (name.startsWith('_')) throw new HttpError(400, `Kolom sistem ${name} tidak dapat diubah`);
    const col = ds.columns.find((c) => c.name === name && c.role !== 'ignore');
    if (!col) throw new HttpError(400, `Kolom ${name} tidak dikenal`);
    const converted = convertValue(value, col);
    if (converted === null && col.required) throw new HttpError(400, `Kolom ${col.name} wajib diisi`);
    out[name] = converted;
  }
  return out;
}
async function setSetting(db: DB, key: string, value: string): Promise<void> {
  await db.run(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
}
async function activeId(db: DB): Promise<string | null> { return getSetting(db, 'report_dataset_id'); }
async function bumpDataset(db: DB, id: string): Promise<void> {
  await db.run(`UPDATE datasets SET version = version + 1, row_count = (SELECT count(*) FROM ${quote(id)} WHERE NOT _deleted) WHERE id = ?`, [id]);
}
async function masksFor(db: DB, user: User, ds: DatasetSummary): Promise<string[]> {
  const all = await viewerMasks(db, user);
  const valid = new Set(ds.columns.filter((c) => c.role !== 'ignore').map((c) => c.name));
  return all.filter((m) => valid.has(m));
}
function backupTableName(): string { return '__changeset_' + randomUUID().replaceAll('-', ''); }
async function recordChange(db: DB, ds: DatasetSummary, actor: string, action: string, backup: string | null, rid: number | null, before: unknown, after: unknown): Promise<string> {
  const id = 'ch_' + randomUUID().replaceAll('-', '');
  await db.run(`INSERT INTO changesets(id, dataset_id, actor, action, backup_table) VALUES (?, ?, ?, ?, ?)`, [id, ds.id, actor, action, backup]);
  await db.run(`INSERT INTO audit_log(id, dataset_id, changeset_id, actor, action, rid, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['aud_' + randomUUID().replaceAll('-', ''), ds.id, id, actor, action, rid, before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after)]);
  return id;
}
async function tableColumns(db: DB, table: string): Promise<string[]> {
  const rows = await db.all(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'main' AND table_name = ? ORDER BY ordinal_position`, [table]);
  return rows.map((r) => String(r.column_name));
}
async function matchingCount(db: DB, ds: DatasetSummary, compiled: CompiledFilters): Promise<number> {
  const rows = await db.all(`SELECT count(*) AS c FROM ${quote(ds.id)} WHERE NOT _deleted AND (${compiled.sql})`, compiled.params);
  return Number(rows[0]?.c ?? 0);
}
async function createBackupSnapshot(db: DB, ds: DatasetSummary, predicateSql: string, params: unknown[]): Promise<string> {
  const backup = backupTableName();
  await db.run(`CREATE TABLE ${quote(backup)} AS SELECT * FROM ${quote(ds.id)} WHERE ${predicateSql}`, params);
  return backup;
}
async function restoreChangeset(db: DB, ds: DatasetSummary, changesetId: string, actor: string): Promise<{ restoredRows: number; changesetId: string }> {
  const rows = await db.all(`SELECT id, action, backup_table, undone FROM changesets WHERE id = ? AND dataset_id = ?`, [changesetId, ds.id]);
  const cs = rows[0];
  if (!cs) throw new HttpError(404, 'Changeset tidak ditemukan');
  if (cs.undone) throw new HttpError(409, 'Changeset sudah dikembalikan');
  const backup = String(cs.backup_table ?? '');
  if (!backup) throw new HttpError(400, 'Changeset tidak memiliki salinan data');
  const backupCols = await tableColumns(db, backup);
  if (!backupCols.length) throw new HttpError(404, 'Salinan changeset tidak ditemukan');
  const currentCols = await tableColumns(db, ds.id);
  const common = currentCols.filter((c) => backupCols.includes(c));
  if (!common.includes('_rid') || !common.includes('_version')) throw new HttpError(409, 'Salinan changeset tidak cocok dengan skema saat ini');
  const safety = backupTableName();
  await db.run(`CREATE TABLE ${quote(safety)} AS SELECT * FROM ${quote(ds.id)} WHERE _rid IN (SELECT _rid FROM ${quote(backup)})`);
  const countRows = await db.all(`SELECT count(*) AS c FROM ${quote(backup)}`);
  await db.run(`DELETE FROM ${quote(ds.id)} WHERE _rid IN (SELECT _rid FROM ${quote(backup)})`);
  const selectExprs = common.map((c) => {
    if (c === '_version') return `COALESCE((SELECT max(s."_version") FROM ${quote(safety)} s WHERE s."_rid" = src."_rid"), src."_version") + 1`;
    if (c === '_updated_at') return 'current_timestamp';
    return `src.${quote(c)}`;
  });
  await db.run(`INSERT INTO ${quote(ds.id)} (${common.map(quote).join(', ')}) SELECT ${selectExprs.join(', ')} FROM ${quote(backup)} src`);
  await db.run(`UPDATE changesets SET undone = true WHERE id = ?`, [changesetId]);
  await recordChange(db, ds, actor, 'restore', safety, null, { changesetId }, { restoredRows: Number(countRows[0]?.c ?? 0) });
  await bumpDataset(db, ds.id);
  return { restoredRows: Number(countRows[0]?.c ?? 0), changesetId };
}
async function computeOverview(db: DB, id: string): Promise<{
  rowCount: number;
  datedRowCount: number;
  undatedCount: number;
  updatedAt: string | null;
  minDate: string | null;
  maxDate: string | null;
  statuses: Array<{ column: string; belum: number; terisi: number }>;
}> {
  const summary = await dataset(db, id);
  const table = quote(id);
  const dateColumn = summary.dateColumn;
  const dateSql = dateColumn ? `try_cast(${quote(dateColumn)} AS DATE)` : 'NULL::DATE';
  const totals = await db.all(`
    SELECT count(*) AS row_count,
      sum(CASE WHEN ${dateSql} IS NOT NULL THEN 1 ELSE 0 END) AS dated_count,
      sum(CASE WHEN ${dateSql} IS NULL THEN 1 ELSE 0 END) AS undated_count,
      min(${dateSql}) AS min_date,
      max(${dateSql}) AS max_date,
      max(_updated_at) AS updated_at
    FROM ${table} WHERE NOT _deleted
  `);
  const total = totals[0] ?? {};
  const { columns: statusColumns } = await analysisMetrics(db, summary.columns);
  const statuses = [];
  for (const column of statusColumns) {
    const counts = await db.all(`
      SELECT
        sum(CASE WHEN ${statusPredicate(column, 'Belum')} THEN 1 ELSE 0 END) AS belum,
        sum(CASE WHEN ${statusPredicate(column, 'Terisi')} THEN 1 ELSE 0 END) AS terisi
      FROM ${table} WHERE NOT _deleted AND ${dateSql} IS NOT NULL
    `);
    statuses.push({ column, belum: Number(counts[0]?.belum ?? 0), terisi: Number(counts[0]?.terisi ?? 0) });
  }
  const date = (value: unknown): string | null => value === null || value === undefined ? null : String(value).slice(0, 10);
  return {
    rowCount: Number(total.row_count ?? 0),
    datedRowCount: Number(total.dated_count ?? 0),
    undatedCount: Number(total.undated_count ?? 0),
    updatedAt: normalizeTimestamp(total.updated_at) ?? null,
    minDate: date(total.min_date),
    maxDate: date(total.max_date),
    statuses,
  };
}

async function computeMetrics(db: DB): Promise<{ columns: string[]; available: string[] }> {
  const id = await activeId(db);
  if (!id) return { columns: [], available: [] };
  let ds: DatasetSummary;
  try { ds = await dataset(db, id); } catch { return { columns: [], available: [] }; }
  return analysisMetrics(db, ds.columns);
}
async function settingsObject(db: DB): Promise<Record<string, string | null>> {
  const rows = await db.all(`SELECT key, value FROM settings WHERE key <> 'csrf_secret' ORDER BY key`);
  const out: Record<string, string | null> = {};
  for (const r of rows) out[String(r.key)] = r.value === null || r.value === undefined ? null : String(r.value);
  return out;
}

export async function createService(options: CreateServiceOptions): Promise<ServiceHandle> {
  const store = await Store.open(options.directory, { memoryLimit: options.memoryLimit, threads: options.threads });
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb', type: 'application/json' }));

  const allowedOrigin = (() => {
    if (!options.origin) return undefined;
    try { return new URL(options.origin).origin; } catch { return options.origin; }
  })();
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    const expectedOrigin = allowedOrigin ?? `${req.protocol}://${req.get('host')}`;
    if (origin) {
      if (origin !== expectedOrigin) return next(new HttpError(403, 'Origin tidak diizinkan'));
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
    }
    (req as Ctx).user = INTERNAL_USER;
    next();
  });

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.get('/api/analysis-metrics', ah(async (_req, res) => {
    const result = await store.read((db) => computeMetrics(db));
    res.json(result);
  }));

  app.get('/api/datasets/active', ah(async (_req, res) => {
    const result = await store.read(async (db) => {
      const id = await activeId(db);
      if (!id) throw new HttpError(404, 'Tidak ada dataset aktif');
      return dataset(db, id);
    });
    res.json(result);
  }));

  app.get('/api/datasets', ah(async (_req, res) => {
    const result = await store.read(async (db) => {
      const rows = await db.all(`SELECT id FROM datasets ORDER BY created_at DESC, id ASC`);
      const out: DatasetSummary[] = [];
      for (const r of rows) out.push(await dataset(db, String(r.id)));
      return out;
    });
    res.json(result);
  }));

  app.get('/api/datasets/:id/overview', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    res.json(await store.read((db) => computeOverview(db, id)));
  }));

  app.get('/api/datasets/:id', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    res.json(await store.read((db) => dataset(db, id)));
  }));

  app.get('/api/datasets/:id/rows/count', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const filters = parseParam(req.query.filters, []) as QueryFilter[];
    const result = await store.read(async (db) => {
      const ds = await dataset(db, id);
      const masked = await masksFor(db, (req as Ctx).user, ds);
      const compiled = await compileFilters(db, ds.columns, filters, masked);
      const count = await matchingCount(db, ds, compiled);
      return { count, total: count };
    });
    res.json(result);
  }));

  app.get('/api/datasets/:id/rows', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const parsed = rowsRequestSchema.parse({
      cursor: parseParam(req.query.cursor, undefined),
      limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
      sort: parseParam(req.query.sort, undefined),
      filters: parseParam(req.query.filters, []),
    });
    const result = await store.read(async (db) => {
      const ds = await dataset(db, id);
      const masked = await masksFor(db, (req as Ctx).user, ds);
      const compiled = await compileFilters(db, ds.columns, parsed.filters, masked);
      let sortCol = '_rid';
      let sortType = 'BIGINT';
      let dir = 'ASC';
      if (parsed.sort) {
        if (masked.includes(parsed.sort.col)) throw new HttpError(403, `Kolom ${parsed.sort.col} tersembunyi`);
        sortType = columnType(ds.columns, parsed.sort.col);
        sortCol = parsed.sort.col;
        dir = parsed.sort.direction.toUpperCase();
      }
      const sortExpr = quote(sortCol);
      let cursorSql = '';
      const cursorParams: unknown[] = [];
      if (parsed.cursor) {
        if (parsed.cursor.value === null) cursorSql = ` AND (${sortExpr} IS NULL AND _rid > ?)`;
        else if (dir === 'ASC') cursorSql = ` AND ((( ${sortExpr} IS NOT NULL AND (${sortExpr} > CAST(? AS ${sortType}) OR (${sortExpr} IS NOT DISTINCT FROM CAST(? AS ${sortType}) AND _rid > ?))) OR ${sortExpr} IS NULL))`;
        else cursorSql = ` AND ((( ${sortExpr} IS NOT NULL AND (${sortExpr} < CAST(? AS ${sortType}) OR (${sortExpr} IS NOT DISTINCT FROM CAST(? AS ${sortType}) AND _rid > ?))) OR ${sortExpr} IS NULL))`;
        if (parsed.cursor.value !== null) cursorParams.push(parsed.cursor.value, parsed.cursor.value);
        cursorParams.push(parsed.cursor.rid);
      }
      const base = `FROM ${quote(id)} WHERE NOT _deleted AND (${compiled.sql})`;
      const total = await matchingCount(db, ds, compiled);
      const activeCols = ds.columns.filter((c) => c.role !== 'ignore');
      const selectCols = ['_rid', '_version', '_deleted', '_updated_at', ...activeCols.map((c) => quote(c.name))].join(', ');
      const order = parsed.sort ? `(${sortExpr} IS NULL) ASC, ${sortExpr} ${dir} NULLS LAST, _rid ASC` : '_rid ASC';
      const fetched = await db.all(`SELECT ${selectCols} ${base}${cursorSql} ORDER BY ${order} LIMIT ?`, [...compiled.params, ...cursorParams, parsed.limit + 1]);
      const visible = fetched.slice(0, parsed.limit);
      let nextCursor: { value: unknown; rid: number } | null = null;
      if (fetched.length > parsed.limit && visible.length) {
        const last = visible[visible.length - 1];
        const rawValue = sortCol === '_rid' ? Number(last._rid) : last[sortCol];
        const colDef = ds.columns.find((c) => c.name === sortCol);
        nextCursor = { value: serializeValue(rawValue, colDef, false) as string | number | boolean | null, rid: Number(last._rid) };
      }
      return { rows: visible.map((r) => serializeRow(r, ds.columns, masked)), total, nextCursor, maskedColumns: masked };
    });
    res.json(result);
  }));

  app.post('/api/datasets/:id/query', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const spec = querySpecSchema.parse(req.body ?? {});
    if (spec.dataset !== id) throw new HttpError(400, 'Dataset pada query tidak cocok');
    const result = await store.read(async (db) => {
      const ds = await dataset(db, id);
      const masked = await masksFor(db, (req as Ctx).user, ds);
      return aggregate(db, ds, spec, masked);
    });
    res.json(result);
  }));

  app.get('/api/datasets/:id/changes', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    await store.read((db) => dataset(db, id));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const send = () => { res.write('data: change\n\n'); };
    store.events.on(id, send);
    const heartbeat = setInterval(() => { res.write(': heartbeat\n\n'); }, 25000);
    req.on('close', () => { clearInterval(heartbeat); store.events.off(id, send); });
  }));

  app.patch('/api/datasets/:id/rows/:rid', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const rid = Number(req.params.rid);
    if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'RID tidak valid');
    const body = rowEditSchema.parse(req.body ?? {});
    const outcome = await store.write(async (db) => {
      const ds = await dataset(db, id);
      const changes = convertedChanges(ds, body.changes);
      const beforeRows = await db.all(`SELECT * FROM ${quote(id)} WHERE _rid = ? AND NOT _deleted`, [rid]);
      const before = beforeRows[0];
      if (!before) throw new HttpError(404, 'Baris tidak ditemukan');
      if (Number(before._version) !== body.version) throw new HttpError(409, 'Baris telah berubah');
      const backup = await createBackupSnapshot(db, ds, '_rid = ? AND NOT _deleted', [rid]);
      const keys = Object.keys(changes);
      await db.run(`UPDATE ${quote(id)} SET ${keys.map((k) => `${quote(k)} = CAST(? AS ${columnType(ds.columns, k)})`).join(', ')}, _version = _version + 1, _updated_at = current_timestamp WHERE _rid = ? AND _version = ? AND NOT _deleted`,
        [...keys.map((k) => changes[k]), rid, body.version]);
      const afterRows = await db.all(`SELECT * FROM ${quote(id)} WHERE _rid = ?`, [rid]);
      const after = afterRows[0];
      if (!after) throw new HttpError(409, 'Baris telah berubah');
      const changesetId = await recordChange(db, ds, (req as Ctx).user.username, 'row_update', backup, rid, before, Object.fromEntries(keys.map((k) => [k, after[k]])));
      await bumpDataset(db, id);
      return { ds, after, changesetId };
    });
    emitChange(store, id);
    res.json({ row: serializeRow(outcome.after, outcome.ds.columns, []), changesetId: outcome.changesetId });
  }));

  app.post('/api/datasets/:id/rows/bulk-update', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const body = bulkEditSchema.parse(req.body ?? {});
    const outcome = await store.write(async (db) => {
      const ds = await dataset(db, id);
      const changes = convertedChanges(ds, body.changes);
      const compiled = await compileFilters(db, ds.columns, body.filters);
      const count = await matchingCount(db, ds, compiled);
      if (count !== body.expectedRows) throw new HttpError(409, 'Jumlah baris tidak cocok');
      const backup = count ? await createBackupSnapshot(db, ds, `NOT _deleted AND (${compiled.sql})`, compiled.params) : null;
      if (count) {
        const keys = Object.keys(changes);
        await db.run(`UPDATE ${quote(id)} SET ${keys.map((k) => `${quote(k)} = CAST(? AS ${columnType(ds.columns, k)})`).join(', ')}, _version = _version + 1, _updated_at = current_timestamp WHERE NOT _deleted AND (${compiled.sql})`,
          [...keys.map((k) => changes[k]), ...compiled.params]);
      }
      const changesetId = await recordChange(db, ds, (req as Ctx).user.username, 'bulk_update', backup, null, { expectedRows: count }, changes);
      await bumpDataset(db, id);
      return { updatedRows: count, changesetId };
    });
    emitChange(store, id);
    res.json(outcome);
  }));

  app.post('/api/datasets/:id/rows/bulk-delete', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const body = bulkDeleteSchema.parse(req.body ?? {});
    const outcome = await store.write(async (db) => {
      const ds = await dataset(db, id);
      const compiled = await compileFilters(db, ds.columns, body.filters);
      const count = await matchingCount(db, ds, compiled);
      if (count !== body.expectedRows) throw new HttpError(409, 'Jumlah baris tidak cocok');
      const backup = count ? await createBackupSnapshot(db, ds, `NOT _deleted AND (${compiled.sql})`, compiled.params) : null;
      if (count) await db.run(`UPDATE ${quote(id)} SET _deleted = true, _version = _version + 1, _updated_at = current_timestamp WHERE NOT _deleted AND (${compiled.sql})`, compiled.params);
      const changesetId = await recordChange(db, ds, (req as Ctx).user.username, 'bulk_delete', backup, null, { expectedRows: count }, { deleted: true });
      await bumpDataset(db, id);
      return { deletedRows: count, changesetId };
    });
    emitChange(store, id);
    res.json(outcome);
  }));

  app.post('/api/datasets/:id/restore', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const body = restoreSchema.parse(req.body ?? {});
    const outcome = await store.write(async (db) => {
      const ds = await dataset(db, id);
      return restoreChangeset(db, ds, body.changesetId, (req as Ctx).user.username);
    });
    emitChange(store, id);
    res.json(outcome);
  }));

  const columnActionSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('add'), name: z.string().trim().min(1).max(256) }),
    z.object({ action: z.literal('rename'), name: z.string().trim().min(1).max(256), nextName: z.string().trim().min(1).max(256) }),
    z.object({ action: z.literal('remove'), name: z.string().trim().min(1).max(256), confirmName: z.string().trim().min(1).max(256) }),
  ]);
  app.post('/api/datasets/:id/columns', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const body = columnActionSchema.parse(req.body ?? {});
    const actor = (req as Ctx).user.username;
    await store.write(async (db) => {
      const ds = await dataset(db, id);
      const validName = (name: string) => {
        if (name.startsWith('_') || /[\u0000-\u001f]/.test(name)) throw new HttpError(400, 'Nama kolom tidak valid');
      };
      const duplicate = (name: string, except?: string) => ds.columns.some((c) => c.name.toLowerCase() === name.toLowerCase() && c.name !== except);
      if (body.action === 'add') {
        validName(body.name);
        if (duplicate(body.name)) throw new HttpError(409, 'Nama kolom sudah digunakan');
        await snapshot(db, id, actor, `Before adding column ${body.name}`);
        const ordinal = ds.columns.reduce((m, c, i) => Math.max(m, i), -1) + 1;
        await db.run(`ALTER TABLE ${quote(id)} ADD COLUMN ${quote(body.name)} VARCHAR`);
        await db.run(`INSERT INTO dataset_columns(dataset_id, name, ordinal, type, role, required) VALUES (?, ?, ?, 'VARCHAR', 'dimension', false)`, [id, body.name, ordinal]);
      } else if (body.action === 'rename') {
        validName(body.nextName);
        const col = ds.columns.find((c) => c.name === body.name);
        if (!col) throw new HttpError(404, 'Kolom tidak ditemukan');
        if (duplicate(body.nextName, body.name)) throw new HttpError(409, 'Nama kolom sudah digunakan');
        await snapshot(db, id, actor, `Before renaming column ${body.name}`);
        if (col.role !== 'ignore') await db.run(`ALTER TABLE ${quote(id)} RENAME COLUMN ${quote(body.name)} TO ${quote(body.nextName)}`);
        await db.run(`UPDATE dataset_columns SET name = ? WHERE dataset_id = ? AND name = ?`, [body.nextName, id, body.name]);
        if (ds.dateColumn === body.name) await db.run(`UPDATE datasets SET date_column = ? WHERE id = ?`, [body.nextName, id]);
        for (const key of ['mask.columns', 'analysis_metrics']) {
          const raw = await getSetting(db, key);
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as unknown;
            const arr = Array.isArray(parsed) ? parsed.map((x) => String(x) === body.name ? body.nextName : String(x)) : null;
            if (arr) await setSetting(db, key, JSON.stringify(arr));
          } catch { /* stored non-list settings are left unchanged */ }
        }
      } else {
        if (body.confirmName !== body.name) throw new HttpError(400, 'Nama konfirmasi tidak cocok');
        const col = ds.columns.find((c) => c.name === body.name);
        if (!col) throw new HttpError(404, 'Kolom tidak ditemukan');
        await snapshot(db, id, actor, `Before removing column ${body.name}`);
        if (col.role !== 'ignore') await db.run(`ALTER TABLE ${quote(id)} DROP COLUMN ${quote(body.name)}`);
        await db.run(`DELETE FROM dataset_columns WHERE dataset_id = ? AND name = ?`, [id, body.name]);
        if (ds.dateColumn === body.name) await db.run(`UPDATE datasets SET date_column = NULL WHERE id = ?`, [id]);
        for (const key of ['mask.columns', 'analysis_metrics']) {
          const raw = await getSetting(db, key);
          if (!raw) continue;
          try { const p = JSON.parse(raw) as unknown; if (Array.isArray(p)) await setSetting(db, key, JSON.stringify(p.map(String).filter((x) => x !== body.name))); } catch { /*see above*/ }
        }
      }
      await bumpDataset(db, id);
    });
    emitChange(store, id);
    res.json({ ok: true });
  }));

  app.get('/api/datasets/:id/versions', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const result = await store.read(async (db) => {
      const ds = await dataset(db, id);
      const rows = await db.all(`SELECT id, dataset_id, version, row_count, description, created_by, created_at FROM report_versions WHERE dataset_id = ? ORDER BY version DESC, created_at DESC`, [id]);
      return rows.map((r) => ({
        id: String(r.id), datasetId: String(r.dataset_id), version: Number(r.version), rowCount: Number(r.row_count ?? 0),
        description: String(r.description ?? ''), createdBy: String(r.created_by ?? ''), createdAt: normalizeTimestamp(r.created_at) ?? String(r.created_at ?? ''),
        isCurrent: Number(r.version) === ds.version,
      }));
    });
    res.json(result);
  }));

  app.delete('/api/datasets/:id/versions/:versionId', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const versionId = String(req.params.versionId).slice(0, 100);
    await store.write(async (db) => {
      const ds = await dataset(db, id);
      const rows = await db.all(`SELECT version, snapshot_table FROM report_versions WHERE id = ? AND dataset_id = ?`, [versionId, id]);
      const row = rows[0];
      if (!row) throw new HttpError(404, 'Versi tidak ditemukan');
      if (Number(row.version) === ds.version) throw new HttpError(409, 'Versi saat ini tidak dapat dihapus');
      await db.run(`DROP TABLE IF EXISTS ${quote(String(row.snapshot_table))}`);
      await db.run(`DELETE FROM report_versions WHERE id = ? AND dataset_id = ?`, [versionId, id]);
    });
    res.status(204).end();
  }));

  app.post('/api/datasets/:id/rollback', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const body = rollbackSchema.parse(req.body ?? {});
    const actor = (req as Ctx).user.username;
    const outcome = await store.write(async (db) => {
      const ds = await dataset(db, id);
      const rows = await db.all(`SELECT snapshot_table, schema_json, date_column, version FROM report_versions WHERE id = ? AND dataset_id = ?`, [body.versionId, id]);
      const ver = rows[0];
      if (!ver) throw new HttpError(404, 'Versi tidak ditemukan');
      let schema: ColumnDefinition[];
      try { schema = JSON.parse(String(ver.schema_json)) as ColumnDefinition[]; } catch { throw new HttpError(409, 'Skema versi tidak valid'); }
      const allowedTypes = new Set(['DATE', 'TIMESTAMP', 'DOUBLE', 'BIGINT', 'VARCHAR', 'BOOLEAN']);
      const allowedRoles = new Set(['date', 'measure', 'dimension', 'id', 'ignore']);
      for (const c of schema) {
        if (!c.name || c.name.startsWith('_') || !allowedTypes.has(String(c.type)) || !allowedRoles.has(String(c.role))) throw new HttpError(409, 'Skema versi tidak valid');
      }
      const source = String(ver.snapshot_table);
      const sourceCols = await tableColumns(db, source);
      if (!sourceCols.includes('_rid')) throw new HttpError(409, 'Tabel snapshot tidak ditemukan');
      await snapshot(db, id, actor, 'Before rollback');
      const prevRows = await db.all(`SELECT coalesce(max(_version), 0) AS m FROM ${quote(id)}`);
      const previousVersion = Number(prevRows[0]?.m ?? 0);
      await db.run(`DELETE FROM dataset_columns WHERE dataset_id = ?`, [id]);
      const fields: string[] = [];
      const insertCols: string[] = ['_rid', '_deleted', '_version', '_updated_at'];
      const selectExprs: string[] = ['src._rid', 'false', `greatest(src._version, ?) + 1`, 'current_timestamp'];
      let ordinal = 0;
      for (const column of schema) {
        await db.run(`INSERT INTO dataset_columns(dataset_id, name, ordinal, type, role, required) VALUES (?, ?, ?, ?, ?, ?)`,
          [id, column.name, ordinal++, String(column.type), String(column.role), Boolean(column.required)]);
        if (column.role !== 'ignore') {
          fields.push(`${quote(column.name)} ${column.type}${column.required ? ' NOT NULL' : ''}`);
          insertCols.push(column.name);
          selectExprs.push(sourceCols.includes(column.name) ? `src.${quote(column.name)}` : `CAST(NULL AS ${column.type})`);
        }
      }
      if (!fields.length) throw new HttpError(409, 'Versi tidak memiliki kolom data');
      await db.run(`CREATE OR REPLACE TABLE ${quote(id)} (_rid BIGINT PRIMARY KEY, _deleted BOOLEAN DEFAULT false, _version BIGINT DEFAULT 1, _updated_at TIMESTAMP DEFAULT current_timestamp, ${fields.join(', ')})`);
      await db.run(`INSERT INTO ${quote(id)} (${insertCols.map(quote).join(', ')}) SELECT ${selectExprs.join(', ')} FROM ${quote(source)} src WHERE NOT src._deleted`, [previousVersion]);
      await db.run(`UPDATE datasets SET version = version + 1, date_column = ?, row_count = (SELECT count(*) FROM ${quote(id)} WHERE NOT _deleted) WHERE id = ?`, [ver.date_column ?? null, id]);
      await snapshot(db, id, actor, `Rolled back to version ${Number(ver.version)}`);
      await recordChange(db, { ...ds, version: ds.version + 1 }, actor, 'rollback', null, null, { versionId: body.versionId }, { rolledBackTo: body.versionId });
      return { versionId: body.versionId };
    });
    emitChange(store, id);
    res.json(outcome);
  }));

  app.get('/api/datasets/:id/audit', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit ?? 200) || 200));
    const result = await store.read(async (db) => {
      await dataset(db, id);
      const rows = await db.all(`SELECT id, changeset_id, actor, action, rid, before_json, after_json, created_at FROM audit_log WHERE dataset_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`, [id, limit]);
      const parse = (v: unknown) => { if (v === null || v === undefined) return null; try { return JSON.parse(String(v)) as unknown; } catch { return String(v); } };
      return rows.map((r) => ({ id: String(r.id), changesetId: r.changeset_id ? String(r.changeset_id) : null, actor: String(r.actor), action: String(r.action), rid: r.rid === null || r.rid === undefined ? null : Number(r.rid), before: parse(r.before_json), after: parse(r.after_json), createdAt: normalizeTimestamp(r.created_at) ?? String(r.created_at ?? '') }));
    });
    res.json(result);
  }));

  app.get('/api/datasets/:id/views', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const user = (req as Ctx).user;
    const result = await store.read(async (db) => {
      await dataset(db, id);
      const rows = user.role === 'admin'
        ? await db.all(`SELECT name, owner_id, spec_json, created_at, updated_at FROM saved_views WHERE dataset_id = ? ORDER BY name`, [id])
        : await db.all(`SELECT name, owner_id, spec_json, created_at, updated_at FROM saved_views WHERE dataset_id = ? AND owner_id = ? ORDER BY name`, [id, user.id]);
      return rows.map((r) => ({ name: String(r.name), datasetId: id, ownerId: String(r.owner_id), spec: JSON.parse(String(r.spec_json)) as unknown, createdAt: normalizeTimestamp(r.created_at) ?? null, updatedAt: normalizeTimestamp(r.updated_at) ?? null }));
    });
    res.json(result);
  }));

  const viewBodySchema = z.object({ name: z.string().trim().min(1).max(100), spec: querySpecSchema });
  app.post('/api/datasets/:id/views', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const body = viewBodySchema.parse(req.body ?? {});
    if (body.spec.dataset !== id) throw new HttpError(400, 'Dataset pada view tidak cocok');
    const user = (req as Ctx).user;
    const result = await store.write(async (db) => {
      await dataset(db, id);
      await db.run(`INSERT INTO saved_views(dataset_id, name, owner_id, spec_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(dataset_id, name, owner_id) DO UPDATE SET spec_json = excluded.spec_json, updated_at = current_timestamp`,
        [id, body.name, user.id, JSON.stringify(body.spec)]);
      return { name: body.name, datasetId: id, ownerId: user.id, spec: body.spec };
    });
    res.status(201).json(result);
  }));

  app.delete('/api/datasets/:id/views/:name', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const name = String(req.params.name);
    const user = (req as Ctx).user;
    await store.write(async (db) => {
      await dataset(db, id);
      const rows = await db.all(`SELECT owner_id FROM saved_views WHERE dataset_id = ? AND name = ?`, [id, name]);
      if (!rows[0]) throw new HttpError(404, 'View tidak ditemukan');
      if (String(rows[0].owner_id) !== user.id && user.role !== 'admin') throw new HttpError(403, 'Tidak diizinkan');
      await db.run(`DELETE FROM saved_views WHERE dataset_id = ? AND name = ?`, [id, name]);
    });
    res.status(204).end();
  }));

  app.get('/api/datasets/:id/insights', ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    const result = await store.read(async (db) => {
      const ds = await dataset(db, id);
      const masked = await masksFor(db, (req as Ctx).user, ds);
      const totalRows = await db.all(`SELECT count(*) AS c FROM ${quote(id)} WHERE NOT _deleted`);
      let periods: Row[] = [];
      let from: string | null = null;
      let to: string | null = null;
      if (ds.dateColumn && !masked.includes(ds.dateColumn)) {
        const bounds = await db.all(`SELECT min(CAST(${quote(ds.dateColumn)} AS DATE)) AS lo, max(CAST(${quote(ds.dateColumn)} AS DATE)) AS hi FROM ${quote(id)} WHERE NOT _deleted`);
        if (bounds[0]?.lo && bounds[0]?.hi) {
          from = datePart(bounds[0].lo); to = datePart(bounds[0].hi);
          periods = await aggregate(db, ds, {
            dataset: id, grain: 'month', range: { from, to }, measures: [{ fn: 'count', as: 'rows' }], groupBy: [], filters: [], limit: 240,
          }, masked);
        }
      }
      const byColumn: Record<string, Array<{ value: unknown; count: number }>> = {};
      const dims = ds.columns.filter((c) => c.role === 'dimension' && !masked.includes(c.name)).slice(0, 20);
      for (const dim of dims) {
        const rows = await db.all(`SELECT ${quote(dim.name)} AS value, count(*) AS count FROM ${quote(id)} WHERE NOT _deleted GROUP BY ${quote(dim.name)} ORDER BY count DESC LIMIT 10`);
        byColumn[dim.name] = rows.map((r) => ({ value: serializeValue(r.value, dim, false), count: Number(r.count) }));
      }
      return { datasetId: id, rowCount: Number(totalRows[0]?.c ?? 0), from, to, periods, columns: byColumn, maskedColumns: masked };
    });
    res.json(result);
  }));

  app.get('/api/admin/settings', internalAccess, ah(async (_req, res) => {
    res.json(await store.read((db) => settingsObject(db)));
  }));
  app.put('/api/admin/settings', internalAccess, ah(async (req, res) => {
    const body = z.record(z.string(), z.unknown()).parse(req.body ?? {});
    if ('csrf_secret' in body) throw new HttpError(400, 'Pengaturan tidak valid');
    const updated = await store.write(async (db) => {
      if ('report_dataset_id' in body) {
        const v = body.report_dataset_id;
        if (v !== null && v !== '') await dataset(db, String(v));
      }
      for (const [key, value] of Object.entries(body)) {
        if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key)) throw new HttpError(400, 'Kunci pengaturan tidak valid');
        if (value === null) await db.run(`DELETE FROM settings WHERE key = ?`, [key]);
        else await setSetting(db, key, typeof value === 'string' ? value : JSON.stringify(value));
      }
      return settingsObject(db);
    });
    res.json(updated);
  }));

  app.get('/api/admin/mask', internalAccess, ah(async (_req, res) => {
    const result = await store.read(async (db) => {
      const id = await activeId(db);
      if (!id) return [];
      const ds = await dataset(db, id);
      return masksFor(db, { id: 'x', username: 'x', role: 'viewer' }, ds);
    });
    res.json(result);
  }));
  app.put('/api/admin/mask', internalAccess, ah(async (req, res) => {
    const parsed = z.union([z.array(z.string().trim().min(1).max(256)), z.object({ columns: z.array(z.string().trim().min(1).max(256)) })]).parse(req.body ?? []);
    const columns = Array.isArray(parsed) ? parsed : parsed.columns;
    const result = await store.write(async (db) => {
      const id = await activeId(db);
      if (!id) throw new HttpError(404, 'Tidak ada dataset aktif');
      const ds = await dataset(db, id);
      const valid = new Set(ds.columns.filter((c) => c.role !== 'ignore').map((c) => c.name));
      for (const c of columns) if (!valid.has(c)) throw new HttpError(400, `Kolom ${c} tidak dikenal`);
      const deduped = [...new Set(columns)];
      await setSetting(db, 'mask.columns', JSON.stringify(deduped));
      return deduped;
    });
    res.json(result);
  }));

  app.get('/api/admin/analysis-metrics', internalAccess, ah(async (_req, res) => {
    res.json(await store.read((db) => computeMetrics(db)));
  }));
  app.put('/api/admin/analysis-metrics', internalAccess, ah(async (req, res) => {
    const body = z.object({ columns: z.array(z.string().trim().min(1).max(256)).max(500) }).parse(req.body ?? {});
    const result = await store.write(async (db) => {
      const metrics = await computeMetrics(db);
      for (const c of body.columns) if (!metrics.available.includes(c)) throw new HttpError(400, `Kolom ${c} tidak tersedia`);
      await setSetting(db, 'analysis_metrics', JSON.stringify([...new Set(body.columns)]));
      return computeMetrics(db);
    });
    res.json(result);
  }));

  app.delete('/api/admin/datasets/:id', internalAccess, ah(async (req, res) => {
    const { id } = datasetIdParamSchema.parse(req.params);
    await store.write(async (db) => {
      await dataset(db, id);
      const versions = await db.all(`SELECT snapshot_table FROM report_versions WHERE dataset_id = ?`, [id]);
      const backups = await db.all(`SELECT backup_table FROM changesets WHERE dataset_id = ? AND backup_table IS NOT NULL`, [id]);
      const drops = new Set<string>([id, ...versions.map((r) => String(r.snapshot_table)), ...backups.map((r) => String(r.backup_table))]);
      for (const t of drops) await db.run(`DROP TABLE IF EXISTS ${quote(t)}`);
      await db.run(`DELETE FROM saved_views WHERE dataset_id = ?`, [id]);
      await db.run(`DELETE FROM audit_log WHERE dataset_id = ?`, [id]);
      await db.run(`DELETE FROM changesets WHERE dataset_id = ?`, [id]);
      await db.run(`DELETE FROM report_versions WHERE dataset_id = ?`, [id]);
      await db.run(`DELETE FROM dataset_columns WHERE dataset_id = ?`, [id]);
      await db.run(`DELETE FROM datasets WHERE id = ?`, [id]);
      const active = await activeId(db);
      if (active === id) await db.run(`DELETE FROM settings WHERE key = 'report_dataset_id'`);
      const maskRaw = await getSetting(db, 'mask.columns');
      if (maskRaw) await setSetting(db, 'mask.columns', '[]');
    });
    emitChange(store, id);
    res.status(204).end();
  }));

  const backupsDir = path.join(store.directory, 'backups');
  async function listBackups() {
    await mkdir(backupsDir, { recursive: true });
    const entries = await readdir(backupsDir);
    const out = [];
    for (const name of entries) {
      if (!name.endsWith('.duckdb') || name.startsWith('.')) continue;
      const st = await stat(path.join(backupsDir, name));
      out.push({ name, sizeBytes: st.size, createdAt: st.mtime.toISOString() });
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    return out;
  }
  app.get('/api/admin/backups', internalAccess, ah(async (_req, res) => { res.json(await listBackups()); }));
  app.post('/api/admin/backups', internalAccess, ah(async (_req, res) => {
    const created = await store.write(async (db) => {
      await mkdir(backupsDir, { recursive: true });
      const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
      const finalName = `backup-${stamp}.duckdb`;
      const finalPath = path.join(backupsDir, finalName);
      const tempName = `.tmp-${randomUUID()}.duckdb`;
      const tempPath = path.join(backupsDir, tempName);
      const currentRows = await db.all(`SELECT current_database() AS name`);
      const current = String(currentRows[0]?.name ?? 'memory');
      await db.run(`ATTACH ${literal(finalPath)} AS backup_target`);
      try {
        await db.run(`COPY FROM DATABASE ${quote(current)} TO backup_target`);
      } catch (error) {
        await db.run(`DETACH backup_target`).catch(() => {});
        await unlink(finalPath).catch(() => {});
        throw error;
      }
      await db.run(`DETACH backup_target`);
      const st = await stat(finalPath);
      return { name: finalName, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
    });
    emitChange(store, '__backups__');
    res.status(201).json(created);
  }));
  app.delete('/api/admin/backups', internalAccess, ah(async (req, res) => {
    const body = z.object({ name: z.string().min(1).max(255) }).parse(req.body ?? {});
    const name = body.name;
    if (name !== path.basename(name) || !/^[A-Za-z0-9._-]+\.duckdb$/.test(name) || name.startsWith('.')) throw new HttpError(400, 'Nama backup tidak valid');
    try { await unlink(path.join(backupsDir, name)); } catch { throw new HttpError(404, 'Backup tidak ditemukan'); }
    res.status(204).end();
  }));

  const jobsHandle = await registerJobs(app, store, {
    maxUploadBytes: options.maxUploadBytes, maxWorkBytes: options.maxWorkBytes, maxQueuedJobs: options.maxQueuedJobs, retentionHours: options.retentionHours,
  });

  app.use((_req, _res, next) => next(new HttpError(404, 'Endpoint tidak ditemukan')));
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof z.ZodError) { const msg = err.issues[0]?.message ?? 'Permintaan tidak valid'; return res.status(400).json({ error: msg }); }
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    const named = err as { name?: string; message?: string; status?: number; type?: string };
    if (named?.name === 'SyntaxError' || named?.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON tidak valid' });
    const msg = String(named?.message ?? err ?? '');
    if (/conversion error|cast error|could not convert|invalid.*date|out of range/i.test(msg)) return res.status(400).json({ error: 'Nilai permintaan tidak valid' });
    if (/constraint error/i.test(msg)) return res.status(409).json({ error: 'Konflik data' });
    console.error(err);
    res.status(500).json({ error: 'Kesalahan internal' });
  });

  return {
    app, store,
    async close() { await jobsHandle.close(); await store.close(); },
  };
}
