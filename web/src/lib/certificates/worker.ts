import * as XLSX from 'xlsx';
import { PDFDocument } from 'pdf-lib';
import { zipSync } from 'fflate';
import { LIMITS, TEMPLATE_SIZE, certificatesFromRecords, outputStem, parseDelimited, parsePdfText, tableRecords, validateWorkbookArchive, type Certificate, type Options } from './core';
import type { WorkerRequest } from './protocol';
import { deferred } from '../deferred.js';

// Only this worker owns workbook buffers and the current ZIP batch.
const port = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((event: MessageEvent) => void) | null };
let source: ArrayBuffer | null = null;
let extension = '';
let pdfText = '';
let rows: Certificate[] = [];
let options: Options;
let files: Record<string, Uint8Array> = Object.create(null);
let mergedPdf: PDFDocument | null = null;
let batchBytes = 0, batchCount = 0, part = 0, index = 0;
let resume: (() => void) | null = null;

function worksheetTable(sheet: XLSX.WorkSheet): string[][] {
  const ref = sheet['!fullref'] || sheet['!ref'];
  if (!ref) return [];
  const range = XLSX.utils.decode_range(ref);
  if (range.e.r >= LIMITS.sourceRows || range.e.c >= LIMITS.columns) throw new Error(`Sheet melebihi ${LIMITS.sourceRows} baris sumber atau ${LIMITS.columns} kolom. Hapus baris/kolom berlebih atau pecah berkas.`);
  // Absolute worksheet row numbers are retained even when its used range starts below A1.
  const table: string[][] = [];
  for (let row = 0; row <= range.e.r; row++) {
    const cells: string[] = [];
    for (let column = 0; column <= range.e.c; column++) {
      const cell = sheet[XLSX.utils.encode_cell({ r: row, c: column })];
      if (cell?.t === 'e') throw new Error(`Sheet baris ${row + 1}, kolom ${column + 1}: sel berisi kesalahan rumus.`);
      if (cell?.f && cell.v == null) throw new Error(`Sheet baris ${row + 1}, kolom ${column + 1}: rumus belum memiliki hasil. Simpan ulang workbook di aplikasi spreadsheet.`);
      cells.push(cell ? XLSX.utils.format_cell(cell) : '');
    }
    table.push(cells);
  }
  return table;
}

async function flushBatch(): Promise<void> {
  if (!batchCount) return;
  const bytes = zipSync(files, { level: 0 });
  files = Object.create(null);
  batchBytes = 0;
  const count = batchCount;
  batchCount = 0;
  part++;
  const { promise, resolve } = deferred<void>();
  resume = resolve;
  port.postMessage({ type: 'archive', buffer: bytes.buffer, part, count, completed: index, total: rows.length }, [bytes.buffer]);
  await promise;
}

function requestRender(): void {
  port.postMessage({ type: 'render', row: rows[index], index, total: rows.length });
}

async function acceptPng(buffer: ArrayBuffer): Promise<void> {
  const png = new Uint8Array(buffer);
  if (options.format !== 'png') {
    mergedPdf ??= await PDFDocument.create();
    const image = await mergedPdf.embedPng(png);
    const page = mergedPdf.addPage([TEMPLATE_SIZE.width / 200 * 72, TEMPLATE_SIZE.height / 200 * 72]);
    page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  }
  if (options.format !== 'pdf') {
    const next: Record<string, Uint8Array> = { [`${outputStem(rows[index].name, index)}.png`]: png };
    const size = Object.values(next).reduce((sum, bytes) => sum + bytes.byteLength, 0);
    if (size > LIMITS.batchBytes) throw new Error(`Sertifikat ${index + 1} melebihi batas unduhan 16 MiB.`);
    if (batchCount && batchBytes + size > LIMITS.batchBytes) await flushBatch();
    Object.assign(files, next);
    batchBytes += size;
    batchCount++;
  }
  index++;
  port.postMessage({ type: 'progress', completed: index, total: rows.length });
  if (options.format !== 'pdf' && (batchCount >= LIMITS.batchCount || index === rows.length)) await flushBatch();
  if (index < rows.length) { requestRender(); return; }
  const total = index;
  if (mergedPdf) {
    const bytes = await mergedPdf.save();
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const { promise, resolve } = deferred<void>();
    resume = resolve;
    port.postMessage({ type: 'pdf', buffer: copy, total }, [copy]);
    await promise;
    mergedPdf = null;
  }
  rows = [];
  source = null;
  pdfText = '';
  port.postMessage({ type: 'done', total, parts: part, format: options.format });
}

port.onmessage = async ({ data }: MessageEvent<WorkerRequest>) => {
  try {
    if (data.type === 'resume') { const resolve = resume; resume = null; resolve?.(); return; }
    if (data.type === 'load') {
      source = data.buffer;
      extension = data.extension;
      pdfText = data.text ?? '';
      let sheets: string[] = [];
      if (extension === 'xlsx' || extension === 'xls') {
        validateWorkbookArchive(source!);
        const workbook = XLSX.read(source!, { type: 'array', bookSheets: true, bookProps: true });
        sheets = workbook.SheetNames;
        if (!sheets.length) throw new Error('Workbook tidak memiliki sheet.');
      }
      port.postMessage({ type: 'loaded', sheets });
    } else if (data.type === 'parse') {
      options = data.options;
      let records;
      if (extension === 'pdf') records = parsePdfText(pdfText, options.headerRow);
      else if (extension === 'csv') {
        let text: string;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(source!); }
        catch { throw new Error('CSV harus memakai UTF-8. Simpan ulang sebagai CSV UTF-8.'); }
        records = tableRecords(parseDelimited(text), options.headerRow);
      } else {
        const workbook = XLSX.read(source!, { type: 'array', sheets: options.sheet, sheetRows: LIMITS.sourceRows + 1, cellFormula: true });
        const sheet = workbook.Sheets[options.sheet];
        if (!options.sheet || !sheet) throw new Error(`Sheet ${options.sheet || '(kosong)'} tidak ditemukan.`);
        records = tableRecords(worksheetTable(sheet), options.headerRow);
      }
      rows = certificatesFromRecords(records, options);
      source = null;
      pdfText = '';
      port.postMessage({ type: 'parsed', rows });
    } else if (data.type === 'start') {
      requestRender();
    } else if (data.type === 'png') {
      await acceptPng(data.buffer);
    }
  } catch (error) {
    port.postMessage({ type: 'error', message: error instanceof Error ? error.message : 'Pemrosesan sertifikat gagal.' });
  }
};
