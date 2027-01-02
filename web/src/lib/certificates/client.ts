import { LIMITS, type Certificate, type Options, type OutputFormat } from './core';
import { deferred } from '../deferred.js';
import { CertificateRenderer } from './render';
import { extractPdfText } from './pdf';
import type { WorkerResponse } from './protocol';

const form = document.querySelector<HTMLFormElement>('#sertifikat-form')!;
const steps = form.querySelectorAll<HTMLElement>(':scope > section');
const dropzone = document.querySelector<HTMLElement>('#certificate-dropzone')!;
const fileInput = form.elements.namedItem('data') as HTMLInputElement;
const fileName = document.querySelector<HTMLElement>('#certificate-file-name')!;
const fileSize = document.querySelector<HTMLElement>('#certificate-file-size')!;
const sheetInput = form.elements.namedItem('sheet') as HTMLSelectElement;
const sheetField = document.querySelector<HTMLElement>('#sheet-field')!;
const headerRow = form.elements.namedItem('headerRow') as HTMLInputElement;
const nameColumn = form.elements.namedItem('nameColumn') as HTMLSelectElement;
const fields = document.querySelector<HTMLFieldSetElement>('#certificate-fields')!;
const panel = document.querySelector<HTMLElement>('#certificate-mapping')!;
const mappingNotice = document.querySelector<HTMLElement>('#certificate-mapping-notice')!;
const rosterCount = document.querySelector<HTMLElement>('#certificate-roster-count')!;
const rosterErrors = document.querySelector<HTMLElement>('#certificate-row-errors')!;
const previewCanvas = document.querySelector<HTMLCanvasElement>('#certificate-preview')!;
const participantSelect = document.querySelector<HTMLSelectElement>('#certificate-participant')!;
const generate = document.querySelector<HTMLButtonElement>('#generate-btn')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel-btn')!;
const download = document.querySelector<HTMLButtonElement>('#download-btn')!;
const status = document.querySelector<HTMLElement>('#sertifikat-status')!;
const progress = document.querySelector<HTMLProgressElement>('#certificate-progress')!;
const progressPanel = document.querySelector<HTMLElement>('#certificate-progress-panel')!;
const exportOptions = document.querySelector<HTMLElement>('#certificate-export-options')!;
const formatInput = form.elements.namedItem('format') as HTMLSelectElement;
const yieldToBrowser = () => {
  const { promise, resolve } = deferred<void>();
  setTimeout(resolve, 0);
  return promise;
};
let worker: Worker | null = null;
let renderer: CertificateRenderer | null = null;
let previewRenderer: CertificateRenderer | null = null;
let previewReady: Promise<void> | undefined;
let mappingChanged = false;
let abort: AbortController | null = null;
let run = 0, previewRequest = 0, loading = false, inspecting = false, generating = false;
let rosterRows: Certificate[] = [];
let rowErrors: { source: number; message: string }[] = [];
let mappingTimer: number | undefined;
let pendingLoad: { resolve: () => void; reject: (reason: unknown) => void } | null = null;
let pendingInspect: { resolve: () => void; reject: (reason: unknown) => void } | null = null;
let archive: { url: string; name: string } | null = null;
const urls = new Map<string, ReturnType<typeof setTimeout> | null>();

function notice(message: string, error = false): void {
  status.textContent = message;
  status.className = error ? 'ui-notice error' : 'ui-notice';
  status.hidden = false;
}

function setStep(index: number): void {
  steps.forEach((step, position) => {
    if (position === index) step.setAttribute('aria-current', 'step'); else step.removeAttribute('aria-current');
    if (position < index) step.setAttribute('data-done', ''); else step.removeAttribute('data-done');
  });
}

function releaseUrl(url: string): void {
  clearTimeout(urls.get(url) ?? undefined);
  URL.revokeObjectURL(url);
  urls.delete(url);
}

function disposeRun(): void {
  run++;
  abort?.abort(); abort = null;
  worker?.terminate(); worker = null;
  renderer?.dispose(); renderer = null;
  for (const [url, timer] of [...urls]) if (timer == null) releaseUrl(url);
  archive = null;
  pendingLoad?.reject(new DOMException('Dibatalkan', 'AbortError')); pendingLoad = null;
  pendingInspect?.reject(new DOMException('Dibatalkan', 'AbortError')); pendingInspect = null;
  previewRequest++;
  clearTimeout(mappingTimer);
  mappingTimer = undefined;
  panel.inert = false;
  mappingChanged = false;
  loading = false; inspecting = false; generating = false;
  rosterRows = []; rowErrors = [];
  panel.hidden = true;
  exportOptions.hidden = true;
  progressPanel.hidden = true;
  progress.hidden = true;
  status.hidden = true;
  previewCanvas.hidden = true;
  download.hidden = true;
  cancel.hidden = true;
  fields.disabled = false;
  generate.disabled = false;
  generate.textContent = 'Tinjau peserta';
  participantSelect.replaceChildren();
  rosterErrors.replaceChildren();
  setStep(0);
}

function fail(error: unknown): void {
  disposeRun();
  progress.hidden = true;
  progressPanel.hidden = false;
  generate.disabled = true;
  notice(error instanceof Error ? error.message : 'Gagal membuat sertifikat.', true);
}

function renderParticipant(index: number): void {
  const row = rosterRows[index];
  if (!row) return;
  const request = ++previewRequest;
  document.querySelectorAll<HTMLLIElement>('#certificate-row-list li').forEach((item, position) => { item.dataset.active = String(position === index); });
  void ensurePreview().then(() => {
    if (request === previewRequest && rosterRows[index] === row && !panel.hidden) previewRenderer?.draw(row);
  }).catch(error => { if (request === previewRequest) fail(error); });
}

function ensurePreview(): Promise<void> {
  if (!previewReady) {
    const created = new CertificateRenderer(previewCanvas);
    previewRenderer = created;
    previewReady = created.load().catch(error => {
      created.dispose();
      previewRenderer = null;
      previewReady = undefined;
      throw error;
    });
  }
  return previewReady;
}

function options(): Options {
  const selectedFormat = formatInput.value;
  if (!['pdf', 'png', 'both'].includes(selectedFormat)) throw new Error('Pilih PDF, PNG, atau PDF + PNG.');
  const row = Number(headerRow.value);
  if (!Number.isInteger(row) || row < 0 || row > LIMITS.sourceRows) throw new Error(`Nomor baris judul harus 0 (otomatis) atau bilangan bulat 1–${LIMITS.sourceRows}.`);
  return {
    sheet: sheetInput.value,
    headerRow: row,
    nameColumn: nameColumn.value,
    event: (form.elements.namedItem('batchLabel') as HTMLTextAreaElement).value,
    footer: (form.elements.namedItem('locationDate') as HTMLInputElement).value,
    format: selectedFormat as OutputFormat,
  };
}

async function receive(data: WorkerResponse, token: number): Promise<void> {
  if (token !== run) return;
  if (data.type === 'loaded') {
    const previous = sheetInput.value;
    sheetInput.replaceChildren(...data.sheets.map(sheet => new Option(sheet, sheet)));
    if (!data.sheets.length) sheetInput.add(new Option('Berkas tanpa sheet', ''));
    if (data.sheets.includes(previous)) sheetInput.value = previous;
    sheetField.hidden = !data.sheets.length;
    sheetInput.disabled = !data.sheets.length;
    loading = false;
    cancel.hidden = true;
    generate.disabled = true;
    pendingLoad?.resolve(); pendingLoad = null;
    notice(data.sheets.length ? 'Pilih sheet lalu periksa baris judul dan kolom nama.' : 'Berkas siap. Periksa baris judul dan kolom nama.');
    progressPanel.hidden = true;
  } else if (data.type === 'roster') {
    if (mappingChanged) {
      inspecting = false;
      pendingInspect?.resolve(); pendingInspect = null;
      scheduleInspection();
      return;
    }
    const previousParticipant = participantSelect.value;
    rosterRows = data.rows;
    rowErrors = data.errors;
    headerRow.value = String(data.headerRow);
    const previous = nameColumn.value;
    nameColumn.replaceChildren(new Option('Pilih kolom nama', ''));
    nameColumn.append(...data.columns.filter(Boolean).map(column => new Option(column, column)));
    if (data.columns.includes(previous)) nameColumn.value = previous;
    if (!nameColumn.value) nameColumn.value = data.nameColumn;
    progress.hidden = true;
    progressPanel.hidden = true;
    cancel.hidden = true;
    participantSelect.replaceChildren(...data.rows.map((row, index) => new Option(`${String(index + 1).padStart(2, '0')}  ·  ${row.name.replace(/\s+/g, ' ')}`, String(index))));
    const rosterList = document.querySelector<HTMLElement>('#certificate-row-list')!;
    rosterList.replaceChildren(...data.rows.map((row, index) => {
      const item = document.createElement('li');
      item.dataset.active = String(index === 0);
      const position = document.createElement('span'); position.className = 'roster-position'; position.textContent = String(index + 1).padStart(2, '0');
      const name = document.createElement('span'); name.className = 'roster-name'; name.textContent = row.name.replace(/\s+/g, ' ');
      const source = document.createElement('span'); source.className = 'roster-source'; source.textContent = `baris ${row.source}`;
      item.append(position, name, source);
      return item;
    }));
    if (data.rows.length) {
      participantSelect.value = previousParticipant && data.rows[Number(previousParticipant)] ? previousParticipant : '0';
      await ensurePreview();
      if (token !== run) return;
      for (const row of data.rows) {
        try { previewRenderer!.validate(row); }
        catch (error) { rowErrors.push({ source: row.source, message: (error as Error).message.replace(/^Baris\/rekaman\s+\d+:\s*/, '') }); }
      }
      previewCanvas.hidden = false;
    } else previewCanvas.hidden = true;
    rosterErrors.replaceChildren();
    rowErrors.slice(0, 14).forEach(error => {
      const item = document.createElement('li');
      item.textContent = `Baris sumber ${error.source}: ${error.message}`;
      rosterErrors.append(item);
    });
    if (rowErrors.length > 14) {
      const item = document.createElement('li');
      item.textContent = `Dan ${new Intl.NumberFormat('id-ID').format(rowErrors.length - 14)} baris lainnya.`;
      rosterErrors.append(item);
    }
    document.querySelector<HTMLElement>('.row-errors')!.hidden = !rowErrors.length;
    inspecting = false;
    panel.hidden = false;
    setStep(1);
    if (mappingChanged) {
      pendingInspect?.resolve(); pendingInspect = null;
      scheduleInspection();
      return;
    }
    progressPanel.hidden = true;
    progress.hidden = true;
    cancel.hidden = true;
    renderParticipant(Number(participantSelect.value));
    mappingNotice.textContent = !data.nameColumn ? 'Pilih kolom nama peserta.' : rowErrors.length ? `${rowErrors.length} baris perlu diperbaiki.` : data.rows.length ? 'Nama sudah diperiksa.' : 'Tidak ada peserta.';
    rosterCount.textContent = new Intl.NumberFormat('id-ID').format(data.rows.length) + ' peserta';
    generate.disabled = !data.rows.length || !!rowErrors.length || !data.nameColumn;
    exportOptions.hidden = generate.disabled;
    generate.textContent = data.rows.length ? 'Buat sertifikat' : 'Periksa peserta';
    pendingInspect?.resolve(); pendingInspect = null;
  } else if (data.type === 'parsed') {
    if (!renderer) {
      renderer = new CertificateRenderer(CertificateRenderer.previewCanvas());
      await renderer.load();
    }
    if (token !== run) return;
    for (let index = 0; index < data.rows.length; index++) {
      try { renderer.validate(data.rows[index]!); }
      catch (error) { throw new Error(`Baris sumber ${data.rows[index]!.source}: ${(error as Error).message.replace(/^Baris\/rekaman\s+\d+:\s*/, '')}`); }
      if (index % 25 === 0) {
        progress.max = data.rows.length; progress.value = index;
        notice(`Memastikan teks sertifikat ${index + 1} dari ${data.rows.length}…`);
        await yieldToBrowser();
        if (token !== run) return;
      }
    }
    generating = true;
    inspecting = false;
    pendingInspect?.resolve(); pendingInspect = null;
    setStep(2);
    generate.textContent = 'Membuat hasil…';
    progressPanel.hidden = false;
    const amount = new Intl.NumberFormat('id-ID').format(data.rows.length);
    notice(`Mulai membuat ${amount} sertifikat…`);
    worker!.postMessage({ type: 'start' });
  } else if (data.type === 'render') {
    progress.max = data.total; progress.value = data.index;
    notice(`Membuat sertifikat ${data.index + 1} dari ${data.total}…`);
    await yieldToBrowser();
    if (token !== run) return;
    const buffer = await renderer!.render(data.row);
    if (token !== run) return;
    worker!.postMessage({ type: 'png', buffer }, [buffer]);
  } else if (data.type === 'progress') {
    progress.max = data.total; progress.value = data.completed;
    notice(`Membuat sertifikat ${data.completed} dari ${data.total}…`);
  } else if (data.type === 'archive') {
    const url = URL.createObjectURL(new Blob([data.buffer], { type: 'application/zip' }));
    urls.set(url, null);
    archive = { url, name: `sertifikat-png-bagian-${String(data.part).padStart(3, '0')}.zip` };
    download.textContent = `Unduh ZIP ${data.part} · ${data.count} peserta${data.completed < data.total ? ' dan lanjut' : ''}`;
    showDownload(`${data.completed} dari ${data.total} PNG siap.`);
  } else if (data.type === 'pdf') {
    const url = URL.createObjectURL(new Blob([data.buffer], { type: 'application/pdf' }));
    urls.set(url, null);
    archive = { url, name: 'sertifikat-gabungan.pdf' };
    download.textContent = 'Unduh PDF';
    showDownload(`PDF siap · ${data.total} halaman`);
  } else if (data.type === 'done') {
    setStep(3);
    progressPanel.hidden = false;
    generating = false;
    panel.inert = false;
    fields.disabled = false;
    generate.disabled = false;
    generate.textContent = 'Buat lagi';
    cancel.hidden = true;
    progress.hidden = true;
    notice(data.format === 'pdf' ? `${data.total} sertifikat selesai dalam satu PDF gabungan.` : data.format === 'both' ? `${data.total} sertifikat selesai: satu PDF gabungan dan ${data.parts} ZIP PNG.` : `${data.total} sertifikat selesai dalam ${data.parts} ZIP PNG.`);
  } else if (data.type === 'error') {
    if (inspecting && !generating) {
      inspecting = false;
      progressPanel.hidden = true;
      panel.hidden = false;
      previewCanvas.hidden = true;
      exportOptions.hidden = true;
      mappingNotice.textContent = data.message;
      rosterCount.textContent = '';
      rosterErrors.replaceChildren();
      document.querySelector<HTMLElement>('.row-errors')!.hidden = true;
      document.querySelector('#certificate-row-list')!.replaceChildren();
      participantSelect.replaceChildren();
      rosterRows = [];
      pendingInspect?.resolve(); pendingInspect = null;
      setStep(1);
      if (mappingChanged) scheduleInspection();
    } else fail(new Error(data.message));
  }
}

async function prepareFile(file: File): Promise<void> {
  disposeRun();
  sheetInput.replaceChildren();
  nameColumn.replaceChildren();
  headerRow.value = '0';
  if (typeof Worker === 'undefined') throw new Error('Gunakan browser yang mendukung Web Worker.');
  if (!file.size || file.size > LIMITS.inputBytes) throw new Error('Berkas harus berisi data dan maksimal 10 MiB.');
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!['csv', 'xlsx', 'xls', 'pdf'].includes(extension)) throw new Error('Format yang didukung: CSV, XLSX, XLS, dan PDF dengan lapisan teks.');
  const token = run;
  abort = new AbortController();
  loading = true;
  progressPanel.hidden = false;
  generate.disabled = true;
  cancel.hidden = false;
  progress.hidden = false;
  progress.removeAttribute('value');
  notice('Membaca berkas secara lokal…');
  let buffer = await file.arrayBuffer();
  if (token !== run) throw new DOMException('Dibatalkan', 'AbortError');
  let text = '';
  if (extension === 'pdf') {
    text = await extractPdfText(buffer, abort.signal, (page, total) => {
      progress.max = total; progress.value = page;
      notice(`Membaca teks PDF halaman ${page} dari ${total}…`);
    });
    if (token !== run) throw new DOMException('Dibatalkan', 'AbortError');
    buffer = new ArrayBuffer(0);
  }
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => { void receive(data, token).catch(error => { if (token === run) fail(error); }); };
  worker.onerror = event => { if (token === run) fail(new Error(event.message || 'Worker gagal. Muat ulang halaman dan coba lagi.')); };
  worker.onmessageerror = () => { if (token === run) fail(new Error('Browser gagal menerima hasil worker.')); };
  const { promise, resolve, reject } = deferred<void>();
  pendingLoad = { resolve, reject };
  worker.postMessage({ type: 'load', extension, buffer, text }, [buffer]);
  await promise;
  if (token === run) progress.hidden = true;
}

async function inspectRoster(): Promise<void> {
  if (inspecting || loading || generating) return;
  const file = fileInput.files?.[0];
  if (!file) throw new Error('Pilih berkas data.');
  if (!worker) await prepareFile(file);
  clearTimeout(mappingTimer);
  mappingTimer = undefined;
  mappingChanged = false;
  const opts = options();
  inspecting = true;
  generate.disabled = true;
  progressPanel.hidden = false;
  cancel.hidden = false;
  progress.hidden = false;
  progress.removeAttribute('value');
  notice('Memeriksa sheet dan pemetaan peserta…');
  const { promise, resolve, reject } = deferred<void>();
  pendingInspect = { resolve, reject };
  worker!.postMessage({ type: 'inspect', options: opts });
  await promise;
}

function scheduleInspection(): void {
  if (!worker || loading || generating) return;
  mappingChanged = true;
  generate.disabled = true;
  previewCanvas.hidden = true;
  if (inspecting) return;
  clearTimeout(mappingTimer);
  mappingTimer = window.setTimeout(() => {
    mappingTimer = undefined;
    void inspectRoster().catch(error => { if (error?.name !== 'AbortError') fail(error); });
  }, 180);
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  fileName.textContent = file.name;
  const unit = file.size < 1024 ? 'B' : file.size < 1048576 ? 'KiB' : 'MiB';
  const divisor = unit === 'B' ? 1 : unit === 'KiB' ? 1024 : 1048576;
  fileSize.textContent = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 }).format(file.size / divisor) + ' ' + unit + ' · diproses hanya di browser';
  panel.hidden = true;
  exportOptions.hidden = true;
  void prepareFile(file).then(() => inspectRoster()).catch(error => { if (error?.name !== 'AbortError') fail(error); });
});

for (const type of ['dragenter', 'dragover']) dropzone.addEventListener(type, event => {
  event.preventDefault();
  dropzone.dataset.dragging = 'true';
});
for (const type of ['dragleave', 'drop']) dropzone.addEventListener(type, event => {
  event.preventDefault();
  delete dropzone.dataset.dragging;
});
dropzone.addEventListener('drop', event => {
  const file = (event as DragEvent).dataTransfer?.files[0];
  if (!file) return;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  fileInput.files = transfer.files;
  fileInput.dispatchEvent(new Event('change', { bubbles: true }));
});

sheetInput.addEventListener('change', () => {
  headerRow.value = '0';
  nameColumn.replaceChildren();
  scheduleInspection();
});
headerRow.addEventListener('change', () => {
  nameColumn.replaceChildren();
  scheduleInspection();
});
nameColumn.addEventListener('change', scheduleInspection);
form.querySelectorAll('[name="batchLabel"], [name="locationDate"]').forEach(field => field.addEventListener('input', scheduleInspection));
participantSelect.addEventListener('change', () => renderParticipant(Number(participantSelect.value)));

document.querySelector<HTMLButtonElement>('#inspect-again')!.addEventListener('click', () => {
    void inspectRoster().catch(error => { if (error?.name !== 'AbortError') fail(error); });
  });

form.addEventListener('submit', event => {
  event.preventDefault();
  if (loading || inspecting || generating || mappingChanged || generate.disabled) return;
  void (async () => {
    if (!worker) {
      const file = fileInput.files?.[0];
      if (!file) throw new Error('Pilih berkas data.');
      await prepareFile(file);
      await inspectRoster();
      return;
    }
    if (!rosterRows.length) { await inspectRoster(); return; }
    const opts = options();
    if (!opts.nameColumn) throw new Error('Pilih kolom yang berisi nama peserta.');
    if (rowErrors.length) throw new Error(`Perbaiki ${rowErrors.length} baris sebelum ekspor. Baris ${rowErrors[0]!.source}: ${rowErrors[0]!.message}`);
    const { promise, resolve, reject } = deferred<void>();
    pendingInspect = { resolve, reject };
    inspecting = true;
    generating = true;
    generate.disabled = true;
    panel.inert = true;
    fields.disabled = true;
    progress.max = rosterRows.length;
    progress.value = 0;
    progressPanel.hidden = false;
    progress.hidden = false;
    setStep(2);
    progressPanel.scrollIntoView({ block: 'nearest' });
    cancel.hidden = false;
    notice('Memeriksa seluruh data peserta sebelum ekspor…');
    worker!.postMessage({ type: 'parse', options: opts });
    await promise;
  })().catch(error => { if (error?.name !== 'AbortError') fail(error); });
});

cancel.addEventListener('click', () => {
  disposeRun();
  fileInput.value = '';
  fileName.textContent = 'Belum ada berkas dipilih';
  fileSize.textContent = `Maksimal ${new Intl.NumberFormat('id-ID').format(LIMITS.inputBytes / 1024 / 1024)} MiB`;
  progress.hidden = true;
  progressPanel.hidden = false;
  notice('Proses dibatalkan. Pilih berkas untuk memulai kembali.');
});

function showDownload(message: string) {
  progress.hidden = true;
  download.hidden = false;
  notice(message);
  download.focus();
}

download.addEventListener('click', () => {
  if (!archive || !worker) return;
  const current = archive;
  const anchor = document.createElement('a');
  anchor.href = current.url; anchor.download = current.name;
  document.body.append(anchor); anchor.click(); anchor.remove();
  urls.set(current.url, setTimeout(() => releaseUrl(current.url), 1000));
  archive = null;
  download.hidden = true;
  progress.hidden = false;
  notice('Unduhan dimulai. Melanjutkan proses…');
  worker.postMessage({ type: 'resume' });
});

window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  disposeRun();
  previewRenderer?.dispose();
});
