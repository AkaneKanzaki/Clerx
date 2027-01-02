import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import express, { type Express, type Request, type Response } from 'express';
import ExcelJS from 'exceljs';
import {
  exportRequestSchema, importConfirmSchema, importPreviewOptionsSchema, uploadMetadataSchema,
  type ColumnDefinition, type DatasetSummary, type ExportQuerySpec, type ExportRequest, type ImportConfirm, type JobStatus, type QuerySpec,
} from '@sistem-informasi/shared';
import { internalAccess, type InternalRequest } from './identity.js';
import { HttpError } from './errors.js';
import { cancelled, convertValue, mapColumns, previewFile, sourceRows, validateImportSchema } from './import-data.js';
import { aggregate, compileFilters } from './queries.js';
import { dataset as loadDataset, quote, snapshot, viewerMasks, type DB, type Row, type Store, type User } from './store.js';

const MIB = 1024 * 1024;
const CHUNK_MAX = 8 * MIB;
const UPLOAD_ID = /^[a-f0-9]{32}$/;
const JOB_ID = /^[a-zA-Z0-9_-]{1,100}$/;
const DATASET_ID = /^ds_[a-zA-Z0-9_-]{1,80}$/;
function param(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : value?.[0] ?? '';
}
interface JobRow {
  id: string; owner_id: string; owner_role: string; dataset?: string | null; kind: string; status: string; progress: number;
  message?: string | null; error?: string | null; rows_read: number; rows_accepted: number; rows_rejected: number;
  result_json?: string | null; spec_json: string; stage_path?: string | null; rejects_path?: string | null; base_version?: number | null;
  confirm_result_json?: string | null; created_at: unknown; updated_at?: unknown; finished_at?: unknown;
  [key: string]: unknown;
}
interface UploadMeta { id: string; ownerId: string; filename: string; size: number; createdAt: string; contentType?: string }
interface JobSpec {
  uploadId?: string; dataset?: string; datasetName?: string; mode?: ImportConfirm['mode']; options?: ImportConfirm['options'];
  columns?: ColumnDefinition[]; dateColumn?: string | null; keys?: string[];
  export?: ExportRequest & { masks: string[]; exportColumns: string[]; ownerRole: User['role'] };
}
interface ImportOutcome { result: Record<string, unknown>; rowsRead: number; rowsAccepted: number; rowsRejected: number }
interface ExportOutcome { result: Record<string, unknown>; rowsRead: number }
interface ConfirmResult { rowsAccepted: number; rowsRejected: number; rowsInserted: number; rowsUpdated: number; datasetId: string; version: number }
const jsonBody = express.json({ limit: '1mb', type: 'application/json' });

function iso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}
function num(value: unknown): number { const n = Number(value ?? 0); return Number.isFinite(n) ? n : 0; }
function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value as T;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function truncateText(value: unknown, max: number): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const text = String(value);
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
function jobStatus(input: JobRow | Row): JobStatus {
  // Rows come from the service-owned _jobs table; select aliases match JobRow.
  const row: JobRow = input as JobRow;
  const result = parseJson<Record<string, unknown> | undefined>(row.result_json, undefined);
  return {
    id: String(row.id), dataset: row.dataset ? String(row.dataset) : undefined, kind: row.kind as JobStatus['kind'], status: row.status as JobStatus['status'],
    progress: Math.min(1, Math.max(0, num(row.progress))), message: truncateText(row.message, 2000), rowsRead: num(row.rows_read),
    rowsAccepted: num(row.rows_accepted), rowsRejected: num(row.rows_rejected), error: truncateText(row.error, 4000),
    createdAt: iso(row.created_at), finishedAt: row.finished_at ? iso(row.finished_at) : undefined, result,
  };
}
function activeColumns(columns: ColumnDefinition[] = []): ColumnDefinition[] { return columns.filter(column => column.role !== 'ignore'); }
function sqlType(column: ColumnDefinition): string { return column.type; }
function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text;
}
function csvLine(values: unknown[], delimiter: string): string {
  return values.map(value => {
    const text = csvCell(value);
    return text.includes(delimiter) || text.includes('"') || text.includes('\n') || text.includes('\r') ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(delimiter) + '\n';
}
async function exists(path: string): Promise<boolean> { try { await stat(path); return true; } catch { return false; } }
async function fileSize(path: string | null | undefined): Promise<number> { if (!path) return 0; try { return (await stat(path)).size; } catch { return 0; } }
async function remove(path: string | null | undefined): Promise<void> { if (path) await rm(path, { recursive: true, force: true }).catch(() => undefined); }
async function writeAll(stream: WriteStream, text: string | Buffer): Promise<void> {
  if (stream.destroyed) throw new HttpError(500, 'Berkas kerja tidak dapat ditulis');
  if (stream.write(text)) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const failed = (error: Error) => { stream.off('drain', drained); reject(error); };
  const drained = () => { stream.off('error', failed); resolve(); };
  stream.once('drain', drained);
  stream.once('error', failed);
  await promise;
}
async function finishStream(stream: WriteStream): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const failed = (error: Error) => { stream.off('finish', finished); reject(error); };
  const finished = () => { stream.off('error', failed); resolve(); };
  stream.once('error', failed);
  stream.once('finish', finished);
  stream.end();
  await promise;
}
function safeExportName(name: string, ext: string): string {
  const cleaned = name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/[^a-zA-Z0-9-_ ]+/g, '-').replace(/\s+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
  return `${cleaned || 'clerx-export'}.${ext}`;
}

export async function registerJobs(app: Express, store: Store, options: {
  maxUploadBytes?: number; maxUploadMb?: number; maxQueuedJobs?: number; maxQueue?: number;
  retentionHours?: number; retentionDays?: number; maxWorkBytes?: number; maxWorkMb?: number;
  maxTotalUploadBytes?: number; maxTotalUploadMb?: number;
} = {}): Promise<{ close(): Promise<void> }> {
  const maxUploadBytes = Math.floor(options.maxUploadBytes ?? (options.maxUploadMb ? options.maxUploadMb * MIB : 100) * (options.maxUploadBytes ? 1 : MIB));
  const maxQueuedJobs = Math.max(1, Math.floor(options.maxQueuedJobs ?? options.maxQueue ?? 8));
  const retentionMs = (options.retentionHours ?? (options.retentionDays ? options.retentionDays * 24 : 24)) * 3600_000;
  const envWork = Number(process.env.MAX_WORK_BYTES);
  const envTotal = Number(process.env.MAX_TOTAL_UPLOAD_BYTES);
  const maxWorkBytes = Math.floor(
    options.maxTotalUploadBytes ?? options.maxWorkBytes
    ?? (options.maxTotalUploadMb ? options.maxTotalUploadMb * MIB : options.maxWorkMb ? options.maxWorkMb * MIB : undefined)
    ?? (Number.isFinite(envWork) && envWork > 0 ? envWork : undefined)
    ?? (Number.isFinite(envTotal) && envTotal > 0 ? envTotal : undefined)
    ?? 1024 * MIB,
  );
  if (!(maxUploadBytes > 0) || !(maxWorkBytes > 0) || !(retentionMs > 0)) throw new Error('Konfigurasi pekerjaan tidak valid');
  const root = join(store.directory, 'job-work');
  const uploadsDir = join(root, 'uploads');
  const importsDir = join(root, 'imports');
  const exportsDir = join(root, 'exports');
  await Promise.all([mkdir(uploadsDir, { recursive: true }), mkdir(importsDir, { recursive: true }), mkdir(exportsDir, { recursive: true })]);
  await store.write(async db => {
    await db.run(`CREATE TABLE IF NOT EXISTS _jobs (
      id VARCHAR PRIMARY KEY, owner_id VARCHAR NOT NULL, owner_role VARCHAR NOT NULL, dataset VARCHAR, kind VARCHAR NOT NULL,
      status VARCHAR NOT NULL, progress DOUBLE NOT NULL DEFAULT 0, message VARCHAR, error VARCHAR,
      rows_read BIGINT NOT NULL DEFAULT 0, rows_accepted BIGINT NOT NULL DEFAULT 0, rows_rejected BIGINT NOT NULL DEFAULT 0,
      result_json VARCHAR, spec_json VARCHAR NOT NULL, stage_path VARCHAR, rejects_path VARCHAR, base_version BIGINT,
      confirm_result_json VARCHAR, created_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
      updated_at TIMESTAMP NOT NULL DEFAULT current_timestamp, finished_at TIMESTAMP)`);
    await db.run(`CREATE INDEX IF NOT EXISTS _jobs_status_created_idx ON _jobs(status, created_at)`);
  });

  let reservedBytes = 0;
  let closed = false;
  const uploadReservations = new Map<string, number>();
  const jobReservations = new Map<string, number>();
  const queue: string[] = [];
  const queued = new Set<string>();
  const controllers = new Map<string, AbortController>();
  const uploadLocks = new Map<string, Promise<unknown>>();
  let pumping = false;

  function adjust(map: Map<string, number>, key: string, next: number): void {
    const value = Math.max(0, Math.floor(next));
    reservedBytes += value - (map.get(key) ?? 0);
    if (value) map.set(key, value); else map.delete(key);
  }
  function reserve(map: Map<string, number>, key: string, bytes: number): void {
    if (reservedBytes + bytes > maxWorkBytes) throw new HttpError(503, 'Ruang kerja server penuh; coba lagi nanti');
    adjust(map, key, (map.get(key) ?? 0) + bytes);
  }
  async function settleJob(jobId: string, row?: JobRow): Promise<void> {
    const record = row ?? await loadJob(jobId).catch(() => null);
    if (!record) { adjust(jobReservations, jobId, 0); return; }
    const stage = record.kind === 'export' ? await fileSize(record.stage_path) : await fileSize(record.stage_path) + await fileSize(record.rejects_path);
    adjust(jobReservations, jobId, stage);
  }
  async function loadJob(id: string): Promise<JobRow | null> {
    const rows = await store.read(db => db.all(`SELECT * FROM _jobs WHERE id=?`, [id]));
    // _jobs is written only through createJob with this shape.
    const row: JobRow | undefined = rows[0] as JobRow | undefined;
    return row ?? null;
  }
  async function requireJob(id: string): Promise<JobRow> {
    const row = await loadJob(id);
    if (!row) throw new HttpError(404, 'Pekerjaan tidak ditemukan');
    return row;
  }
  function assertAccess(req: InternalRequest, row: JobRow): void {
    if (req.user.role !== 'admin' && String(row.owner_id) !== req.user.id) throw new HttpError(403, 'Pekerjaan milik pengguna lain');
  }
  async function patchJob(id: string, patch: Partial<Record<string, unknown>>, onlyActive = false): Promise<void> {
    const names = Object.keys(patch);
    if (!names.length) return;
    const sets = names.map(name => `${name}=?`).join(',');
    const values = names.map(name => patch[name] ?? null);
    await store.write(db => db.run(
      `UPDATE _jobs SET ${sets}, updated_at=current_timestamp WHERE id=?${onlyActive ? ` AND status IN ('queued','running')` : ''}`,
      [...values, id],
    ));
  }
  const uploadDir = (id: string) => join(uploadsDir, id);
  const uploadData = (meta: UploadMeta) => join(uploadDir(meta.id), `data${extname(meta.filename).toLowerCase()}`);
  async function readUpload(id: string): Promise<{ meta: UploadMeta; path: string; offset: number } | null> {
    if (!UPLOAD_ID.test(id)) return null;
    try {
      const meta = parseJson<UploadMeta | null>(await readFile(join(uploadDir(id), 'meta.json'), 'utf8'), null);
      if (!meta?.id || !meta.filename) return null;
      const path = uploadData(meta);
      return { meta, path, offset: await fileSize(path) };
    } catch { return null; }
  }
  async function writeMeta(meta: UploadMeta): Promise<void> {
    const dir = uploadDir(meta.id);
    const temporary = join(dir, 'meta.json.tmp');
    await writeFile(temporary, JSON.stringify(meta), 'utf8');
    await rename(temporary, join(dir, 'meta.json'));
  }
  async function deleteUpload(id: string, release = true): Promise<void> {
    await remove(uploadDir(id));
    if (release) adjust(uploadReservations, id, 0);
  }
  function withUploadLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = uploadLocks.get(id) ?? Promise.resolve();
    const task = previous.then(work, work);
    uploadLocks.set(id, task.catch(() => undefined));
    return task;
  }
  function assertUploadAccess(req: InternalRequest, meta: UploadMeta): void {
    if (req.user.role !== 'admin' && meta.ownerId !== req.user.id) throw new HttpError(403, 'Unggahan milik pengguna lain');
  }
  async function appendRequest(req: Request, path: string, start: number, limit: number): Promise<number> {
    const stream = createWriteStream(path, { flags: 'a' });
    let count = 0;
    try {
      for await (const chunk of req) {
        const size = Buffer.byteLength(chunk as Buffer);
        if (count + size > limit) {
          stream.destroy();
          await truncate(path, start).catch(() => undefined);
          throw new HttpError(413, 'Bagian unggahan terlalu besar');
        }
        count += size;
        await writeAll(stream, chunk as Buffer);
      }
      await finishStream(stream);
      return count;
    } catch (error) {
      stream.destroy();
      if (error instanceof HttpError) throw error;
      await truncate(path, start).catch(() => undefined);
      throw error;
    }
  }
  function tusHeaders(res: Response, offset?: number, length?: number): void {
    res.setHeader('Tus-Resumable', '1.0.0');
    if (offset !== undefined) res.setHeader('Upload-Offset', String(offset));
    if (length !== undefined) res.setHeader('Upload-Length', String(length));
  }

  async function cleanupExpired(): Promise<void> {
    if (closed) return;
    const cutoff = new Date(Date.now() - retentionMs).toISOString();
    const stale = await store.read(db => db.all(
      `SELECT * FROM _jobs WHERE status IN ('completed','failed','cancelled') AND created_at < ?`, [cutoff],
    )).catch(() => []);
    for (const row of stale) {
      await remove(row.stage_path); await remove(row.rejects_path);
      adjust(jobReservations, String(row.id), 0);
      await store.write(db => db.run(`DELETE FROM _jobs WHERE id=? AND status IN ('completed','failed','cancelled')`, [String(row.id)]));
    }
    const activeImports = await store.read(db => db.all(
      `SELECT spec_json FROM _jobs WHERE kind='import' AND status IN ('queued','running','completed') AND confirm_result_json IS NULL`,
    )).catch(() => []);
    const referenced = new Set(activeImports.map(row => parseJson<JobSpec>(row.spec_json, {}).uploadId).filter(Boolean));
    try {
      for (const id of await readdir(uploadsDir)) {
        if (!UPLOAD_ID.test(id) || referenced.has(id)) continue;
        const upload = await readUpload(id);
        if (!upload) { await remove(uploadDir(id)); adjust(uploadReservations, id, 0); continue; }
        if (Date.now() - new Date(upload.meta.createdAt).getTime() > retentionMs) await deleteUpload(id);
      }
    } catch { /* startup directory may be new */ }
  }

  async function validateStaged(record: Record<string, unknown>, columns: ColumnDefinition[], options: ImportConfirm['options']): Promise<string | null> {
    // Stage files already hold canonical ISO dates and dot-decimal numbers.
    const canonical = { ...options, dateFormat: 'auto' as const, decimalSeparator: '.' as const };
    for (const column of activeColumns(columns)) {
      try { convertValue(record[column.name], column, canonical); }
      catch (error) { return `${column.name}: ${error instanceof Error ? error.message : 'Nilai tidak valid'}`; }
    }
    return null;
  }
  function keyText(record: Record<string, unknown>, keys: string[]): string { return JSON.stringify(keys.map(key => record[key] ?? null)); }
  async function existsKey(db: DB, id: string, record: Record<string, unknown>, keys: string[]): Promise<boolean> {
    const predicate = keys.map(key => `${quote(key)}=?`).join(' AND ');
    const rows = await db.all(`SELECT 1 AS found FROM ${quote(id)} WHERE NOT _deleted AND ${predicate} LIMIT 1`, keys.map(key => record[key] ?? null));
    return rows.length > 0;
  }
  async function* readNdjson(path: string | null | undefined): AsyncGenerator<Record<string, unknown>> {
    if (!path || !(await exists(path))) return;
    const input = createReadStream(path, 'utf8');
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        try { yield JSON.parse(line) as Record<string, unknown>; }
        catch { throw new HttpError(500, 'Data tahap impor rusak'); }
      }
    } finally { input.destroy(); }
  }
  async function rejectExamples(path: string | null | undefined, limit = 20): Promise<Record<string, unknown>[]> {
    const examples: Record<string, unknown>[] = [];
    for await (const record of readNdjson(path)) {
      examples.push((record.row as Record<string, unknown>) ?? record);
      if (examples.length >= limit) break;
    }
    return examples;
  }

  async function computeDryRun(row: JobRow) {
    const spec = parseJson<JobSpec>(row.spec_json, {});
    const columns = spec.columns ?? [];
    const options = importConfirmSchema.parse({ ...spec, uploadId: spec.uploadId, dataset: String(row.dataset), columns }).options;
    const keys = spec.keys ?? [];
    let target: DatasetSummary | null = null;
    try { target = await store.read(db => loadDataset(db, String(row.dataset))); } catch { target = null; }
    let rowsToInsert = 0; let rowsToUpdate = 0; let rowsToReject = num(row.rows_rejected);
    const examples = await rejectExamples(row.rejects_path);
    const seen = new Set<string>();
    let seenCapped = false;
    await store.read(async db => {
      for await (const record of readNdjson(row.stage_path)) {
        const error = await validateStaged(record, columns, options);
        if (error) { rowsToReject++; if (examples.length < 20) examples.push(record); continue; }
        if (spec.mode === 'upsert') {
          if (keys.some(key => record[key] === null || record[key] === undefined)) { rowsToReject++; if (examples.length < 20) examples.push(record); continue; }
          const key = keyText(record, keys);
          const exists = target ? await existsKey(db, String(row.dataset), record, keys) : false;
          if (seen.has(key) || exists) rowsToUpdate++; else rowsToInsert++;
          if (!seenCapped) {
            if (seen.size < 200_000) seen.add(key); else seenCapped = true;
          }
        } else rowsToInsert++;
      }
    });
    return { rowsToInsert, rowsToUpdate, rowsToSkip: 0, rowsToReject, examples };
  }

  async function runImport(row: JobRow, signal: AbortSignal): Promise<ImportOutcome> {
    const jobId = String(row.id);
    const spec = parseJson<JobSpec>(row.spec_json, {});
    if (!spec.uploadId || !spec.columns || !spec.options || !spec.mode) throw new HttpError(400, 'Konfigurasi impor tidak valid');
    const upload = await readUpload(spec.uploadId);
    if (!upload || upload.offset !== upload.meta.size) throw new HttpError(400, 'Unggahan impor belum selesai');
    const filename = upload.meta.filename;
    const options = extname(filename).toLowerCase() === '.tsv' ? { ...spec.options, delimiter: '\t' as const } : spec.options;
    const stagePath = String(row.stage_path);
    const rejectsPath = String(row.rejects_path);
    await Promise.all([mkdir(join(importsDir, jobId), { recursive: true })]);
    const stage = createWriteStream(stagePath, { flags: 'w' });
    const rejects = createWriteStream(rejectsPath, { flags: 'w' });
    let rowsRead = 0; let rowsAccepted = 0; let rowsRejected = 0; let written = 0; let lastPatch = 0;
    let headers: string[] | null = null; let mapping: number[] = [];
    let sourceIndex = 0;
    const counter = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastPatch < 250) return;
      lastPatch = now;
      await patchJob(jobId, { progress: Math.min(0.99, rowsRead / Math.max(1, rowsRead + 1000)) > 0 ? Math.min(0.5, rowsRead / 100000) : 0, rows_read: rowsRead, rows_accepted: rowsAccepted, rows_rejected: rowsRejected, message: 'Tahap impor dibaca' }, true);
    };
    try {
      for await (const sourceRow of sourceRows(upload.path, filename, options, signal)) {
        cancelled(signal);
        sourceIndex++;
        if (sourceIndex < options.headerRow) continue;
        if (!headers) {
          const rowValues = sourceRow as unknown[];
          headers = rowValues.map((value, index) => options.hasHeader ? String(value ?? '').trim() || `Kolom ${index + 1}` : `Kolom ${index + 1}`);
          const seenHeaders = new Set<string>();
          headers = headers.map((name, index) => {
            const base = name.startsWith('_') ? `Kolom ${index + 1} ${name}` : name;
            let result = base;
            for (let suffix = 2; seenHeaders.has(result.toLocaleLowerCase('en-US')); suffix++) result = `${base.slice(0, 248)} (${suffix})`;
            seenHeaders.add(result.toLocaleLowerCase('en-US'));
            return result;
          });
          mapping = mapColumns(headers, spec.columns);
          if (options.hasHeader) continue;
        }
        rowsRead++;
        const values = sourceRow as unknown[];
        const original = Object.fromEntries(headers.map((name, index) => [name, values[index] ?? null]));
        try {
          const record: Record<string, unknown> = {};
          for (let i = 0; i < spec.columns.length; i++) {
            const column = spec.columns[i];
            if (column.role === 'ignore') continue;
            record[column.name] = convertValue(values[mapping[i]] ?? null, column, options);
          }
          if (spec.mode === 'upsert' && (spec.keys ?? []).some(key => record[key] === null || record[key] === undefined)) throw new Error('Kunci upsert wajib diisi');
          const line = `${JSON.stringify(record)}\n`;
          written += Buffer.byteLength(line);
          const baseline = jobReservations.get(jobId) ?? 0;
          if (written > baseline && reservedBytes + (written - baseline) > maxWorkBytes) throw new HttpError(413, 'Ruang kerja server penuh');
          if (written > baseline) adjust(jobReservations, jobId, written);
          await writeAll(stage, line);
          rowsAccepted++;
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof HttpError) throw error;
          rowsRejected++;
          const line = `${JSON.stringify({ row: original, error: error instanceof Error ? error.message : 'Nilai tidak valid', sourceRow: rowsRead })}\n`;
          written += Buffer.byteLength(line);
          const baseline = jobReservations.get(jobId) ?? 0;
          if (written > baseline && reservedBytes + (written - baseline) > maxWorkBytes) throw new HttpError(413, 'Ruang kerja server penuh');
          if (written > baseline) adjust(jobReservations, jobId, written);
          await writeAll(rejects, line);
        }
        if (rowsRead % 1000 === 0) await counter();
      }
      if (!headers) throw new HttpError(400, 'Berkas tidak memiliki baris judul');
      await Promise.all([finishStream(stage), finishStream(rejects)]);
      await patchJob(jobId, { progress: 0.9, rows_read: rowsRead, rows_accepted: rowsAccepted, rows_rejected: rowsRejected }, true);
      await deleteUpload(spec.uploadId);
      await settleJob(jobId, { ...row, stage_path: stagePath, rejects_path: rejectsPath, kind: 'import' });
      return { result: { datasetId: String(row.dataset), staged: true }, rowsRead, rowsAccepted, rowsRejected };
    } catch (error) {
      stage.destroy(); rejects.destroy();
      await remove(stagePath);
      if (!(await fileSize(rejectsPath))) await remove(rejectsPath);
      await settleJob(jobId, { ...row, stage_path: null, rejects_path: rejectsPath, kind: 'import' });
      throw error;
    }
  }

  async function runExport(row: JobRow, signal: AbortSignal): Promise<ExportOutcome> {
    const jobId = String(row.id);
    const spec = parseJson<JobSpec>(row.spec_json, {});
    const request = spec.export;
    if (!request) throw new HttpError(400, 'Konfigurasi ekspor tidak valid');
    const datasetId = String(row.dataset);
    const owner: User = { id: String(row.owner_id), username: '', role: request.ownerRole };
    const context = await store.read(async db => ({ summary: await loadDataset(db, datasetId), masks: await viewerMasks(db, owner) }));
    const summary = context.summary;
    const masks = [...new Set([...request.masks, ...context.masks])];
    const query: ExportQuerySpec = request.query ?? { dataset: datasetId, grain: 'month', range: { from: '1970-01-01', to: '9999-12-31' }, measures: [{ fn: 'count', as: 'rows' }], groupBy: summary.dateColumn ? [summary.dateColumn] : [], filters: [], limit: 5000 };
    const path = String(row.stage_path);
    let rowsRead = 0;
    let streamedBytes = 0;
    const checkBudget = async () => {
      const baseline = jobReservations.get(jobId) ?? 0;
      if (streamedBytes > baseline && reservedBytes + (streamedBytes - baseline) > maxWorkBytes) throw new HttpError(413, 'Ruang kerja server penuh');
      if (streamedBytes > baseline) adjust(jobReservations, jobId, streamedBytes);
    };
    try {
      if (request.scope === 'filtered') {
        const columns = summary.columns.filter(column => !masks.includes(column.name));
        const headers = columns.map(column => column.name);
        const compiled = await store.read(async db => {
          const predicate = await compileFilters(db, summary.columns, query.filters ?? [], masks);
          let sql = predicate.sql; let params = [...predicate.params];
          if (query.range) {
            if (!summary.dateColumn) throw new HttpError(400, 'Rentang tanggal memerlukan kolom tanggal');
            sql = `(${sql}) AND ${quote(summary.dateColumn)}>=? AND ${quote(summary.dateColumn)}<=?`;
            params.push(query.range.from, query.range.to);
          }
          const countRows = await db.all(`SELECT count(*) AS c FROM ${quote(datasetId)} WHERE NOT _deleted AND (${sql})`, params);
          return { predicate: sql, params, total: num(countRows[0]?.c) };
        });
        const workbook = request.format === 'xlsx' ? new ExcelJS.stream.xlsx.WorkbookWriter({ filename: path, useStyles: false, useSharedStrings: false }) : null;
        const sheet = workbook?.addWorksheet('Export');
        if (sheet) sheet.columns = headers.map(name => ({ header: name, key: name }));
        const stream = workbook ? null : createWriteStream(path, { flags: 'w' });
        if (stream && request.bom) { await writeAll(stream, '\ufeff'); streamedBytes += 3; }
        if (stream) { const header = `${csvLine(headers, request.delimiter)}`; await writeAll(stream, header); streamedBytes += Buffer.byteLength(header); }
        let cursor = 0;
        while (true) {
          cancelled(signal);
          const batch = await store.read(db => db.all(
            `SELECT _rid AS __jobs_rid${columns.length ? `,${columns.map(column => quote(column.name)).join(',')}` : ',1 AS empty'} FROM ${quote(datasetId)} WHERE NOT _deleted AND (${compiled.predicate}) AND _rid>? ORDER BY _rid LIMIT 1000`,
            [...compiled.params, cursor],
          ));
          if (!batch.length) break;
          for (const record of batch) {
            cancelled(signal);
            cursor = Math.max(cursor, num(record.__jobs_rid));
            rowsRead++;
            if (workbook && sheet) sheet.addRow(Object.fromEntries(headers.map(name => [name, record[name] ?? null])));
            else if (stream) {
              const line = csvLine(headers.map(name => record[name]), request.delimiter);
              streamedBytes += Buffer.byteLength(line);
              await writeAll(stream, line);
            }
          }
          if (rowsRead % 5000 === 0) { await checkBudget(); await patchJob(jobId, { rows_read: rowsRead, progress: compiled.total ? Math.min(0.95, rowsRead / compiled.total) : 0.5 }, true); }
          if (batch.length < 1000) break;
        }
        if (workbook) { sheet?.commit(); await workbook.commit(); } else if (stream) await finishStream(stream);
        await settleJob(jobId, { ...row, stage_path: path, kind: 'export' });
        return { result: { exportId: jobId, columns: headers }, rowsRead };
      }
      const range = query.range;
      if (!range) throw new HttpError(400, 'Rentang tanggal wajib untuk ekspor ringkasan');
      const records = await store.read(db => aggregate(db, summary, { ...query, range }, masks));
      const headers = [...new Set(records.flatMap(record => Object.keys(record)))];
      if (!records.length) headers.push(...request.exportColumns);
      const workbook = request.format === 'xlsx' ? new ExcelJS.stream.xlsx.WorkbookWriter({ filename: path, useStyles: false, useSharedStrings: false }) : null;
      const sheet = workbook?.addWorksheet('Export');
      if (sheet) sheet.columns = headers.map(name => ({ header: name, key: name }));
      const stream = workbook ? null : createWriteStream(path, { flags: 'w' });
      if (stream && request.bom) { await writeAll(stream, '\ufeff'); streamedBytes += 3; }
      if (stream) { const header = csvLine(headers, request.delimiter); await writeAll(stream, header); streamedBytes += Buffer.byteLength(header); }
      for (const record of records) {
        cancelled(signal);
        rowsRead++;
        if (workbook && sheet) sheet.addRow(Object.fromEntries(headers.map(name => [name, record[name] ?? null])));
        else if (stream) { const line = csvLine(headers.map(name => record[name]), request.delimiter); streamedBytes += Buffer.byteLength(line); await writeAll(stream, line); }
        if (rowsRead % 1000 === 0) await checkBudget();
      }
      if (workbook) { sheet?.commit(); await workbook.commit(); } else if (stream) await finishStream(stream);
      await settleJob(jobId, { ...row, stage_path: path, kind: 'export' });
      return { result: { exportId: jobId, columns: headers }, rowsRead };
    } catch (error) {
      await remove(path);
      adjust(jobReservations, jobId, 0);
      throw error;
    }
  }

  async function runCompact(row: JobRow): Promise<ExportOutcome> {
    const datasetId = String(row.dataset);
    const summary = await store.read(db => loadDataset(db, datasetId));
    await store.write(async db => {
      await snapshot(db, datasetId, String(row.owner_id), 'Sebelum compact');
      try { await db.run('CHECKPOINT'); } catch { /* snapshot already protects the dataset */ }
    });
    adjust(jobReservations, String(row.id), 0);
    return { result: { datasetId }, rowsRead: summary.rowCount };
  }

  async function runJob(id: string): Promise<void> {
    if (closed) return;
    const row = await loadJob(id).catch(() => null);
    if (!row || String(row.status) !== 'queued') return;
    const controller = new AbortController();
    controllers.set(id, controller);
    await patchJob(id, { status: 'running', progress: 0, message: 'Pekerjaan berjalan', error: null }, true);
    try {
      const outcome = row.kind === 'import' ? await runImport(row, controller.signal)
        : row.kind === 'export' ? await runExport(row, controller.signal)
        : await runCompact(row);
      if (controller.signal.aborted) throw new HttpError(409, 'Pekerjaan dibatalkan');
      await patchJob(id, {
        status: 'completed', progress: 1, message: 'Pekerjaan selesai', error: null, finished_at: new Date().toISOString(),
        rows_read: outcome.rowsRead, rows_accepted: 'rowsAccepted' in outcome ? outcome.rowsAccepted : outcome.rowsRead, rows_rejected: 'rowsRejected' in outcome ? outcome.rowsRejected : 0,
        result_json: JSON.stringify(outcome.result),
      });
    } catch (error) {
      const cancelledJob = controller.signal.aborted;
      await patchJob(id, {
        status: cancelledJob ? 'cancelled' : 'failed', progress: cancelledJob ? 0 : 1,
        message: cancelledJob ? 'Pekerjaan dibatalkan' : 'Pekerjaan gagal', error: truncateText(error instanceof Error ? error.message : 'Pekerjaan gagal', 4000),
        finished_at: new Date().toISOString(),
      }).catch(() => undefined);
      if (cancelledJob) await settleJob(id).catch(() => undefined);
    } finally {
      controllers.delete(id);
      if (row.dataset) store.events.emit(String(row.dataset));
    }
  }
  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (!closed && queue.length) {
        const id = queue.shift()!;
        queued.delete(id);
        await runJob(id);
      }
    } finally { pumping = false; }
  }
  function enqueue(id: string): void {
    if (queued.has(id)) return;
    queued.add(id); queue.push(id);
    void pump();
  }

  // Disk accounting and restart recovery.
  await cleanupExpired().catch(() => undefined);
  const interrupted = await store.read(db => db.all(`SELECT id FROM _jobs WHERE status='running'`)).catch(() => []);
  for (const row of interrupted) {
    const full = await loadJob(String(row.id));
    await patchJob(String(row.id), { status: 'failed', progress: 1, message: 'Layanan dimulai ulang', error: 'Pekerjaan terputus karena layanan dimulai ulang', finished_at: new Date().toISOString() });
    if (full?.stage_path && !(full.kind === 'import' && full.status === 'completed')) await remove(full.stage_path);
  }
  try {
    for (const id of await readdir(uploadsDir)) {
      if (!UPLOAD_ID.test(id)) continue;
      const upload = await readUpload(id);
      if (upload) adjust(uploadReservations, id, upload.meta.size);
    }
  } catch { /* empty */ }
  const existingJobs = await store.read(db => db.all(`SELECT * FROM _jobs WHERE status IN ('queued','completed','failed','cancelled')`)).catch(() => []);
  for (const row of existingJobs) {
    // _jobs rows are owned by this module and match JobRow.
    const job: JobRow = row as JobRow;
    await settleJob(String(job.id), job);
  }
  const queuedRows = await store.read(db => db.all(`SELECT id FROM _jobs WHERE status='queued' ORDER BY created_at ASC, id ASC`)).catch(() => []);
  for (const row of queuedRows) enqueue(String(row.id));
  const cleanupTimer = setInterval(() => { void cleanupExpired().catch(() => undefined); }, 15 * 60_000);
  cleanupTimer.unref();

  const createJob = async (input: {
    id?: string; owner: User; dataset?: string; kind: string; spec: JobSpec; stagePath?: string | null; rejectsPath?: string | null; baseVersion?: number | null;
  }): Promise<JobRow> => {
    const id = input.id ?? `job_${randomBytes(9).toString('hex')}`;
    const record: JobRow = {
      id, owner_id: input.owner.id, owner_role: input.owner.role, dataset: input.dataset ?? null, kind: input.kind, status: 'queued', progress: 0,
      rows_read: 0, rows_accepted: 0, rows_rejected: 0, created_at: new Date().toISOString(),
      spec_json: JSON.stringify(input.spec), stage_path: input.stagePath ?? null, rejects_path: input.rejectsPath ?? null, base_version: input.baseVersion ?? null,
    };
    await store.write(db => db.run(
      `INSERT INTO _jobs(id,owner_id,owner_role,dataset,kind,status,progress,spec_json,stage_path,rejects_path,base_version) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [record.id, record.owner_id, record.owner_role, record.dataset, record.kind, record.status, record.progress, record.spec_json, record.stage_path, record.rejects_path, record.base_version],
    ));
    return record;
  };

  const tusOptions = (_req: Request, res: Response) => {
    tusHeaders(res);
    res.setHeader('Tus-Version', '1.0.0');
    res.setHeader('Tus-Extension', 'creation,termination');
    res.setHeader('Tus-Max-Size', String(maxUploadBytes));
    res.status(204).end();
  };
  app.options('/api/uploads', tusOptions);
  app.options('/api/uploads/:uploadId', tusOptions);
  app.post('/api/uploads', internalAccess, async (req: InternalRequest, res: Response) => {
    const lengthHeader = req.get('upload-length');
    const length = Number(lengthHeader);
    if (!lengthHeader || !Number.isSafeInteger(length) || length <= 0) throw new HttpError(400, 'Upload-Length tidak valid');
    if (length > maxUploadBytes) throw new HttpError(413, 'Ukuran berkas melebihi batas');
    const metadataValue = req.get('upload-metadata');
    const metadata: Record<string, string> = {};
    if (metadataValue) {
      for (const matching of metadataValue.matchAll(/([A-Za-z0-9_-]+)\s+([A-Za-z0-9+/=_-]+)/g)) {
        metadata[matching[1]] = Buffer.from(matching[2], 'base64').toString('utf8');
      }
      if (!Object.keys(metadata).length) throw new HttpError(400, 'Metadata unggahan tidak valid');
    }
    const parsed = uploadMetadataSchema.safeParse({ filename: metadata.filename ?? '', size: metadata.size ? Number(metadata.size) : length, contentType: metadata.contentType });
    if (!parsed.success || parsed.data.size !== length) throw new HttpError(400, 'Metadata unggahan tidak valid');
    const ext = extname(parsed.data.filename).toLowerCase();
    if (!['.csv', '.tsv', '.xlsx'].includes(ext)) throw new HttpError(400, 'Format berkas tidak didukung');
    const id = randomBytes(16).toString('hex');
    reserve(uploadReservations, id, length);
    const meta: UploadMeta = { id, ownerId: req.user.id, filename: parsed.data.filename, size: length, createdAt: new Date().toISOString(), contentType: parsed.data.contentType };
    try {
      await mkdir(uploadDir(id), { recursive: true });
      await writeFile(uploadData(meta), '');
      await writeMeta(meta);
      const contentLength = Number(req.get('content-length') ?? 0);
      let offset = 0;
      if (contentLength > 0 || req.headers['transfer-encoding']) {
        if (contentLength > CHUNK_MAX || contentLength > length) throw new HttpError(413, 'Bagian unggahan terlalu besar');
        offset = await withUploadLock(id, () => appendRequest(req, uploadData(meta), 0, Math.min(CHUNK_MAX, length)));
      }
      tusHeaders(res, offset, length);
      res.setHeader('Location', `/api/uploads/${id}`);
      res.status(201).end();
    } catch (error) {
      adjust(uploadReservations, id, 0);
      await deleteUpload(id, false);
      throw error;
    }
  });
  app.head('/api/uploads/:uploadId', internalAccess, async (req: InternalRequest, res: Response) => {
    const id = param(req, 'uploadId');
    if (!UPLOAD_ID.test(id)) throw new HttpError(404, 'Unggahan tidak ditemukan');
    const upload = await readUpload(id);
    if (!upload) throw new HttpError(404, 'Unggahan tidak ditemukan');
    assertUploadAccess(req, upload.meta);
    tusHeaders(res, upload.offset, upload.meta.size);
    res.status(200).end();
  });
  app.patch('/api/uploads/:uploadId', internalAccess, async (req: InternalRequest, res: Response) => {
    const id = param(req, 'uploadId');
    if (!UPLOAD_ID.test(id)) throw new HttpError(404, 'Unggahan tidak ditemukan');
    const advanced = await withUploadLock(id, async () => {
      const upload = await readUpload(id);
      if (!upload) throw new HttpError(404, 'Unggahan tidak ditemukan');
      assertUploadAccess(req, upload.meta);
      const expected = Number(req.get('upload-offset'));
      if (!Number.isSafeInteger(expected) || expected !== upload.offset) {
        throw new HttpError(409, 'Offset unggahan tidak sesuai');
      }
      const declaredLength = Number(req.get('content-length') ?? 0);
      const remaining = upload.meta.size - upload.offset;
      if (declaredLength > CHUNK_MAX || declaredLength > remaining) throw new HttpError(413, 'Bagian unggahan terlalu besar');
      const written = await appendRequest(req, upload.path, upload.offset, Math.min(CHUNK_MAX, remaining));
      return upload.offset + written;
    });
    tusHeaders(res, advanced);
    res.status(204).end();
  });
  app.delete('/api/uploads/:uploadId', internalAccess, async (req: InternalRequest, res: Response) => {
    const id = param(req, 'uploadId');
    if (!UPLOAD_ID.test(id)) throw new HttpError(404, 'Unggahan tidak ditemukan');
    await withUploadLock(id, async () => {
      const upload = await readUpload(id);
      if (!upload) throw new HttpError(404, 'Unggahan tidak ditemukan');
      assertUploadAccess(req, upload.meta);
      await deleteUpload(id);
    });
    tusHeaders(res);
    res.status(204).end();
  });

  app.post('/api/imports/preview', internalAccess, jsonBody, async (req: InternalRequest, res: Response) => {
    const uploadId = String(req.body?.uploadId ?? '');
    if (!UPLOAD_ID.test(uploadId)) throw new HttpError(400, 'ID unggahan tidak valid');
    const parsedOptions = importPreviewOptionsSchema.parse(req.body?.options ?? {});
    const upload = await readUpload(uploadId);
    const options = upload && extname(upload.meta.filename).toLowerCase() === '.tsv' ? { ...parsedOptions, delimiter: '\t' as const } : parsedOptions;
    if (!upload) throw new HttpError(404, 'Unggahan tidak ditemukan');
    assertUploadAccess(req, upload.meta);
    if (upload.offset !== upload.meta.size) throw new HttpError(400, 'Unggahan belum selesai');
    res.json(await previewFile(upload.path, upload.meta.filename, options));
  });

  const createImport = async (req: InternalRequest, res: Response, routeDataset?: string) => {
    const parsed = importConfirmSchema.parse(req.body ?? {});
    validateImportSchema(parsed);
    if (routeDataset && parsed.dataset && parsed.dataset !== routeDataset) throw new HttpError(400, 'Dataset pada URL dan isi permintaan berbeda');
    const datasetId = routeDataset ?? parsed.dataset;
    const upload = await readUpload(parsed.uploadId);
    if (!upload) throw new HttpError(404, 'Unggahan tidak ditemukan');
    assertUploadAccess(req, upload.meta);
    if (upload.offset !== upload.meta.size) throw new HttpError(400, 'Unggahan belum selesai');
    if (queue.length >= maxQueuedJobs) throw new HttpError(503, 'Antrean pekerjaan penuh');
    let baseVersion: number | null = null;
    let finalDatasetId = datasetId;
    if (datasetId) {
      const existing = await store.read(db => loadDataset(db, datasetId));
      if (parsed.mode !== 'replace' && activeColumns(parsed.columns).some(column => column.name.startsWith('_'))) throw new HttpError(400, 'Nama kolom tidak valid');
      baseVersion = existing.version;
    } else {
      do { finalDatasetId = `ds_${randomBytes(16).toString('hex')}`; }
      while (await store.read(db => loadDataset(db, finalDatasetId!).then(() => true).catch(() => false)));
    }
    const jobIdPreview = `job_${randomBytes(9).toString('hex')}`;
    const projected = Math.min(maxWorkBytes, Math.max(MIB, Math.ceil(upload.meta.size * 1.5) + MIB));
    const dir = join(importsDir, jobIdPreview);
    const stagePath = join(dir, 'stage.ndjson');
    const rejectsPath = join(dir, 'rejects.ndjson');
    reserve(jobReservations, jobIdPreview, projected);
    try {
      await mkdir(dir, { recursive: true });
      const spec: JobSpec = {
        uploadId: parsed.uploadId, dataset: finalDatasetId, datasetName: parsed.datasetName, mode: parsed.mode, options: parsed.options,
        columns: parsed.columns, dateColumn: parsed.dateColumn ?? null, keys: parsed.keys,
      };
      const record = await createJob({
        id: jobIdPreview, owner: req.user, dataset: finalDatasetId, kind: 'import', spec, stagePath, rejectsPath, baseVersion,
      });
      adjust(jobReservations, record.id, projected);
      enqueue(record.id);
      res.json(jobStatus({ ...record, created_at: new Date().toISOString(), rows_read: 0, rows_accepted: 0, rows_rejected: 0, progress: 0 }));
    } catch (error) {
      adjust(jobReservations, jobIdPreview, 0);
      await remove(dir);
      throw error;
    }
  };
  app.post('/api/imports', internalAccess, jsonBody, async (req: InternalRequest, res: Response) => createImport(req, res));
  app.post('/api/datasets/:id/imports', internalAccess, jsonBody, async (req: InternalRequest, res: Response) => {
    const dataset = param(req, 'id');
    if (!DATASET_ID.test(dataset)) throw new HttpError(400, 'ID dataset tidak valid');
    await createImport(req, res, dataset);
  });

  app.get('/api/jobs', internalAccess, async (req: InternalRequest, res: Response) => {
    const requested = Math.min(200, Math.max(1, Math.floor(num(req.query.limit)) || 100));
    const rows = req.user.role === 'admin'
      ? await store.read(db => db.all(`SELECT * FROM _jobs ORDER BY created_at DESC LIMIT ?`, [requested]))
      : await store.read(db => db.all(`SELECT * FROM _jobs WHERE owner_id=? ORDER BY created_at DESC LIMIT ?`, [req.user.id, requested]));
    res.json(rows.map(jobStatus));
  });
  app.get('/api/jobs/:id', internalAccess, async (req: InternalRequest, res: Response) => {
    const job = param(req, 'id');
    if (!JOB_ID.test(job)) throw new HttpError(400, 'ID pekerjaan tidak valid');
    const row = await requireJob(job);
    assertAccess(req, row);
    res.json(jobStatus(row));
  });
  app.delete('/api/jobs/:id', internalAccess, async (req: InternalRequest, res: Response) => {
    const job = param(req, 'id');
    if (!JOB_ID.test(job)) throw new HttpError(400, 'ID pekerjaan tidak valid');
    const row = await requireJob(job);
    assertAccess(req, row);
    if (!['completed', 'failed', 'cancelled'].includes(String(row.status))) {
      const queueIndex = queue.indexOf(row.id);
      if (queueIndex >= 0) { queue.splice(queueIndex, 1); queued.delete(row.id); }
      controllers.get(row.id)?.abort();
      if (queueIndex >= 0) {
        await patchJob(row.id, { status: 'cancelled', progress: 0, message: 'Pekerjaan dibatalkan', finished_at: new Date().toISOString() });
        if (row.kind === 'import') { await remove(row.stage_path); await settleJob(row.id, row); }
        else if (row.kind === 'export') { await remove(row.stage_path); adjust(jobReservations, row.id, 0); }
      }
    }
    res.json(jobStatus(await requireJob(row.id)));
  });

  const importJob = async (req: InternalRequest) => {
    const dataset = param(req, 'id');
    const job = param(req, 'job');
    if (!DATASET_ID.test(dataset) || !JOB_ID.test(job)) throw new HttpError(400, 'ID tidak valid');
    const row = await requireJob(job);
    assertAccess(req, row);
    if (String(row.dataset) !== dataset || row.kind !== 'import') throw new HttpError(404, 'Pekerjaan impor tidak ditemukan');
    return row;
  };
  app.post('/api/datasets/:id/imports/:job/dry-run', internalAccess, jsonBody, async (req: InternalRequest, res: Response) => {
    const row = await importJob(req);
    if (row.status !== 'completed') throw new HttpError(409, 'Impor belum selesai ditahap');
    res.json(await computeDryRun(row));
  });
  app.get('/api/datasets/:id/imports/:job/rejects', internalAccess, async (req: InternalRequest, res: Response) => {
    const row = await importJob(req);
    if (!row.rejects_path || !(await exists(row.rejects_path))) throw new HttpError(404, 'Berkas penolakan tidak ditemukan');
    res.setHeader('Content-Disposition', 'attachment; filename="rejects.ndjson"');
    res.setHeader('Content-Type', 'application/x-ndjson');
    createReadStream(String(row.rejects_path)).pipe(res);
  });
  app.post('/api/datasets/:id/imports/:job/confirm', internalAccess, jsonBody, async (req: InternalRequest, res: Response) => {
    const row = await importJob(req);
    if (row.status !== 'completed') throw new HttpError(409, 'Impor belum selesai ditahap');
    const existingResult = parseJson<ConfirmResult | null>(row.confirm_result_json, null);
    if (existingResult) { res.json(existingResult); return; }
    const spec = parseJson<JobSpec>(row.spec_json, {});
    const parsed = importConfirmSchema.parse({ ...spec, uploadId: spec.uploadId, dataset: String(row.dataset) });
    validateImportSchema(parsed);
    const targetId = String(row.dataset);
    const active = activeColumns(parsed.columns);
    const rejectsCount = num(row.rows_rejected);
    let confirmed: ConfirmResult | null = null;
    let alreadyConfirmed: ConfirmResult | null = null;
    try {
      await store.write(async db => {
        const jobRows = await db.all(`SELECT confirm_result_json FROM _jobs WHERE id=?`, [String(row.id)]);
        const prior = parseJson<ConfirmResult | null>(jobRows[0]?.confirm_result_json, null);
        if (prior) { alreadyConfirmed = prior; throw new Error('__already_confirmed__'); }
        const datasetRows = await db.all(`SELECT * FROM datasets WHERE id=?`, [targetId]);
        const existing = datasetRows[0];
        if (existing && row.base_version !== null && row.base_version !== undefined && num(existing.version) !== num(row.base_version)) {
          throw new HttpError(409, 'Dataset telah berubah sejak impor ditahap');
        }
        if (!existing && parsed.datasetName && parsed.mode && row.base_version !== null && row.base_version !== undefined) throw new HttpError(409, 'Dataset target telah berubah');
        let inserted = 0; let updated = 0; let extraRejected = 0;
        const columnsByName = new Map(active.map(column => [column.name, column]));
        let finalColumns: ColumnDefinition[];
        if (!existing) {
          finalColumns = active;
          const definitions = active.map(column => `${quote(column.name)} ${sqlType(column)}`).join(',');
          await db.run(`CREATE TABLE ${quote(targetId)} (_rid BIGINT PRIMARY KEY,_deleted BOOLEAN DEFAULT false,_version BIGINT DEFAULT 1,_updated_at TIMESTAMP DEFAULT current_timestamp${definitions ? `,${definitions}` : ''})`);
        } else {
          await snapshot(db, targetId, req.user.id, parsed.mode === 'replace' ? 'Sebelum impor ganti' : 'Sebelum impor');
          const existingColumns = (await db.all(`SELECT name,type,role,required FROM dataset_columns WHERE dataset_id=? ORDER BY ordinal ASC`, [targetId]))
            .map(item => ({ name: String(item.name), type: String(item.type), role: String(item.role), required: Boolean(item.required) }) as ColumnDefinition);
          if (parsed.mode === 'replace') {
            await db.run(`DROP TABLE ${quote(targetId)}`);
            const definitions = active.map(column => `${quote(column.name)} ${sqlType(column)}`).join(',');
            await db.run(`CREATE TABLE ${quote(targetId)} (_rid BIGINT PRIMARY KEY,_deleted BOOLEAN DEFAULT false,_version BIGINT DEFAULT 1,_updated_at TIMESTAMP DEFAULT current_timestamp${definitions ? `,${definitions}` : ''})`);
            finalColumns = active;
          } else {
            for (const column of active) {
              const found = existingColumns.find(item => item.name === column.name);
              if (!found) await db.run(`ALTER TABLE ${quote(targetId)} ADD COLUMN ${quote(column.name)} ${sqlType(column)}`);
              else if (found.type !== column.type) throw new HttpError(409, `Tipe kolom ${column.name} berubah`);
            }
            finalColumns = [...active, ...existingColumns.filter(column => !columnsByName.has(column.name))];
          }
        }
        const maxRows = await db.all(`SELECT COALESCE(MAX(_rid),0) AS max_rid FROM ${quote(targetId)}`);
        let nextRid = num(maxRows[0]?.max_rid) + 1;
        const insertOne = async (record: Record<string, unknown>) => {
          const names = active.map(column => quote(column.name)).join(',');
          const placeholders = active.map(() => '?').join(',');
          await db.run(
            `INSERT INTO ${quote(targetId)}(_rid,_deleted,_version,_updated_at${names ? `,${names}` : ''}) VALUES(?,?,1,current_timestamp${placeholders ? `,${placeholders}` : ''})`,
            [nextRid++, false, ...active.map(column => record[column.name] ?? null)],
          );
        };
        const flushBatch = async (batch: Record<string, unknown>[]) => {
          if (!batch.length || parsed.mode === 'upsert') return;
          const names = active.map(column => quote(column.name)).join(',');
          const rowPlaceholders = batch.map(() => `(?,?,1,current_timestamp${active.length ? `,${active.map(() => '?').join(',')}` : ''})`).join(',');
          const params: unknown[] = [];
          for (const record of batch) params.push(nextRid++, false, ...active.map(column => record[column.name] ?? null));
          await db.run(`INSERT INTO ${quote(targetId)}(_rid,_deleted,_version,_updated_at${names ? `,${names}` : ''}) VALUES ${rowPlaceholders}`, params);
          inserted += batch.length;
        };
        let batch: Record<string, unknown>[] = [];
        for await (const record of readNdjson(row.stage_path)) {
          const error = await validateStaged(record, parsed.columns, parsed.options);
          if (error) { extraRejected++; continue; }
          if (parsed.mode === 'upsert') {
            if ((parsed.keys ?? []).some(key => record[key] === null || record[key] === undefined)) { extraRejected++; continue; }
            const predicate = parsed.keys.map(key => `${quote(key)}=?`).join(' AND ');
            const found = await db.all(`SELECT _rid FROM ${quote(targetId)} WHERE NOT _deleted AND ${predicate} ORDER BY _rid LIMIT 1`, parsed.keys.map(key => record[key] ?? null));
            if (found.length) {
              const assignments = active.map(column => `${quote(column.name)}=?`).join(',');
              await db.run(`UPDATE ${quote(targetId)} SET ${assignments},_version=_version+1,_updated_at=current_timestamp WHERE _rid=? AND NOT _deleted`,
                [...active.map(column => record[column.name] ?? null), num(found[0]._rid)]);
              updated++;
            } else { await insertOne(record); inserted++; }
          } else {
            batch.push(record);
            if (batch.length >= 250) { await flushBatch(batch); batch = []; }
          }
        }
        if (batch.length) await flushBatch(batch);
        const countRows = await db.all(`SELECT count(*) AS c FROM ${quote(targetId)} WHERE NOT _deleted`);
        const rowCount = num(countRows[0]?.c);
        const version = existing ? num(existing.version) + 1 : 1;
        const dateColumn = parsed.dateColumn && finalColumns.some(column => column.name === parsed.dateColumn) ? parsed.dateColumn : (parsed.mode === 'replace' || !existing ? parsed.dateColumn ?? null : existing.date_column ?? null);
        if (!existing) {
          await db.run(`INSERT INTO datasets(id,name,date_column,created_at,row_count,version) VALUES(?,?,?,current_timestamp,?,?)`,
            [targetId, parsed.datasetName, dateColumn, rowCount, version]);
        } else {
          await db.run(`UPDATE datasets SET date_column=?,row_count=?,version=? WHERE id=?`, [dateColumn, rowCount, version, targetId]);
        }
        await db.run(`DELETE FROM dataset_columns WHERE dataset_id=?`, [targetId]);
        for (let i = 0; i < finalColumns.length; i++) {
          const column = finalColumns[i];
          await db.run(`INSERT INTO dataset_columns(dataset_id,name,ordinal,type,role,required) VALUES(?,?,?,?,?,?)`, [targetId, column.name, i, column.type, column.role, Boolean(column.required)]);
        }
        await db.run(`INSERT INTO settings(key,value) VALUES('report_dataset_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [targetId]);
        confirmed = { rowsAccepted: inserted + updated, rowsRejected: rejectsCount + extraRejected, rowsInserted: inserted, rowsUpdated: updated, datasetId: targetId, version };
        await db.run(`UPDATE _jobs SET confirm_result_json=?, result_json=?, updated_at=current_timestamp WHERE id=?`,
          [JSON.stringify(confirmed), JSON.stringify({ datasetId: targetId, confirmed: true, rowsAccepted: confirmed.rowsAccepted, rowsRejected: confirmed.rowsRejected }), String(row.id)]);
      });
    } catch (error) {
      if (alreadyConfirmed) { res.json(alreadyConfirmed); return; }
      throw error;
    }
    if (alreadyConfirmed) { res.json(alreadyConfirmed); return; }
    if (!confirmed) throw new HttpError(500, 'Konfirmasi impor gagal');
    store.events.emit(targetId);
    await remove(row.stage_path).catch(() => undefined);
    await settleJob(String(row.id), { ...row, stage_path: null });
    res.json(confirmed);
  });

  app.post('/api/datasets/:id/exports', internalAccess, jsonBody, async (req: InternalRequest, res: Response) => {
    const dataset = param(req, 'id');
    if (!DATASET_ID.test(dataset)) throw new HttpError(400, 'ID dataset tidak valid');
    const parsed = exportRequestSchema.parse(req.body ?? {});
    if (parsed.query && parsed.query.dataset !== dataset) throw new HttpError(400, 'Dataset pada query ekspor berbeda');
    if (parsed.scope === 'pivot' && !parsed.query) throw new HttpError(400, 'Query pivot wajib diisi');
    if (queue.length >= maxQueuedJobs) throw new HttpError(503, 'Antrean pekerjaan penuh');
    const context = await store.read(async db => ({ summary: await loadDataset(db, dataset), masks: await viewerMasks(db, req.user) }));
    const masks = req.user.role === 'viewer' ? context.masks : [];
    const exportColumns = parsed.scope === 'filtered' ? context.summary.columns.filter(column => !masks.includes(column.name)).map(column => column.name) : [];
    const jobIdPreview = `job_${randomBytes(9).toString('hex')}`;
    const path = join(exportsDir, `${jobIdPreview}.${parsed.format === 'xlsx' ? 'xlsx' : 'csv'}`);
    reserve(jobReservations, jobIdPreview, 32 * MIB);
    try {
      const spec: JobSpec = { export: { ...parsed, masks, exportColumns, ownerRole: req.user.role } };
      const record = await createJob({ id: jobIdPreview, owner: req.user, dataset, kind: 'export', spec, stagePath: path });
      adjust(jobReservations, record.id, 32 * MIB);
      enqueue(record.id);
      res.json(jobStatus({ ...record, created_at: new Date().toISOString(), rows_read: 0, rows_accepted: 0, rows_rejected: 0, progress: 0 }));
    } catch (error) {
      adjust(jobReservations, jobIdPreview, 0);
      throw error;
    }
  });
  app.get('/api/datasets/:id/exports', internalAccess, async (req: InternalRequest, res: Response) => {
    const dataset = param(req, 'id');
    if (!DATASET_ID.test(dataset)) throw new HttpError(400, 'ID dataset tidak valid');
    const rows = req.user.role === 'admin'
      ? await store.read(db => db.all(`SELECT * FROM _jobs WHERE dataset=? AND kind='export' ORDER BY created_at DESC LIMIT 100`, [dataset]))
      : await store.read(db => db.all(`SELECT * FROM _jobs WHERE dataset=? AND kind='export' AND owner_id=? ORDER BY created_at DESC LIMIT 100`, [dataset, req.user.id]));
    res.json(rows.map(jobStatus));
  });
  app.get('/api/exports/:id/download', internalAccess, async (req: InternalRequest, res: Response) => {
    const exportId = param(req, 'id');
    if (!JOB_ID.test(exportId)) throw new HttpError(400, 'ID ekspor tidak valid');
    const row = await requireJob(exportId);
    assertAccess(req, row);
    if (row.kind !== 'export' || row.status !== 'completed' || !row.stage_path || !(await exists(row.stage_path))) throw new HttpError(404, 'Berkas ekspor tidak ditemukan');
    const spec = parseJson<JobSpec>(row.spec_json, {});
    const result = parseJson<{ columns?: string[] }>(row.result_json, {});
    const exportedColumns: string[] = result.columns ?? spec.export?.exportColumns ?? [];
    const summary = await store.read(db => loadDataset(db, String(row.dataset)));
    const currentMasks = await store.read(db => viewerMasks(db, req.user));
    if (currentMasks.some(column => exportedColumns.includes(column))) throw new HttpError(403, 'Kolom ekspor kini tersembunyi');
    const ext = extname(String(row.stage_path)).replace('.', '') || 'csv';
    res.setHeader('Content-Disposition', `attachment; filename="${safeExportName(summary.name, ext)}"`);
    res.setHeader('Content-Type', ext === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8');
    createReadStream(String(row.stage_path)).pipe(res);
  });

  app.post('/api/datasets/:id/compact', internalAccess, jsonBody, async (req: InternalRequest, res: Response) => {
    const dataset = param(req, 'id');
    if (!DATASET_ID.test(dataset)) throw new HttpError(400, 'ID dataset tidak valid');
    if (queue.length >= maxQueuedJobs) throw new HttpError(503, 'Antrean pekerjaan penuh');
    await store.read(db => loadDataset(db, dataset));
    const record = await createJob({ owner: req.user, dataset, kind: 'compact', spec: {} });
    enqueue(record.id);
    res.json(jobStatus({ ...record, created_at: new Date().toISOString(), rows_read: 0, rows_accepted: 0, rows_rejected: 0, progress: 0 }));
  });

  let closePromise: Promise<void> | null = null;
  return {
    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      clearInterval(cleanupTimer);
      for (const controller of controllers.values()) controller.abort();
      closePromise = (async () => {
        while (pumping) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 10);
          await promise;
        }
      })();
      return closePromise;
    },
  };
}
