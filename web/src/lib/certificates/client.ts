import { LIMITS, type Options } from './core';
import { deferred } from '../deferred.js';
import { CertificateRenderer } from './render';
import { extractPdfText } from './pdf';
import type { WorkerResponse } from './protocol';

const form = document.querySelector<HTMLFormElement>('#sertifikat-form')!;
const fields = document.querySelector<HTMLFieldSetElement>('#certificate-fields')!;
const fileInput = form.elements.namedItem('data') as HTMLInputElement;
const sheetInput = form.elements.namedItem('sheet') as HTMLSelectElement;
const generate = document.querySelector<HTMLButtonElement>('#generate-btn')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel-btn')!;
const download = document.querySelector<HTMLButtonElement>('#download-btn')!;
const status = document.querySelector<HTMLElement>('#sertifikat-status')!;
const progress = document.querySelector<HTMLProgressElement>('#certificate-progress')!;
const yieldToBrowser = () => {
  const { promise, resolve } = deferred<void>();
  setTimeout(() => resolve(undefined), 0);
  return promise;
};
let worker: Worker | null = null;
let renderer: CertificateRenderer | null = null;
let abort: AbortController | null = null;
let run = 0, loading = false, generating = false;
let pendingLoad: { resolve: () => void; reject: (reason: unknown) => void } | null = null;
let archive: { url: string; name: string; kind: 'zip' | 'pdf' } | null = null;
type ObjectUrlTimer = ReturnType<typeof setTimeout>;
const urls = new Map<string, ObjectUrlTimer | null>();

function notice(message: string, error = false): void {
  status.textContent = message;
  status.className = error ? 'ui-notice error' : 'ui-notice';
  status.hidden = false;
}

function releaseUrl(url: string): void {
  clearTimeout(urls.get(url) ?? undefined);
  URL.revokeObjectURL(url);
  urls.delete(url);
}

function disposeResources(): void {
  run++;
  abort?.abort(); abort = null;
  worker?.terminate(); worker = null;
  renderer?.dispose(); renderer = null;
  pendingLoad?.reject(new DOMException('Dibatalkan', 'AbortError')); pendingLoad = null;
  for (const [url, timer] of [...urls]) if (timer == null) releaseUrl(url);
  archive = null;
  download.hidden = true;
  cancel.hidden = true;
  fields.disabled = false;
  generate.disabled = false;
  generate.textContent = 'Buat Sertifikat';
  generating = false; loading = false;
}

function fail(error: unknown): void {
  disposeResources();
  progress.hidden = true;
  notice(error instanceof Error ? error.message : 'Gagal membuat sertifikat.', true);
}

async function receive(data: WorkerResponse, token: number): Promise<void> {
  if (token !== run) return;
  if (data.type === 'loaded') {
    const selected = sheetInput.value;
    sheetInput.replaceChildren(...data.sheets.map((name: string) => new Option(name, name)));
    if (!data.sheets.length) sheetInput.add(new Option('Tidak berlaku untuk CSV / PDF', ''));
    if (data.sheets.includes(selected)) sheetInput.value = selected;
    sheetInput.disabled = !data.sheets.length;
    loading = false;
    cancel.hidden = true;
    generate.disabled = false;
    notice(data.sheets.length ? 'Berkas siap. Pilih sheet; baris judul terdeteksi otomatis atau dapat diisi manual.' : 'Berkas siap diproses di browser. Baris judul terdeteksi otomatis atau dapat diisi manual.');
    pendingLoad?.resolve(); pendingLoad = null;
  } else if (data.type === 'parsed') {
    notice(`Memeriksa ukuran teks ${data.rows.length} peserta…`);
    renderer = new CertificateRenderer();
    await renderer.load();
    if (token !== run) return;
    for (let index = 0; index < data.rows.length; index++) {
      renderer!.validate(data.rows[index]);
      if (index % 25 === 0) { await yieldToBrowser(); if (token !== run) return; }
    }
    worker!.postMessage({ type: 'start' });
  } else if (data.type === 'render') {
    notice(`Membuat sertifikat ${data.index + 1} dari ${data.total}…`);
    progress.max = data.total;
    progress.value = data.index;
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
    archive = { url, name: `sertifikat-png-bagian-${String(data.part).padStart(3, '0')}.zip`, kind: 'zip' };
    download.textContent = `Unduh ZIP PNG bagian ${data.part} (${data.count} peserta)${data.completed < data.total ? ' dan lanjut' : ''}`;
    download.hidden = false;
    notice(`${data.completed} dari ${data.total} sertifikat selesai. Unduh ZIP PNG untuk melanjutkan.`);
  } else if (data.type === 'pdf') {
    const url = URL.createObjectURL(new Blob([data.buffer], { type: 'application/pdf' }));
    urls.set(url, null);
    archive = { url, name: 'sertifikat-gabungan.pdf', kind: 'pdf' };
    download.textContent = `Unduh satu PDF gabungan (${data.total} halaman)`;
    download.hidden = false;
    notice(`PDF gabungan siap: ${data.total} peserta dalam satu berkas.`);
  } else if (data.type === 'done') {
    disposeResources();
    progress.hidden = true;
    notice(data.format === 'pdf'
      ? `${data.total} sertifikat selesai dalam satu PDF gabungan.`
      : data.format === 'both'
        ? `${data.total} sertifikat selesai: satu PDF gabungan dan ${data.parts} ZIP PNG.`
        : `${data.total} sertifikat selesai dalam ${data.parts} ZIP PNG.`);
  } else if (data.type === 'error') {
    fail(new Error(data.message));
  }
}

async function prepareFile(file: File): Promise<void> {
  disposeResources();
  if (typeof Worker === 'undefined') throw new Error('Gunakan browser yang mendukung Web Worker.');
  if (!file.size || file.size > LIMITS.inputBytes) throw new Error('Berkas harus berisi data dan maksimal 10 MiB.');
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!['csv', 'xlsx', 'xls', 'pdf'].includes(extension)) throw new Error('Format yang didukung: CSV, XLSX, XLS, dan PDF dengan lapisan teks.');
  const token = run;
  abort = new AbortController();
  loading = true;
  generate.disabled = true;
  cancel.hidden = false;
  progress.hidden = false;
  progress.removeAttribute('value');
  notice('Membaca berkas secara lokal…');
  let buffer = await file.arrayBuffer();
  if (token !== run) throw new DOMException('Dibatalkan', 'AbortError');
  let text = '';
  if (extension === 'pdf') {
    text = await extractPdfText(buffer, abort.signal, (page, total) => notice(`Membaca teks PDF halaman ${page} dari ${total}…`));
    if (token !== run) throw new DOMException('Dibatalkan', 'AbortError');
    buffer = new ArrayBuffer(0); // PDF.js already transferred the original buffer.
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

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (!file) { disposeResources(); progress.hidden = true; return; }
  void prepareFile(file).catch(error => { if (error?.name !== 'AbortError') fail(error); });
});

form.addEventListener('submit', event => {
  event.preventDefault();
  if (loading || generating) return;
  void (async () => {
    const file = fileInput.files?.[0];
    if (!file) throw new Error('Pilih berkas data.');
    if (!worker) await prepareFile(file);
    const headerRow = Number((form.elements.namedItem('headerRow') as HTMLInputElement).value);
    if (!Number.isInteger(headerRow) || headerRow < 0 || headerRow > LIMITS.sourceRows) throw new Error('Nomor baris judul harus 0 (otomatis) atau bilangan bulat 1–10000.');
    const options: Options = {
      sheet: sheetInput.value, headerRow,
      event: (form.elements.namedItem('batchLabel') as HTMLTextAreaElement).value,
      footer: (form.elements.namedItem('locationDate') as HTMLInputElement).value,
      format: (form.elements.namedItem('format') as HTMLSelectElement).value as Options['format'],
    };
    generating = true;
    fields.disabled = true;
    generate.disabled = true;
    generate.textContent = 'Memproses…';
    cancel.hidden = false;
    progress.hidden = false;
    progress.removeAttribute('value');
    notice('Membaca dan memvalidasi seluruh peserta…');
    worker!.postMessage({ type: 'parse', options });
  })().catch(error => { if (error?.name !== 'AbortError') fail(error); });
});

cancel.addEventListener('click', () => {
  disposeResources();
  progress.hidden = true;
  notice('Proses dibatalkan; memori pemrosesan telah dilepas. ZIP yang sudah diunduh tetap tersimpan. Pilih Buat Sertifikat untuk memulai ulang.');
});

download.addEventListener('click', () => {
  if (!archive || !worker) return;
  const { url, name } = archive;
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = name;
  document.body.append(anchor); anchor.click(); anchor.remove();
  urls.set(url, setTimeout(() => releaseUrl(url), 1000));
  archive = null;
  download.hidden = true;
  notice('Unduhan dimulai. Melanjutkan pemrosesan…');
  worker.postMessage({ type: 'resume' });
});

window.addEventListener('pagehide', () => disposeResources());
document.addEventListener('astro:before-swap', () => disposeResources(), { once: true });
