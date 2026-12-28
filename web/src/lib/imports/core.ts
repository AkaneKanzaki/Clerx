import type { ColumnDefinition, ImportPreviewOptions } from '@sistem-informasi/shared';

/**
 * Pure, worker-independent import parsing. Everything here is unit-testable
 * in Node: delimited text, header handling, type inference, date/decimal
 * normalization, worksheet row extraction, and prepared-CSV building.
 *
 * Limits are explicit and conservative for a browser worker: violating them
 * is a hard error, never a silent truncation.
 */
export const IMPORT_LIMITS = {
  /** Original selected file may not exceed this size in the browser. */
  maxFileBytes: 25 * 1024 * 1024,
  /** Data rows (excluding any rows before the header row). */
  maxRows: 200_000,
  maxColumns: 500,
  /** Rows returned to the UI for the sample table. */
  previewRows: 20,
  /** Non-empty values sampled per column for type inference. */
  sampleRows: 100,
  /** Prepared CSV handed to tus must stay below the server upload ceiling. */
  maxPreparedBytes: 100 * 1024 * 1024,
} as const;

const MAX_PARSED_ROWS = IMPORT_LIMITS.maxRows + 10_000;

export type ImportFormat = 'csv' | 'tsv' | 'xlsx';

export function formatOfFile(name: string, mime = ''): ImportFormat | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.xlsx') || mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (lower.endsWith('.tsv') || mime === 'text/tab-separated-values') return 'tsv';
  if (lower.endsWith('.csv') || mime === 'text/csv') return 'csv';
  return null;
}

export function assertBrowserFileSize(size: number): void {
  if (!size) throw new Error('Berkas kosong. Pilih berkas yang berisi data.');
  if (size > IMPORT_LIMITS.maxFileBytes) {
    throw new Error(`Berkas melebihi batas browser ${Math.round(IMPORT_LIMITS.maxFileBytes / 1024 / 1024)} MiB. Pecah berkas atau hapus baris/kolom berlebih, lalu coba lagi.`);
  }
}

/**
 * Transport options sent to the server for the prepared CSV. The worker has
 * already produced UTF-8 comma CSV with ISO dates and dot decimals, a header
 * in row 1, and no worksheet, so these are the only honest values.
 */
export const NORMALIZED_TRANSPORT_OPTIONS: ImportPreviewOptions = {
  encoding: 'utf-8',
  delimiter: ',',
  hasHeader: true,
  headerRow: 1,
  dateFormat: 'auto',
  decimalSeparator: '.',
};

// ── Delimited text ──────────────────────────────────────────────────────────

/**
 * RFC-4180-style parser: quoted fields may contain the delimiter, doubled
 * quotes, and embedded newlines; CRLF, LF, and CR row endings all work.
 * Cells are preserved verbatim (no trimming), and every row is returned.
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let quotedField = false;
  let atFieldStart = true;

  const endRow = () => {
    row.push(field);
    rows.push(row);
    if (rows.length > MAX_PARSED_ROWS) {
      throw new Error(`Jumlah baris melebihi batas ${IMPORT_LIMITS.maxRows} baris data. Pecah berkas terlebih dahulu.`);
    }
    row = [];
    field = '';
    quotedField = false;
    atFieldStart = true;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      quotedField = true;
      atFieldStart = false;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      quotedField = false;
      atFieldStart = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else {
      field += ch;
      atFieldStart = false;
    }
  }
  if (inQuotes) {
    throw new Error(`Tanda kutip tidak tertutup pada baris ${rows.length + 1}. Periksa kembali berkasnya.`);
  }
  if (field !== '' || row.length > 0 || quotedField) endRow();
  return rows;
}

/** Quote only when needed; embedded quotes are doubled. */
export function formatDelimited(rows: readonly (readonly string[])[], delimiter = ','): string {
  const cell = (value: string) =>
    value.includes(delimiter) || value.includes('"') || value.includes('\n') || value.includes('\r')
      ? `"${value.replaceAll('"', '""')}"`
      : value;
  return rows.map((r) => r.map(cell).join(delimiter)).join('\n') + (rows.length ? '\n' : '');
}

export function decodeImportText(bytes: Uint8Array, encoding: ImportPreviewOptions['encoding']): string {
  const label = encoding === 'latin1' ? 'windows-1252' : encoding;
  try {
    return new TextDecoder(label, { fatal: encoding === 'utf-8' }).decode(bytes);
  } catch {
    throw new Error('Berkas tidak terbaca dengan pengodean terpilih. Coba pengodean lain pada "Cara membaca berkas".');
  }
}

// ── Headers & table extraction ──────────────────────────────────────────────

/** Prefer the explicit calendar date over a month-label date when both exist. */
export function defaultDateColumn(columns: readonly ColumnDefinition[]): string | null {
  const dates = columns.filter(column => column.role === 'date');
  return dates.find(column => normalizeHeaderName(column.name) === 'tanggal')?.name ?? dates[0]?.name ?? null;
}

/**
 * Predictable source names: trimmed; an empty header becomes `column_<n>`
 * (1-based position); a duplicate gets `_2`, `_3`, … appended until unique,
 * including against names generated earlier in the same pass.
 */
export function normalizeSourceHeaders(rawHeaders: readonly string[]): string[] {
  const seen = new Set<string>();
  return rawHeaders.map((raw, i) => {
    let name = raw.trim() || `column_${i + 1}`;
    if (seen.has(name)) {
      let n = 2;
      while (seen.has(`${name}_${n}`)) n++;
      name = `${name}_${n}`;
    }
    seen.add(name);
    return name;
  });
}

function normalizeHeaderName(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const REPORT_HEADER_NAMES = new Set([
  'Bulan', 'Tanggal', 'Kopro', 'Kode Pelatihan', 'Nama Program', 'Classkeeper', 'Anggaran', 'ATK',
  'Catering', 'Honor', 'Status Honor', 'Lainnya', 'Penginapan', 'Provider', 'SPJ', 'Sewa', 'Uang Saku',
  'Status Uang Saku', 'Grand Total', 'Keterangan', 'B Honor', 'B Uang Saku', 'Catatan LIO',
].map(normalizeHeaderName));

function isKnownReportHeader(cells: readonly string[]): boolean {
  return cells.reduce((count, cell) => count + Number(REPORT_HEADER_NAMES.has(normalizeHeaderName(cell))), 0) >= 8;
}

/**
 * Guess the first row of the actual table after title/metadata preambles.
 * A multi-column row must be followed by at least one more nonblank row with
 * the same effective width. Among those stable runs, prefer the widest table
 * and then the longest run; single-column title rows do not win over a table.
 * Returns a 1-based row number so 0 can remain the client-side auto sentinel.
 */
export function detectHeaderRow(sourceRows: readonly (readonly string[])[]): number {
  const rows = sourceRows.slice(0, 200).map((cells, index) => {
    let width = cells.length;
    while (width > 0 && String(cells[width - 1] ?? '').trim() === '') width--;
    return { index, width, cells: cells.slice(0, width).map(cell => String(cell ?? '').trim()) };
  }).filter(row => row.width > 0);
  if (!rows.length) throw new Error('Berkas tidak berisi baris data.');

  const semanticCandidates = rows.filter((row, index) => row.width > 1 && rows[index + 1] !== undefined && rows[index + 1]!.width > 1);
  let bestReportHeader: { index: number; matches: number } | undefined;
  for (const row of semanticCandidates) {
    const matches = row.cells.reduce((total, value) => total + Number(REPORT_HEADER_NAMES.has(normalizeHeaderName(value))), 0);
    if (matches >= 3 && (!bestReportHeader || matches > bestReportHeader.matches)) {
      bestReportHeader = { index: row.index, matches };
    }
  }
  if (bestReportHeader) return bestReportHeader.index + 1;

  const maxWidth = Math.max(...rows.map(row => row.width));
  const tolerance = Math.max(1, Math.ceil(maxWidth * 0.1));
  const minTableWidth = Math.max(2, maxWidth - tolerance);
  const headerTerms = /(^|[^\p{L}\p{N}])(tanggal|date|kode|code|nama|name|status|honor|uang|saku|pelatihan|training|keterangan|description|jumlah|amount|program|peserta|participant|batch|classkeeper)([^\p{L}\p{N}]|$)/iu;
  const candidates = rows.filter((row, index) =>
    row.width >= minTableWidth && rows[index + 1] !== undefined && rows[index + 1]!.width >= minTableWidth);

  if (candidates.length) {
    const score = (row: typeof candidates[number]) => {
      const nonEmpty = row.cells.filter(Boolean);
      const semantic = nonEmpty.reduce((count, value) => count + Number(headerTerms.test(value)), 0);
      const unique = new Set(nonEmpty.map(value => value.toLocaleLowerCase())).size;
      const uniqueness = nonEmpty.length ? unique / nonEmpty.length : 0;
      const meaningful = nonEmpty.filter(value => /[\p{L}]{2}/u.test(value)).length;
      return semantic * 100 + uniqueness * 10 + meaningful / Math.max(nonEmpty.length, 1);
    };
    let best = candidates[0]!;
    for (const candidate of candidates.slice(1)) {
      if (score(candidate) > score(best)) best = candidate;
    }
    return best.index + 1;
  }

  let best: { index: number; width: number; length: number } | undefined;
  for (let i = 0; i < rows.length;) {
    const first = rows[i]!;
    let end = i + 1;
    while (end < rows.length && rows[end]!.width === first.width) end++;
    const length = end - i;
    if (first.width > 1 && length >= 2 && (
      !best || first.width > best.width ||
      (first.width === best.width && length > best.length) ||
      (first.width === best.width && length === best.length && first.index < best.index)
    )) best = { index: first.index, width: first.width, length };
    i = end;
  }
  return (best?.index ?? rows[0]!.index) + 1;
}

export interface ExtractedTable {
  /** Raw header cells (unnormalized), trimmed of trailing empty cells. */
  rawHeaders: string[];
  rows: string[][];
  /** 0-based index of the header row inside the source rows. */
  headerIndex: number;
}

export function extractTable(
  sourceRows: readonly (readonly string[])[],
  options: Pick<ImportPreviewOptions, 'hasHeader' | 'headerRow'>,
): ExtractedTable {
  const headerIndex = options.hasHeader
    ? options.headerRow === 0 ? detectHeaderRow(sourceRows) - 1 : options.headerRow - 1
    : -1;
  if (sourceRows.length === 0) throw new Error('Berkas tidak berisi baris data.');
  if (headerIndex >= sourceRows.length) {
    throw new Error(`Nomor baris judul ${options.headerRow} berada di luar berkas (${sourceRows.length} baris terbaca).`);
  }
  const dataStart = headerIndex + 1;
  if (sourceRows.length - dataStart > IMPORT_LIMITS.maxRows) {
    throw new Error(`Jumlah baris data melebihi batas ${IMPORT_LIMITS.maxRows} baris. Pecah berkas terlebih dahulu.`);
  }

  let rawHeaders: string[];
  if (options.hasHeader) {
    rawHeaders = [...sourceRows[headerIndex]!];
    if (options.headerRow === 0 && !isKnownReportHeader(rawHeaders)) {
      const sampleEnd = Math.min(sourceRows.length, dataStart + IMPORT_LIMITS.previewRows);
      const tableWidth = Math.max(rawHeaders.length, ...sourceRows.slice(dataStart, sampleEnd).map(row => {
        let width = row.length;
        while (width > 0 && String(row[width - 1] ?? '').trim() === '') width--;
        return width;
      }));
      if (tableWidth - rawHeaders.length <= Math.max(1, Math.ceil(tableWidth * 0.1))) {
        rawHeaders.push(...Array.from({ length: tableWidth - rawHeaders.length }, (_, index) => `column_${rawHeaders.length + index + 1}`));
      }
    }
  } else {
    const width = Math.max(...sourceRows.slice(dataStart).map((r) => r.length), 0);
    rawHeaders = Array.from({ length: width }, () => '');
  }
  while (rawHeaders.length > 1 && rawHeaders[rawHeaders.length - 1]!.trim() === '') rawHeaders.pop();
  if (rawHeaders.length > IMPORT_LIMITS.maxColumns) {
    throw new Error(`Jumlah kolom melebihi batas ${IMPORT_LIMITS.maxColumns} kolom. Hapus kolom berlebih terlebih dahulu.`);
  }
  const width = rawHeaders.length;

  const rows: string[][] = [];
  for (let i = dataStart; i < sourceRows.length; i++) {
    const source = sourceRows[i]!;
    for (let c = width; c < source.length; c++) {
      if (source[c]!.trim() !== '') {
        throw new Error(`Baris ${i + 1} memiliki isi di kolom ${c + 1}, di luar ${width} kolom judul. Periksa nomor baris judul atau pemisah kolomnya.`);
      }
    }
    const cells = Array.from({ length: width }, (_, c) => source[c] ?? '');
    if (cells.every((v) => v.trim() === '')) continue; // blank lines carry no data
    rows.push(cells);
  }
  return { rawHeaders, rows, headerIndex };
}

// ── Dates ───────────────────────────────────────────────────────────────────

export interface ParsedDate { iso: string; kind: 'date' | 'datetime' }

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * Recognizes ISO dates/datetimes and day-first `DD-MM-YYYY` / `DD/MM/YYYY`
 * (optionally with a time), honoring an explicit dateFormat selection.
 * Returns an ISO string, or null when the value is not a real calendar date.
 */
export function parseDateValue(value: string, dateFormat: ImportPreviewOptions['dateFormat'] = 'auto'): ParsedDate | null {
  const s = value.trim();
  if (!s) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (iso) {
    const [, y, m, d, hh, mm, ss, tz] = iso;
    if (!validDate(+y!, +m!, +d!)) return null;
    const date = `${y}-${m}-${d}`;
    if (hh === undefined) return { iso: date, kind: 'date' };
    if (+hh > 23 || +mm > 59 || (ss !== undefined && +ss > 59)) return null;
    return { iso: `${date}T${hh}:${mm}:${ss ?? '00'}${tz ?? ''}`, kind: 'datetime' };
  }

  const ymd = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s);
  if (ymd) {
    if (!validDate(+ymd[1]!, +ymd[2]!, +ymd[3]!)) return null;
    return { iso: `${ymd[1]}-${pad2(+ymd[2]!)}-${pad2(+ymd[3]!)}`, kind: 'date' };
  }

  const sep = dateFormat === 'DD-MM-YYYY' ? '-' : dateFormat === 'DD/MM/YYYY' ? '/' : '[-/]';
  const dmy = new RegExp(`^(\\d{1,2})${sep}(\\d{1,2})${sep}(\\d{4})(?:[ T](\\d{1,2}):(\\d{2})(?::(\\d{2}))?)?$`).exec(s);
  if (!dmy) return null;
  const parts = { d: dmy[1]!, m: dmy[2]!, y: dmy[3]!, hh: dmy[4], mm: dmy[5], ss: dmy[6] };
  if (!validDate(+parts.y, +parts.m, +parts.d)) return null;
  if (parts.hh !== undefined && (+parts.hh > 23 || +parts.mm! > 59 || (parts.ss !== undefined && +parts.ss > 59))) return null;
  const date = `${parts.y}-${pad2(+parts.m)}-${pad2(+parts.d)}`;
  if (parts.hh === undefined) return { iso: date, kind: 'date' };
  return { iso: `${date}T${pad2(+parts.hh)}:${pad2(+parts.mm!)}:${pad2(+(parts.ss ?? 0))}`, kind: 'datetime' };
}

/** XLSX date cells arrive as Date objects; format in UTC so the calendar day never shifts. */
export function dateObjectToIso(d: Date): string {
  const iso = d.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
}

// ── Decimals ────────────────────────────────────────────────────────────────

const NUMERIC_RE = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/**
 * Normalizes a numeric-looking cell to dot-decimal form. With a comma decimal
 * separator, Indonesian thousand dots are removed (`1.234.567,89` →
 * `1234567.89`); with a dot separator, comma thousands are removed
 * (`1,234.5` → `1234.5`). Non-numeric text is returned unchanged.
 */
export function normalizeDecimalValue(value: string, decimalSeparator: ImportPreviewOptions['decimalSeparator']): string {
  const s = value.trim();
  if (!s) return s;
  let out = s;
  if (decimalSeparator === ',') {
    if (/^-?[\d.\s]+,\d+$/.test(s)) out = s.replace(/[\s.]/g, '').replace(',', '.');
    else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) out = s.replaceAll('.', '');
  } else {
    if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) out = s.replaceAll(',', '');
  }
  return NUMERIC_RE.test(out) ? out : s;
}

function isNumericValue(value: string, decimalSeparator: ImportPreviewOptions['decimalSeparator']): boolean {
  return NUMERIC_RE.test(normalizeDecimalValue(value, decimalSeparator));
}

// ── Type inference ──────────────────────────────────────────────────────────

type ColumnType = ColumnDefinition['type'];

function classify(values: readonly string[], options: ImportPreviewOptions): ColumnType {
  if (values.length === 0) return 'VARCHAR';
  let allBool = true, allInt = true, allNumber = true, allDate = true, anyDateTime = false;
  for (const v of values) {
    if (!/^(true|false)$/i.test(v)) allBool = false;
    if (!/^-?\d{1,20}$/.test(v)) allInt = false;
    if (!isNumericValue(v, options.decimalSeparator)) allNumber = false;
    const parsed = parseDateValue(v, options.dateFormat);
    if (!parsed) allDate = false;
    else if (parsed.kind === 'datetime') anyDateTime = true;
  }
  if (allDate) return anyDateTime ? 'TIMESTAMP' : 'DATE';
  if (allBool) return 'BOOLEAN';
  if (allInt) return 'BIGINT';
  if (allNumber) return 'DOUBLE';
  return 'VARCHAR';
}

const ID_NAME_RE = /(^|[^a-z0-9])id([^a-z0-9]|$)/;
const EMPTY_VALUE_RE = /^(?:-|–|—|n\/a|na|null|nil)$/i;

/** Infers schema columns from normalized source headers and sampled data rows. */
export function inferColumns(sourceColumns: readonly string[], dataRows: readonly (readonly string[])[], options: ImportPreviewOptions): ColumnDefinition[] {
  const isClerxReport = isKnownReportHeader(sourceColumns);
  return sourceColumns.map((name, c) => {
    const values: string[] = [];
    for (const row of dataRows) {
      const v = (row[c] ?? '').trim();
      if (v !== '' && !EMPTY_VALUE_RE.test(v)) values.push(v);
      if (values.length >= IMPORT_LIMITS.sampleRows) break;
    }
    const type = classify(values, options);
    const role: ColumnDefinition['role'] = isClerxReport && !REPORT_HEADER_NAMES.has(normalizeHeaderName(name)) ? 'ignore'
      : ID_NAME_RE.test(name.toLowerCase()) && type !== 'DATE' && type !== 'TIMESTAMP' ? 'id'
      : type === 'DATE' || type === 'TIMESTAMP' ? 'date'
      : type === 'DOUBLE' || type === 'BIGINT' ? 'measure'
      : 'dimension';
    return { name, type, role, required: false };
  });
}

// ── Worksheet rows (structural; the XLSX library is only used by the worker) ──

export interface WorksheetCellLike { t?: string; v?: unknown; w?: string; f?: string }
export type WorksheetLike = Record<string, WorksheetCellLike | string | undefined>;

function columnLetters(index0: number): string {
  let n = index0 + 1;
  let out = '';
  while (n > 0) { const rem = (n - 1) % 26; out = String.fromCharCode(65 + rem) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

function parseCellRef(ref: string): { r: number; c: number } {
  const m = /^([A-Z]+)(\d+)$/.exec(ref.trim().toUpperCase());
  if (!m) throw new Error(`Referensi sel tidak dikenali: ${ref}`);
  let c = 0;
  for (const ch of m[1]!) c = c * 26 + (ch.charCodeAt(0) - 64);
  return { r: Number(m[2]) - 1, c: c - 1 };
}

/**
 * Converts a worksheet's used range to verbatim strings. Date cells become
 * ISO strings and numbers keep dot decimals; error cells and formulas
 * without a cached result are hard errors instead of silent blanks.
 */
export function worksheetToRows(sheet: WorksheetLike): string[][] {
  const ref = (sheet['!fullref'] as string | undefined) || (sheet['!ref'] as string | undefined);
  if (!ref) return [];
  const [startRef, endRef] = ref.split(':');
  const start = parseCellRef(startRef!);
  const end = endRef ? parseCellRef(endRef) : start;
  if (end.r - start.r + 1 > MAX_PARSED_ROWS) {
    throw new Error(`Jumlah baris lembar melebihi batas ${IMPORT_LIMITS.maxRows} baris data. Pecah berkas terlebih dahulu.`);
  }
  if (end.c - start.c + 1 > IMPORT_LIMITS.maxColumns + 100) {
    throw new Error(`Jumlah kolom lembar melebihi batas ${IMPORT_LIMITS.maxColumns} kolom. Hapus kolom berlebih terlebih dahulu.`);
  }
  const rows: string[][] = [];
  for (let r = start.r; r <= end.r; r++) {
    const cells: string[] = [];
    for (let c = start.c; c <= end.c; c++) {
      const addr = `${columnLetters(c)}${r + 1}`;
      const cell = sheet[addr];
      if (!cell || typeof cell !== 'object') { cells.push(''); continue; }
      if (cell.t === 'e') throw new Error(`Sel ${addr} berisi kesalahan rumus. Simpan ulang berkas dari aplikasi spreadsheet.`);
      if (cell.f && cell.v == null) throw new Error(`Sel ${addr} berisi rumus tanpa hasil. Simpan ulang berkas dari aplikasi spreadsheet.`);
      if (cell.v instanceof Date) cells.push(dateObjectToIso(cell.v));
      else if (cell.t === 'd' && typeof cell.v === 'string') cells.push(cell.v);
      else cells.push(cell.w ?? (cell.v == null ? '' : String(cell.v)));
    }
    rows.push(cells);
  }
  // Leading rows/columns before the used range's start are not data; the
  // header-row option indexes into this table, so keep the range as-is but
  // report absolute rows through extractTable's own numbering.
  return rows;
}

/** Picks the requested sheet or the first one; lists what exists when wrong. */
export function resolveSheetName(sheetNames: readonly string[], requested?: string): string {
  if (sheetNames.length === 0) throw new Error('Berkas tidak memiliki lembar kerja.');
  if (!requested) return sheetNames[0]!;
  if (!sheetNames.includes(requested)) {
    throw new Error(`Lembar "${requested}" tidak ditemukan. Lembar yang tersedia: ${sheetNames.join(', ')}.`);
  }
  return requested;
}

// ── Preview & prepared CSV ──────────────────────────────────────────────────

export interface PreparedColumn {
  /** Header written into the prepared CSV (edited name, or source name when ignored). */
  outputName: string;
  type: ColumnType;
  role: ColumnDefinition['role'];
}

export interface PreviewTable {
  sourceColumns: string[];
  columns: ColumnDefinition[];
  previewRows: string[][];
  rowCount: number;
}

export function buildPreview(sourceRows: readonly (readonly string[])[], options: ImportPreviewOptions): PreviewTable {
  const table = extractTable(sourceRows, options);
  const sourceColumns = normalizeSourceHeaders(table.rawHeaders);
  return {
    sourceColumns,
    columns: inferColumns(sourceColumns, table.rows, options),
    previewRows: table.rows.slice(0, IMPORT_LIMITS.previewRows).map((r) => [...r]),
    rowCount: table.rows.length,
  };
}

export function normalizeCellValue(value: string, column: Pick<PreparedColumn, 'type'>, options: ImportPreviewOptions): string {
  if (column.type === 'DATE' || column.type === 'TIMESTAMP') {
    return parseDateValue(value, options.dateFormat)?.iso ?? value;
  }
  if (column.type === 'DOUBLE' || column.type === 'BIGINT') {
    return options.decimalSeparator === ',' || value.includes(',') ? normalizeDecimalValue(value, options.decimalSeparator) : value.trim();
  }
  return value;
}

/**
 * Builds the full prepared CSV: every source column in original order
 * (ordinal-aligned with the schema sent to the server), output headers,
 * normalized dates/decimals. Duplicate or empty output names are rejected.
 */
export function buildPreparedCsv(
  sourceRows: readonly (readonly string[])[],
  options: ImportPreviewOptions,
  preparedColumns: readonly PreparedColumn[],
): { csv: string; rowCount: number } {
  const table = extractTable(sourceRows, options);
  const sourceColumns = normalizeSourceHeaders(table.rawHeaders);
  if (preparedColumns.length !== sourceColumns.length) {
    throw new Error('Jumlah kolom skema tidak cocok dengan berkas. Baca ulang berkasnya lalu coba lagi.');
  }
  const seen = new Set<string>();
  for (const col of preparedColumns) {
    const name = col.outputName.trim();
    if (!name) throw new Error('Ada nama kolom yang kosong. Isi atau hapus kolom tersebut sebelum memeriksa perubahan.');
    if (seen.has(name)) throw new Error(`Nama kolom "${name}" dipakai lebih dari sekali. Buat nama kolom yang unik sebelum memeriksa perubahan.`);
    seen.add(name);
  }
  const csvRows = table.rows.map((row) => row.map((v, c) => normalizeCellValue(v, preparedColumns[c]!, options)));
  return { csv: formatDelimited([preparedColumns.map((c) => c.outputName.trim()), ...csvRows]), rowCount: table.rows.length };
}

/** Decodes delimited files and extracts the selected table rows verbatim. */
export function delimitedSourceRows(bytes: Uint8Array, format: ImportFormat, options: ImportPreviewOptions): string[][] {
  const text = decodeImportText(bytes, options.encoding);
  return parseDelimited(text, options.delimiter ?? (format === 'tsv' ? '\t' : ','));
}

// ── Stale-request guard ─────────────────────────────────────────────────────

/**
 * Generation counter for async preview/prepare calls: starting a new request
 * or invalidating makes every earlier token stale, so late worker responses
 * can never overwrite newer state.
 */
export class RequestGate {
  private generation = 0;
  begin(): number { return ++this.generation; }
  isCurrent(token: number): boolean { return token === this.generation; }
  invalidate(): void { this.generation++; }
}
