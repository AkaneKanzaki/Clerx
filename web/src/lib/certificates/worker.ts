import * as XLSX from 'xlsx';
import { PDFDocument } from 'pdf-lib';
import { zipSync } from 'fflate';
import { LIMITS, TEMPLATE_SIZE, certificatesFromRecords, mapRoster, outputStem, parseDelimited, parsePdfText, tableRecords, validateWorkbookArchive, type Certificate, type Options, type RecordRow, type Roster } from './core';
import type { WorkerRequest } from './protocol';
import { deferred } from '../deferred.js';

// Only this worker owns workbook buffers and the current ZIP batch.
const port = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((event: MessageEvent) => void) | null };
let source: ArrayBuffer | null = null;
let extension = '';
let pdfText = '';
let roster: Roster | null = null;
let rosterSheet = '';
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
  port.postMessage({ type: 'done', total, parts: part, format: options.format });
  index = 0;
  part = 0;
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
    } else if (data.type === 'inspect' || data.type === 'parse') {
      options = data.options;
      if (rosterSheet !== data.options.sheet) {
        rosterSheet = data.options.sheet;
        roster = null;
      }
      if (extension === 'pdf') {
        try { roster = parsePdfText(pdfText, data.options.headerRow); }
        catch (error) {
          if (data.options.headerRow !== 0) throw error;
          roster = parsePdfText(pdfText, 1);
        }
      }
      if (!roster) {
        if (extension === 'csv') {
          let text: string;
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(source!); }
          catch { throw new Error('CSV harus memakai UTF-8. Simpan ulang sebagai CSV UTF-8.'); }
          roster = { table: parseDelimited(text) };
        } else {
          validateWorkbookArchive(source!);
          const workbook = XLSX.read(source!, { type: 'array', sheets: data.options.sheet, sheetRows: LIMITS.sourceRows + 1, cellFormula: true });
          const sheet = workbook.Sheets[data.options.sheet];
          if (!data.options.sheet || !sheet) throw new Error(`Sheet ${data.options.sheet || '(kosong)'} tidak ditemukan.`);
          roster = { table: worksheetTable(sheet) };
        }
      }
      const mapping = mapRoster(roster, data.options.headerRow, data.options.nameColumn);
      options = { ...data.options, headerRow: mapping.headerRow, nameColumn: mapping.nameColumn };
      const records: RecordRow[] = 'table' in roster ? tableRecords(roster.table, mapping) : roster.records;
      const previewRows: Certificate[] = [];
      const errors: { source: number; message: string }[] = [];
      for (const record of records) {
        try { previewRows.push(...certificatesFromRecords([record], options)); }
        catch (error) { errors.push({ source: record.source, message: error instanceof Error ? error.message.replace(/^Baris\/rekaman\s+\d+:\s*/, '') : 'Data peserta tidak valid.' }); }
      }
      if (!previewRows.length && !errors.length) throw new Error('Tidak ada peserta setelah baris judul.');
      if (records.length > LIMITS.rows) throw new Error(`Maksimal ${LIMITS.rows} peserta per proses. Berkas memuat ${records.length}; pecah berkas terlebih dahulu.`);
      if (data.type === 'inspect') { port.postMessage({ type: 'roster', headerRow: mapping.headerRow, columns: mapping.columns, nameColumn: mapping.nameColumn, rows: previewRows, errors }); return; }
      if (errors.length) throw new Error(`Perbaiki ${errors.length} baris bermasalah sebelum ekspor. Baris ${errors[0]!.source}: ${errors[0]!.message}`);
      rows = previewRows;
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
