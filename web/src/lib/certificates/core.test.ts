import { describe, expect, test } from 'vitest';
import { certificatesFromRecords, fitField, parseDelimited, parsePdfText, tableRecords, validateWorkbookArchive, FIELDS } from './core';

describe('certificate records', () => {
  test('absolute header row, roster preamble, and defaults are preserved', () => {
    const rows = tableRecords([
      ['DAFTAR PESERTA'], ['Kegiatan'], ['BATCH 014'], ['NO', 'PERSONAL NUMBER', 'NAMA', 'LOKASI_TANGGAL'], ['1', '7', 'Ani', '']
    ], 4);
    expect(certificatesFromRecords(rows, { event: 'default', footer: 'default footer' })[0]).toEqual(
      expect.objectContaining({ name: 'Ani', event: 'Kegiatan\nBATCH 014', footer: 'default footer', source: 5 })
    );
  });

  test('blank rows can be skipped only when every value is empty; missing names fail', () => {
    expect(tableRecords([['NAMA'], [''], ['Ani']], 1).map(r => r.values.NAMA)).toEqual(['Ani']);
    expect(() => certificatesFromRecords([{ values: { NAMA: ' ' }, source: 3 }], { event: 'x', footer: 'y' })).toThrow(/NAMA kosong/);
    expect(() => tableRecords([['NAMA', 'NAMA'], ['Ani', 'Ani']], 1)).toThrow(/Kolom berulang/);
  });

  test('CSV detects Indonesian delimiter, keeps quoted newlines, and rejects malformed quotes', () => {
    expect(parseDelimited('NAMA;CATATAN\n"Ani; S\nDewi";OK')).toEqual([['NAMA', 'CATATAN'], ['Ani; S\nDewi', 'OK']]);
    expect(() => parseDelimited('NAMA\n"Ani')).toThrow(/belum ditutup/);
    expect(() => parseDelimited('NAMA\nAni"x')).toThrow(/tidak sesuai/);
  });

  test('PDF structured text separates records and rejects duplicate fields without dropping data', () => {
    expect(parsePdfText('NAMA: Ani\nBATCH_LABEL: A\n---\nNAMA: Budi').map(r => r.values.NAMA)).toEqual(['Ani', 'Budi']);
    expect(() => parsePdfText('NAMA: Ani\nNAMA: Budi')).toThrow(/berulang/);
  });

  test('overlong template text is rejected at the matching legacy threshold', () => {
    expect(() => fitField(FIELDS[0], { left: 0, right: 297.75, top: 91.1, bottom: 2000 })).toThrow(/terlalu panjang/);
    expect(fitField(FIELDS[0], { left: 140, right: 157, top: 90, bottom: 101 })).toBe(1);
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
