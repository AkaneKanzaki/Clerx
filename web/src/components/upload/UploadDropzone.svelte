<script lang="ts">
  import * as tus from 'tus-js-client';
  import { deferred } from '../../lib/deferred.js';
  import { apiFetch, errorMessage, ApiError, isAbort } from '../../lib/state/api.js';
  import type { ColumnDefinition, ImportPreviewOptions, JobStatus, DryRun } from '@sistem-informasi/shared';
  import { ImportPreviewError, LocalImportSession, type ImportPreviewData } from '../../lib/imports/client.js';
  import { NORMALIZED_TRANSPORT_OPTIONS, assertBrowserFileSize, defaultDateColumn, type PreparedColumn } from '../../lib/imports/core.js';

  interface Props {
    targetDatasetId?: string;
    targetDatasetName?: string;
    confirming?: boolean;
    onImportComplete?: () => void;
  }
  let { targetDatasetId = '', targetDatasetName = '', confirming = $bindable(false), onImportComplete }: Props = $props();
  const RECEIPT_KEY = 'clerx:last-import-receipt:v1';

  // ── Types ─────────────────────────────────────────────────────────────────
  /** Editable column aligned by ordinal to the source column of the same index. */
  type EditableColumn = ColumnDefinition & { removed?: boolean };

  interface PreviewResult {
    sheets?: string[];
    sourceColumns: string[];
    columns: EditableColumn[];
    previewRows: string[][];
    rowCount: number;
  }

  type ImportMode = 'replace' | 'append' | 'upsert';

  type CardPhase = 'reading' | 'preparing' | 'uploading' | 'previewing' | 'schema' | 'confirming' | 'done' | 'error';

  interface UploadCard {
    id: string;         // unique per card
    file: File;
    upload: tus.Upload | null;
    phase: CardPhase;
    progress: number;   // 0-100
    bytesSent: number;
    bytesTotal: number;
    speedBps: number;
    remainingSec: number;
    lastSpeedTs: number;
    lastBytesSent: number;
    paused: boolean;
    uploadId: string;
    preview: PreviewResult | null;
    // schema editor state (same length/order as preview.sourceColumns)
    columns: EditableColumn[];
    dateColumn: string | null;
    mode: ImportMode;
    keys: string[];
    options: ImportPreviewOptions;
    // dry-run result
    dryRun: DryRun | null;
    jobId: string | null;
    datasetId: string | null;
    datasetName: string;
    stage: 'mapping' | 'review';
    replacementAcknowledged: boolean;
    // counts after confirm
    rowsAccepted: number | null;
    rowsRejected: number | null;
    errorMsg: string | null;
  }

  // ── State ─────────────────────────────────────────────────────────────────
  let cards = $state<UploadCard[]>([]);
  let dragOver = $state(false);
  const cardControllers = new Map<string, AbortController>();
  const cardSessions = new Map<string, LocalImportSession>();
  let componentDisposed = false;

  $effect(() => {
    return () => {
      componentDisposed = true;
      for (const ctrl of cardControllers.values()) {
        ctrl.abort();
      }
      cardControllers.clear();
      for (const session of cardSessions.values()) session.dispose();
      cardSessions.clear();
      for (const c of cards) {
        if (c.upload) {
          try { c.upload.abort(); } catch { /* ignore */ }
        }
      }
    };
  });
  let dropError = $state<string | null>(null);
  let importInProgress = $derived(confirming || cards.some(card => card.phase === 'confirming'));

  const ACCEPTED = ['.csv', '.xlsx', '.tsv'];
  const ACCEPTED_MIME = ['text/csv', 'text/tab-separated-values', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];

  // ── Helpers ───────────────────────────────────────────────────────────────
  function uid(): string {
    return Math.random().toString(36).slice(2);
  }

  function defaultOptions(format: LocalImportSession['format']): ImportPreviewOptions {
    return {
      delimiter: format === 'tsv' ? '\t' : ',',
      encoding: 'utf-8',
      hasHeader: true,
      headerRow: 0,
      dateFormat: 'auto',
      decimalSeparator: '.',
    };
  }

  function isAccepted(file: File): boolean {
    const name = file.name.toLowerCase();
    return ACCEPTED.some(ext => name.endsWith(ext)) || ACCEPTED_MIME.includes(file.type);
  }

  function formatSpeed(bps: number): string {
    const kbps = bps / 1024;
    return kbps < 1024 ? `${kbps.toFixed(1)} KB/s` : `${(kbps / 1024).toFixed(2)} MB/s`;
  }

  function cleanErrorMessage(msg: string | null | undefined): string {
    if (!msg) return 'Terjadi kesalahan sistem.';
    const jsonMatch = msg.match(/\{.*"error"\s*:\s*"([^"]+)".*\}/);
    if (jsonMatch) return jsonMatch[1];
    return msg;
  }

  function formatTime(sec: number): string {
    if (!isFinite(sec) || sec < 0) return '—';
    if (sec < 60) return `${Math.ceil(sec)}d`;
    return `${Math.floor(sec / 60)}m ${Math.ceil(sec % 60)}d`;
  }

  function patchCard(cardId: string, patch: Partial<UploadCard>) {
    cards = cards.map(c => c.id === cardId ? { ...c, ...patch } : c);
  }

  function isStale(cardId: string): boolean {
    return componentDisposed || !cardControllers.has(cardId) || !cards.some(c => c.id === cardId);
  }

  function applyPreview(card: UploadCard, data: ImportPreviewData): Partial<UploadCard> {
    const columns = data.columns.map(col => ({ ...col }));
    const defaultKeys = columns.filter(col => col.role === 'id').map(col => col.name);
    return {
      phase: 'schema' as const,
      preview: { sheets: data.sheets, sourceColumns: data.sourceColumns, columns, previewRows: data.previewRows, rowCount: data.rowCount },
      columns,
      dateColumn: defaultDateColumn(columns),
      keys: card.keys.length > 0
        ? card.keys.filter(k => columns.some(col => col.name === k && col.role !== 'ignore'))
        : defaultKeys,
    };
  }

  // ── Local preview (nothing is uploaded yet) ───────────────────────────────
  async function startLocalPreview(file: File) {
    let session: LocalImportSession;
    try {
      assertBrowserFileSize(file.size);
      session = new LocalImportSession(file);
    } catch (e) {
      dropError = errorMessage(e);
      return;
    }
    const cardId = uid();
    const card: UploadCard = {
      id: cardId,
      file,
      upload: null,
      phase: 'reading',
      progress: 0,
      bytesSent: 0,
      bytesTotal: 0,
      speedBps: 0,
      remainingSec: Infinity,
      lastSpeedTs: Date.now(),
      lastBytesSent: 0,
      paused: false,
      uploadId: '',
      preview: null,
      columns: [],
      dateColumn: null,
      mode: 'replace',
      keys: [],
      options: defaultOptions(session.format),
      dryRun: null,
      jobId: null,
      datasetId: targetDatasetId || null,
      datasetName: targetDatasetName || targetDatasetId || file.name.replace(/\.[^.]+$/, ''),
      stage: 'mapping',
      replacementAcknowledged: false,
      rowsAccepted: null,
      rowsRejected: null,
      errorMsg: null,
    };
    cards = [...cards, card];
    cardSessions.set(cardId, session);
    const ctrl = new AbortController();
    cardControllers.set(cardId, ctrl);

    try {
      const data = await session.preview(card.options);
      if (isStale(cardId)) return;
      patchCard(cardId, applyPreview(card, data));
    } catch (e) {
      if (isStale(cardId) || isAbort(e)) return;
      const sheets = e instanceof ImportPreviewError ? e.sheets : undefined;
      patchCard(cardId, {
        phase: 'schema',
        errorMsg: errorMessage(e),
        preview: { sheets, sourceColumns: [], columns: [], previewRows: [], rowCount: 0 },
        columns: [],
        dateColumn: null,
      });
    }
  }

  /** Any parse-option change reparses the original selected File locally. */
  async function changeParseOptions(cardId: string, patch: Partial<ImportPreviewOptions>) {
    const c = cards.find(x => x.id === cardId);
    const session = cardSessions.get(cardId);
    if (!c || !session || isStale(cardId)) return;
    const newOptions: ImportPreviewOptions = { ...c.options, ...patch };
    patchCard(cardId, { options: newOptions, phase: 'previewing', errorMsg: null, dryRun: null, jobId: null, stage: 'mapping' });
    try {
      const data = await session.preview(newOptions);
      if (isStale(cardId)) return;
      const current = cards.find(x => x.id === cardId);
      if (!current) return;
      patchCard(cardId, applyPreview(current, data));
    } catch (e) {
      if (isStale(cardId) || isAbort(e)) return;
      const current = cards.find(x => x.id === cardId);
      const sheets = e instanceof ImportPreviewError ? e.sheets : current?.preview?.sheets;
      patchCard(cardId, {
        phase: 'schema',
        errorMsg: errorMessage(e),
        preview: { sheets, sourceColumns: [], columns: [], previewRows: [], rowCount: 0 },
        columns: [],
        dateColumn: null,
      });
    }
  }

  // ── File input / drop ─────────────────────────────────────────────────────
  function handleFiles(files: FileList | File[]) {
    if (importInProgress) {
      dropError = 'Tunggu sampai perubahan selesai diterapkan sebelum memilih berkas lain.';
      return;
    }
    dropError = null;
    const list = Array.from(files);
    const rejected = list.filter(f => !isAccepted(f));
    if (rejected.length) {
      dropError = `Tipe file tidak didukung: ${rejected.map(f => f.name).join(', ')}. Gunakan .csv, .xlsx, atau .tsv.`;
    }
    for (const f of list) {
      if (isAccepted(f)) void startLocalPreview(f);
    }
  }

  function onFileInput(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    if (input.files?.length) handleFiles(input.files);
    input.value = '';
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    dragOver = false;
    if (e.dataTransfer?.files.length) handleFiles(e.dataTransfer.files);
  }

  function onDragOver(e: DragEvent) {
    e.preventDefault();
    dragOver = !importInProgress;
  }
  function onDragLeave() { dragOver = false; }

  // ── Upload controls ───────────────────────────────────────────────────────
  function pauseUpload(cardId: string) {
    const c = cards.find(x => x.id === cardId);
    if (!c?.upload) return;
    c.upload.abort();
    cards = cards.map(x => x.id === cardId ? { ...x, paused: true } : x);
  }

  function resumeUpload(cardId: string) {
    const c = cards.find(x => x.id === cardId);
    if (!c?.upload) return;
    c.upload.start();
    cards = cards.map(x => x.id === cardId ? { ...x, paused: false } : x);
  }

  function cancelUpload(cardId: string) {
    const ctrl = cardControllers.get(cardId);
    if (ctrl) {
      ctrl.abort();
      cardControllers.delete(cardId);
    }
    cardSessions.get(cardId)?.dispose();
    cardSessions.delete(cardId);
    const c = cards.find(x => x.id === cardId);
    if (c?.upload) {
      try { c.upload.abort(); } catch { /* ignore */ }
    }
    cards = cards.filter(x => x.id !== cardId);
  }

  // ── Schema editor mutations ───────────────────────────────────────────────
  function updateColumn(cardId: string, idx: number, patch: Partial<ColumnDefinition>) {
    cards = cards.map(c => {
      if (c.id !== cardId) return c;
      const oldName = c.columns[idx]?.name;
      const columns = c.columns.map((col, i) => i === idx ? { ...col, ...patch } : col);
      let keys = c.keys;
      if (patch.name && oldName && patch.name !== oldName) {
        keys = keys.map(k => k === oldName ? patch.name! : k);
      }
      if (patch.role === 'ignore') {
        const ignoredName = columns[idx]?.name;
        if (ignoredName) keys = keys.filter(k => k !== ignoredName);
      } else if (patch.role === 'id' && patch.name === undefined) {
        const colName = columns[idx]?.name;
        if (colName && c.mode === 'upsert' && !keys.includes(colName)) keys = [...keys, colName];
      }
      return { ...c, columns, dateColumn: c.dateColumn && columns.some(column => column.name === c.dateColumn && column.role === 'date' && !column.removed) ? c.dateColumn : defaultDateColumn(columns.filter(column => !column.removed)), keys, dryRun: null, jobId: null, stage: 'mapping' };
    });
  }

  const toggleKey = (cardId: string, colName: string) => {
    cards = cards.map(c => {
      if (c.id !== cardId) return c;
      const keys = c.keys.includes(colName) ? c.keys.filter(k => k !== colName) : [...c.keys, colName];
      return { ...c, keys, errorMsg: null };
    });
  };

  /** Removal keeps the column's ordinal slot (role ignore) so schema positions never shift. */
  const deleteColumn = (cardId: string, idx: number) => {
    cards = cards.map(c => {
      if (c.id !== cardId) return c;
      const columns = c.columns.map((col, i) => i === idx ? { ...col, role: 'ignore' as const, removed: true } : col);
      const keys = c.keys.filter(k => columns.some(col => col.name === k && !col.removed && col.role !== 'ignore'));
      return { ...c, columns, dateColumn: c.dateColumn && columns.some(column => column.name === c.dateColumn && column.role === 'date' && !column.removed) ? c.dateColumn : defaultDateColumn(columns.filter(column => !column.removed)), keys, errorMsg: null };
    });
  };

  /** Output header per ordinal column: edited name when kept, source name when ignored/removed. */
  function preparedColumnsFor(card: UploadCard): PreparedColumn[] {
    return card.columns.map((col, i) => ({
      outputName: col.removed || col.role === 'ignore' ? card.preview?.sourceColumns[i] ?? col.name : col.name,
      type: col.type,
      role: col.role,
    }));
  }

  function sentColumnsFor(card: UploadCard): ColumnDefinition[] {
    return preparedColumnsFor(card).map((col, i) => ({
      name: col.outputName,
      type: col.type,
      role: card.columns[i]!.role,
      required: card.columns[i]!.required,
    }));
  }

  function validateBeforeDryRun(card: UploadCard): string | null {
    const kept = card.columns.filter(col => !col.removed && col.role !== 'ignore');
    if (kept.length === 0) return 'Pilih minimal satu kolom yang akan diimpor.';
    if (kept.some(col => col.name.trim() === '')) return 'Ada nama kolom yang kosong. Isi namanya atau hapus kolom tersebut.';
    const outputNames = preparedColumnsFor(card).map(col => col.outputName.trim());
    const dup = outputNames.find((name, i) => outputNames.indexOf(name) !== i);
    if (dup) return `Nama kolom "${dup}" dipakai lebih dari sekali. Buat nama kolom yang unik sebelum memeriksa perubahan.`;
    if (card.mode === 'upsert' && card.keys.length === 0) {
      return 'Pilih minimal satu kolom kunci untuk mode "Perbarui atau tambah".';
    }
    return null;
  }

  // ── Import flow ───────────────────────────────────────────────────────────
  /** Uploads the worker-prepared CSV via tus; resolves with the server upload id. */
  function uploadPreparedCsv(cardId: string, blob: Blob): Promise<string> {
    const { promise, resolve, reject } = deferred<string>();
    const current = cards.find(x => x.id === cardId);
    if (!current) { reject(new Error('Kartu unggahan tidak ditemukan.')); return promise; }

    void (async () => {
      if (isStale(cardId)) return;

      const upload = new tus.Upload(blob, {
        endpoint: '/api/uploads',
        chunkSize: 8 * 1024 * 1024,
        retryDelays: [0, 1000, 3000, 5000],
        metadata: {
          filename: `${current.datasetName || 'impor'}.csv`,
          size: String(blob.size),
        },
        onError: (err) => reject(err),
        onProgress: (bytesSent, bytesTotal) => {
          const c = cards.find(x => x.id === cardId);
          if (!c || isStale(cardId)) return;
          const now = Date.now();
          const dtMs = now - c.lastSpeedTs;
          const dBytes = bytesSent - c.lastBytesSent;
          const speedBps = dtMs > 0 ? (dBytes / dtMs) * 1000 : c.speedBps;
          const remaining = speedBps > 0 ? (bytesTotal - bytesSent) / speedBps : Infinity;
          patchCard(cardId, {
            bytesSent,
            bytesTotal,
            progress: bytesTotal > 0 ? Math.floor((bytesSent / bytesTotal) * 100) : 0,
            speedBps,
            remainingSec: remaining,
            lastSpeedTs: now,
            lastBytesSent: bytesSent,
          });
        },
        onSuccess: () => {
          if (isStale(cardId)) return;
          const uploadId = (upload.url ?? '').split('/').filter(Boolean).pop() ?? '';
          patchCard(cardId, { uploadId, progress: 100 });
          resolve(uploadId);
        },
      });

      patchCard(cardId, { upload, phase: 'uploading', bytesSent: 0, bytesTotal: blob.size, progress: 0, paused: false });
      upload.start();
    })().catch(reject);
    return promise;
  }

  async function runDryRun(cardId: string) {
    const c = cards.find(x => x.id === cardId);
    if (!c || componentDisposed) return;
    if (c.phase === 'preparing' || c.phase === 'uploading' || c.phase === 'confirming') return;
    const validationError = validateBeforeDryRun(c);
    if (validationError) {
      patchCard(cardId, { errorMsg: validationError });
      return;
    }
    const session = cardSessions.get(cardId);
    if (!session) {
      patchCard(cardId, { errorMsg: 'Berkas perlu dibaca ulang. Hapus kartu ini lalu pilih berkas lagi.' });
      return;
    }
    let ctrl = cardControllers.get(cardId);
    if (!ctrl || ctrl.signal.aborted) {
      ctrl = new AbortController();
      cardControllers.set(cardId, ctrl);
    }
    const signal = ctrl.signal;
    patchCard(cardId, { phase: 'preparing', errorMsg: null, dryRun: null, jobId: null, uploadId: '' });

    let preparedBlob: Blob;
    try {
      const prepared = await session.prepare(c.options, preparedColumnsFor(c));
      if (signal.aborted || isStale(cardId)) return;
      preparedBlob = prepared.blob;
    } catch (e) {
      if (signal.aborted || isStale(cardId) || isAbort(e)) return;
      patchCard(cardId, { phase: 'schema', errorMsg: errorMessage(e) });
      return;
    }

    let uploadId: string;
    try {
      uploadId = await uploadPreparedCsv(cardId, preparedBlob);
      if (signal.aborted || isStale(cardId)) return;
    } catch (e) {
      if (signal.aborted || isStale(cardId) || isAbort(e)) return;
      patchCard(cardId, { phase: 'schema', errorMsg: errorMessage(e) });
      return;
    }

    patchCard(cardId, { phase: 'confirming', errorMsg: null });
    try {
      const latest = cards.find(x => x.id === cardId);
      if (!latest) return;
      // Step 1: POST /api/imports with the prepared-CSV transport options.
      const job = await apiFetch<JobStatus>('/api/imports', {
        method: 'POST',
        signal,
        body: {
          uploadId,
          datasetName: latest.datasetId ? undefined : latest.datasetName,
          dataset: latest.datasetId ?? undefined,
          mode: latest.mode,
          options: NORMALIZED_TRANSPORT_OPTIONS,
          columns: sentColumnsFor(latest),
          dateColumn: latest.dateColumn ?? undefined,
          keys: latest.keys,
        },
      });
      if (signal.aborted || isStale(cardId)) return;
      let jobId = job.id;
      let datasetId = job.dataset ?? null;
      patchCard(cardId, { jobId, datasetId });

      // Step 2: Poll until staged or completed
      let currentJob = job;
      while (currentJob.status === 'queued' || currentJob.status === 'running') {
        if (signal.aborted || isStale(cardId)) return;
        await sleep(800);
        if (signal.aborted || isStale(cardId)) return;
        currentJob = await apiFetch<JobStatus>(`/api/jobs/${jobId}`, { signal });
      }
      if (signal.aborted || isStale(cardId)) return;
      if (currentJob.status === 'failed' || currentJob.status === 'cancelled') {
        throw new Error(currentJob.error ?? `Job ${currentJob.status}`);
      }
      const resObj = currentJob.result as Record<string, unknown> | undefined;
      const resDataset = typeof resObj?.datasetId === 'string' ? resObj.datasetId : null;
      datasetId = currentJob.dataset ?? resDataset ?? datasetId;
      if (!datasetId || !/^ds_[a-zA-Z0-9_-]{1,80}$/.test(datasetId)) {
        throw new Error('ID dataset belum terbentuk dari tahap pra-impor.');
      }
      patchCard(cardId, { datasetId });

      // Step 3: dry-run
      const dry = await apiFetch<DryRun>(
        `/api/datasets/${datasetId}/imports/${jobId}/dry-run`,
        { method: 'POST', body: {}, signal }
      );
      if (signal.aborted || isStale(cardId)) return;
      const expected = cards.find(item => item.id === cardId)?.preview?.rowCount ?? 0;
      const reconciled = dry.rowsToInsert + dry.rowsToUpdate + dry.rowsToSkip + dry.rowsToReject;
      if (expected !== reconciled) {
        patchCard(cardId, { phase: 'schema', errorMsg: `Pemeriksaan membaca ${reconciled.toLocaleString('id-ID')} dari ${expected.toLocaleString('id-ID')} baris. Periksa pemetaan kembali sebelum menerapkan.` });
        return;
      }
      patchCard(cardId, { dryRun: dry, phase: 'schema', stage: 'review', replacementAcknowledged: false });
    } catch (e) {
      if (signal.aborted || isStale(cardId) || isAbort(e)) return;
      patchCard(cardId, { phase: 'schema', errorMsg: errorMessage(e) });
    }
  }

  async function confirmImport(cardId: string) {
    const c = cards.find(x => x.id === cardId);
    if (!c?.jobId || componentDisposed) return;
    let ctrl = cardControllers.get(cardId);
    if (!ctrl || ctrl.signal.aborted) {
      ctrl = new AbortController();
      cardControllers.set(cardId, ctrl);
    }
    const signal = ctrl.signal;
    let datasetId = c.datasetId;
    if (!datasetId) {
      const current = await apiFetch<JobStatus>(`/api/jobs/${c.jobId}`, { signal }).catch(() => null);
      if (signal.aborted || isStale(cardId)) return;
      const resObj = current?.result as Record<string, unknown> | undefined;
      datasetId = current?.dataset ?? (typeof resObj?.datasetId === 'string' ? resObj.datasetId : null);
    }
    if (!datasetId) {
      patchCard(cardId, { errorMsg: 'Dataset ID tidak valid untuk konfirmasi impor.' });
      return;
    }
    patchCard(cardId, { errorMsg: null });
    try {
      confirming = true;
      const result = await apiFetch<{ rowsAccepted: number; rowsRejected: number; rowsInserted?: number; rowsUpdated?: number; datasetId?: string }>(
        `/api/datasets/${datasetId}/imports/${c.jobId}/confirm`,
        { method: 'POST', body: {}, signal }
      );
      if (signal.aborted || isStale(cardId)) return;
      const activeId = result.datasetId ?? datasetId;
      const stored = await apiFetch<{ name: string; rowCount: number; dateColumn?: string | null }>(`/api/datasets/${activeId}`, { signal });
      if (signal.aborted || isStale(cardId)) return;
      const receipt = {
        datasetId: activeId,
        datasetName: stored.name || c.datasetName || activeId,
        mode: c.mode,
        rowsInserted: result.rowsInserted ?? c.dryRun?.rowsToInsert ?? 0,
        rowsUpdated: result.rowsUpdated ?? c.dryRun?.rowsToUpdate ?? 0,
        rowsAccepted: result.rowsAccepted,
        rowsRejected: result.rowsRejected,
        rowCount: stored.rowCount,
        dateColumn: stored.dateColumn ?? null,
        completedAt: new Date().toISOString(),
      };
      try { window.localStorage.setItem(RECEIPT_KEY, JSON.stringify(receipt)); } catch { /* browser storage may be disabled */ }
      patchCard(cardId, { phase: 'done', rowsAccepted: result.rowsAccepted, rowsRejected: result.rowsRejected });
      confirming = false;
      if (cards.every(item => item.id === cardId || item.phase === 'done')) {
        if (onImportComplete) onImportComplete();
        else window.location.assign(`/dashboard.web?dataset=${encodeURIComponent(activeId)}`);
      }
    } catch (e) {
      if (signal.aborted || isStale(cardId) || isAbort(e)) return;
      patchCard(cardId, { errorMsg: errorMessage(e) });
    } finally {
      confirming = false;
    }
  }

  function sleep(ms: number): Promise<void> {
    const { promise, resolve } = deferred<void>();
    setTimeout(() => resolve(undefined), ms);
    return promise;
  }

  function removeCard(cardId: string) {
    cancelUpload(cardId);
  }
</script>

{#snippet closeIcon()}
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="m6 6 12 12M18 6 6 18" /></svg>
{/snippet}

{#snippet checkIcon()}
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>
{/snippet}

{#snippet warningIcon()}
  <svg class="alert-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4m0 4h.01" /></svg>
{/snippet}

<div class="upload-wrap">
  <!-- Drop zone -->
  <div
    class="dropzone"
    class:compact={cards.length > 0}
    class:dropzone--active={dragOver}
    class:dropzone--disabled={importInProgress}
    ondragover={onDragOver}
    ondragleave={onDragLeave}
    ondrop={onDrop}
    role="region"
    aria-label="Area unggah berkas"
  >
    <svg class="folder-art" viewBox="0 0 206 138" fill="none" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <path d="M18 41q0-9 9-9h41l14 13h82q10 0 10 10v60H26z" fill="var(--primary)" />
      <g transform="rotate(-9 84 70)">
        <rect x="46" y="13" width="92" height="91" rx="7" fill="var(--brand-light)" stroke="var(--primary)" stroke-width="2" />
        <path d="M57 26h24M57 33h39" stroke="var(--primary)" stroke-width="3" stroke-linecap="round" />
      </g>
      <g transform="rotate(6 108 59)">
        <path d="M77 7h58l20 20v66H69V15q0-8 8-8Z" fill="var(--bg-surface)" stroke="var(--primary)" stroke-width="2" />
        <path d="M135 7v15q0 5 5 5h15" fill="var(--brand-light)" stroke="var(--primary)" stroke-width="2" />
        <rect x="82" y="34" width="60" height="31" rx="2" fill="var(--bg-subtle)" />
        <path d="M82 39h60" stroke="var(--primary)" stroke-width="9" />
        <path d="M82 53h60m-60 10h60m-42-20v21m22-21v21" stroke="var(--sky)" stroke-width="2" />
      </g>
      <path d="M27 68h55l13-12h81q10 0 8 10l-10 49q-2 8-10 8H37q-9 0-10-9L19 77q-2-9 8-9Z" fill="var(--sky)" stroke="var(--primary)" stroke-width="2" />
      <path d="M43 87h35m-33 9h19" stroke="var(--bg-surface)" stroke-linecap="round" stroke-width="5" />
      <circle cx="159" cy="100" r="32" fill="var(--primary)" stroke="var(--bg-surface)" stroke-width="4" />
      <path d="M159 109V85m-11 11 11-11 11 11m-23 20h24" stroke="var(--bg-surface)" stroke-width="5" stroke-linecap="round" />
    </svg>
    <div class="dropzone-text-group">
      <h2 class="dropzone-label">{dragOver ? 'Lepaskan berkas' : cards.length ? 'Tambah berkas' : 'Seret berkas ke sini'}</h2>
      <p class="dropzone-hint">CSV, TSV, XLSX · Maks. 25 MiB per berkas</p>
      {#if importInProgress}
        <p class="dropzone-hint" role="status">Tunggu hingga perubahan selesai diterapkan.</p>
      {:else if !cards.length}
        <p class="dropzone-hint">Pratinjau di perangkat ini. Data diunggah saat Anda memilih “Periksa perubahan”.</p>
      {/if}
    </div>
    <label class="ui-button btn-pick" class:is-disabled={importInProgress}>
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V3m-5 5 5-5 5 5M4 15v4q0 2 2 2h12q2 0 2-2v-4" /></svg>
      <span>Pilih berkas</span>
      <input
        type="file"
        accept=".csv,.xlsx,.tsv"
        multiple
        class="visually-hidden"
        disabled={importInProgress}
        onchange={onFileInput}
      />
    </label>
  </div>
  {#if dropError}
    <p class="alert" role="alert">{@render warningIcon()} <span>{dropError}</span>
      <button class="ui-icon-button control-motion dismiss" type="button" aria-label="Tutup pesan" onclick={() => dropError = null}>{@render closeIcon()}</button>
    </p>
  {/if}

  <!-- Upload cards -->
  {#each cards as card (card.id)}
    <section class="surface card panel-enter">
      <div class="card-header">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2h8l6 6v12q0 2-2 2H6q-2 0-2-2V4q0-2 2-2Zm8 0v6h6M8 12h8m-8 4h8m-5-4v4" /></svg>
        <h2 class="card-filename">{card.file.name}</h2>
        <button class="ui-icon-button control-motion" type="button" onclick={() => cancelUpload(card.id)} aria-label="Tutup {card.file.name}" disabled={importInProgress}>{@render closeIcon()}</button>
      </div>
      {#if card.phase !== 'error'}
        {@const step = card.phase === 'done' ? 3 : card.phase === 'reading' ? 0 : card.phase === 'previewing' || (card.phase === 'schema' && card.stage === 'mapping') ? 1 : 2}
        <ol class="import-steps" aria-label="Tahapan impor">
          {#each ['Berkas', 'Kolom', 'Tinjau'] as label, index (label)}
            <li class:complete={index < step} aria-current={index === step ? 'step' : undefined}>
              <span>{#if index < step}{@render checkIcon()}{:else}{index + 1}{/if}</span>{label}
            </li>
          {/each}
        </ol>
      {/if}

      {#if card.errorMsg}
        <div class="alert" role="alert">
          {@render warningIcon()}
          <div class="alert-content">
            <strong>Impor terhenti</strong>
            <span>{cleanErrorMessage(card.errorMsg)}</span>
          </div>
          <button class="ui-icon-button control-motion dismiss" type="button" aria-label="Tutup pesan" onclick={() => cards = cards.map(c => c.id === card.id ? { ...c, errorMsg: null } : c)}>{@render closeIcon()}</button>
        </div>
      {/if}

      {#if card.phase === 'reading'}
        <p class="status-msg" role="status">Membaca berkas di perangkat ini…</p>
        <div class="upload-controls">
          <button class="ui-button secondary btn--danger" type="button" onclick={() => cancelUpload(card.id)}>Batalkan</button>
        </div>

      {:else if card.phase === 'previewing'}
        <p class="status-msg" role="status">Membaca ulang berkas…</p>

      {:else if card.phase === 'preparing'}
        <p class="status-msg" role="status">Menyiapkan data…</p>
        <div class="upload-controls">
          <button class="ui-button secondary btn--danger" type="button" onclick={() => cancelUpload(card.id)}>Batalkan</button>
        </div>

      {:else if card.phase === 'uploading'}
        <!-- Progress bar -->
        <div class="progress-wrap">
          <progress max="100" value={card.progress} aria-label={`Progres unggah ${card.file.name}`}>{card.progress}%</progress>
          <div class="progress-meta">
            <strong>{card.paused ? 'Dijeda' : card.progress === 100 ? 'Memeriksa data' : 'Mengunggah'} · {card.progress}%</strong>
            {#if !card.paused && card.progress < 100 && card.speedBps > 0}
              <span>{formatSpeed(card.speedBps)}</span>
              <span>Sisa ~{formatTime(card.remainingSec)}</span>
            {/if}
          </div>
        </div>
        <div class="upload-controls">
          {#if card.paused}
            <button class="ui-button secondary" type="button" onclick={() => resumeUpload(card.id)}>Lanjutkan</button>
          {:else}
            <button class="ui-button secondary" type="button" onclick={() => pauseUpload(card.id)}>Jeda</button>
          {/if}
          <button class="ui-button secondary btn--danger" type="button" onclick={() => cancelUpload(card.id)}>Batalkan unggahan</button>
        </div>

      {:else if card.phase === 'confirming'}
        <p class="status-msg" role="status">Menerapkan perubahan…</p>

      {:else if card.phase === 'schema' && card.preview}
        {#if card.stage === 'mapping'}
        <!-- Parse options -->
        <details class="parse-options" open={Boolean(card.errorMsg || (card.preview.sheets?.length ?? 0) > 1)}>
          <summary>Pengaturan berkas</summary>
          <div class="options-grid">
            {#if !card.preview.sheets?.length}
            <label>Pemisah kolom
              <select
                value={card.options.delimiter}
                onchange={(e) => changeParseOptions(card.id, { delimiter: (e.currentTarget as HTMLSelectElement).value as ImportPreviewOptions['delimiter'] })}
              >
                <option value=",">,  (koma)</option>
                <option value=";">; (titik koma)</option>
                <option value={'\t'}>⇥ (tab)</option>
                <option value="|">| (pipa)</option>
              </select>
            </label>
            <label>Pengodean teks
              <select
                value={card.options.encoding}
                onchange={(e) => changeParseOptions(card.id, { encoding: (e.currentTarget as HTMLSelectElement).value as ImportPreviewOptions['encoding'] })}
              >
                <option value="utf-8">UTF-8</option>
                <option value="utf-16le">UTF-16 LE</option>
                <option value="latin1">Latin-1</option>
              </select>
            </label>
            {/if}
            <label>Format tanggal
              <select
                value={card.options.dateFormat}
                onchange={(e) => changeParseOptions(card.id, { dateFormat: (e.currentTarget as HTMLSelectElement).value as ImportPreviewOptions['dateFormat'] })}
              >
                <option value="auto">Otomatis</option>
                <option value="DD-MM-YYYY">DD-MM-YYYY</option>
                <option value="DD/MM/YYYY">DD/MM/YYYY</option>
                <option value="YYYY-MM-DD">YYYY-MM-DD</option>
              </select>
            </label>
            <label>Pemisah desimal
              <select
                value={card.options.decimalSeparator}
                onchange={(e) => changeParseOptions(card.id, { decimalSeparator: (e.currentTarget as HTMLSelectElement).value as ImportPreviewOptions['decimalSeparator'] })}
              >
                <option value=".">. (titik)</option>
                <option value=",">, (koma)</option>
              </select>
            </label>
            {#if card.preview.sheets?.length}
              <label>Lembar kerja
                <select
                  value={card.options.sheet ?? card.preview.sheets[0]}
                  onchange={(e) => changeParseOptions(card.id, { sheet: (e.currentTarget as HTMLSelectElement).value })}
                >
                  {#each card.preview.sheets as sh}
                    <option value={sh}>{sh}</option>
                  {/each}
                </select>
              </label>
            {/if}
            <label>Baris judul
              <input
                type="number"
                min="0"
                max="20"
                value={card.options.headerRow ?? 0}
                onchange={(e) => changeParseOptions(card.id, { headerRow: Math.max(0, Number((e.currentTarget as HTMLInputElement).value) || 0) })}
              />
              <small>0 untuk deteksi otomatis</small>
            </label>
          </div>
        </details>

        <!-- Schema editor is available only after a successful preview. -->
        {#if card.columns.length > 0}
        {@const kept = card.columns.filter(col => col.role !== 'ignore' && !col.removed).length}
        <div class="schema-wrap">
          <div class="section-head">
            <h3 class="section-title">{kept.toLocaleString('id-ID')} kolom dipetakan</h3>
            {#if kept < card.columns.length}<span>{(card.columns.length - kept).toLocaleString('id-ID')} diabaikan</span>{/if}
          </div>
          <div class="ui-scroll schema-scroll" role="region" aria-label="Pengaturan kolom impor">
          <table class="ui-table schema-table">
            <thead>
              <tr>
            <th scope="col">Nama</th>
            <th scope="col">Tipe</th>
            <th scope="col">Peran</th>
            <th scope="col">Aksi</th>
              </tr>
            </thead>
            <tbody>
            {#each card.columns as col, i}
              {#if !col.removed}
            <tr class:col-ignored={col.role === 'ignore'}>
                <td><input class="ui-input schema-input" aria-label={`Nama kolom ${i + 1}`} value={col.name} oninput={(e) => updateColumn(card.id, i, { name: e.currentTarget.value })} /></td>
                <td>
                    <select
                        class="ui-input"
                        aria-label={`Tipe ${col.name}`}
                        value={col.type}
                        onchange={(e) => updateColumn(card.id, i, { type: (e.currentTarget as HTMLSelectElement).value as ColumnDefinition['type'] })}
                    >
                        {#each ['DATE','TIMESTAMP','DOUBLE','BIGINT','VARCHAR','BOOLEAN'] as t}
                            <option value={t}>{t}</option>
                        {/each}
                    </select>
                </td>
                <td>
                    <select
                        class="ui-input"
                        aria-label={`Peran ${col.name}`}
                        value={col.role}
                        onchange={(e) => updateColumn(card.id, i, { role: (e.currentTarget as HTMLSelectElement).value as ColumnDefinition['role'] })}
                    >
                        {#each [['date', 'Tanggal'], ['measure', 'Angka'], ['dimension', 'Kategori'], ['id', 'Pengenal'], ['ignore', 'Abaikan']] as [value, label]}
                            <option value={value}>{label}</option>
                        {/each}
                    </select>
                </td>
                <td>
                    <button class="ui-icon-button btn-delete-col" type="button" onclick={(e) => { e.stopPropagation(); deleteColumn(card.id, i); }} aria-label={`Hapus kolom ${col.name}`} title="Hapus kolom">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7" /></svg>
                    </button>
                </td>
            </tr>
              {/if}
          {/each}
            </tbody>
          </table>
          </div>
        </div>

        <!-- Mode selector -->
        <fieldset class="mode-wrap">
          <legend class="section-title">Cara mengimpor</legend>
          <div class="mode-options">
            {#each [['replace','Ganti data'], ['append','Tambah baris'], ['upsert','Perbarui atau tambah']] as [val, label]}
              <label class="radio-label" class:risk={val === 'replace' && card.mode === val}>
                <input
                  type="radio"
                  name="mode-{card.id}"
                  value={val}
                  checked={card.mode === val}
                  onchange={() => {
                    cards = cards.map(c => {
                      if (c.id !== card.id) return c;
                      let keys = c.keys;
                      if (val === 'upsert' && keys.length === 0) {
                        const idCols = c.columns.filter(col => col.role === 'id' && !col.removed).map(col => col.name);
                        keys = idCols.length > 0 ? idCols : [];
                      }
                      return { ...c, mode: val as ImportMode, keys, errorMsg: null };
                    });
                  }}
                />
                {label}
              </label>
            {/each}
          </div>
          {#if card.mode === 'replace'}
            <p class="risk-note">{@render warningIcon()} Semua data lama akan diganti.</p>
          {:else if card.mode === 'upsert'}
            <div class="keys-wrap">
              <span class="keys-label">Cocokkan baris berdasarkan</span>
              {#each card.columns.filter(c => c.role !== 'ignore' && !c.removed) as col}
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    checked={card.keys.includes(col.name)}
                    onchange={() => toggleKey(card.id, col.name)}
                  />
                  {col.name}
                  {#if col.role === 'id'}
                    <span class="key-badge">ID</span>
                  {/if}
                </label>
              {/each}
              {#if card.keys.length === 0}
                <p class="keys-warning" role="alert">Pilih minimal satu kolom kunci.</p>
              {/if}
            </div>
          {/if}
        </fieldset>

        <!-- Dataset name (for new datasets) -->
        <div class="dataset-name-wrap">
          <label class="ui-field">Nama kumpulan data
            <input
              class="ui-input"
              value={card.datasetName}
              oninput={(e) => cards = cards.map(c => c.id === card.id ? { ...c, datasetName: e.currentTarget.value } : c)}
            />
          </label>
        </div>

        {/if}

        {/if}

        <!-- Preview and dry-run review -->
        {#if card.preview.previewRows.length > 0}
          <div class="preview-wrap">
            <div class="section-head">
              <h3 class="section-title">Pratinjau</h3>
              <span>{card.preview.previewRows.length.toLocaleString('id-ID')} dari {card.preview.rowCount.toLocaleString('id-ID')} baris</span>
            </div>
            {#if card.dateColumn}
              <p class="preview-note">Baris tanpa tanggal tetap tersimpan dan tidak tampil di grafik waktu.</p>
            {/if}
            <div class="ui-scroll preview-scroll" role="region" aria-label="Sampel baris">
              <table class="ui-table preview-table">
                <thead>
                  <tr>
                    {#each card.columns as col}
                      {#if col.role !== 'ignore' && !col.removed}
                        <th scope="col">{col.name}</th>
                      {/if}
                    {/each}
                  </tr>
                </thead>
                <tbody>
                  {#each card.preview.previewRows as row}
                    <tr>
                      {#each card.columns as col, i}
                        {#if col.role !== 'ignore' && !col.removed}
                          <td>{#if row[i]}{row[i]}{:else}<span class="missing"><span class="visually-hidden">Kosong</span><span aria-hidden="true">—</span></span>{/if}</td>
                        {/if}
                      {/each}
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        {/if}

        <!-- Dry-run result -->
        {#if card.dryRun}
          <h3 class="section-title">{card.mode === 'replace' ? 'Ganti data' : card.mode === 'append' ? 'Tambah baris' : 'Perbarui atau tambah'} · {targetDatasetName || card.datasetName}</h3>
          <dl class="ui-notice dryrun-result" aria-live="polite">
            <div><dt>Baris baru</dt><dd>{card.dryRun.rowsToInsert.toLocaleString('id-ID')}</dd></div>
            <div><dt>Diperbarui</dt><dd>{card.dryRun.rowsToUpdate.toLocaleString('id-ID')}</dd></div>
            <div><dt>Dilewati</dt><dd>{card.dryRun.rowsToSkip.toLocaleString('id-ID')}</dd></div>
            <div class:rejected={card.dryRun.rowsToReject > 0}><dt>Ditolak</dt><dd>{card.dryRun.rowsToReject.toLocaleString('id-ID')}</dd></div>
          </dl>
          {#if card.dryRun.rowsToReject > 0}
            <div class="reject-detail">
              <strong>{@render warningIcon()} Alasan penolakan</strong>
            <ol class="reject-examples">
              {#each card.dryRun.examples.slice(0, 5) as example, index}
                <li><strong>Baris {String(example.sourceRow ?? index + 1)}</strong> — {String(example.error ?? 'Nilai tidak valid')}</li>
              {/each}
            </ol>
            {#if card.datasetId && card.jobId}
              <a class="ui-button secondary" href={`/api/datasets/${encodeURIComponent(card.datasetId)}/imports/${encodeURIComponent(card.jobId)}/rejects`} download="rejects.ndjson">Unduh semua alasan</a>
            {/if}
            </div>
          {/if}
        {/if}

        <!-- Action buttons -->
        {#if card.stage === 'review' && card.dryRun && card.mode === 'replace'}
          <label class="replacement-warning"><input type="checkbox" checked={card.replacementAcknowledged} disabled={confirming} onchange={(e) => patchCard(card.id, { replacementAcknowledged: e.currentTarget.checked })} /> Saya memahami seluruh isi kumpulan data akan diganti.</label>
        {/if}
        <div class="action-row">
          {#if card.stage === 'mapping'}
            <span class="preview-note">Semua baris akan diunggah untuk diperiksa.</span>
            <button class="ui-button" type="button" onclick={() => runDryRun(card.id)} disabled={card.phase !== 'schema' || card.mode === 'upsert' && card.keys.length === 0}>Periksa perubahan</button>
          {:else if card.dryRun}
            <button class="ui-button secondary" type="button" disabled={confirming} onclick={() => patchCard(card.id, { stage: 'mapping', dryRun: null, jobId: null, replacementAcknowledged: false })}>Kembali ke pemetaan</button>
            <button class="ui-button" class:danger-btn={card.mode === 'replace'} type="button" onclick={() => confirmImport(card.id)} disabled={confirming || card.mode === 'replace' && !card.replacementAcknowledged}>Terapkan perubahan</button>
          {/if}
        </div>
      {:else if card.phase === 'done'}
        <div class="ui-notice done-msg" role="status">
          {@render checkIcon()} <strong>Impor selesai</strong>
          <span>{card.rowsAccepted?.toLocaleString('id-ID')} baris diterima</span>
          {#if card.rowsRejected}<strong class="rejected">{card.rowsRejected.toLocaleString('id-ID')} ditolak</strong>{/if}
          <a href={card.datasetId ? `/dashboard.web?dataset=${encodeURIComponent(card.datasetId)}` : '/dashboard.web'}>Buka Dashboard</a>
        </div>
        <button class="ui-button secondary close-result" type="button" onclick={() => removeCard(card.id)}>Tutup hasil</button>

      {:else if card.phase === 'error'}
        <p class="status-msg">Pilih berkas untuk mencoba lagi.</p>
      {/if}
    </section>
  {/each}
</div>

<style>
  .upload-wrap, .card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; min-width: 0; }
  .upload-wrap { container-type: inline-size; }
  .dropzone {
    display: grid;
    grid-template-columns: minmax(9rem, 23%) minmax(0, 1fr) auto;
    align-items: center;
    gap: 1.5rem;
    padding: 2rem;
    border: 2px dashed var(--primary-border);
    border-radius: var(--radius-md);
    background: var(--bg-subtle);
  }
  .folder-art { width: 100%; max-width: 13rem; justify-self: center; pointer-events: none; }
  .dropzone-label { margin: 0; font-size: 1.5rem; letter-spacing: -.03em; line-height: 1.18; color: var(--brand-dark); }
  .dropzone-hint { margin: .4rem 0 0; font-size: .85rem; color: var(--text-secondary); }
  .dropzone-hint:first-of-type { font-weight: 650; }
  .dropzone.compact { grid-template-columns: 4.25rem minmax(0, 1fr) auto; padding: .75rem 1rem; gap: 1rem; }
  .compact .dropzone-label { font-size: 1rem; }
  .compact .dropzone-hint { margin-top: .15rem; font-size: .8rem; font-weight: 500; }
  .dropzone--active { background: var(--bg-hover); border-color: var(--primary); border-style: solid; }
  .dropzone--active .folder-art { transform: translateY(-4px); }
  .dropzone--disabled, .btn-pick.is-disabled { cursor: not-allowed; }
  .btn-pick.is-disabled { opacity: .58; }
  .btn-pick { position: relative; }
  .btn-pick:has(:focus-visible) { outline: 3px solid var(--primary); outline-offset: 3px; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .card { padding: 1rem; overflow-wrap: anywhere; }
  .card-header, .alert, .done-msg, .risk-note, .reject-detail strong { display: flex; align-items: center; gap: .6rem; }
  .card-header > svg, .alert-icon { flex: none; }
  .card-header > svg { color: var(--primary); }
  .card-filename { flex: 1; min-width: 0; font-size: 1.1rem; margin: 0; }
  .import-steps { display: flex; align-items: center; list-style: none; margin: 0; padding: 0; }
  .import-steps li { display: flex; align-items: center; gap: .5rem; font-size: .875rem; color: var(--text-muted); font-weight: 650; }
  .import-steps li:not(:last-child) { flex: 1; }
  .import-steps li:not(:last-child)::after { content: ''; height: 2px; flex: 1; margin-right: .5rem; background: var(--border); }
  .import-steps li.complete::after { background: var(--sky); }
  .import-steps span { display: grid; place-items: center; width: 1.8rem; height: 1.8rem; border-radius: 50%; background: var(--bg-app); font-variant-numeric: tabular-nums; }
  .import-steps li[aria-current] { color: var(--primary); font-weight: 750; }
  .import-steps [aria-current] span { background: var(--primary); color: var(--bg-surface); }
  .import-steps .complete span { color: var(--primary); background: var(--bg-subtle); }
  .alert, .reject-detail, .replacement-warning { margin: 0; padding: .7rem .85rem; border: 1px solid var(--error-border); border-radius: var(--radius-sm); background: var(--error-subtle); color: var(--error); overflow-wrap: anywhere; }
  .alert-content { display: grid; gap: .2rem; flex: 1; min-width: 0; }
  .alert .dismiss { margin-inline-start: auto; flex: none; }
  .progress-wrap { display: grid; gap: .5rem; }
  progress { width: 100%; accent-color: var(--primary); }
  .progress-meta, .upload-controls, .action-row, .section-head { display: flex; flex-wrap: wrap; align-items: center; gap: .6rem; }
  .progress-meta, .status-msg, .preview-note, .section-head { font-variant-numeric: tabular-nums; color: var(--text-muted); margin: 0; font-size: .85rem; }
  .progress-meta strong { color: var(--primary); margin-right: auto; }
  .ui-button.btn--danger, .ui-icon-button.btn-delete-col, .keys-warning, .risk-note, .missing { color: var(--error); }
  .ui-button.btn--danger:hover, .ui-icon-button.btn-delete-col:hover { color: var(--error-hover); background: var(--error-subtle); border-color: var(--error-border); }
  .section-head { justify-content: space-between; }
  .section-title { font-size: .95rem; color: var(--text-main); padding: 0; margin: 0; font-weight: 700; }
  .parse-options { border-block: 1px solid var(--border); }
  .parse-options summary { padding: .65rem .15rem; color: var(--primary); cursor: pointer; font-weight: 700; font-size: .9rem; }
  .options-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: .7rem; padding-bottom: .85rem; }
  .options-grid label { display: grid; align-content: start; gap: .25rem; min-width: 0; font-size: .85rem; color: var(--text-secondary); }
  .options-grid :is(input, select) { width: 100%; min-width: 0; }
  .options-grid small { font-size: .8rem; }
  .schema-wrap, .preview-wrap { display: grid; gap: .5rem; grid-template-columns: minmax(0, 1fr); min-width: 0; }
  .schema-scroll, .preview-scroll { border: 1px solid var(--border); border-radius: var(--radius-sm); }
  .schema-scroll { max-height: 18.5rem; scroll-padding-block-start: 3rem; }
  .preview-scroll { max-height: 11rem; }
  .ui-table thead th { position: sticky; top: 0; z-index: 1; color: var(--brand-dark); }
  .schema-table :is(th, td) { padding: .35rem .45rem; }
  .schema-table th:first-child { width: 48%; }
  .schema-table .ui-input { min-width: 8rem; min-height: 2.3rem; padding: .35rem .5rem; font-size: .85rem; }
  .schema-table .schema-input { min-width: 10rem; }
  .col-ignored { background: var(--bg-subtle); }
  .preview-table { font-size: .82rem; }
  .preview-table :is(th, td) { min-width: 6rem; max-width: 18rem; padding: .35rem .65rem; vertical-align: top; }
  .preview-table tbody tr:nth-child(even) { background: var(--bg-app); }
  .mode-wrap { margin: 0; padding: 0; border: 0; min-width: 0; }
  .mode-options, .keys-wrap { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; margin-top: .5rem; }
  .radio-label, .checkbox-label { display: flex; align-items: center; min-height: var(--control-height); gap: .5rem; padding: .4rem .7rem; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); cursor: pointer; font-size: .85rem; font-weight: 650; }
  .radio-label { flex: 1 1 auto; }
  .checkbox-label { max-width: 100%; }
  :is(.radio-label, .checkbox-label, .replacement-warning) input { width: 1.05rem; height: 1.05rem; flex: none; margin: 0; }
  :is(.radio-label, .checkbox-label):has(input:checked) { border-color: var(--primary); background: var(--primary-subtle); color: var(--primary-hover); }
  .radio-label.risk:has(input:checked) { border-color: var(--hint); background: var(--error-subtle); color: var(--error); }
  .risk input, .replacement-warning input { accent-color: var(--error); }
  .risk-note, .keys-warning { margin: .5rem 0 0; font-size: .85rem; font-weight: 650; }
  .keys-warning, .keys-label { width: 100%; }
  .keys-label { font-size: .85rem; color: var(--text-secondary); }
  .key-badge { font-size: .75rem; color: var(--primary); }
  .dryrun-result { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: .5rem; padding: .5rem; }
  .dryrun-result div { padding: .55rem; border-radius: var(--radius-sm); }
  .dryrun-result dt { font-size: .8rem; font-weight: 600; color: var(--text-secondary); }
  .dryrun-result dd { margin: 0; font-size: 1.5rem; font-weight: 750; line-height: 1.25; font-variant-numeric: tabular-nums; color: var(--primary); }
  .dryrun-result .rejected { background: var(--error-subtle); }
  .rejected, .rejected :is(dt, dd) { color: var(--error); }
  .reject-detail { font-size: .875rem; }
  .reject-detail strong { display: inline-flex; }
  .reject-examples { margin: .45rem 0; padding-inline-start: 1.4rem; }
  .replacement-warning { display: flex; gap: .65rem; align-items: center; font-weight: 650; cursor: pointer; }
  .action-row { justify-content: space-between; padding-top: .9rem; border-top: 1px solid var(--border); }
  .card .ui-button { white-space: normal; text-align: center; }
  .done-msg { flex-wrap: wrap; color: var(--success); font-variant-numeric: tabular-nums; }
  .done-msg a { margin-inline-start: auto; }
  .close-result { justify-self: start; }
  @media (prefers-reduced-motion: no-preference) {
    .dropzone { transition: background-color .16s var(--ease), border-color .16s var(--ease); }
    .folder-art { transition: transform .18s var(--ease); }
  }
  @container (max-width: 44rem) {
    .dropzone { grid-template-columns: minmax(0, 1fr); text-align: center; justify-items: center; gap: .85rem; padding: 1.5rem 1rem; }
    .folder-art { width: 9rem; }
    .dropzone.compact { grid-template-columns: minmax(0, 1fr) auto; text-align: start; justify-items: start; }
    .compact .folder-art { display: none; }
    .mode-options { display: grid; }
    .dryrun-result { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @container (max-width: 32rem) {
    .dropzone.compact { grid-template-columns: minmax(0, 1fr); gap: .5rem; }
    .dropzone-label { font-size: 1.25rem; }
    .btn-pick, .action-row > .ui-button, .upload-controls .ui-button { width: 100%; }
    .card { gap: .8rem; padding: .75rem; }
    .import-steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .import-steps li { position: relative; flex-direction: column; gap: .3rem; font-size: .8rem; }
    .import-steps li:not(:last-child)::after { position: absolute; inset: .88rem auto auto calc(50% + 1.25rem); width: calc(100% - 2.5rem); }
    .schema-table .ui-input, .options-grid :is(input, select) { font-size: 1rem; min-height: var(--control-height); }
    .done-msg a { margin-inline-start: 0; }
  }
</style>