import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createService, type ServiceHandle } from '../src/server.js';
import { quote, snapshot } from '../src/store.js';

let service: ServiceHandle;
let server: Server;
let base = '';
let dir = '';

async function api(pathname: string, init: RequestInit = {}): Promise<Response> {
  return fetch(base + pathname, init);
}
async function json<T>(res: Response): Promise<T> { return await res.json() as T; }

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'clerx-core-'));
  service = await createService({ directory: dir, origin: 'http://127.0.0.1', maxUploadBytes: 1024 * 1024 });
  await service.store.write(async (db) => {
    await db.run(`INSERT INTO datasets(id, name, date_column, row_count, version) VALUES ('ds_training', 'Training', 'Tanggal', 3, 0)`);
    const columns: Array<[string, string, string]> = [
      ['Tanggal', 'DATE', 'date'], ['Kode Pelatihan', 'VARCHAR', 'id'], ['Status Honor', 'VARCHAR', 'dimension'], ['Secret', 'VARCHAR', 'dimension'], ['Amount', 'DOUBLE', 'measure'],
    ];
    for (let i = 0; i < columns.length; i++) await db.run(`INSERT INTO dataset_columns(dataset_id, name, ordinal, type, role, required) VALUES ('ds_training', ?, ?, ?, ?, false)`, [columns[i][0], i, columns[i][1], columns[i][2]]);
    await db.run(`CREATE TABLE ${quote('ds_training')} (_rid BIGINT PRIMARY KEY, _deleted BOOLEAN DEFAULT false, _version BIGINT DEFAULT 1, _updated_at TIMESTAMP DEFAULT current_timestamp, "Tanggal" DATE, "Kode Pelatihan" VARCHAR, "Status Honor" VARCHAR, "Secret" VARCHAR, "Amount" DOUBLE)`);
    const rows: Array<[number, string, string, string, string, number, boolean]> = [
      [1, '2026-01-01', 'TR-001', 'Belum', 'alpha', 10, false],
      [2, '2026-01-01', 'TR-002', 'Terisi', 'beta', 20, false],
      [3, '2026-02-01', 'TR-003', 'Belum', 'gamma', 30, false],
      [4, '2026-02-02', 'TR-004', 'Belum', 'deleted', 99, true],
    ];
    for (const r of rows) await db.run(`INSERT INTO ${quote('ds_training')}(_rid, "Tanggal", "Kode Pelatihan", "Status Honor", "Secret", "Amount", _deleted) VALUES (?, ?, ?, ?, ?, ?, ?)`, r);
    await db.run(`INSERT INTO settings(key, value) VALUES ('report_dataset_id', 'ds_training'), ('mask.columns', ?)`, [JSON.stringify(['Secret'])]);
    await snapshot(db, 'ds_training', 'internal', 'Initial');
  });
  server = service.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await service.close();
  await rm(dir, { recursive: true, force: true });
});

test('data is available without credentials and login endpoints are gone', async () => {
  const dataset = await api('/api/datasets/ds_training');
  assert.equal(dataset.status, 200);
  const summary = await json<{ id: string; name: string; rowCount: number; columns: Array<{ name: string }> }>(dataset);
  assert.equal(summary.id, 'ds_training');
  assert.equal(summary.name, 'Training');
  assert.equal(summary.rowCount, 3);
  assert.deepEqual(summary.columns.map((column) => column.name), ['Tanggal', 'Kode Pelatihan', 'Status Honor', 'Secret', 'Amount']);
  assert.equal((await api('/api/auth/login', { method: 'POST' })).status, 404);
  assert.equal((await api('/api/auth/session')).status, 404);
});

test('rows return full data and paginate with a stable cursor', async () => {
  const sort = encodeURIComponent(JSON.stringify({ col: 'Tanggal', direction: 'desc' }));
  const firstRes = await api(`/api/datasets/ds_training/rows?limit=2&sort=${sort}`);
  assert.equal(firstRes.status, 200);
  const first = await json<{ rows: Array<Record<string, unknown>>; total: number; nextCursor: { value: unknown; rid: number } | null; maskedColumns: string[] }>(firstRes);
  assert.equal(first.total, 3);
  assert.deepEqual(first.maskedColumns, []);
  assert.deepEqual(first.rows.map((r) => r._rid), [3, 1]);
  assert.equal(first.rows[0].Secret, 'gamma');
  assert.ok(first.nextCursor);
  const secondRes = await api(`/api/datasets/ds_training/rows?limit=2&sort=${sort}&cursor=${encodeURIComponent(JSON.stringify(first.nextCursor))}`);
  assert.equal(secondRes.status, 200);
  const second = await json<{ rows: Array<Record<string, unknown>>; nextCursor: unknown }>(secondRes);
  assert.deepEqual(second.rows.map((r) => r._rid), [2]);
  assert.equal(second.nextCursor, null);
});

test('global overview reconciles all rows, date coverage and statuses', async () => {
  await service.store.write(async (db) => {
    await db.run(`INSERT INTO datasets(id,name,date_column,row_count,version) VALUES('ds_overview','Overview','Tanggal',6,0)`);
    for (const [ordinal,name,type,role] of [[0,'Tanggal','DATE','date'],[1,'Status Honor','VARCHAR','dimension'],[2,'Status Uang Saku','VARCHAR','dimension'],[3,'Catatan','VARCHAR','dimension']] as const) {
      await db.run(`INSERT INTO dataset_columns(dataset_id,name,ordinal,type,role,required) VALUES('ds_overview',?,?,?,?,false)`, [name,ordinal,type,role]);
    }
    await db.run(`CREATE TABLE ${quote('ds_overview')} (_rid BIGINT PRIMARY KEY,_deleted BOOLEAN DEFAULT false,_version BIGINT DEFAULT 1,_updated_at TIMESTAMP DEFAULT current_timestamp,"Tanggal" DATE,"Status Honor" VARCHAR,"Status Uang Saku" VARCHAR,"Catatan" VARCHAR)`);
    for (const row of [
      [1,false,'2026-03-01','  BeLuM diisi  ','sudah terisi','Belum'],
      [2,false,'2026-03-05',' SuDAh ','belum terisi','belum diisi'],
      [3,false,null,'Belum','Belum',null],
      [4,true,'2026-03-08','Terisi','Terisi',null],
      [5,false,'2026-03-02','BELUM','Terisi','Terisi'],
      [6,false,'2026-03-03','sudah diisi','belum dikirim','sudah'],
      [7,false,'2026-03-04',null,'',null],
    ]) await db.run(`INSERT INTO ${quote('ds_overview')}(_rid,_deleted,"Tanggal","Status Honor","Status Uang Saku","Catatan") VALUES(?,?,?,?,?,?)`, row);
  });
  const response = await api('/api/datasets/ds_overview/overview');
  assert.equal(response.status, 200);
  const result = await json<{ rowCount: number; datedRowCount: number; undatedCount: number; minDate: string | null; maxDate: string | null; updatedAt: string | null; statuses: Array<{ column: string; belum: number; terisi: number }> }>(response);
  assert.equal(result.rowCount, 6);
  assert.equal(result.datedRowCount, 5);
  assert.equal(result.undatedCount, 1);
  assert.equal(result.minDate, '2026-03-01');
  assert.equal(result.maxDate, '2026-03-05');
  assert.ok(result.updatedAt);
  assert.deepEqual(result.statuses, [
    { column: 'Status Honor', belum: 2, terisi: 2 },
    { column: 'Status Uang Saku', belum: 1, terisi: 2 },
  ]);
  for (const [col, value, ids] of [
    ['Status Honor', 'Belum', [1, 5]],
    ['Status Honor', 'Terisi', [2, 6]],
    ['Status Uang Saku', 'Belum', [2]],
    ['Status Uang Saku', 'Terisi', [1, 5]],
    ['Status Honor', 'sudah diisi', [6]],
    ['Catatan', 'Belum', [1]],
    ['Catatan', 'Terisi', [5]],
  ] as const) {
    const filters = encodeURIComponent(JSON.stringify([{ col, op: 'eq', value }, { col: 'Tanggal', op: 'isNotNull' }]));
    const rows = await json<{ total: number; rows: Array<{ _rid: number }> }>(await api(`/api/datasets/ds_overview/rows?filters=${filters}`));
    assert.equal(rows.total, ids.length, `${col} = ${value}`);
    assert.deepEqual(rows.rows.map((row) => row._rid), ids, `${col} = ${value}`);
  }
  const filtered = await api('/api/datasets/ds_overview/query', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dataset: 'ds_overview', grain: 'month', range: { from: result.minDate, to: result.maxDate },
      measures: [{ fn: 'count', as: 'rows' }], filters: [{ col: 'Status Honor', op: 'eq', value: 'Belum' }],
    }),
  });
  assert.deepEqual(await json(filtered), [{ period: '2026-03-01', rows: 2 }]);
});

test('aggregate applies filters and inclusive range', async () => {
  const spec = { dataset: 'ds_training', grain: 'month', range: { from: '2026-01-01', to: '2026-02-01' }, measures: [{ fn: 'count', as: 'rows' }, { fn: 'sum', col: 'Amount', as: 'total' }], groupBy: ['Status Honor'], filters: [], limit: 5000 };
  const res = await api('/api/datasets/ds_training/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) });
  assert.equal(res.status, 200);
  const rows = await json<Array<Record<string, unknown>>>(res);
  const belong = rows.find((r) => r['Status Honor'] === 'Belum' && r.period === '2026-01-01');
  assert.deepEqual(belong, { period: '2026-01-01', 'Status Honor': 'Belum', rows: 1, total: 10 });
  const filtered = await api('/api/datasets/ds_training/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...spec, filters: [{ col: 'Status Honor', op: 'eq', value: 'Belum' }] }) });
  assert.equal(filtered.status, 200);
  assert.deepEqual(await json<Array<Record<string, unknown>>>(filtered), [
    { period: '2026-01-01', 'Status Honor': 'Belum', rows: 1, total: 10 },
    { period: '2026-02-01', 'Status Honor': 'Belum', rows: 1, total: 30 },
  ]);
  const unmasked = await api('/api/datasets/ds_training/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...spec, groupBy: ['Secret'] }) });
  assert.equal(unmasked.status, 200);
  assert.ok((await json<Array<Record<string, unknown>>>(unmasked)).every((row) => typeof row.Secret === 'string'));
});

test('mutations need no csrf and still reject stale edits', async () => {
  const ok = await api('/api/datasets/ds_training/rows/1', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 1, changes: { 'Status Honor': 'Terisi' } }) });
  assert.equal(ok.status, 200, await ok.clone().text());
  const edited = await json<{ row: Record<string, unknown>; changesetId: string }>(ok);
  assert.equal(edited.row._version, 2);
  assert.equal(edited.row['Status Honor'], 'Terisi');
  const stale = await api('/api/datasets/ds_training/rows/1', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 1, changes: { 'Status Honor': 'Belum' } }) });
  assert.equal(stale.status, 409);
  const audit = await json<Array<{ actor: string }>>(await api('/api/datasets/ds_training/audit'));
  assert.ok(audit.some((entry) => entry.actor === 'Tim Internal'));
});

test('bulk delete checks expected rows and restore brings the row back', async () => {
  const filters = [{ col: '_rid', op: 'eq', value: 3 }];
  const wrong = await api('/api/datasets/ds_training/rows/bulk-delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filters, expectedRows: 2, permanent: false }) });
  assert.equal(wrong.status, 409);
  const del = await api('/api/datasets/ds_training/rows/bulk-delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filters, expectedRows: 1, permanent: false }) });
  assert.equal(del.status, 200, await del.clone().text());
  const deleted = await json<{ changesetId: string }>(del);
  let rowsRes = await api('/api/datasets/ds_training/rows?limit=10');
  let payload = await json<{ rows: Array<Record<string, unknown>>; total: number }>(rowsRes);
  assert.equal(payload.total, 2);
  const restore = await api('/api/datasets/ds_training/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changesetId: deleted.changesetId }) });
  assert.equal(restore.status, 200, await restore.clone().text());
  rowsRes = await api('/api/datasets/ds_training/rows?limit=10');
  payload = await json<{ rows: Array<Record<string, unknown>>; total: number }>(rowsRes);
  assert.equal(payload.total, 3);
  assert.ok(payload.rows.some((r) => r._rid === 3));
});

test('column mutation, rollback restores schema, and old versions can be deleted', async () => {
  const add = await api('/api/datasets/ds_training/columns', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'add', name: 'Catatan' }) });
  assert.equal(add.status, 200, await add.clone().text());
  let ds = await json<{ columns: Array<{ name: string }>; version: number }>(await api('/api/datasets/ds_training'));
  assert.ok(ds.columns.some((c) => c.name === 'Catatan'));
  const versions = await json<Array<{ id: string; isCurrent: boolean }>>(await api('/api/datasets/ds_training/versions'));
  assert.equal(versions.length > 0, true);
  const oldest = versions[versions.length - 1];
  assert.ok(oldest);
  const rollback = await api('/api/datasets/ds_training/rollback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ versionId: oldest.id }) });
  assert.equal(rollback.status, 200, await rollback.clone().text());
  ds = await json<{ columns: Array<{ name: string }>; version: number }>(await api('/api/datasets/ds_training'));
  assert.ok(!ds.columns.some((c) => c.name === 'Catatan'));
  const versions2 = await json<Array<{ id: string; isCurrent: boolean }>>(await api('/api/datasets/ds_training/versions'));
  const disposable = versions2.find((v) => !v.isCurrent);
  assert.ok(disposable);
  const del = await api(`/api/datasets/ds_training/versions/${disposable.id}`, { method: 'DELETE' });
  assert.equal(del.status, 204);
});

test('settings and metrics are persisted', async () => {
  const clear = await api('/api/admin/analysis-metrics', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ columns: [] }) });
  assert.equal(clear.status, 200);
  const defaults = await json<{ columns: string[] }>(await api('/api/analysis-metrics'));
  assert.deepEqual(defaults.columns, ['Status Honor']);
  const put = await api('/api/admin/analysis-metrics', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ columns: ['Status Honor'] }) });
  assert.equal(put.status, 200, await put.clone().text());
  const metrics = await json<{ columns: string[]; available: string[] }>(await api('/api/analysis-metrics'));
  assert.deepEqual(metrics.columns, ['Status Honor']);
  assert.ok(metrics.available.includes('Status Honor'));
  const mask = await api('/api/admin/mask');
  assert.deepEqual(await json<string[]>(mask), ['Secret']);
});

test('backups can be created, listed and deleted', async () => {
  const create = await api('/api/admin/backups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(create.status, 201, await create.clone().text());
  const created = await json<{ name: string; sizeBytes: number }>(create);
  assert.ok(created.sizeBytes > 0);
  const list = await json<Array<{ name: string }>>(await api('/api/admin/backups'));
  assert.ok(list.some((b) => b.name === created.name));
  const del = await api('/api/admin/backups', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: created.name }) });
  assert.equal(del.status, 204);
  const afterList = await json<Array<{ name: string }>>(await api('/api/admin/backups'));
  assert.ok(!afterList.some((b) => b.name === created.name));
});

test('changes stream opens without a session', async () => {
  const controller = new AbortController();
  const res = await api('/api/datasets/ds_training/changes', { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /connected/);
  await reader.cancel().catch(() => {});
  controller.abort();
});
