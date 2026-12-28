<script lang="ts">
  import type { DatasetSummary } from '@sistem-informasi/shared';
  import { apiFetch, errorMessage } from '../../lib/state/api.js';

  const { dataset }: { dataset: DatasetSummary } = $props();
  const columns = ['Tanggal', 'Kode Pelatihan', 'Nama Program', 'Keterangan', 'Classkeeper'];
  const options = [
    { label: 'Semua', value: '' },
    { label: 'Honor', value: 'Honor belum' },
    { label: 'Uang Saku', value: 'Uang Saku belum' },
    { label: 'Keduanya', value: 'Honor & Uang Saku belum' },
  ];
  const supported = $derived(columns.every(name => dataset.columns.some(column => column.name === name && column.role !== 'ignore')));
  const clock = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', timeStyle: 'medium' });
  const clockDate = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const date = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', dateStyle: 'medium' });
  type Cursor = { value: number; rid: number };
  type Page = { rows: Record<string, unknown>[]; nextCursor: Cursor | null; total: number };

  let dialog: HTMLDialogElement;
  let panel: HTMLDivElement | undefined = $state();
  let open = $state(false);
  let now = $state(new Date());
  let filter = $state('');
  let trail = $state<(Cursor | null)[]>([null]);
  let data = $state.raw<Page>();
  let loading = $state(false);
  let error = $state('');
  let refresh = $state(0);
  const headingHeight = 48;
  const minimumRowHeight = 68;
  let boardHeight = $state(0);
  const bodyHeight = $derived(boardHeight - headingHeight - 3);
  const pageSize = $derived(Math.max(1, Math.min(200, Math.floor(bodyHeight / minimumRowHeight))));
  const rowHeight = $derived(Math.max(minimumRowHeight, Math.floor(bodyHeight / pageSize)));
  const pageCount = $derived(data ? Math.max(1, Math.ceil(data.total / pageSize)) : undefined);
  let requestedPageSize = 0;
  let fullscreen = $state(false);
  let fullscreenAvailable = $state(false);
  let fullscreenError = $state('');

  async function toggleFullscreen() {
    if (!panel) return;
    fullscreenError = '';
    try {
      if (document.fullscreenElement === panel) await document.exitFullscreen();
      else await panel.requestFullscreen();
    } catch {
      fullscreenError = 'Mode layar penuh tidak dapat diubah di browser ini.';
    }
  }

  $effect(() => {
    fullscreenAvailable = document.fullscreenEnabled && typeof panel?.requestFullscreen === 'function';
  });

  function reset(value: string) {
    filter = value;
    trail = [null];
    data = undefined;
  }

  function next() {
    if (!data || loading || error) return;
    if (data.nextCursor && pageCount && trail.length < pageCount) {
      trail = [...trail, data.nextCursor];
      data = undefined;
    } else if (trail.length > 1) reset(filter);
  }

  function cell(row: Record<string, unknown>, column: string) {
    const value = row[column];
    if (column === 'Tanggal' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
      const parsed = new Date(`${value.slice(0, 10)}T00:00:00Z`);
      if (!Number.isNaN(parsed.getTime())) return date.format(parsed);
    }
    return value == null || value === '' ? '—' : String(value);
  }

  $effect(() => {
    if (!open) return;
    now = new Date();
    const timer = setInterval(() => { now = new Date(); }, 1000);
    const reload = setInterval(() => { refresh += 1; }, 60_000);
    return () => { clearInterval(timer); clearInterval(reload); };
  });

  $effect(() => {
    if (!open || typeof EventSource === 'undefined') return;
    const url = `/api/datasets/${dataset.id}/changes`;
    let source: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function connect() {
      source = new EventSource(url);
      source.onopen = source.onmessage = () => { refresh += 1; };
      source.onerror = () => {
        if (source.readyState === EventSource.CLOSED) retry = setTimeout(connect, 5000);
      };
    }
    connect();
    return () => {
      clearTimeout(retry);
      source.close();
    };
  });

  $effect(() => {
    if (!open || loading || error || !pageCount || pageCount < 2) return;
    const timer = setTimeout(next, 20_000);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!open || !boardHeight) return;
    void refresh;
    if (pageSize !== requestedPageSize) {
      requestedPageSize = pageSize;
      if (trail.length > 1) {
        reset(filter);
        return;
      }
    }
    const cursor = trail[trail.length - 1];
    const params = new URLSearchParams({
      limit: String(pageSize),
      filters: JSON.stringify([filter
        ? { col: 'Keterangan', op: 'eq', value: filter }
        : { col: 'Keterangan', op: 'in', vals: options.slice(1).map(option => option.value) }]),
    });
    if (cursor) params.set('cursor', JSON.stringify(cursor));
    const controller = new AbortController();
    loading = true;
    error = '';
    apiFetch<Page>(`/api/datasets/${dataset.id}/rows?${params}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) data = result; })
      .catch(err => {
        if (controller.signal.aborted) return;
        data = undefined;
        error = err?.status === 403 ? 'Keterangan disamarkan untuk akun ini.' : errorMessage(err);
      })
      .finally(() => { if (!controller.signal.aborted) loading = false; });
    return () => controller.abort();
  });
</script>

<svelte:document onfullscreenchange={() => { fullscreen = document.fullscreenElement === panel; }} />

{#if supported}
  <button class="nav-action" type="button" aria-haspopup="dialog" onclick={() => {
    reset('');
    fullscreenError = '';
    dialog.showModal();
    open = true;
    if (fullscreenAvailable) void toggleFullscreen();
  }}>Tampilan siaran</button>
  <dialog bind:this={dialog} aria-labelledby="broadcast-title" onclose={() => {
    open = false;
    if (panel && document.fullscreenElement === panel) void toggleFullscreen();
  }}>
    <div class="broadcast-panel" bind:this={panel}>
    {#if open}
      <header>
        <div class="broadcast-heading"><h2 id="broadcast-title">Honor &amp; Uang Saku</h2><p>{dataset.name}</p></div>
        <div class="controls header-controls">
          <time datetime={now.toISOString()}><strong>{clock.format(now).replaceAll('.', ':')} WIB</strong><span>{clockDate.format(now)}</span></time>
          {#if fullscreenAvailable}
            {@const label = fullscreen ? 'Keluar layar penuh' : 'Layar penuh'}
            <button type="button" class="ui-icon-button control-motion" aria-label={label} title={label} onclick={toggleFullscreen}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d={fullscreen ? 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5' : 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5'} />
              </svg>
            </button>
          {/if}
          <button type="button" class="ui-icon-button control-motion close-broadcast" aria-label="Tutup siaran" title="Tutup siaran" onclick={() => dialog.close()}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </div>
      </header>
      {#if fullscreenError}<p role="alert">{fullscreenError}</p>{/if}
      <nav aria-label="Kontrol siaran">
        <div class="controls" role="group" aria-label="Status yang belum terisi">
          {#each options as option (option.label)}
            <button type="button" class="ui-button secondary" aria-pressed={filter === option.value} onclick={() => reset(option.value)}>{option.label}</button>
          {/each}
        </div>
        <span class="page-number">Halaman <strong>{trail.length}{pageCount ? ` / ${pageCount}` : ''}</strong></span>
      </nav>
      <div class="board-space" bind:clientHeight={boardHeight} style:--heading-height={`${headingHeight}px`} style:--row-height={`${rowHeight}px`}>
      {#if error}
        <p role="alert">{error} <button type="button" class="ui-button secondary" onclick={() => { refresh += 1; }}>Coba lagi</button></p>
      {:else if !data}
        <p role="status">Memuat data siaran…</p>
      {:else if !data.rows.length}
        <p role="status">Tidak ada data untuk ditampilkan.</p>
      {:else}
        <div class="board" role="region" aria-label="Data siaran" aria-busy={loading}>
          <table class="ui-table">
            <thead><tr>{#each columns as column (column)}<th scope="col">{column}</th>{/each}</tr></thead>
            <tbody>
              {#each data.rows.slice(0, pageSize) as row (row._rid)}
                <tr>
                  {#each columns as column (column)}
                    {@const value = cell(row, column)}
                    <td><span class="cell-value" title={value}>{value}</span></td>
                  {/each}
                </tr>
              {/each}
              {#each { length: Math.max(0, pageSize - data.rows.length) }}
                <tr aria-hidden="true"><td colspan={columns.length}></td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
      </div>
    {/if}
    </div>
  </dialog>
{/if}

<style>
  dialog { position: fixed; inset: 0; margin: 0; width: 100%; height: 100%; max-width: none; max-height: none; border: 0; padding: 0; }
  .broadcast-panel { display: flex; flex-direction: column; gap: 1.25rem; width: 100%; height: 100%; overflow: auto; padding: clamp(1rem, 3vw, 2.5rem); background: var(--bg-app); color: var(--text-main); }
  header, nav, .controls { display: flex; align-items: center; flex-wrap: wrap; gap: .6rem; }
  header, nav { justify-content: space-between; }
  header p, h2 { margin: 0; }
  .broadcast-heading { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; overflow-wrap: anywhere; }
  h2 { font-size: clamp(1.2rem, 2.2vw, 2.2rem); font-weight: 700; line-height: 1.1; }
  header p { font-size: clamp(0.85rem, 1.3vw, 1.1rem); color: var(--text-secondary); font-weight: 600; line-height: 1.1; }
  time { display: inline-flex; flex-direction: column; align-items: flex-end; justify-content: center; gap: 0.15rem; line-height: 1.2; text-align: right; }
  time strong { font-size: clamp(1.2rem, 2.2vw, 2.2rem); font-weight: 700; font-family: var(--font-mono, monospace); line-height: 1.1; }
  time span { font-size: clamp(0.85rem, 1.3vw, 1.1rem); color: var(--text-secondary); line-height: 1.1; }
  .close-broadcast { color: var(--error); border-color: var(--error-border); }
  .close-broadcast:is(:hover, :focus-visible):not(:disabled) { color: var(--error); background: var(--error-subtle); }
  button[aria-pressed='true'] { background: var(--primary); border-color: var(--primary); color: white; }
  button[aria-pressed='true']:hover { background: var(--primary-hover); }
  .page-number { white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--text-secondary); }
  .page-number strong { color: var(--text-main); }
  .board-space { position: relative; flex: 1; min-height: 8rem; min-width: 0; }
  .board { max-width: 100%; background: var(--bg-surface); border: 1px solid var(--border-strong); border-radius: var(--radius-md); }
  table { table-layout: fixed; font-size: clamp(.75rem, 1.4vw, 1.35rem); line-height: 1.35; overflow-wrap: anywhere; }
  .ui-table :is(th, td) { padding: .25rem clamp(.35rem, 1.1vw, 1rem); }
  .ui-table thead th { height: var(--heading-height); font-size: clamp(.68rem, 1.2vw, 1.15rem); }
  th:nth-child(1) { width: 12%; }
  th:nth-child(2) { width: 22%; }
  th:nth-child(4) { width: 19%; }
  th:nth-child(5) { width: 15%; }
  tbody tr { height: var(--row-height); }
  .cell-value { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
  tbody tr:nth-child(even) { background: color-mix(in srgb, var(--bg-subtle) 45%, var(--bg-surface)); }
  td:nth-child(4) { color: var(--warning); font-weight: 650; }
  @media (max-width: 600px), (max-height: 620px) {
    .broadcast-panel { gap: .7rem; }
    .controls { gap: .35rem; }
    .controls .ui-button { min-height: 36px; padding-inline: .55rem; }
  }
</style>
