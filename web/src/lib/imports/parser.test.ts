import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import type { ImportPreviewOptions } from '@sistem-informasi/shared';
import {
  IMPORT_LIMITS,
  defaultDateColumn,
  RequestGate,
  buildPreparedCsv,
  buildPreview,
  dateObjectToIso,
  decodeImportText,
  extractTable,
  formatDelimited,
  inferColumns,
  normalizeDecimalValue,
  normalizeSourceHeaders,
  parseDateValue,
  parseDelimited,
  resolveSheetName,
  worksheetToRows,
} from './core.ts';

const options = (patch: Partial<ImportPreviewOptions> = {}): ImportPreviewOptions => ({
  encoding: 'utf-8',
  delimiter: ',',
  hasHeader: true,
  headerRow: 1,
  dateFormat: 'auto',
  decimalSeparator: '.',
  ...patch,
});

test('quoted CSV preserves embedded newlines, commas, and doubled quotes', () => {
  const text = 'nama,catatan\r\n"Ani, S.","baris satu\nbaris ""dua"""\r\nBudi,polos';
  assert.deepEqual(parseDelimited(text, ','), [
    ['nama', 'catatan'],
    ['Ani, S.', 'baris satu\nbaris "dua"'],
    ['Budi', 'polos'],
  ]);
});

test('TSV parsing keeps tab-quoted multiline fields intact', () => {
  assert.deepEqual(parseDelimited('a\tb\n"x\ty"\tz', '\t'), [['a', 'b'], ['x\ty', 'z']]);
});

test('unterminated quote is an error, not a silent truncation', () => {
  assert.throws(() => parseDelimited('a,b\n"belum tertutup,2', ','), /tidak tertutup/);
});

test('formatDelimited round-trips through parseDelimited', () => {
  const rows = [['a,b', 'c"d', 'e\nf'], ['1', '', 'x']];
  assert.deepEqual(parseDelimited(formatDelimited(rows), ','), rows);
});

test('header offset discards preamble rows and numbers later errors absolutely', () => {
  const source = [
    ['Laporan bulanan'],
    ['Dibuat 2024'],
    ['nama', 'nilai'],
    ['Ani', '10', 'kelebihan'],
  ];
  assert.throws(() => extractTable(source, { hasHeader: true, headerRow: 3 }), /Baris 4 memiliki isi di kolom 3/);
  const ok = extractTable(source.slice(0, 3).concat([['Ani', '10']]), { hasHeader: true, headerRow: 3 });
  assert.deepEqual(ok.rawHeaders, ['nama', 'nilai']);
  assert.deepEqual(ok.rows, [['Ani', '10']]);
  assert.equal(ok.headerIndex, 2);
});

test('a malformed first header can be corrected by selecting the actual header row', () => {
  const source = parseDelimited('Laporan internal\nDibuat 2024\nTanggal,Kode Pelatihan\n2026-12-01,TR-001', ',');
  assert.throws(() => buildPreview(source, options()), /Baris 3 memiliki isi di kolom 2, di luar 1 kolom judul/);
  const preview = buildPreview(source, options({ headerRow: 3 }));
  assert.deepEqual(preview.sourceColumns, ['Tanggal', 'Kode Pelatihan']);
  assert.equal(preview.rowCount, 1);
});

test('auto header prefers semantic labels when a report header is narrower than data rows', () => {
  const headers = ['Keterangan', 'Jumlah Kode Pelatihan', 'Tanggal', 'Kode Pelatihan', 'Nama Program', ...Array.from({ length: 19 }, (_, i) => `Kolom ${i + 1}`)];
  const first = ['-', '-', '2026-12-01', 'TR-001', 'Onboarding Customer Service', ...Array.from({ length: 20 }, () => 'Belum')];
  const second = ['-', '-', '2026-12-02', 'TR-002', 'Program B', ...Array.from({ length: 20 }, () => 'Terisi')];
  const preview = buildPreview([headers, first, second], options({ headerRow: 0 }));
  assert.equal(preview.sourceColumns[0], 'Keterangan');
  assert.equal(preview.sourceColumns[2], 'Tanggal');
  assert.equal(preview.sourceColumns[3], 'Kode Pelatihan');
  assert.equal(preview.rowCount, 2);
  assert.equal(preview.columns[2]?.role, 'date');
});

test('auto header selects the exact Clerx report header before rows with dates and training codes', () => {
  const headers = [
    'Bulan', 'Tanggal', 'Kopro', 'Kode Pelatihan', 'Nama Program', 'Classkeeper', 'Anggaran', 'ATK',
    'Catering', 'Honor', 'Status Honor', 'Lainnya', 'Penginapan', 'Provider', 'SPJ', 'Sewa', 'Uang Saku',
    'Status Uang Saku', 'Grand Total', 'Keterangan', 'B Honor', 'B Uang Saku', 'Catatan LIO',
  ];
  const source = [
    ['LAPORAN ANALISIS DATA PEKERJA DAN ANGGARAN'],
    headers,
    ['Desember', '2026-12-01', 'D-EU59-94', '06-D-EU59-94-020-2026', 'Onboarding Customer Service', 'Amey / Vania', '19,000,000', '-', '-', '-', 'Belum', '-', '-', 'Provider A', '-', '-', '7,000,000', 'Belum', '26,000,000', 'Honor & Uang Saku belum', '-', '-', 'Catatan'],
    ['Desember', '2026-12-02', 'D-EU59-95', '06-D-EU59-95-020-2026', 'Program B', 'Budi', '5,000,000', '-', '-', '-', 'Terisi', '-', '-', 'Provider B', '-', '-', '2,000,000', 'Belum', '7,000,000', 'Keterangan lain', '-', '-', 'Catatan 2'],
  ];
  const preview = buildPreview(source, options({ headerRow: 0 }));
  assert.deepEqual(preview.sourceColumns, headers);
  assert.equal(preview.rowCount, 2);
  assert.equal(preview.previewRows[0]?.[3], '06-D-EU59-94-020-2026');
  assert.equal(preview.columns.find(column => column.name === 'Tanggal')?.role, 'date');
  assert.equal(preview.columns.find(column => column.name === 'Status Honor')?.role, 'dimension');
  assert.equal(preview.columns.find(column => column.name === 'Status Uang Saku')?.role, 'dimension');
});

test('known report marks blank and duplicate extra headers as ignored', () => {
  const headers = [
    'Bulan', 'Tanggal', 'Kopro', 'Kode Pelatihan', 'Nama Program', 'Classkeeper', 'Anggaran', 'ATK',
    'Catering', 'Honor', 'Status Honor', 'Lainnya', 'Penginapan', 'Provider', 'SPJ', 'Sewa', 'Uang Saku',
    'Status Uang Saku', 'Grand Total', 'Keterangan', 'B Honor', 'B Uang Saku', 'Catatan LIO',
    'column_24', 'ATK_2', 'Catering_2', 'Lainnya_2', 'Penginapan_2', 'Provider_2', 'SPJ_2', 'Sewa_2',
  ];
  const columns = inferColumns(headers, [headers.map((_, index) => String(index + 1))], options());
  assert.equal(columns.filter(column => column.role !== 'ignore').length, 23);
  assert.deepEqual(columns.slice(23).map(column => column.role), Array(8).fill('ignore'));
});

test('type inference ignores dash placeholders before numeric values', () => {
  const columns = inferColumns(['Jumlah Kode Pelatihan'], [['-'], ['—'], ['7,000,000'], ['2,000,000']], options());
  assert.equal(columns[0]?.type, 'DOUBLE');
  assert.equal(columns[0]?.role, 'measure');
});

test('dashboard date defaults to Tanggal when both Bulan and Tanggal are dates', () => {
  const columns = inferColumns(['Bulan', 'Tanggal'], [['2026-12-01', '2026-12-05']], options());
  assert.deepEqual(columns.map(column => column.role), ['date', 'date']);
  assert.equal(defaultDateColumn(columns), 'Tanggal');
});

test('automatic header detection skips one-column report preambles and finds the table', () => {
  const source = parseDelimited([
    'Laporan internal',
    'Dibuat 2024',
    'Tanggal,Kode Pelatihan,Nama Program',
    '2026-12-01,TR-001,Program A',
    '2026-12-02,TR-002,Program B',
  ].join('\n'), ',');
  const preview = buildPreview(source, options({ headerRow: 0 }));
  assert.deepEqual(preview.sourceColumns, ['Tanggal', 'Kode Pelatihan', 'Nama Program']);
  assert.equal(preview.rowCount, 2);
  const prepared = buildPreparedCsv(source, options({ headerRow: 0 }), preview.columns.map(({ name, type, role }) => ({ outputName: name, type, role })));
  assert.equal(prepared.rowCount, 2);
  assert.match(prepared.csv, /^Tanggal,Kode Pelatihan,Nama Program\n2026-12-01,TR-001,Program A/);
});

test('automatic header detection keeps a standard first-row header and single-column fallback', () => {
  const standard = buildPreview(parseDelimited('Tanggal,Kode\n2026-12-01,TR-001', ','), options({ headerRow: 0 }));
  assert.deepEqual(standard.sourceColumns, ['Tanggal', 'Kode']);
  assert.equal(standard.rowCount, 1);

  const single = buildPreview(parseDelimited('Status\nBelum\nTerisi', ','), options({ headerRow: 0 }));
  assert.deepEqual(single.sourceColumns, ['Status']);
  assert.equal(single.rowCount, 2);
});

test('duplicate and empty headers normalize predictably and uniquely', () => {
  assert.deepEqual(normalizeSourceHeaders([' Nama ', 'Nama', '', 'Nama_2', 'Nama']), [
    'Nama',
    'Nama_2',
    'column_3',
    'Nama_2_2',
    'Nama_3',
  ]);
});

test('date normalization produces ISO strings and rejects impossible dates', () => {
  assert.deepEqual(parseDateValue('25-12-2024', 'DD-MM-YYYY'), { iso: '2024-12-25', kind: 'date' });
  assert.deepEqual(parseDateValue('05/01/2024 09:30', 'DD/MM/YYYY'), { iso: '2024-01-05T09:30:00', kind: 'datetime' });
  assert.deepEqual(parseDateValue('2024-02-29'), { iso: '2024-02-29', kind: 'date' });
  assert.equal(parseDateValue('31-02-2024', 'auto'), null);
  assert.equal(parseDateValue('25/12/2024', 'DD-MM-YYYY'), null);
  assert.equal(dateObjectToIso(new Date(Date.UTC(2024, 0, 5))), '2024-01-05');
  assert.equal(dateObjectToIso(new Date(Date.UTC(2024, 0, 5, 8, 30))), '2024-01-05T08:30:00.000Z');
});

test('decimal normalization handles comma decimals and thousand separators', () => {
  assert.equal(normalizeDecimalValue('1.234.567,89', ','), '1234567.89');
  assert.equal(normalizeDecimalValue('1.234', ','), '1234');
  assert.equal(normalizeDecimalValue('1,234.5', '.'), '1234.5');
  assert.equal(normalizeDecimalValue('-2,5', ','), '-2.5');
  assert.equal(normalizeDecimalValue('bukan angka', ','), 'bukan angka');
});

test('column limits are hard errors', () => {
  const headers = Array.from({ length: IMPORT_LIMITS.maxColumns + 1 }, (_, i) => `k${i}`);
  assert.throws(() => extractTable([headers, headers.map(() => '1')], { hasHeader: true, headerRow: 1 }), /melebihi batas 500 kolom/);
});

test('type inference distinguishes dates, integers, decimals, and text', () => {
  const cols = inferColumns(
    ['id', 'tanggal', 'jumlah', 'nilai', 'keterangan'],
    [
      ['1', '2024-01-01', '10', '1,5', 'satu'],
      ['2', '2024-01-02', '20', '2,5', 'dua'],
    ],
    options({ decimalSeparator: ',' }),
  );
  assert.deepEqual(cols.map((c) => c.type), ['BIGINT', 'DATE', 'BIGINT', 'DOUBLE', 'VARCHAR']);
  assert.deepEqual(cols.map((c) => c.role), ['id', 'date', 'measure', 'measure', 'dimension']);
});

test('utf-16le and latin1 text decode through the selected encoding', () => {
  const text = 'héader1\théader2';
  const le = new Uint8Array(text.length * 2);
  [...text].forEach((ch, i) => { le[i * 2] = ch.charCodeAt(0); le[i * 2 + 1] = 0; });
  assert.equal(decodeImportText(le, 'utf-16le'), text);
  assert.equal(decodeImportText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), 'latin1'), 'café');
});

test('sheet selection defaults to the first sheet and rejects unknown names', () => {
  assert.equal(resolveSheetName(['Januari', 'Februari']), 'Januari');
  assert.equal(resolveSheetName(['Januari', 'Februari'], 'Februari'), 'Februari');
  assert.throws(() => resolveSheetName(['Januari'], 'Maret'), /Lembar "Maret" tidak ditemukan/);
});

test('worksheet rows keep typed values and ISO dates from the selected sheet', () => {
  const workbook = XLSX.utils.book_new();
  const first = XLSX.utils.aoa_to_sheet([['nama'], ['salah']]);
  const second = XLSX.utils.aoa_to_sheet([
    ['tanggal', 'nilai'],
    [new Date(Date.UTC(2024, 11, 25, 12)), 1234.5],
  ]);
  XLSX.utils.book_append_sheet(workbook, first, 'Pertama');
  XLSX.utils.book_append_sheet(workbook, second, 'Kedua');
  const read = XLSX.read(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }), { type: 'array', cellDates: true });
  const rows = worksheetToRows(read.Sheets[resolveSheetName(read.SheetNames, 'Kedua')] as never);
  assert.equal(rows[0]!.join(','), 'tanggal,nilai');
  assert.ok(rows[1]![0]!.startsWith('2024-12-25'), `date cell should stay on 2024-12-25, got ${rows[1]![0]}`);
  assert.equal(rows[1]![1], '1234.5');
});

test('prepared CSV renames headers, normalizes typed cells, and preserves quoted data', () => {
  const source = parseDelimited('judul laporan\nbukan,data\ntanggal,nilai,catatan\n25-12-2024,"1.234,5","satu\ndua"', ',');
  const { csv, rowCount } = buildPreparedCsv(source, options({ headerRow: 3, dateFormat: 'DD-MM-YYYY', decimalSeparator: ',' }), [
    { outputName: 'Tanggal', type: 'DATE', role: 'date' },
    { outputName: 'Nilai', type: 'DOUBLE', role: 'measure' },
    { outputName: 'Catatan', type: 'VARCHAR', role: 'dimension' },
  ]);
  assert.equal(rowCount, 1);
  assert.deepEqual(parseDelimited(csv, ','), [
    ['Tanggal', 'Nilai', 'Catatan'],
    ['2024-12-25', '1234.5', 'satu\ndua'],
  ]);
});

test('prepared CSV rejects duplicate output names instead of merging columns', () => {
  const source = [['a', 'b'], ['1', '2']];
  assert.throws(
    () => buildPreparedCsv(source, options(), [
      { outputName: 'Sama', type: 'VARCHAR', role: 'dimension' },
      { outputName: 'Sama', type: 'VARCHAR', role: 'dimension' },
    ]),
    /dipakai lebih dari sekali/,
  );
});

test('a superseded preview request is stale and cannot write state', () => {
  const gate = new RequestGate();
  const first = gate.begin();
  assert.equal(gate.isCurrent(first), true);
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false);
  assert.equal(gate.isCurrent(second), true);
  gate.invalidate();
  assert.equal(gate.isCurrent(second), false);
});
