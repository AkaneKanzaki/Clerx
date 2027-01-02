export const LIMITS = {
  inputBytes: 10 * 1024 * 1024,
  expandedBytes: 40 * 1024 * 1024,
  rows: 1000,
  sourceRows: 10000,
  columns: 100,
  pdfPages: 100,
  batchCount: 20,
  batchBytes: 16 * 1024 * 1024,
} as const;

export const TEMPLATE_SIZE = { width: 1240, height: 886 } as const;

export const DEFAULT_EVENT = 'BBAP ONBOARDING MANTRI\nBATCH 014';
export const DEFAULT_FOOTER = 'SURABAYA, 01 - 05 DESEMBER 2026';
export type Certificate = { name: string; event: string; footer: string; source: number };
export type OutputFormat = 'pdf' | 'png' | 'both';
export type Options = { sheet: string; headerRow: number; nameColumn: string; event: string; footer: string; format: OutputFormat };
export type RecordRow = { values: Record<string, string>; source: number };
export type Roster = { table: string[][] } | { records: RecordRow[] };
export type Mapping = { headerRow: number; columns: string[]; nameColumn: string };
const NAME_HEADERS: Record<string, true> = { NAMA: true, 'NAMA LENGKAP': true, 'NAMA PESERTA': true, 'NAMA LENGKAP PESERTA': true, NAME: true, 'FULL NAME': true };
export const normalizeHeader = (value: string) => value.trim().toUpperCase();
export const normalizeLines = (value: string) => value.replace(/\\n/g, '\n').replace(/\r\n?/g, '\n').replace(/\t/g, ' ').trim();

function headersOf(cells: string[]): string[] {
  const headers = cells.map(normalizeHeader);
  const seen = new Set<string>();
  for (const header of headers) {
    if (!header) continue;
    if (seen.has(header)) throw new Error(`Kolom berulang: ${header}. Beri nama kolom yang unik.`);
    seen.add(header);
  }
  return headers;
}

export function detectHeaderRow(table: readonly string[][]): number {
  const limit = Math.min(table.length, LIMITS.sourceRows);
  let best: { row: number; score: number } | undefined;
  for (let index = 0; index < limit; index++) {
    const cells = table[index]!;
    const headers = cells.map(normalizeHeader);
    if (headers.filter(header => Object.hasOwn(NAME_HEADERS, header)).length !== 1) continue;
    const hasNumber = headers.includes('NO');
    const hasPersonalNumber = headers.includes('PERSONAL NUMBER');
    const score = Number(hasPersonalNumber) * 2 + Number(hasNumber);
    if (!best || score > best.score) best = { row: index + 1, score };
    if (score === 3) break;
  }
  if (!best) throw new Error(`Baris judul otomatis tidak ditemukan pada ${limit} baris awal. Isi nomor baris judul secara manual.`);
  return best.row;
}

export function mapRoster(roster: Roster, requestedHeaderRow: number, selectedName = ''): Mapping {
  let headerRow = requestedHeaderRow;
  let columns: string[];
  if ('table' in roster) {
    const { table } = roster;
    if (table.length > LIMITS.sourceRows) throw new Error(`Batas data ${LIMITS.sourceRows} baris sumber. Pecah berkas terlebih dahulu.`);
    if (!headerRow) headerRow = detectHeaderRow(table);
    if (!Number.isInteger(headerRow) || headerRow < 1 || headerRow > table.length) throw new Error('Nomor baris judul berada di luar data. Gunakan 0 untuk deteksi otomatis.');
    columns = headersOf(table[headerRow - 1]);
    if (!columns.some(Boolean)) throw new Error(`Baris ${headerRow} kosong. Pilih baris yang memuat judul kolom.`);
  } else {
    if (headerRow !== 0 && headerRow !== 1) throw new Error('Untuk PDF berisi pasangan kolom dan nilai, gunakan baris judul 0 atau 1.');
    headerRow = 1;
    const fields = new Set<string>();
    for (const record of roster.records) for (const field of Object.keys(record.values)) fields.add(field);
    columns = [...fields];
  }
  if (columns.length > LIMITS.columns) throw new Error(`Maksimal ${LIMITS.columns} kolom.`);
  const candidates = columns.filter(column => Object.hasOwn(NAME_HEADERS, column));
  const nameColumn = selectedName || (candidates.length === 1 ? candidates[0] : '');
  return { headerRow, columns, nameColumn: columns.includes(nameColumn) ? nameColumn : '' };
}

export function tableRecords(table: string[][], { headerRow, columns: headers, nameColumn: nameHeader }: Mapping): RecordRow[] {
  const records: RecordRow[] = [];
  let rosterEvent = '';
  if (headers.includes('PERSONAL NUMBER') && headers.includes('NO')) {
    const preamble = table.slice(0, headerRow - 1).map(row => row.find(cell => cell.trim())?.trim() ?? '').filter(Boolean);
    const heading = preamble.findIndex(line => /^DAFTAR\s+PESERTA(?:\s+(?:PENDIDIKAN|PELATIHAN|KEGIATAN))?\s*[:.\-–—]*$/i.test(line));
    if (heading >= 0 && /^BATCH\s+\d/i.test(preamble[heading + 2] ?? '')) rosterEvent = `${preamble[heading + 1]}\n${preamble[heading + 2]}`;
  }
  for (let index = headerRow; index < table.length; index++) {
    const cells = table[index];
    if (cells.every(value => !value.trim())) continue;
    const values: Record<string, string> = Object.create(null);
    for (let column = 0; column < Math.max(cells.length, headers.length); column++) {
      const value = cells[column]?.trim() ?? '';
      const header = headers[column];
      if (!header && value) throw new Error(`Baris ${index + 1}, kolom ${column + 1}: data tidak memiliki judul kolom.`);
      if (header) values[header] = value;
    }
    if (rosterEvent && !values.BATCH_LABEL) values.BATCH_LABEL = rosterEvent;
    const otherValues = Object.entries(values).filter(([header, value]) => header !== nameHeader && header !== 'BATCH_LABEL' && value.trim());
    if (!values[nameHeader]?.trim() && otherValues.length === 1 && otherValues[0]![0] === 'NO') continue;
    records.push({ values, source: index + 1 });
  }
  return records;
}

export function certificatesFromRecords(records: RecordRow[], options: Pick<Options, 'event' | 'footer' | 'nameColumn'>): Certificate[] {
  if (!records.length) throw new Error('Tidak ada peserta setelah baris judul.');
  if (records.length > LIMITS.rows) throw new Error(`Maksimal ${LIMITS.rows} peserta per proses. Pecah berkas terlebih dahulu.`);
  return records.map(({ values, source }) => {
    const name = normalizeLines(values[options.nameColumn] ?? '');
    if (!name) throw new Error(`Baris/rekaman ${source}: ${options.nameColumn} kosong. Isi nama di berkas sumber atau pilih kolom nama lain.`);
    const event = normalizeLines(values.BATCH_LABEL?.trim() || options.event);
    const footer = normalizeLines(values.LOKASI_TANGGAL?.trim() || options.footer);
    for (const value of [name, event, footer]) {
      if (value.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new Error(`Baris/rekaman ${source}: teks terlalu panjang atau berisi karakter kontrol.`);
    }
    return { name, event, footer, source };
  });
}

// Strict RFC-style quoting: malformed input is an error, never a partial roster.
export function parseDelimited(text: string, delimiter?: string): string[][] {
  text = text.replace(/^\uFEFF/, '');
  if (!delimiter) {
    let quoted = false;
    const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char === '"') {
        if (quoted && text[index + 1] === '"') index++;
        else quoted = !quoted;
      } else if (!quoted) {
        if (Object.hasOwn(counts, char)) counts[char]++;
      }
    }
    delimiter = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  }
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false, closed = false;
  const pushCell = () => {
    row.push(cell.trim()); cell = ''; closed = false;
    if (row.length > LIMITS.columns) throw new Error(`Maksimal ${LIMITS.columns} kolom.`);
  };
  const pushRow = () => {
    pushCell(); rows.push(row); row = [];
    if (rows.length > LIMITS.sourceRows) throw new Error(`Maksimal ${LIMITS.sourceRows} baris sumber.`);
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { cell += '"'; index++; }
        else { quoted = false; closed = true; }
      } else cell += char;
    } else if (char === delimiter) pushCell();
    else if (char === '\n' || char === '\r') {
      pushRow();
      if (char === '\r' && text[index + 1] === '\n') index++;
    } else if (char === '"' && !cell.trim() && !closed) { cell = ''; quoted = true; }
    else if (char === '"' || (closed && char.trim())) throw new Error(`CSV tidak valid pada baris ${rows.length + 1}: tanda kutip tidak sesuai.`);
    else cell += char;
  }
  if (quoted) throw new Error('CSV tidak valid: tanda kutip belum ditutup.');
  if (cell || closed || row.length) pushRow();
  return rows;
}

export function parsePdfText(text: string, headerRow = 0): Roster {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) throw new Error('PDF tidak memiliki lapisan teks. PDF hasil pindai / OCR tidak didukung di browser.');
  if (headerRow === 0 ? lines.some(line => line.includes('\t')) : lines[headerRow - 1]?.includes('\t')) {
    return { table: lines.map(line => line.split('\t')) };
  }
  if (headerRow !== 0 && headerRow !== 1) throw new Error('PDF kolom:nilai memakai baris judul 1. Pilihan baris judul hanya untuk PDF tabel.');
  const records: RecordRow[] = [];
  let values: Record<string, string> = Object.create(null), start = 1;
  const flush = () => {
    if (Object.keys(values).length) records.push({ values, source: start });
    values = Object.create(null);
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^(---|===)/.test(line)) { flush(); start = index + 2; continue; }
    const match = /^([^:=]+)[=:](.*)$/.exec(line);
    if (!match) throw new Error(`PDF baris ${index + 1}: gunakan tabel bertab atau KOLOM: nilai, dengan --- antar peserta.`);
    const key = normalizeHeader(match[1]);
    if (Object.hasOwn(values, key)) throw new Error(`PDF baris ${index + 1}: field ${key} berulang. Pisahkan peserta dengan ---.`);
    values[key] = match[2].trim();
  }
  flush();
  return { records };
}

export const FIELDS = [
  { key: 'name', label: 'NAMA', x: 620, y: 420, size: 90, weight: 700, top: 335, bottom: 445, maxWidth: 1050, cover: { x: 350, y: 335, width: 540, height: 100, color: '#ffffff' }, color: '#0857c3' },
  { key: 'event', label: 'BATCH_LABEL', x: 620, y: 560, size: 56, weight: 400, top: 500, bottom: 620, maxWidth: 1000, cover: { x: 445, y: 505, width: 350, height: 100, color: '#ffffff' }, color: '#0857c3' },
  { key: 'footer', label: 'LOKASI_TANGGAL', x: 620, y: 802, size: 34, weight: 700, top: 760, bottom: 825, maxWidth: 650, cover: { x: 505, y: 758, width: 230, height: 56, color: '#71c5e8' }, color: '#0857c3' },
] as const;

export function fitField(field: typeof FIELDS[number], bounds: { left: number; right: number; top: number; bottom: number }): number {
  const center = (field.top + field.bottom) / 2;
  const halfWidth = Math.max(field.x - bounds.left, bounds.right - field.x);
  const halfHeight = Math.max(center - bounds.top, bounds.bottom - center);
  const scale = Math.min(1, field.maxWidth / (2 * halfWidth), (field.bottom - center) / halfHeight);
  if (!Number.isFinite(scale) || scale < 0.5) throw new Error(`Teks ${field.label} terlalu panjang untuk template. Ringkas teks atau tambahkan baris baru.`);
  return scale;
}

export function outputStem(name: string, index: number): string {
  const safe = name.normalize('NFKC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 80) || 'peserta';
  return `${String(index + 1).padStart(4, '0')}_${safe}`;
}

// Bound XLSX decompression before handing its archive to the workbook parser.
export function validateWorkbookArchive(buffer: ArrayBuffer): void {
  const view = new DataView(buffer);
  if (view.byteLength < 4 || view.getUint32(0, true) !== 0x04034b50) return; // XLS is not a ZIP.
  let end = -1;
  for (let offset = view.byteLength - 22; offset >= Math.max(0, view.byteLength - 65557); offset--) {
    if (view.getUint32(offset, true) === 0x06054b50 && offset + 22 + view.getUint16(offset + 20, true) === view.byteLength) { end = offset; break; }
  }
  if (end < 0) throw new Error('Arsip XLSX rusak.');
  const entries = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true), expanded = 0;
  if (entries > 5000 || view.getUint16(end + 4, true) || view.getUint16(end + 6, true)) throw new Error('Arsip XLSX terlalu kompleks atau terbagi.');
  for (let index = 0; index < entries; index++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) throw new Error('Direktori arsip XLSX tidak valid.');
    expanded += view.getUint32(offset + 24, true);
    if (expanded > LIMITS.expandedBytes) throw new Error('Isi XLSX setelah dekompresi melebihi 40 MiB. Pecah berkas terlebih dahulu.');
    offset += 46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
  if (offset > end) throw new Error('Direktori arsip XLSX tidak valid.');
}
