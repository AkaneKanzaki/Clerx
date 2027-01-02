import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import ExcelJS from 'exceljs';
import { registerJobs } from '../src/jobs.js';
import { HttpError } from '../src/errors.js';
import { Store, quote } from '../src/store.js';
import { INTERNAL_USER } from '../src/identity.js';
const columns = [
  { name: 'ID', type: 'VARCHAR', role: 'id', required: true },
  { name: 'Tanggal', type: 'DATE', role: 'date', required: false },
  { name: 'Amount', type: 'DOUBLE', role: 'measure', required: false },
  { name: 'Secret', type: 'VARCHAR', role: 'dimension', required: false },
] as any[];
const baseOptions = { encoding: 'utf-8', delimiter: ',', hasHeader: true, headerRow: 1, dateFormat: 'auto', decimalSeparator: '.' } as any;

interface Harness {
  dir: string; store: Store; app: Express; jobs: { close(): Promise<void> }; server: ReturnType<Express['listen']>; base: string;
  close(): Promise<void>;
}
const harnesses: Harness[] = [];
function internalApp(): Express {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as any).user = INTERNAL_USER;
    next();
  });
  return app;
}
function addErrorHandler(app: Express): void {
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const status = error instanceof HttpError ? error.status : (error as any)?.name === 'ZodError' ? 400 : 500;
    const message = error instanceof Error ? error.message : 'Kesalahan server';
    res.status(status).json({ error: message });
  });
}
async function listen(app: Express): Promise<{ server: Harness['server']; base: string }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address() as any;
  return { server, base: `http://127.0.0.1:${address.port}` };
}
async function start(options: Parameters<typeof registerJobs>[2] = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'clerx-jobs-'));
  const store = await Store.open(dir);
  const app = internalApp();
  const jobs = await registerJobs(app, store, options);
  addErrorHandler(app);
  const { server, base } = await listen(app);
  const harness: Harness = {
    dir, store, app, jobs, server, base,
    async close() {
      await jobs.close().catch(() => undefined);
      await new Promise<void>(resolve => server.close(() => resolve()));
      await store.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}
afterEach(async () => {
  while (harnesses.length) await harnesses.pop()!.close();
});
function headers(extra: Record<string, string> = {}): Record<string, string> {
  return extra;
}
async function json(res: Response | globalThis.Response, expected?: number): Promise<any> {
  let body: unknown = {};
  try { body = await res.json(); } catch { /* error responses may not be JSON */ }
  if (expected) assert.equal(res.status, expected, JSON.stringify(body));
  return body;
}
async function tusUpload(h: Harness, content: string | Buffer, filename = 'data.csv'): Promise<string> {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const metadata = `filename ${Buffer.from(filename).toString('base64')},size ${Buffer.from(String(bytes.length)).toString('base64')}`;
  const created = await fetch(`${h.base}/api/uploads`, {
    method: 'POST',
    headers: headers({ 'upload-length': String(bytes.length), 'upload-metadata': metadata }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const id = new URL(created.headers.get('location')!, h.base).pathname.split('/').pop()!;
  let offset = 0;
  while (offset < bytes.length) {
    const chunk = bytes.subarray(offset, offset + 1024 * 1024);
    const patched = await fetch(`${h.base}/api/uploads/${id}`, {
      method: 'PATCH',
      headers: headers({ 'upload-offset': String(offset), 'content-type': 'application/offset+octet-stream' }),
      body: chunk,
    });
    assert.equal(patched.status, 204, await patched.clone().text());
    offset = Number(patched.headers.get('upload-offset'));
  }
  return id;
}
async function pollJob(h: Harness, id: string): Promise<any> {
  for (let i = 0; i < 10_000; i++) {
    const res = await fetch(`${h.base}/api/jobs/${id}`);
    const job = await json(res, 200);
    if (!['queued', 'running'].includes(job.status)) return job;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(`Job ${id} tidak selesai`);
}
async function stageImport(h: Harness, uploadId: string, body: Record<string, unknown>): Promise<any> {
  const created = await fetch(`${h.base}/api/imports`, {
    method: 'POST',
    headers: headers({ 'content-type': 'application/json' }),
    body: JSON.stringify({ uploadId, options: baseOptions, ...body }),
  });
  const queued = await json(created, 200);
  const finished = await pollJob(h, queued.id);
  assert.equal(finished.status, 'completed', JSON.stringify(finished));
  return finished;
}
async function confirmImport(h: Harness, job: any): Promise<any> {
  const dataset = job.dataset ?? job.result?.datasetId;
  const res = await fetch(`${h.base}/api/datasets/${dataset}/imports/${job.id}/confirm`, {
    method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: '{}',
  });
  return json(res);
}
async function datasetRows(h: Harness, dataset: string): Promise<any[]> {
  return h.store.read(db => db.all(`SELECT * FROM ${quote(dataset)} WHERE NOT _deleted ORDER BY ${quote('ID')}`));
}
async function createDataset(h: Harness, csv: string): Promise<any> {
  const uploadId = await tusUpload(h, csv);
  return stageImport(h, uploadId, { datasetName: 'Training', mode: 'replace', columns, dateColumn: 'Tanggal', keys: ['ID'] });
}

describe('tus uploads', () => {
  test('enforces owner, offsets, chunk size and shared disk budget', async () => {
    const h = await start({ maxUploadBytes: 16 * 1024 * 1024, maxWorkBytes: 12 * 1024 * 1024 });
    const tooBig = await fetch(`${h.base}/api/uploads`, {
      method: 'POST',
      headers: headers({
        'upload-length': String(17 * 1024 * 1024),
        'upload-metadata': `filename ${Buffer.from('big.csv').toString('base64')}`,
      }),
    });
    assert.equal(tooBig.status, 413);

    const metadata = `filename ${Buffer.from('small.csv').toString('base64')},size ${Buffer.from('4').toString('base64')}`;
    const created = await fetch(`${h.base}/api/uploads`, {
      method: 'POST', headers: headers({ 'upload-length': '4', 'upload-metadata': metadata }),
    });
    assert.equal(created.status, 201);
    const id = new URL(created.headers.get('location')!, h.base).pathname.split('/').pop()!;
    assert.match(id, /^[a-f0-9]{32}$/);

    const shared = await fetch(`${h.base}/api/uploads/${id}`, { method: 'HEAD' });
    assert.equal(shared.status, 200);
    const wrongOffset = await fetch(`${h.base}/api/uploads/${id}`, {
      method: 'PATCH',
      headers: headers({ 'upload-offset': '2', 'content-type': 'application/offset+octet-stream' }),
      body: Buffer.from('ab'),
    });
    assert.equal(wrongOffset.status, 409);
    for (const [offset, chunk] of [[0, 'ab'], [2, 'cd']] as const) {
      const patched = await fetch(`${h.base}/api/uploads/${id}`, {
        method: 'PATCH',
        headers: headers({ 'upload-offset': String(offset), 'content-type': 'application/offset+octet-stream' }),
        body: Buffer.from(chunk),
      });
      assert.equal(patched.status, 204);
      assert.equal(patched.headers.get('upload-offset'), String(offset + 2));
    }
    const head = await fetch(`${h.base}/api/uploads/${id}`, { method: 'HEAD', headers: headers() });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('upload-offset'), '4');
    await fetch(`${h.base}/api/uploads/${id}`, { method: 'DELETE', headers: headers() });

    const bigId = await (async () => {
      const meta = `filename ${Buffer.from('chunk.csv').toString('base64')},size ${Buffer.from(String(9 * 1024 * 1024)).toString('base64')}`;
      const res = await fetch(`${h.base}/api/uploads`, {
        method: 'POST', headers: headers({ 'upload-length': String(9 * 1024 * 1024), 'upload-metadata': meta }),
      });
      assert.equal(res.status, 201);
      return new URL(res.headers.get('location')!, h.base).pathname.split('/').pop()!;
    })();
    const chunkTooBig = await fetch(`${h.base}/api/uploads/${bigId}`, {
      method: 'PATCH',
      headers: headers({ 'upload-offset': '0', 'content-type': 'application/offset+octet-stream' }),
      body: Buffer.alloc(8 * 1024 * 1024 + 1, 65),
    });
    assert.equal(chunkTooBig.status, 413);
    const bigHead = await fetch(`${h.base}/api/uploads/${bigId}`, { method: 'HEAD', headers: headers() });
    assert.equal(bigHead.headers.get('upload-offset'), '0');

    const overBudget = await fetch(`${h.base}/api/uploads`, {
      method: 'POST',
      headers: headers({
        'upload-length': String(4 * 1024 * 1024),
        'upload-metadata': `filename ${Buffer.from('another.csv').toString('base64')},size ${Buffer.from(String(4 * 1024 * 1024)).toString('base64')}`,
      }),
    });
    assert.equal(overBudget.status, 503);
  });
});

 describe('staged imports', () => {
  test('keeps every row with a blank chart date and null numeric placeholders', async () => {
    const h = await start();
    const uploadId = await tusUpload(h, 'ID,Tanggal,Amount,Secret\nA1,2026-01-01,-,one\nA2,,20,two\nA3,2026-01-03,5,three');
    const staged = await stageImport(h, uploadId, {
      datasetName: 'Training with blank chart date', mode: 'replace', columns,
      dateColumn: 'Tanggal', keys: ['ID'],
    });
    assert.equal(staged.rowsRead, 3);
    assert.equal(staged.rowsAccepted, 3);
    assert.equal(staged.rowsRejected, 0);
    const dataset = staged.dataset ?? staged.result.datasetId;
    const dry = await json(await fetch(`${h.base}/api/datasets/${dataset}/imports/${staged.id}/dry-run`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: '{}',
    }));
    assert.equal(dry.rowsToInsert, 3);
    assert.equal(dry.rowsToReject, 0);
    const confirmed = await confirmImport(h, staged);
    assert.equal(confirmed.rowsAccepted, 3);
    assert.equal(confirmed.rowsRejected, 0);
    const stored = await h.store.read(db => db.all(`SELECT count(*) AS total, count(*) FILTER (WHERE \"Tanggal\" IS NULL) AS missing_dates, count(*) FILTER (WHERE \"Amount\" IS NULL) AS blank_amounts FROM ${quote(dataset)}`));
    assert.equal(Number(stored[0]?.total), 3);
    assert.equal(Number(stored[0]?.missing_dates), 1);
    assert.equal(Number(stored[0]?.blank_amounts), 1);
  });
  test('previews, rejects invalid rows, supports append/upsert, stale guard and idempotent confirm', async () => {
    const h = await start();
    const initial = [
      'ID,Tanggal,Amount,Secret',
      'A1,2026-01-01,10.5,one',
      'A2,bad-date,20,two',
      'A3,2026-01-03,oops,three',
    ].join('\n');
    const uploadId = await tusUpload(h, initial);
    const previewRes = await fetch(`${h.base}/api/imports/preview`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ uploadId, options: baseOptions }),
    });
    const preview = await json(previewRes, 200);
    assert.equal(preview.columns.length, 4);
    assert.equal(preview.preview.length, 3);

    const staged = await stageImport(h, uploadId, {
      datasetName: 'Training', mode: 'replace', columns, dateColumn: 'Tanggal', keys: ['ID'],
    });
    assert.equal(staged.rowsRead, 3);
    assert.equal(staged.rowsAccepted, 1);
    assert.equal(staged.rowsRejected, 2);
    const dataset = staged.dataset ?? staged.result.datasetId;
    assert.match(dataset, /^ds_/);

    const sharedJob = await fetch(`${h.base}/api/jobs/${staged.id}`);
    assert.equal(sharedJob.status, 200);
    const dryRes = await fetch(`${h.base}/api/datasets/${dataset}/imports/${staged.id}/dry-run`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: '{}',
    });
    const dry = await json(dryRes, 200);
    assert.deepEqual(
      { insert: dry.rowsToInsert, update: dry.rowsToUpdate, reject: dry.rowsToReject },
      { insert: 1, update: 0, reject: 2 },
    );
    assert.equal(dry.examples.length, 2);

    const rejectsRes = await fetch(`${h.base}/api/datasets/${dataset}/imports/${staged.id}/rejects`, { headers: headers() });
    assert.equal(rejectsRes.status, 200);
    const rejects = await rejectsRes.text();
    assert.match(rejects, /bad-date/);
    assert.match(rejects, /oops/);

    assert.deepEqual(await confirmImport(h, staged), { rowsAccepted: 1, rowsRejected: 2, rowsInserted: 1, rowsUpdated: 0, datasetId: dataset, version: 1 });
    assert.equal((await datasetRows(h, dataset)).length, 1);
    assert.deepEqual(await confirmImport(h, staged), { rowsAccepted: 1, rowsRejected: 2, rowsInserted: 1, rowsUpdated: 0, datasetId: dataset, version: 1 });
    assert.equal((await datasetRows(h, dataset)).length, 1);

    const appendUpload = await tusUpload(h, 'ID,Tanggal,Amount,Secret\nA4,2026-01-04,40,four');
    const appended = await stageImport(h, appendUpload, { dataset, mode: 'append', columns, dateColumn: 'Tanggal', keys: [] });
    assert.equal((await confirmImport(h, appended)).rowsAccepted, 1);
    assert.equal((await datasetRows(h, dataset)).length, 2);

    const upsertUpload = await tusUpload(h, 'ID,Tanggal,Amount,Secret\nA1,2026-01-01,99,one\nA5,2026-01-05,50,five');
    const upserted = await stageImport(h, upsertUpload, { dataset, mode: 'upsert', columns, dateColumn: 'Tanggal', keys: ['ID'] });
    const upsertDryRes = await fetch(`${h.base}/api/datasets/${dataset}/imports/${upserted.id}/dry-run`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: '{}',
    });
    const upsertDry = await json(upsertDryRes, 200);
    assert.equal(upsertDry.rowsToUpdate, 1);
    assert.equal(upsertDry.rowsToInsert, 1);
    assert.equal((await confirmImport(h, upserted)).rowsAccepted, 2);
    const rows = await datasetRows(h, dataset);
    assert.equal(rows.length, 3);
    assert.equal(rows.find(row => row.ID === 'A1').Amount, 99);

    const staleUpload = await tusUpload(h, 'ID,Tanggal,Amount,Secret\nA1,2026-01-01,111,one');
    const stale = await stageImport(h, staleUpload, { dataset, mode: 'upsert', columns, dateColumn: 'Tanggal', keys: ['ID'] });
    await h.store.write(db => db.run(`UPDATE datasets SET version=version+10 WHERE id=?`, [dataset]));
    const staleConfirm = await fetch(`${h.base}/api/datasets/${dataset}/imports/${stale.id}/confirm`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: '{}',
    });
    assert.equal(staleConfirm.status, 409);
    assert.equal((await datasetRows(h, dataset)).find(row => row.ID === 'A1').Amount, 99);
  });

  test('honors date and decimal options', async () => {
    const h = await start();
    const uploadId = await tusUpload(h, 'Tanggal;Jumlah\n01/02/2026;12,5');
    const staged = await stageImport(h, uploadId, {
      datasetName: 'Localized',
      mode: 'replace',
      options: { ...baseOptions, delimiter: ';', dateFormat: 'DD/MM/YYYY', decimalSeparator: ',' },
      columns: [
        { name: 'Tanggal', type: 'DATE', role: 'date', required: false },
        { name: 'Jumlah', type: 'DOUBLE', role: 'measure', required: false },
      ],
      dateColumn: 'Tanggal', keys: [],
    });
    assert.equal(staged.rowsAccepted, 1, JSON.stringify(staged));
    const confirmed = await confirmImport(h, staged);
    assert.equal(confirmed.rowsAccepted, 1, JSON.stringify(confirmed));
    const dataset = staged.dataset ?? staged.result.datasetId;
    const rows = await h.store.read(db => db.all(`SELECT ${quote('Tanggal')} AS d, ${quote('Jumlah')} AS n FROM ${quote(dataset)}`));
    assert.equal(String(rows[0].d).slice(0, 10), '2026-02-01');
    assert.equal(Number(rows[0].n), 12.5);
  });

  test('imports an XLSX workbook through streaming preview', async () => {
    const h = await start();
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Data');
    sheet.addRow(['ID', 'Tanggal', 'Amount', 'Secret']);
    sheet.addRow(['X1', new Date('2026-02-01T00:00:00Z'), 12.25, 'hidden-value']);
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer() as ArrayBuffer);
    const uploadId = await tusUpload(h, bytes, 'book.xlsx');
    const previewRes = await fetch(`${h.base}/api/imports/preview`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ uploadId, options: baseOptions }),
    });
    const preview = await json(previewRes, 200);
    assert.deepEqual(preview.sheets, ['Data']);
    assert.equal(preview.columns.length, 4);
    const staged = await stageImport(h, uploadId, {
      datasetName: 'Workbook', mode: 'replace', columns, dateColumn: 'Tanggal', keys: ['ID'],
    });
    await confirmImport(h, staged);
    const dataset = staged.dataset ?? staged.result.datasetId;
    const rows = await datasetRows(h, dataset);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ID, 'X1');
    assert.equal(Number(rows[0].Amount), 12.25);
  });
});

describe('exports and queue behavior', () => {
  test('exports full CSV and XLSX data', async () => {
    const h = await start();
    const job = await createDataset(h, 'ID,Tanggal,Amount,Secret\nE1,2026-03-01,7,topsecret');
    await confirmImport(h, job);
    const dataset = job.dataset ?? job.result.datasetId;
    const makeExport = async (format = 'csv') => {
      const res = await fetch(`${h.base}/api/datasets/${dataset}/exports`, {
        method: 'POST', headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          format, scope: 'filtered',
          query: { dataset, grain: 'month', range: { from: '2026-01-01', to: '2026-12-31' }, measures: [{ fn: 'count', as: 'rows' }], groupBy: [], filters: [], limit: 5000 },
          delimiter: ',', bom: false,
        }),
      });
      const queued = await json(res, 200);
      return pollJob(h, queued.id);
    };

    const csvExport = await makeExport();
    assert.equal(csvExport.status, 'completed');
    const csvDownload = await fetch(`${h.base}/api/exports/${csvExport.id}/download`);
    assert.equal(csvDownload.status, 200);
    const csv = await csvDownload.text();
    assert.match(csv, /topsecret/);
    assert.match(csv, /E1/);

    const xlsxExport = await makeExport('xlsx');
    const xlsxDownload = await fetch(`${h.base}/api/exports/${xlsxExport.id}/download`);
    assert.equal(xlsxDownload.status, 200);
    const bytes = Buffer.from(await xlsxDownload.arrayBuffer());
    assert.equal(bytes[0], 0x50);
    assert.equal(bytes[1], 0x4b);
  });

  test('filtered export matches status variants on a configured dimension and preserves the source text', async () => {
    const h = await start();
    const staged = await createDataset(h, 'ID,Tanggal,Amount,Secret\nS1,2026-03-01,7,SUDAH\nS2,,8,sudah diisi\nS3,2026-03-03,9,belum diisi');
    await confirmImport(h, staged);
    const dataset = staged.dataset ?? staged.result.datasetId;
    await h.store.write(async db => {
      await db.run(`INSERT INTO settings(key, value) VALUES ('analysis_metrics', ?)`, [JSON.stringify(['Secret'])]);
    });
    const response = await fetch(`${h.base}/api/datasets/${dataset}/exports`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        format: 'csv', scope: 'filtered', delimiter: ',', bom: false,
        query: { dataset, grain: 'month', measures: [{ fn: 'count', as: 'rows' }], filters: [{ col: 'Secret', op: 'eq', value: 'Terisi' }] },
      }),
    });
    const queued = await json(response, 200);
    const finished = await pollJob(h, queued.id);
    assert.equal(finished.status, 'completed', JSON.stringify(finished));
    assert.equal(finished.rowsRead, 2);
    const download = await fetch(`${h.base}/api/exports/${queued.id}/download`);
    assert.equal(download.status, 200);
    const csv = await download.text();
    assert.match(csv, /S1.*SUDAH/);
    assert.match(csv, /S2.*sudah diisi/);
    assert.doesNotMatch(csv, /S3/);
  });

  test('filtered export includes undated rows when the table has no date filter', async () => {
    const h = await start();
    const staged = await createDataset(h, 'ID,Tanggal,Amount,Secret\nD1,2026-03-01,7,one\nD2,,8,two\nD3,2026-03-03,9,three');
    assert.equal(staged.rowsAccepted, 3, JSON.stringify(staged));
    await confirmImport(h, staged);
    const dataset = staged.dataset ?? staged.result.datasetId;
    const response = await fetch(`${h.base}/api/datasets/${dataset}/exports`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        format: 'csv', scope: 'filtered',
        query: { dataset, grain: 'month', measures: [{ fn: 'count', as: 'rows' }], groupBy: [], filters: [], limit: 5000 },
        delimiter: ',', bom: false,
      }),
    });
    const queued = await json(response, 200);
    const finished = await pollJob(h, queued.id);
    assert.equal(finished.status, 'completed', JSON.stringify(finished));
    assert.equal(finished.rowsRead, 3, JSON.stringify(finished));
    const download = await fetch(`${h.base}/api/exports/${queued.id}/download`);
    assert.equal(download.status, 200);
    const csv = await download.text();
    assert.match(csv, /D1/);
    assert.match(csv, /D2/);
    assert.match(csv, /D3/);
  });

  test('bounds the waiting queue and cancels queued work', async () => {
    const h = await start({ maxQueuedJobs: 1 });
    const bigCsv = ['ID,Tanggal,Amount,Secret', ...Array.from({ length: 80_000 }, (_, i) => `B${i},2026-01-01,${i},s`)].join('\n');
    const firstUpload = await tusUpload(h, bigCsv);
    const secondUpload = await tusUpload(h, 'ID,Tanggal,Amount,Secret\nB2,2026-01-02,2,two');
    const thirdUpload = await tusUpload(h, 'ID,Tanggal,Amount,Secret\nB3,2026-01-03,3,three');
    const make = (uploadId: string, name: string) => fetch(`${h.base}/api/imports`, {
      method: 'POST', headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ uploadId, datasetName: name, mode: 'replace', options: baseOptions, columns, dateColumn: 'Tanggal', keys: ['ID'] }),
    });
    const first = await json(await make(firstUpload, 'First'), 200);
    const second = await json(await make(secondUpload, 'Second'), 200);
    const third = await (await make(thirdUpload, 'Third'));
    assert.equal(third.status, 503);

    const cancelled = await fetch(`${h.base}/api/jobs/${second.id}`, { method: 'DELETE', headers: headers() });
    const cancelledJob = await json(cancelled, 200);
    assert.equal(cancelledJob.status, 'cancelled');
    const firstFinished = await pollJob(h, first.id);
    assert.equal(firstFinished.status, 'completed');
  });
});

describe('restart recovery', () => {
  test('fails interrupted jobs and cleans expired staged work', async () => {
    const h = await start();
    const stageDir = join(h.dir, 'job-work', 'imports', 'job_restarttest');
    const interruptedStage = join(stageDir, 'stage.ndjson');
    const expiredDir = join(h.dir, 'job-work', 'imports', 'job_expiredtest');
    const expiredStage = join(expiredDir, 'stage.ndjson');
    await mkdir(stageDir, { recursive: true });
    await mkdir(expiredDir, { recursive: true });
    await writeFile(interruptedStage, '{"ID":"x"}\n');
    await writeFile(expiredStage, '{"ID":"old"}\n');
    await h.store.write(async db => {
      await db.run(`INSERT INTO _jobs(id,owner_id,owner_role,dataset,kind,status,progress,spec_json,stage_path) VALUES(?,?,?,?,?,?,?,?,?)`,
        ['job_restarttest', 'admin-1', 'admin', 'ds_restarttest', 'import', 'running', 0.5, '{}', interruptedStage]);
      await db.run(`INSERT INTO _jobs(id,owner_id,owner_role,dataset,kind,status,progress,spec_json,stage_path,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        ['job_expiredtest', 'admin-1', 'admin', 'ds_expiredtest', 'import', 'completed', 1, '{}', expiredStage, new Date(Date.now() - 3 * 24 * 3600_000).toISOString()]);
    });
    await h.jobs.close();
    await new Promise<void>(resolve => h.server.close(() => resolve()));

    const app2 = internalApp();
    const jobs2 = await registerJobs(app2, h.store);
    addErrorHandler(app2);
    const { server, base } = await listen(app2);
    try {
      const restarted = await fetch(`${base}/api/jobs/job_restarttest`, { headers: headers() });
      const restartedJob = await json(restarted, 200);
      assert.equal(restartedJob.status, 'failed');
      const expired = await fetch(`${base}/api/jobs/job_expiredtest`, { headers: headers() });
      assert.equal(expired.status, 404);
      await assert.rejects(stat(expiredStage));
    } finally {
      await jobs2.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
