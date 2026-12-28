<script lang="ts">
  import * as tus from 'tus-js-client';
  import { deferred } from '../../lib/deferred.js';
  import { apiFetch, errorMessage, ApiError, isAbort } from '../../lib/state/api.js';
  import type { ColumnDefinition, ImportPreviewOptions, JobStatus, DryRun } from '@sistem-informasi/shared';
  import { ImportPreviewError, LocalImportSession, type ImportPreviewData } from '../../lib/imports/client.js';
  import { NORMALIZED_TRANSPORT_OPTIONS, assertBrowserFileSize, defaultDateColumn, type PreparedColumn } from '../../lib/imports/core.js';

  interface Props {
    targetDatasetId?: string;
    onImportComplete?: () => void;
  }
  const { targetDatasetId = '', onImportComplete }: Props = $props();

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
      datasetName: file.name.replace(/\.[^.]+$/, ''),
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
    patchCard(cardId, { options: newOptions, phase: 'previewing', errorMsg: null });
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

  function onDragOver(e: DragEvent) { e.preventDefault(); dragOver = true; }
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
      return { ...c, columns, dateColumn: c.dateColumn && columns.some(column => column.name === c.dateColumn && column.role === 'date' && !column.removed) ? c.dateColumn : defaultDateColumn(columns.filter(column => !column.removed)), keys };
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
      patchCard(cardId, { dryRun: dry, phase: 'schema' });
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
      const result = await apiFetch<{ rowsAccepted: number; rowsRejected: number }>(
        `/api/datasets/${datasetId}/imports/${c.jobId}/confirm`,
        { method: 'POST', body: {}, signal }
      );
      if (signal.aborted || isStale(cardId)) return;
      patchCard(cardId, {
        phase: 'done',
        rowsAccepted: result.rowsAccepted,
        rowsRejected: result.rowsRejected,
      });
      if (onImportComplete) {
        onImportComplete();
      } else {
        window.location.assign(`/dashboard.web?dataset=${encodeURIComponent(datasetId)}`);
      }
    } catch (e) {
      if (signal.aborted || isStale(cardId) || isAbort(e)) return;
      patchCard(cardId, { errorMsg: errorMessage(e) });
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

<div class="upload-wrap">
  <!-- Drop zone -->
  <div
    class="dropzone"
    class:dropzone--active={dragOver}
    ondragover={onDragOver}
    ondragleave={onDragLeave}
    ondrop={onDrop}
    role="region"
    aria-label="Area unggah berkas"
  >
    <div class="dropzone-text-group">
      <h2 class="dropzone-label">Unggah berkas</h2>
      <p class="dropzone-hint">Seret berkas CSV, TSV, atau XLSX ke sini. Berkas dibaca dulu di perangkat Anda; tidak ada yang dikirim sebelum Anda memeriksa perubahan. Maksimum 25 MiB per berkas.</p>
    </div>
    <label class="ui-button btn-pick">
      <span>Pilih berkas</span>
      <input
        type="file"
        accept=".csv,.xlsx,.tsv"
        multiple
        class="visually-hidden"
        onchange={onFileInput}
      />
    </label>
  </div>
  {#if dropError}
    <p class="alert" role="alert">{dropError}
      <button class="ui-icon-button control-motion dismiss" type="button" aria-label="Tutup pesan" onclick={() => dropError = null}>{@render closeIcon()}</button>
    </p>
  {/if}

  <!-- Upload cards -->
  {#each cards as card (card.id)}
    <section class="surface card panel-enter">
      <div class="card-header">
        <h2 class="card-filename">{card.file.name}</h2>
        <button class="ui-icon-button control-motion" type="button" onclick={() => cancelUpload(card.id)} aria-label="Tutup {card.file.name}">{@render closeIcon()}</button>
      </div>
      {#if card.phase !== 'error'}
        <ol class="import-steps" aria-label="Tahapan impor">
          {#each ['Unggah', 'Periksa data', 'Konfirmasi'] as step, index (step)}
            {@const current = card.phase === 'preparing' || card.phase === 'uploading' ? 0 : card.phase === 'confirming' || card.phase === 'done' ? 2 : 1}
            <li aria-current={index === current ? 'step' : undefined}><span>{index + 1}</span>{step}</li>
          {/each}
        </ol>
      {/if}

      {#if card.errorMsg}
        <div class="alert" role="alert">
          <svg class="alert-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
          <div class="alert-content">
            <strong>Impor terhenti</strong>
            <span>{cleanErrorMessage(card.errorMsg)}</span>
          </div>
          <button class="ui-icon-button control-motion dismiss" type="button" aria-label="Tutup pesan" onclick={() => cards = cards.map(c => c.id === card.id ? { ...c, errorMsg: null } : c)}>{@render closeIcon()}</button>
        </div>
      {/if}

      {#if card.phase === 'reading'}
        <p class="status-msg" role="status">Membaca berkas di perangkat Anda…</p>
        <div class="upload-controls">
          <button class="ui-button secondary btn--danger" type="button" onclick={() => cancelUpload(card.id)}>Batalkan</button>
        </div>

      {:else if card.phase === 'previewing'}
        <p class="status-msg" role="status">Membaca ulang berkas…</p>

      {:else if card.phase === 'preparing'}
        <p class="status-msg" role="status">Menyiapkan data untuk diperiksa…</p>
        <div class="upload-controls">
          <button class="ui-button secondary btn--danger" type="button" onclick={() => cancelUpload(card.id)}>Batalkan</button>
        </div>

      {:else if card.phase === 'uploading'}
        <!-- Progress bar -->
        <div class="progress-wrap">
          <progress max="100" value={card.progress} aria-label={`Progres unggah ${card.file.name}`}>{card.progress}%</progress>
          <div class="progress-meta">
            <span>{card.progress}%</span>
            {#if card.speedBps > 0}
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
        <p class="status-msg" role="status">Memproses perubahan…</p>

      {:else if card.phase === 'schema' && card.preview}
        <!-- Parse options -->
        <details class="parse-options" open={Boolean(card.errorMsg || card.preview.sheets?.length)}>
          <summary>Cara membaca berkas</summary>
          <div class="options-grid">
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
            <label>Format nilai tanggal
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
            <label>Nomor baris judul (0 = otomatis)
              <input
                type="number"
                min="0"
                max="20"
                value={card.options.headerRow ?? 0}
                onchange={(e) => changeParseOptions(card.id, { headerRow: Math.max(0, Number((e.currentTarget as HTMLInputElement).value) || 0) })}
              />
              <small>0 mendeteksi baris tabel pertama yang memiliki jumlah kolom konsisten. Isi nomor baris untuk memilih manual.</small>
            </label>
          </div>
        </details>

        <!-- Schema editor is available only after a successful preview. -->
        {#if card.columns.length > 0}
        <div class="schema-wrap">
          <h3 class="section-title">Kolom yang diimpor</h3>
          <div class="ui-scroll" role="region" aria-label="Pengaturan kolom impor" tabindex="0">
          <table class="ui-table schema-table">
            <thead>
              <tr>
                <th>Nama</th>
                <th>Tipe</th>
                <th>Peran</th>
                <th>Aksi</th>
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
                    <button class="ui-button secondary btn-delete-col" type="button" onclick={(e) => { e.stopPropagation(); deleteColumn(card.id, i); }} aria-label={`Hapus kolom ${col.name}`}>Hapus kolom</button>
                </td>
            </tr>
              {/if}
          {/each}
            </tbody>
          </table>
          </div>
        </div>

        <!-- Mode selector -->
        <div class="mode-wrap">
          <h3 class="section-title">Cara mengimpor</h3>
          <div class="mode-options">
            {#each [['replace','Ganti data'], ['append','Tambah baris'], ['upsert','Perbarui atau tambah']] as [val, label]}
              <label class="radio-label">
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
          {#if card.mode === 'upsert'}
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
                <p class="keys-warning" role="alert">Pilih minimal satu kolom kunci untuk mencocokkan data yang akan diperbarui.</p>
              {/if}
            </div>
          {/if}
        </div>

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

        <!-- Preview table -->
        {#if card.preview.previewRows.length > 0}
          <div class="preview-wrap">
            <h3 class="section-title">Pratinjau {card.preview.previewRows.length.toLocaleString('id-ID')} dari {card.preview.rowCount.toLocaleString('id-ID')} baris</h3>
            <p class="preview-note">Pratinjau hanya menampilkan contoh; seluruh {card.preview.rowCount.toLocaleString('id-ID')} baris tetap diproses.</p>
            {#if card.dateColumn}
              <p class="preview-note">Baris tanpa tanggal tetap disimpan, tetapi tidak muncul pada grafik waktu.</p>
            {/if}
            <div class="ui-scroll preview-scroll" role="region" aria-label="Sampel baris" tabindex="0">
              <table class="ui-table preview-table">
                <thead>
                  <tr>
                    {#each card.columns as col}
                      {#if col.role !== 'ignore' && !col.removed}
                        <th>{col.name}</th>
                      {/if}
                    {/each}
                  </tr>
                </thead>
                <tbody>
                  {#each card.preview.previewRows as row}
                    <tr>
                      {#each card.columns as col, i}
                        {#if col.role !== 'ignore' && !col.removed}
                          <td>{row[i] ?? ''}</td>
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
          <dl class="ui-notice dryrun-result" aria-live="polite">
            <div><dt>Baris baru</dt><dd>{card.dryRun.rowsToInsert}</dd></div>
            <div><dt>Diperbarui</dt><dd>{card.dryRun.rowsToUpdate}</dd></div>
            <div><dt>Dilewati</dt><dd>{card.dryRun.rowsToSkip}</dd></div>
            <div><dt>Ditolak</dt><dd>{card.dryRun.rowsToReject}</dd></div>
          </dl>
        {/if}

        <!-- Action buttons -->
        <div class="action-row">
          <button
            class:list={['ui-button', { secondary: Boolean(card.dryRun) }]}
            type="button"
            onclick={() => runDryRun(card.id)}
            disabled={card.mode === 'upsert' && card.keys.length === 0}
            title={card.mode === 'upsert' && card.keys.length === 0 ? 'Pilih minimal satu kunci kolom untuk perbarui atau tambah' : undefined}
          >
            Periksa perubahan
          </button>
          {#if card.dryRun}
            <button class="ui-button" type="button" onclick={() => confirmImport(card.id)}>
              Terapkan impor
            </button>
          {/if}
        </div>

        {/if}
      {:else if card.phase === 'done'}
        <div class="ui-notice done-msg" role="status">
          <strong>Impor selesai.</strong>
          {card.rowsAccepted} baris diterima{card.rowsRejected ? `, ${card.rowsRejected} ditolak` : ''}.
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
  .btn-delete-col { font-size: 0.8125rem; padding: 0.2rem 0.6rem; color: var(--error); cursor: pointer; border: none; background: transparent; }
  .btn-delete-col:hover { background: var(--error-subtle); color: var(--error); }
  .upload-wrap { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.25rem; min-width: 0; }
  .dropzone { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 1rem; padding: clamp(1rem, 4vw, 2.1rem); border: 1px dashed var(--control-border); border-radius: var(--radius-md); background: var(--primary-subtle); }
  @media (prefers-reduced-motion: no-preference) { .dropzone { transition: background-color 140ms ease-out, border-color 140ms ease-out; } }
  .dropzone--active { border-style: solid; border-color: var(--primary); background: var(--primary-border); }
  .dropzone-label { margin: 0; font-size: 1.125rem; letter-spacing: -0.02em; }
  .dropzone-hint { margin: 0.3rem 0 0; color: var(--text-secondary); }
  .btn-pick { position: relative; }
  .btn-pick:has(:focus-visible) { outline: 2px solid var(--primary); outline-offset: 3px; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; padding: var(--panel-space); }
  .card-header { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
  .card-filename { margin: 0; font-size: 1.2rem; overflow-wrap: anywhere; }
  .alert { display: flex; align-items: center; gap: 0.5rem; padding: 0.35rem 0.65rem; border: 1px solid var(--error-border); border-radius: var(--radius-sm); background: var(--error-subtle); color: var(--error); overflow-wrap: anywhere; }
  .alert-icon { flex: none; }
  .alert-content { display: grid; gap: 0.2rem; flex: 1; min-width: 0; }
  .alert .dismiss { margin-inline-start: auto; }
  .import-steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); list-style: none; margin: 0; padding: 0; border-bottom: 1px solid var(--border); }
  .import-steps li { display: flex; align-items: center; gap: 0.4rem; padding: 0 0.3rem 0.6rem; border-bottom: 2px solid transparent; color: var(--text-muted); }
  .import-steps li span { color: var(--primary); font-variant-numeric: tabular-nums; }
  .import-steps li[aria-current] { border-color: var(--primary); color: var(--primary); font-weight: 700; }
  .progress-wrap { display: grid; gap: 0.25rem; }
  progress { width: 100%; accent-color: var(--primary); }
  .progress-meta, .upload-controls, .action-row { display: flex; flex-wrap: wrap; gap: 0.6rem; }
  .progress-meta, .status-msg { color: var(--text-muted); font-variant-numeric: tabular-nums; margin: 0; }
  .btn--danger { color: var(--error); }
  .section-title { margin: 0 0 0.5rem; font-size: 1rem; }
  .preview-note { margin: 0 0 0.5rem; color: var(--text-muted); font-size: 0.875rem; }
  .parse-options { border-block: 1px solid var(--border); }
  .parse-options summary { padding: 0.65rem 0.15rem; color: var(--primary); cursor: pointer; font-weight: 700; }
  .options-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: 0.7rem; padding-bottom: 0.85rem; }
  .options-grid label { display: grid; gap: 0.25rem; color: var(--text-secondary); }
  .options-grid :is(input, select) { width: 100%; min-width: 0; height: var(--control-height); padding: 0.45rem 0.65rem; border: 1px solid var(--control-border); border-radius: var(--radius-sm); background: var(--bg-surface); color: var(--text-main); }
  .schema-table { min-width: 420px; }
  .schema-table :is(th, td) { padding: 0.35rem 0.55rem; }
  .schema-table .col-radio { text-align: center; }
  .schema-table select { min-width: 8rem; }
  .schema-input { min-width: 8rem; }
  .col-ignored { background: var(--bg-subtle); }
  .mode-options, .keys-wrap { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .radio-label, .checkbox-label { display: inline-flex; align-items: center; min-height: var(--control-height); gap: 0.4rem; padding: 0.35rem 0.55rem; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); cursor: pointer; }
  .radio-label:has(input:checked), .checkbox-label:has(input:checked) { border-color: var(--primary); background: var(--primary-subtle); }
  .keys-wrap { align-items: center; margin-top: 0.5rem; }
  .keys-label { color: var(--text-secondary); }
  .keys-warning { width: 100%; margin: 0.25rem 0 0; font-size: 0.8125rem; color: var(--error); font-weight: 600; }
  .key-badge { font-size: 0.6875rem; padding: 0.1rem 0.35rem; border-radius: var(--radius-xs, 3px); background: var(--primary-subtle); color: var(--primary); font-weight: 700; margin-left: 0.2rem; }
  .dataset-name-wrap { max-width: 30rem; }
  .preview-scroll { max-height: 18rem; border: 1px solid var(--border); border-radius: var(--radius-sm); }
  .preview-table { white-space: nowrap; }
  .preview-table th { position: sticky; top: 0; }
  .dryrun-result { display: grid; grid-template-columns: repeat(auto-fit, minmax(6rem, 1fr)); gap: 0.65rem; }
  .dryrun-result dt { color: var(--text-secondary); }
  .dryrun-result dd { color: var(--primary); font-size: 1.2rem; font-weight: 750; margin: 0; }
  .done-msg a { margin-inline-start: 0.3rem; }
  .close-result { justify-self: start; }
  @media (max-width: 600px) {
    .btn-pick { width: 100%; }
    .action-row > .ui-button { flex: 1 1 auto; }
    .import-steps li { font-size: 0.8rem; }
    .options-grid :is(input, select) { font-size: 16px; }
  }
</style>
