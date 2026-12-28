import * as XLSX from 'xlsx';
import type { ColumnDefinition, ImportPreviewOptions } from '@sistem-informasi/shared';
import {
  IMPORT_LIMITS,
  buildPreview,
  buildPreparedCsv,
  delimitedSourceRows,
  resolveSheetName,
  worksheetToRows,
  type ImportFormat,
  type PreparedColumn,
  type WorksheetLike,
} from './core';

// The worker owns the transferred source bytes for the duration of one
// request only; the main thread re-reads the File for every reparse, so a
// long-lived worker never pins a source buffer between requests.
const port = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
};

type Request =
  | { id: number; kind: 'preview'; format: ImportFormat; buffer: ArrayBuffer; options: ImportPreviewOptions }
  | { id: number; kind: 'prepare'; format: ImportFormat; buffer: ArrayBuffer; options: ImportPreviewOptions; columns: PreparedColumn[] };

type Response =
  | { id: number; type: 'preview'; sheets?: string[]; sourceColumns: string[]; columns: ColumnDefinition[]; previewRows: string[][]; rowCount: number }
  | { id: number; type: 'prepared'; buffer: ArrayBuffer; rowCount: number }
  | { id: number; type: 'error'; message: string; sheets?: string[] };

function workbookSheetNames(buffer: ArrayBuffer): string[] {
  const workbook = XLSX.read(new Uint8Array(buffer), { type: 'array', bookSheets: true });
  return workbook.SheetNames;
}

function sourceRows(data: Request, knownSheets?: string[]): { rows: string[][]; sheets?: string[] } {
  const bytes = new Uint8Array(data.buffer);
  if (data.format !== 'xlsx') return { rows: delimitedSourceRows(bytes, data.format, data.options) };

  const sheets = knownSheets ?? workbookSheetNames(data.buffer);
  const sheetName = resolveSheetName(sheets, data.options.sheet);
  const workbook = XLSX.read(bytes, { type: 'array', sheets: [sheetName], cellDates: true, cellFormula: true });
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) throw new Error(`Lembar "${sheetName}" tidak ditemukan.`);
  return { rows: worksheetToRows(sheet as unknown as WorksheetLike), sheets };
}

port.onmessage = ({ data }: MessageEvent<Request>) => {
  let response: Response;
  let sheets: string[] | undefined;
  try {
    if (data.format === 'xlsx') sheets = workbookSheetNames(data.buffer);
    const source = sourceRows(data, sheets);
    sheets = source.sheets;
    const { rows } = source;
    if (data.kind === 'preview') {
      const preview = buildPreview(rows, data.options);
      response = { id: data.id, type: 'preview', sheets, ...preview };
      port.postMessage(response);
    } else {
      const { csv, rowCount } = buildPreparedCsv(rows, data.options, data.columns);
      const bytes = new TextEncoder().encode(csv);
      if (bytes.byteLength > IMPORT_LIMITS.maxPreparedBytes) {
        throw new Error('Hasil penyiapan melebihi batas unggah. Pecah berkas terlebih dahulu.');
      }
      response = { id: data.id, type: 'prepared', buffer: bytes.buffer as ArrayBuffer, rowCount };
      port.postMessage(response, [response.buffer]);
    }
  } catch (error) {
    response = {
      id: data.id,
      type: 'error',
      message: error instanceof Error ? error.message : 'Berkas gagal dibaca di browser.',
      ...(sheets ? { sheets } : {}),
    };
    port.postMessage(response);
  }
};
