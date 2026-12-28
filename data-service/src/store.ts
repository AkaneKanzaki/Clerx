import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { EventEmitter } from 'node:events';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ColumnDefinition, DatasetSummary } from '@sistem-informasi/shared';
import { HttpError } from './errors.js';

export type Row = Record<string, any>;
export type User = { id: string; username: string; role: 'viewer' | 'editor' | 'admin' };

export interface DB {
  all(sql: string, params?: unknown[]): Promise<Row[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
}

export function quote(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

export function literal(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

function bindSql(sql: string): string {
  let out = '';
  let index = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') { out += next; i++; inBlockComment = false; }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        if (next === "'") { out += next; i++; } else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') {
        if (next === '"') { out += next; i++; } else inDouble = false;
      }
      continue;
    }
    if (ch === '-' && next === '-') { inLineComment = true; out += ch; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; out += ch; continue; }
    if (ch === "'") { inSingle = true; out += ch; continue; }
    if (ch === '"') { inDouble = true; out += ch; continue; }
    if (ch === '?') { index++; out += '$' + index; continue; }
    out += ch;
  }
  return out;
}

type DuckValue = string | number | boolean | bigint | null;
function toDuckValue(value: unknown): DuckValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}
function normalizeValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value >= BigInt(-9007199254740991) && value <= BigInt(9007199254740991) ? Number(value) : value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value && typeof value === 'object') {
    const serializable = value as { toJSON?: () => unknown };
    if (typeof serializable.toJSON === 'function') return normalizeValue(serializable.toJSON());
    const out: Row = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeValue(v);
    return out;
  }
  return value;
}

class ConnectionDB implements DB {
  constructor(private conn: DuckDBConnection) {}
  async all(sql: string, params: unknown[] = []): Promise<Row[]> {
    const reader = await this.conn.runAndReadAll(bindSql(sql), params.map(toDuckValue));
    const rows = reader.getRowObjectsJson();
    return rows.map((row) => {
      const out: Row = {};
      for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
      return out;
    });
  }
  async run(sql: string, params: unknown[] = []): Promise<void> {
    await this.conn.run(bindSql(sql), params.map(toDuckValue));
  }
}

class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private max: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.max) { this.active++; return; }
    const waiter = Promise.withResolvers<void>();
    this.waiters.push(waiter.resolve);
    await waiter.promise;
    this.active++;
  }
  release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

export class Store {
  readonly directory: string;
  readonly events = new EventEmitter();
  private instance: DuckDBInstance;
  private writeQueue: Promise<void> = Promise.resolve();
  private readSemaphore = new Semaphore(4);
  private closed = false;

  private constructor(directory: string, instance: DuckDBInstance) {
    this.directory = directory;
    this.instance = instance;
  }

  static async open(directory: string, options: { memoryLimit?: string; threads?: number } = {}): Promise<Store> {
    const dir = path.resolve(directory);
    await mkdir(path.join(dir, 'tmp'), { recursive: true });
    await mkdir(path.join(dir, 'backups'), { recursive: true });
    const memoryLimit = options.memoryLimit && /^\d+\s*(KB|MB|GB|TB)$/i.test(options.memoryLimit.trim()) ? options.memoryLimit.trim().toUpperCase().replace(/\s+/g, '') : '1GB';
    const threads = Math.min(4, Math.max(1, Math.floor(options.threads ?? 2) || 2));
    const instance = await DuckDBInstance.create(path.join(dir, 'app.duckdb'), {
      memory_limit: memoryLimit,
      threads: String(threads),
      temp_directory: path.join(dir, 'tmp'),
      max_temp_directory_size: '1GB',
    });
    const store = new Store(dir, instance);
    try { await store.initSchema(); } catch (e) { await store.close().catch(() => {}); throw e; }
    return store;
  }

  private async initSchema(): Promise<void> {
    await this.write(async (db) => {
      await db.run(`CREATE TABLE IF NOT EXISTS settings (key VARCHAR PRIMARY KEY, value VARCHAR)`);
      await db.run(`CREATE TABLE IF NOT EXISTS datasets (
        id VARCHAR PRIMARY KEY, name VARCHAR NOT NULL, date_column VARCHAR, created_at TIMESTAMP DEFAULT current_timestamp,
        row_count BIGINT DEFAULT 0, version BIGINT DEFAULT 0)`);
      await db.run(`CREATE TABLE IF NOT EXISTS dataset_columns (
        dataset_id VARCHAR NOT NULL, name VARCHAR NOT NULL, ordinal BIGINT NOT NULL, type VARCHAR NOT NULL,
        role VARCHAR NOT NULL, required BOOLEAN DEFAULT false, PRIMARY KEY(dataset_id, name))`);
      await db.run(`CREATE TABLE IF NOT EXISTS report_versions (
        id VARCHAR PRIMARY KEY, dataset_id VARCHAR NOT NULL, version BIGINT NOT NULL, snapshot_table VARCHAR NOT NULL,
        schema_json VARCHAR NOT NULL, date_column VARCHAR, row_count BIGINT DEFAULT 0, description VARCHAR,
        created_by VARCHAR, created_at TIMESTAMP DEFAULT current_timestamp)`);
      await db.run(`CREATE TABLE IF NOT EXISTS changesets (
        id VARCHAR PRIMARY KEY, dataset_id VARCHAR NOT NULL, actor VARCHAR NOT NULL, action VARCHAR NOT NULL,
        backup_table VARCHAR, created_at TIMESTAMP DEFAULT current_timestamp, undone BOOLEAN NOT NULL DEFAULT false)`);
      await db.run(`CREATE TABLE IF NOT EXISTS audit_log (
        id VARCHAR PRIMARY KEY, dataset_id VARCHAR NOT NULL, changeset_id VARCHAR, actor VARCHAR NOT NULL,
        action VARCHAR NOT NULL, rid BIGINT, before_json VARCHAR, after_json VARCHAR,
        created_at TIMESTAMP DEFAULT current_timestamp)`);
      await db.run(`CREATE TABLE IF NOT EXISTS saved_views (
        dataset_id VARCHAR NOT NULL, name VARCHAR NOT NULL, owner_id VARCHAR NOT NULL, spec_json VARCHAR NOT NULL,
        created_at TIMESTAMP DEFAULT current_timestamp, updated_at TIMESTAMP DEFAULT current_timestamp,
        PRIMARY KEY(dataset_id, name, owner_id))`);
    });
  }

  async read<T>(work: (db: DB) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Store is closed');
    await this.readSemaphore.acquire();
    const conn = await this.instance.connect();
    try { return await work(new ConnectionDB(conn)); }
    finally { conn.closeSync(); this.readSemaphore.release(); }
  }

  write<T>(work: (db: DB) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Store is closed'));
    const task = async (): Promise<T> => {
      const conn = await this.instance.connect();
      const db = new ConnectionDB(conn);
      try {
        await db.run('BEGIN TRANSACTION');
        try {
          const result = await work(db);
          await db.run('COMMIT');
          return result;
        } catch (e) {
          await db.run('ROLLBACK').catch(() => {});
          throw e;
        }
      } finally { conn.closeSync(); }
    };
    const result = this.writeQueue.then(task, task);
    this.writeQueue = result.then(() => {}, () => {});
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.writeQueue.catch(() => {});
    this.instance.closeSync();
  }
}

export function normalizeTimestamp(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + 'T00:00:00.000Z';
  let iso = s.includes('T') ? s : s.replace(' ', 'T');
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(iso)) iso += 'Z';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString();
}

export async function dataset(db: DB, id: string): Promise<DatasetSummary> {
  const rows = await db.all(`SELECT id, name, date_column, created_at, row_count, version FROM datasets WHERE id = ?`, [id]);
  const row = rows[0];
  if (!row) throw new HttpError(404, 'Dataset tidak ditemukan');
  const cols = await db.all(`SELECT name, type, role, required FROM dataset_columns WHERE dataset_id = ? ORDER BY ordinal ASC, name ASC`, [id]);
  const columns: ColumnDefinition[] = cols.map((c) => ({
    name: String(c.name), type: String(c.type) as ColumnDefinition['type'],
    role: String(c.role) as ColumnDefinition['role'], required: Boolean(c.required),
  }));
  return {
    id: String(row.id), name: String(row.name), rowCount: Number(row.row_count ?? 0),
    dateColumn: row.date_column === null || row.date_column === undefined ? null : String(row.date_column),
    columns, createdAt: normalizeTimestamp(row.created_at), version: Number(row.version ?? 0),
  };
}

export async function snapshot(db: DB, id: string, actor: string, description: string): Promise<void> {
  const summary = await dataset(db, id);
  const versionId = 'ver_' + randomUUID().replaceAll('-', '');
  const table = quote(id);
  const snap = quote(versionId);
  await db.run(`CREATE TABLE ${snap} AS SELECT * FROM ${table} WHERE NOT _deleted`);
  const rowCountRows = await db.all(`SELECT count(*) AS c FROM ${snap}`);
  const rowCount = Number(rowCountRows[0]?.c ?? 0);
  await db.run(`INSERT INTO report_versions (id, dataset_id, version, snapshot_table, schema_json, date_column, row_count, description, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, current_timestamp)`,
    [versionId, id, summary.version, versionId, JSON.stringify(summary.columns), summary.dateColumn ?? null, rowCount, description, actor]);
}

export async function viewerMasks(db: DB, user: User): Promise<string[]> {
  if (user.role !== 'viewer') return [];
  const rows = await db.all(`SELECT value FROM settings WHERE key = 'mask.columns'`);
  const raw = rows[0]?.value;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}

export function emitChange(store: Store, id: string): void {
  store.events.emit(id);
  store.events.emit('change', id);
}
