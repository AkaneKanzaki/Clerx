import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { parse } from 'csv-parse';
import ExcelJS from 'exceljs';
import yauzl from 'yauzl';
import type { ColumnDefinition, ImportPreviewOptions, ImportConfirm } from '@sistem-informasi/shared';
import { HttpError } from './errors.js';

const MAX_COLUMNS = 500;
const MAX_CELL = 16_384;
const MAX_RECORD = 1024 * 1024;
const EMPTY_SCALAR_PLACEHOLDER = /^(?:-|–|—|n\/a|na|null|nil)$/i;
export function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new HttpError(409, 'Pekerjaan dibatalkan');
}

/** Check actual inflated bytes before ExcelJS caches styles and shared strings. */
export async function validateWorkbook(path: string, signal?: AbortSignal): Promise<void> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.open(path, { lazyEntries: true, autoClose: false }, (error, value) => error ? reject(error) : resolve(value!)));
  let total = 0;
  let entries = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName.endsWith('/')) { zip.readEntry(); return; }
        void (async () => {
          cancelled(signal);
          if (++entries > 10_000 || entry.generalPurposeBitFlag & 1) throw new HttpError(400, 'Arsip XLSX tidak didukung');
          const limit = /sharedStrings\.xml$/i.test(entry.fileName) ? 16 * 1024 * 1024
            : /styles\.xml$/i.test(entry.fileName) ? 4 * 1024 * 1024 : 256 * 1024 * 1024;
          if (entry.uncompressedSize > limit || total + entry.uncompressedSize > 256 * 1024 * 1024) throw new HttpError(413, 'Isi XLSX terlalu besar');
          const stream = await new Promise<NodeJS.ReadableStream>((res, rej) => zip.openReadStream(entry, (error, value) => error ? rej(error) : res(value!)));
          let bytes = 0;
          for await (const chunk of stream) {
            cancelled(signal);
            bytes += Buffer.byteLength(chunk);
            total += Buffer.byteLength(chunk);
            if (bytes > limit || total > 256 * 1024 * 1024) throw new HttpError(413, 'Isi XLSX terlalu besar');
          }
          zip.readEntry();
        })().catch(reject);
      });
      zip.readEntry();
    });
  } finally { zip.close(); }
}

function xmlAttribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return match?.[1] ?? match?.[2];
}

function decodeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (_match, name: string, decimal?: string, hex?: string) => {
    if (decimal) return String.fromCodePoint(Number(decimal));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()] ?? _match;
  });
}

async function zipText(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<string> {
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value!)));
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 2 * 1024 * 1024) throw new HttpError(413, 'Metadata XLSX terlalu besar');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * ExcelJS assumes workbook.xml precedes worksheets in the archive. ZIP entry
 * order is not guaranteed, so load the small workbook/relationships parts
 * first and seed the reader's model.
 */
async function workbookSheets(path: string): Promise<Array<{ name: string; rId: string }>> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.open(path, { lazyEntries: true, autoClose: false }, (error, value) => error ? reject(error) : resolve(value!)));
  let workbookXml: string | undefined;
  let relationshipsXml: string | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName === 'xl/workbook.xml' || entry.fileName === 'xl/_rels/workbook.xml.rels') {
          void zipText(zip, entry).then((text) => {
            if (entry.fileName === 'xl/workbook.xml') workbookXml = text;
            else relationshipsXml = text;
            zip.readEntry();
          }).catch(reject);
        } else zip.readEntry();
      });
      zip.readEntry();
    });
  } finally { zip.close(); }
  if (!workbookXml || !relationshipsXml) throw new HttpError(400, 'Berkas XLSX tidak memiliki metadata lembar kerja');
  const targets = new Map<string, string>();
  for (const tag of relationshipsXml.match(/<Relationship\b[^>]*>/g) ?? []) {
    const id = xmlAttribute(tag, 'Id');
    const target = xmlAttribute(tag, 'Target');
    if (id && target) targets.set(id, target);
  }
  const sheets: Array<{ name: string; rId: string }> = [];
  for (const tag of workbookXml.match(/<sheet\b[^>]*>/g) ?? []) {
    const name = xmlAttribute(tag, 'name');
    const rId = xmlAttribute(tag, 'r:id');
    if (name && rId && targets.has(rId)) sheets.push({ name: decodeXml(name), rId });
  }
  if (!sheets.length) throw new HttpError(400, 'Berkas XLSX tidak memiliki lembar kerja');
  return sheets;
}

function cellValue(value: ExcelJS.CellValue): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    if ('result' in value) return cellValue(value.result as ExcelJS.CellValue);
    if ('richText' in value) return value.richText.map(part => part.text).join('');
    if ('text' in value) return value.text;
    if ('error' in value) return value.error;
    return null;
  }
  return value ?? null;
}

export async function* sourceRows(path: string, filename: string, options: ImportPreviewOptions, signal?: AbortSignal, sheets?: string[]): AsyncGenerator<unknown[]> {
  if (extname(filename).toLowerCase() === '.xlsx') {
    await validateWorkbook(path, signal);
    const metadata = await workbookSheets(path);
    if (options.sheet && !metadata.some((sheet) => sheet.name === options.sheet)) {
      throw new HttpError(400, `Lembar kerja tidak ditemukan: ${options.sheet}`);
    }
    if (sheets) sheets.push(...metadata.map((sheet) => sheet.name));
    const input = createReadStream(path);
    const workbook = new ExcelJS.stream.xlsx.WorkbookReader(input, { entries: 'emit', worksheets: 'emit', sharedStrings: 'cache', styles: 'cache', hyperlinks: 'ignore' });
    // Seed sheet names/ids before iteration; ExcelJS can see a worksheet entry first.
    workbook.model = { sheets: metadata.map((sheet, index) => ({ name: sheet.name, id: index + 1, state: 'visible', rId: sheet.rId })) } as never;
    let selected = false;
    try {
      for await (const sheet of workbook) {
        cancelled(signal);
        const sheetName = 'name' in sheet ? sheet.name : undefined;
        if (typeof sheetName !== 'string') throw new HttpError(500, 'Nama lembar kerja tidak terbaca');
        const use = options.sheet ? sheetName === options.sheet : !selected;
        if (use) selected = true;
        for await (const row of sheet) {
          cancelled(signal);
          if (!use) continue;
          if (row.cellCount > MAX_COLUMNS) throw new HttpError(400, 'Maksimal 500 kolom');
          const values: unknown[] = [];
          for (let i = 1; i <= row.cellCount; i++) values.push(cellValue(row.getCell(i).value));
          yield values;
        }
      }
      if (!selected) throw new HttpError(400, 'Lembar kerja tidak ditemukan');
    } finally { input.destroy(); }
    return;
  }
  const input = createReadStream(path, { encoding: options.encoding === 'utf-8' ? 'utf8' : options.encoding === 'utf-16le' ? 'utf16le' : 'latin1' });
  const parser = parse({ delimiter: options.delimiter, bom: true, relax_column_count: true, skip_empty_lines: true, max_record_size: MAX_RECORD });
  const onError = (error: Error) => parser.destroy(error);
  input.on('error', onError);
  input.pipe(parser);
  try {
    for await (const row of parser) {
      cancelled(signal);
      if (row.length > MAX_COLUMNS) throw new HttpError(400, 'Maksimal 500 kolom');
      yield row;
    }
  } finally { input.destroy(); parser.destroy(); }
}

export function sourceHeaders(row: unknown[], hasHeader: boolean): string[] {
  const names = row.map((value, index) => hasHeader ? String(value ?? '').trim() || `Kolom ${index + 1}` : `Kolom ${index + 1}`);
  const seen = new Set<string>();
  return names.map((name, index) => {
    if (name.length > 256) throw new HttpError(400, 'Nama kolom terlalu panjang');
    const base = name.startsWith('_') ? `Kolom ${index + 1} ${name}` : name;
    let result = base;
    for (let suffix = 2; seen.has(result.toLocaleLowerCase('en-US')); suffix++) result = `${base.slice(0, 248)} (${suffix})`;
    seen.add(result.toLocaleLowerCase('en-US'));
    return result;
  });
}

function dateValue(text: string, options: ImportPreviewOptions, timestamp: boolean): string {
  let iso = text;
  if (options.dateFormat === 'DD-MM-YYYY' || options.dateFormat === 'DD/MM/YYYY' || (options.dateFormat === 'auto' && /^\d{2}[-/]\d{2}[-/]\d{4}$/.test(text))) {
    const separator = options.dateFormat === 'DD-MM-YYYY' ? '-' : options.dateFormat === 'DD/MM/YYYY' ? '/' : '[-/]';
    const match = new RegExp(`^(\\d{2})${separator}(\\d{2})${separator}(\\d{4})$`).exec(text);
    if (!match) throw new Error('Tanggal tidak sesuai format');
    iso = `${match[3]}-${match[2]}-${match[1]}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(iso)) throw new Error('Tanggal tidak valid');
  const date = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : /(?:Z|[+-]\d{2}:\d{2})$/.test(iso) ? iso : `${iso.replace(' ', 'T')}Z`);
  // Calendar overflow (e.g. February 30) must not silently roll into March.
  const calendar = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== iso.slice(0, 10)) throw new Error('Tanggal tidak valid');
  return timestamp ? date.toISOString() : iso.slice(0, 10);
}

export function convertValue(value: unknown, column: ColumnDefinition, options: ImportPreviewOptions): string | number | boolean | null {
  const text = value === null || value === undefined ? '' : String(value).trim();
  const nullableScalar = column.type !== 'VARCHAR';
  if (!text || (nullableScalar && EMPTY_SCALAR_PLACEHOLDER.test(text))) {
    if (column.required) throw new Error('Nilai wajib diisi');
    return null;
  }
  if (text.length > MAX_CELL) throw new Error('Nilai melebihi 16384 karakter');
  if (column.type === 'VARCHAR') return String(value);
  if (column.type === 'DATE' || column.type === 'TIMESTAMP') return dateValue(text, options, column.type === 'TIMESTAMP');
  if (column.type === 'BOOLEAN') {
    if (/^(true|1|yes|ya)$/i.test(text)) return true;
    if (/^(false|0|no|tidak)$/i.test(text)) return false;
    throw new Error('Boolean tidak valid');
  }
  const numeric = options.decimalSeparator === ',' ? text.replace(',', '.') : text;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(numeric)) throw new Error('Angka tidak valid');
  const number = Number(numeric);
  if (!Number.isFinite(number) || (column.type === 'BIGINT' && !Number.isSafeInteger(number))) throw new Error('Angka di luar batas atau bukan bilangan bulat');
  return number;
}

export function mapColumns(headers: string[], columns: ColumnDefinition[]): number[] {
  const names = new Set<string>();
  for (const column of columns) {
    if (column.name.startsWith('_') || names.has(column.name.toLowerCase())) throw new HttpError(400, 'Nama kolom harus unik dan tidak diawali garis bawah');
    names.add(column.name.toLowerCase());
  }
  if (!columns.some(column => column.role !== 'ignore')) throw new HttpError(400, 'Pilih minimal satu kolom');
  if (columns.length === headers.length) return columns.map((_, index) => index);
  const mapping = columns.map(column => headers.indexOf(column.name));
  if (mapping.some(index => index < 0) || columns.length > headers.length) throw new HttpError(400, 'Kolom yang diganti nama harus mempertahankan urutan sumber; gunakan Abaikan untuk menghapus kolom');
  return mapping;
}

export async function previewFile(path: string, filename: string, options: ImportPreviewOptions, signal?: AbortSignal) {
  const sheets: string[] = [];
  let headers: string[] | undefined;
  const sample: unknown[][] = [];
  let index = 0;
  let bytes = 0;
  for await (const row of sourceRows(path, filename, options, signal, sheets)) {
    if (++index < options.headerRow) continue;
    if (!headers) {
      headers = sourceHeaders(row, options.hasHeader);
      if (options.hasHeader) continue;
    }
    if (sample.length < 20) {
      const length = Buffer.byteLength(JSON.stringify(row));
      if (bytes + length <= 512 * 1024) { sample.push(row); bytes += length; }
    }
    // Read through XLSX to discover sheet names; CSV previews stop after their bounded sample.
    if (sample.length >= 20 && extname(filename).toLowerCase() !== '.xlsx') break;
  }
  if (!headers?.length) throw new HttpError(400, 'Berkas tidak memiliki baris judul');
  const columns = headers.map((name, ordinal): ColumnDefinition => {
    const values = sample.map(row => row[ordinal]).filter(value => value !== null && value !== undefined && String(value).trim());
    let type: ColumnDefinition['type'] = 'VARCHAR';
    for (const candidate of ['DATE', 'BIGINT', 'DOUBLE', 'BOOLEAN'] as const) {
      if (values.length && values.every(value => { try { convertValue(value, { name, type: candidate, role: 'dimension', required: false }, options); return true; } catch { return false; } })) { type = candidate; break; }
    }
    const role = /^(id|kode)(\b|_)/i.test(name) ? 'id' : type === 'DATE' ? 'date' : type === 'DOUBLE' || type === 'BIGINT' ? 'measure' : 'dimension';
    return { name, type, role, required: false };
  });
  return { columns, preview: sample.map(row => Object.fromEntries(headers!.map((name, i) => [name, row[i] ?? null]))), ...(sheets.length ? { sheets } : {}) };
}

export function validateImportSchema(spec: ImportConfirm): void {
  mapColumns(spec.columns.map(column => column.name), spec.columns);
  if (new Set(spec.keys).size !== spec.keys.length) throw new HttpError(400, 'Kunci impor harus unik');
  if (spec.dateColumn && !spec.columns.some(column => column.name === spec.dateColumn && column.role !== 'ignore' && (column.type === 'DATE' || column.type === 'TIMESTAMP'))) throw new HttpError(400, 'Kolom tanggal harus bertipe DATE atau TIMESTAMP');
}
