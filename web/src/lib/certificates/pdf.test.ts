import { describe, expect, test } from 'vitest';
import { pdfPageLines, type PdfTextItem } from './pdf-text';

const item = (str: string, x: number, y = 700, width = 20): PdfTextItem => ({ str, transform: [10, 0, 0, 10, x, y], width, height: 10 });

describe('pdfPageLines', () => {
  test('groups on-line fragments, spaces word gaps, and tabs wide columns', () => {
    expect(pdfPageLines([item('Ani', 10), item('Sari', 35), item('KETERANGAN', 220)])).toEqual(['Ani Sari\tKETERANGAN']);
    expect(pdfPageLines([item('Budi', 10, 680), item('Ani', 10, 700)])).toEqual(['Ani', 'Budi']);
  });

  test('key/value colon syntax is not converted into a table column', () => {
    expect(pdfPageLines([item('NAMA:', 10), item('Ani', 120)])).toEqual(['NAMA: Ani']);
  });
});
