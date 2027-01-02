import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { certificatesFromRecords, detectHeaderRow, fitField, mapRoster, parseDelimited, parsePdfText, tableRecords, validateWorkbookArchive, FIELDS, TEMPLATE_SIZE } from './core';

function readTable(table: string[][], row: number) {
  return tableRecords(table, mapRoster({ table }, row));
}

describe('certificate records', () => {
  test('automatically detects the onboarding roster header after its batch preamble', () => {
    const table = [
      ['DAFTAR PESERTA PENDIDIKAN'],
      ['PENDIDIKAN ONBOARDING TELLER'],
      ['BATCH 021/2026'],
      ['Kode Pelatihan', 'Tanggal Self Learning'],
      ['TR-001', '01 s.d 30 Desember 2026'],
      ['LINK KONFIRMASI KEHADIRAN:'],
      [],
      [],
      [],
      ['NO', 'PERSONAL NUMBER', 'NAMA', 'LOKASI_TANGGAL'],
      ['1', 'TEST-001', 'Peserta Uji A', ''],
      ['2', 'TEST-002', 'Peserta Uji B', ''],
    ];
    expect(detectHeaderRow(table)).toBe(10);
    const records = readTable(table, 0);
    expect(records.map(record => record.values.NAMA)).toEqual(['Peserta Uji A', 'Peserta Uji B']);
    expect(records[0]).toMatchObject({ source: 11, values: { BATCH_LABEL: ['PENDIDIKAN ONBOARDING TELLER', 'BATCH 021/2026'].join(String.fromCharCode(10)) } });
  });
  test('absolute header row, roster preamble, and defaults are preserved', () => {
    const rows = readTable([
      ['DAFTAR PESERTA'], ['Kegiatan'], ['BATCH 014'], ['NO', 'PERSONAL NUMBER', 'NAMA', 'LOKASI_TANGGAL'], ['1', '7', 'Ani', '']
    ], 4);
    expect(certificatesFromRecords(rows, { nameColumn: 'NAMA', event: 'default', footer: 'default footer' })[0]).toEqual(
      expect.objectContaining({ name: 'Ani', event: 'Kegiatan\nBATCH 014', footer: 'default footer', source: 5 })
    );
  });

  test('blank rows can be skipped only when every value is empty; missing names fail', () => {
    expect(readTable([['NO', 'NAMA', 'BATCH_LABEL'], ['1', 'Ani', 'Batch'], ['2', '', 'Batch']], 1).map(r => r.values.NAMA)).toEqual(['Ani']);
    const defaults = { nameColumn: 'NAMA', event: 'x', footer: 'y', format: 'pdf' as const };
    expect(() => certificatesFromRecords([{ values: { NAMA: ' ' }, source: 3 }], defaults)).toThrow(/NAMA kosong/);
    expect(() => certificatesFromRecords(readTable([['NO', 'NAMA', 'CATATAN'], ['1', '', 'data peserta']], 1), defaults)).toThrow(/NAMA kosong/);
    expect(() => readTable([['NAMA', 'NAMA'], ['Ani', 'Ani']], 1)).toThrow(/Kolom berulang/);
  });

  test('manual mapping reports an empty selected name without substituting an alternate name field', () => {
    const table = [['NAMA', 'NAME', 'CATATAN'], ['Ani', '', 'informasi peserta']];
    const mapping = mapRoster({ table }, 1, 'NAME');
    expect(() => certificatesFromRecords(tableRecords(table, mapping), {
      nameColumn: mapping.nameColumn, event: '', footer: '',
    })).toThrow(/2: NAME kosong/);
  });

  test('manual mapping resolves competing names and preserves batch and footer overrides', () => {
    const table = [['Kegiatan'], ['Nama', 'Name', 'Penerima', 'BATCH_LABEL', 'LOKASI_TANGGAL'], ['A', 'B', 'C', 'Batch 21', 'Lokasi']];
    expect(mapRoster({ table }, 2).nameColumn).toBe('');
    const mapping = mapRoster({ table }, 2, 'PENERIMA');
    expect(certificatesFromRecords(tableRecords(table, mapping), { nameColumn: mapping.nameColumn, event: 'x', footer: 'y' }))
      .toEqual([{ source: 3, name: 'C', event: 'Batch 21', footer: 'Lokasi' }]);
  });

  test('a missing mapped name in a structured PDF reports its source instead of using a different field', () => {
    const roster = parsePdfText('PENERIMA: A\n---\nNAMA: B');
    if (!('records' in roster)) throw new Error('Expected structured PDF records');
    const { nameColumn } = mapRoster(roster, 0, 'PENERIMA');
    expect(() => certificatesFromRecords(roster.records, { nameColumn, event: '', footer: '' })).toThrow(/3: PENERIMA kosong/);
  });

  test('CSV detects Indonesian delimiter, keeps quoted newlines, and rejects malformed quotes', () => {
    expect(parseDelimited('NAMA;CATATAN\n"Ani; S\nDewi";OK')).toEqual([['NAMA', 'CATATAN'], ['Ani; S\nDewi', 'OK']]);
    expect(() => parseDelimited('NAMA\n"Ani')).toThrow(/belum ditutup/);
    expect(() => parseDelimited('NAMA\nAni"x')).toThrow(/tidak sesuai/);
  });

  test('PDF structured text separates records and rejects duplicate fields without dropping data', () => {
    expect(parsePdfText('NAMA: Ani\nBATCH_LABEL: A\n---\nNAMA: Budi')).toMatchObject({ records: [
      { values: { NAMA: 'Ani', BATCH_LABEL: 'A' } }, { values: { NAMA: 'Budi' } },
    ] });
    expect(() => parsePdfText('NAMA: Ani\nNAMA: Budi')).toThrow(/berulang/);
  });

  test('keeps the supplied PNG template at its native dimensions', () => {
    const png = readFileSync(new URL('./assets/Template.png', import.meta.url));
    expect(png.readUInt32BE(16)).toBe(TEMPLATE_SIZE.width);
    expect(png.readUInt32BE(20)).toBe(TEMPLATE_SIZE.height);
    expect(TEMPLATE_SIZE).toEqual({ width: 1240, height: 886 });
  });

  test('fits text within the PNG template field bounds', () => {
    expect(() => fitField(FIELDS[0], { left: 0, right: 2000, top: 380, bottom: 400 })).toThrow(/terlalu panjang/);
    expect(fitField(FIELDS[0], { left: 615, right: 625, top: 380, bottom: 400 })).toBe(1);
  });

  test('declared XLSX expanded size is checked before parser allocation', () => {
    const buffer = new ArrayBuffer(68 + 22);
    const view = new DataView(buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint32(22, 0x02014b50, true);
    view.setUint32(22 + 24, 41 * 1024 * 1024, true);
    view.setUint32(68, 0x06054b50, true);
    view.setUint16(68 + 10, 1, true);
    view.setUint32(68 + 16, 22, true);
    expect(() => validateWorkbookArchive(buffer)).toThrow(/40 MiB/);
  });
});
