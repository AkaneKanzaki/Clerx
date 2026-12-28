import type { ColumnDefinition, ImportPreviewOptions } from '@sistem-informasi/shared';
import { deferred } from '../deferred.js';
import { RequestGate, formatOfFile, type ImportFormat, type PreparedColumn } from './core';

export interface ImportPreviewData {
  sheets?: string[];
  sourceColumns: string[];
  columns: ColumnDefinition[];
  previewRows: string[][];
  rowCount: number;
}

interface PreviewResponse {
  id: number;
  type: 'preview';
  sheets?: string[];
  sourceColumns: string[];
  columns: ColumnDefinition[];
  previewRows: string[][];
  rowCount: number;
}

interface PreparedResponse { id: number; type: 'prepared'; buffer: ArrayBuffer; rowCount: number }
interface ErrorResponse { id: number; type: 'error'; message: string; sheets?: string[] }

export class ImportPreviewError extends Error {
  readonly sheets?: string[];

  constructor(message: string, sheets?: string[]) {
    super(message);
    this.name = 'ImportPreviewError';
    this.sheets = sheets;
  }
}
type WorkerResponse = PreviewResponse | PreparedResponse | ErrorResponse;

interface PendingRequest {
  resolve: (response: PreviewResponse | PreparedResponse) => void;
  reject: (error: unknown) => void;
}

// One heavy parse/prepare at a time across every card: each job can hold the
// source bytes, the full row table, and the prepared CSV simultaneously.
let slotInUse = false;
const slotWaiters: (() => void)[] = [];

function acquireSlot(): Promise<() => void> {
  const { promise, resolve } = deferred<() => void>();
  const grant = () => { slotInUse = true; resolve(releaseSlot); };
  if (!slotInUse) grant();
  else slotWaiters.push(grant);
  return promise;
}

function releaseSlot(): void {
  const next = slotWaiters.shift();
  if (next) next();
  else slotInUse = false;
}

function staleError(): DOMException {
  return new DOMException('Permintaan lama dibatalkan.', 'AbortError');
}

/**
 * One local-import session per upload card. The session owns a dedicated
 * worker (terminated on dispose) and re-reads the original File for every
 * preview/prepare request, so changing sheet, header row, or any parse
 * option reparses the untouched source locally. Requests are generation
 * guarded: starting a new one, or disposing the session, makes late
 * responses stale and they are discarded by the caller.
 */
export class LocalImportSession {
  readonly format: ImportFormat;
  private readonly file: File;
  private readonly gate = new RequestGate();
  private readonly pending = new Map<number, PendingRequest>();
  private worker: Worker | null = null;
  private sequence = 0;
  private disposed = false;

  constructor(file: File) {
    this.file = file;
    const format = formatOfFile(file.name, file.type);
    if (!format) throw new Error(`Tipe file tidak didukung: ${file.name}. Gunakan .csv, .tsv, atau .xlsx.`);
    this.format = format;
  }

  async preview(options: ImportPreviewOptions): Promise<ImportPreviewData> {
    const response = await this.request({ kind: 'preview', options }) as PreviewResponse;
    return {
      sheets: response.sheets,
      sourceColumns: response.sourceColumns,
      columns: response.columns,
      previewRows: response.previewRows,
      rowCount: response.rowCount,
    };
  }

  async prepare(options: ImportPreviewOptions, columns: PreparedColumn[]): Promise<{ blob: Blob; rowCount: number }> {
    const response = await this.request({ kind: 'prepare', options, columns }) as PreparedResponse;
    return { blob: new Blob([response.buffer], { type: 'text/csv;charset=utf-8' }), rowCount: response.rowCount };
  }

  dispose(): void {
    this.disposed = true;
    this.gate.invalidate();
    for (const pending of this.pending.values()) pending.reject(staleError());
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
        const pending = this.pending.get(data.id);
        if (!pending) return;
        this.pending.delete(data.id);
        if (data.type === 'error') pending.reject(new ImportPreviewError(data.message, data.sheets));
        else pending.resolve(data);
      };
      worker.onerror = () => {
        for (const pending of this.pending.values()) pending.reject(new Error('Pembaca berkas di browser gagal. Muat ulang halaman dan coba lagi.'));
        this.pending.clear();
        worker.terminate();
        if (this.worker === worker) this.worker = null;
      };
      worker.onmessageerror = () => {
        for (const pending of this.pending.values()) pending.reject(new Error('Browser gagal menerima hasil pembacaan berkas.'));
        this.pending.clear();
      };
      this.worker = worker;
    }
    return this.worker;
  }

  private async request(
    payload: { kind: 'preview'; options: ImportPreviewOptions } | { kind: 'prepare'; options: ImportPreviewOptions; columns: PreparedColumn[] },
  ): Promise<PreviewResponse | PreparedResponse> {
    if (this.disposed) throw staleError();
    const token = this.gate.begin();
    const release = await acquireSlot();
    try {
      if (this.disposed || !this.gate.isCurrent(token)) throw staleError();
      const buffer = await this.file.arrayBuffer();
      if (this.disposed || !this.gate.isCurrent(token)) throw staleError();
      const id = ++this.sequence;
      const worker = this.ensureWorker();
      const { promise, resolve, reject } = deferred<PreviewResponse | PreparedResponse>();
      this.pending.set(id, { resolve, reject });
      // Svelte 5 $state values are proxies and cannot cross postMessage.
      const options = { ...payload.options };
      const message = payload.kind === 'prepare'
        ? { id, kind: payload.kind, format: this.format, buffer, options, columns: payload.columns.map(column => ({ outputName: column.outputName, type: column.type, role: column.role })) }
        : { id, kind: payload.kind, format: this.format, buffer, options };
      worker.postMessage(message, [buffer]);
      const response = await promise;
      if (this.disposed || !this.gate.isCurrent(token)) throw staleError();
      return response;
    } finally {
      release();
    }
  }
}
