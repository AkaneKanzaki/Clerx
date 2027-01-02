<script lang="ts">
  import type { DatasetSummary } from '@sistem-informasi/shared';
  import { apiFetch, errorMessage } from '../../lib/state/api.js';

  let { dataset }: { dataset: DatasetSummary } = $props();
  const columns = ['Tanggal', 'Kode Pelatihan', 'Nama Program', 'Keterangan', 'Classkeeper'];
  const options = [
    { label: 'Semua', value: '' },
    { label: 'Honor', value: 'Honor belum' },
    { label: 'Uang saku', value: 'Uang Saku belum' },
    { label: 'Keduanya', value: 'Honor & Uang Saku belum' },
  ];
  const supported = $derived(columns.every(name => dataset.columns.some(column => column.name === name && column.role !== 'ignore')));
  const clock = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', timeStyle: 'medium' });
  const clockDate = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const date = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', dateStyle: 'medium' });
  type Cursor = { value: number; rid: number };
  type Page = { rows: Record<string, unknown>[]; nextCursor: Cursor | null; total: number };

  let dialog = $state<HTMLDialogElement>();
  let panel: HTMLDivElement | undefined = $state();
  let open = $state(false);
  let now = $state(new Date());
  let filter = $state('');
  let trail = $state<(Cursor | null)[]>([null]);
  let data = $state.raw<Page>();
  let visiblePage = $state(1);
  let paused = $state(false);
  let loading = $state(false);
  let error = $state('');
  let refresh = $state(0);
  let boardHeight = $state(0);
  let boardWidth = $state(0);
  const compact = $derived(boardWidth < 860);
  const headingHeight = $derived(compact ? 0 : 46);
  const minimumRowHeight = $derived(compact ? 136 : 76);
  const bodyHeight = $derived(boardHeight - headingHeight);
  const pageSize = $derived(Math.max(1, Math.min(200, Math.floor(bodyHeight / minimumRowHeight))));
  const rowHeight = $derived(Math.max(minimumRowHeight, Math.floor(bodyHeight / pageSize)));
  const pageCount = $derived(data ? Math.max(1, Math.ceil(data.total / pageSize)) : 1);
  const changingPage = $derived(visiblePage !== trail.length);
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
    visiblePage = 1;
    data = undefined;
    error = '';
  }

  function showBoard() {
    reset('');
    paused = false;
    fullscreenError = '';
    dialog?.showModal();
    open = true;
  }

  function next() {
    trail = data?.nextCursor && trail.length < pageCount ? [...trail, data.nextCursor] : [null];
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
    let connected = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function connect() {
      source = new EventSource(url);
      source.onopen = () => {
        if (connected) refresh += 1;
        connected = true;
      };
      source.onmessage = () => { refresh += 1; };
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
    if (!open || paused || changingPage || error || pageCount < 2) return;
    const timer = setTimeout(next, 20_000);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!open || !boardHeight || !boardWidth) return;
    void refresh;
    if (pageSize !== requestedPageSize) {
      requestedPageSize = pageSize;
      if (trail.length > 1) {
        reset(filter);
        return;
      }
    }
    const page = trail.length;
    const cursor = trail[page - 1];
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
      .then(result => {
        if (controller.signal.aborted) return;
        // A live update can remove the final page while it is on screen.
        if (cursor && (!result.rows.length || result.total <= (page - 1) * pageSize)) {
          reset(filter);
          return;
        }
        data = result;
        visiblePage = page;
      })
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
  <button type="button" class="ui-icon-button broadcast-trigger" aria-label="Tampilan siaran" title="Tampilan siaran" aria-haspopup="dialog" onclick={showBoard}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
      <rect x="2.5" y="3.5" width="19" height="14" rx="2.5" />
      <path d="M10 7.5v6l5-3zM12 17.5v3M8 20.5h8" />
    </svg>
  </button>
  <dialog bind:this={dialog} aria-labelledby="broadcast-title" onclose={() => {
    open = false;
    if (panel && document.fullscreenElement === panel) void toggleFullscreen();
  }}>
    <div class="broadcast-panel" bind:this={panel}>
      <header>
        <h2 id="broadcast-title">Honor <i>&amp;</i> Uang Saku</h2>
        <p class="dataset" title={dataset.name}>{dataset.name}</p>
        {#if open}
          <time datetime={now.toISOString()}>
            <strong>{clock.format(now).replaceAll('.', ':')} <small>WIB</small></strong>
            <span>{clockDate.format(now)}</span>
          </time>
        {/if}
        <div class="tools">
          {#if fullscreenAvailable}
            {@const label = fullscreen ? 'Keluar dari layar penuh' : 'Layar penuh'}
            <button type="button" class="ui-icon-button" aria-label={label} title={label} onclick={toggleFullscreen}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d={fullscreen ? 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5' : 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5'} />
              </svg>
            </button>
          {/if}
          <button type="button" class="ui-icon-button close-broadcast" aria-label="Tutup siaran" title="Tutup siaran" onclick={() => dialog?.close()}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6" /></svg>
          </button>
        </div>
      </header>
          {#if open}
            {#if fullscreenError}<p class="ui-notice error" role="alert">{fullscreenError}</p>{/if}
            <div class="filters" role="group" aria-label="Filter yang belum terisi">
              <span>Yang belum terisi:</span>
              {#each options as option (option.value)}
                <button type="button" aria-pressed={filter === option.value} onclick={() => reset(option.value)}>{option.label}</button>
              {/each}
            </div>
        <div class="board-space" class:compact bind:clientHeight={boardHeight} bind:clientWidth={boardWidth}
          style:--heading-height={`${headingHeight}px`} style:--row-height={`${rowHeight}px`}>
          {#if error}
            <div class="message" role="alert">
              <p>{error}</p>
              <button type="button" class="ui-button secondary" onclick={() => { refresh += 1; }}>Coba lagi</button>
            </div>
          {:else if !data}
            <p class="message" role="status">Memuat data siaran…</p>
          {:else if !data.rows.length}
            <p class="message" role="status">{filter ? 'Tidak ada pelatihan yang sesuai dengan filter ini.' : 'Tidak ada pelatihan dengan honor atau uang saku yang belum terisi.'}</p>
          {:else}
            {#key visiblePage}
              <div class="board" role="table" aria-label="Data siaran" aria-busy={loading}>
                <div class="headings" role="row">
                  {#each columns as column (column)}
                    <div role="columnheader">{column}</div>
                  {/each}
                </div>
                {#each data.rows as row (row._rid)}
                  <div class="entry" role="row">
                    {#each columns as column (column)}
                      <div role="cell">{#if compact && column === 'Classkeeper'}<span aria-hidden="true">Classkeeper</span>{/if}{cell(row, column)}</div>
                    {/each}
                  </div>
                {/each}
                {#each { length: Math.max(0, pageSize - data.rows.length) }}
                  <div class="entry" aria-hidden="true"></div>
                {/each}
              </div>
            {/key}
          {/if}
        </div>
        <footer>
          <span class="total">{#if data}<strong>{data.total.toLocaleString('id-ID')}</strong> pelatihan{/if}</span>
          {#if pageCount > 1}
            <div class="pager" role="group" aria-label="Halaman siaran">
              <button type="button" class="ui-icon-button" aria-label="Halaman sebelumnya" title="Halaman sebelumnya"
                disabled={changingPage || visiblePage === 1} onclick={() => { paused = true; trail = trail.slice(0, -1); }}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6" /></svg>
              </button>
              <span class="page-number" role="status"><span>Halaman </span>{visiblePage} / {pageCount}</span>
              <button type="button" class="ui-icon-button" aria-label="Halaman berikutnya" title="Halaman berikutnya"
                disabled={changingPage || visiblePage === pageCount || !data?.nextCursor} onclick={() => { paused = true; next(); }}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
              </button>
            </div>
            {@const label = paused ? 'Lanjutkan pergantian halaman setiap 20 detik' : 'Jeda pergantian halaman otomatis'}
            <div class="playback">
              <span>{paused ? 'Dijeda' : 'Otomatis tiap 20 detik'}</span>
              <button type="button" class="ui-icon-button" title={label} aria-label={label} onclick={() => { paused = !paused; }}>
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={paused ? 'M6 3v18l15-9z' : 'M5 4h5v16H5zM14 4h5v16h-5z'} /></svg>
              </button>
            </div>
          {/if}
        </footer>
      {/if}
    </div>
  </dialog>
{/if}

<style>
  .broadcast-trigger {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    color: var(--brand-dark);
  }
  .broadcast-trigger svg { width: 20px; height: 20px; }
  dialog {
    position: fixed;
    inset: 0;
    margin: 0;
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    border: 0;
    padding: 0;
    background: var(--bg-app);
  }
  .broadcast-panel {
    --gutter: clamp(1rem, 3vw, 4rem);
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    padding-block: env(safe-area-inset-top) env(safe-area-inset-bottom);
    overflow: auto;
    overscroll-behavior: contain;
    color: var(--brand-dark);
    background: var(--bg-app);
    font: 400 1rem/1.35 var(--font-sans);
    text-align: left;
    white-space: normal;
    font-variant-numeric: tabular-nums;
  }
  .broadcast-panel > * { flex-shrink: 0; }
  .broadcast-panel :focus-visible { outline: 3px solid var(--primary); outline-offset: 2px; }
  header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    grid-template-areas: 'title clock tools' 'dataset clock tools';
    align-items: center;
    gap: .2rem 2rem;
    padding: clamp(1.25rem, 3vh, 2.5rem) var(--gutter) .75rem;
  }
  h2, p { margin: 0; }
  h2 {
    grid-area: title;
    font: 500 3.25rem/1.02 var(--font-display);
    letter-spacing: -.035em;
  }
  h2 i { color: var(--primary); }
  .dataset {
    grid-area: dataset;
    color: var(--text-secondary);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  time { grid-area: clock; display: grid; text-align: right; }
  time strong { font: 600 2.125rem/1.15 var(--font-mono); }
  time small { font-size: .55em; }
  time span, .total, .playback { color: var(--text-muted); font-size: .9375rem; }
  .tools, .filters, .pager, .playback { display: flex; align-items: center; gap: .625rem; }
  .close-broadcast { color: var(--bg-app); background: var(--brand-dark); border-color: var(--brand-dark); }
  .close-broadcast:hover:not(:disabled) { color: white; background: var(--primary-hover); border-color: var(--primary-hover); }
  .filters {
    padding-inline: var(--gutter);
    gap: 1.75rem;
    flex-wrap: wrap;
    row-gap: 0;
  }
  .filters span { font-size: .9375rem; color: var(--text-secondary); }
  .filters button {
    min-height: 46px;
    padding: 0;
    border: 0;
    border-bottom: 3px solid transparent;
    background: transparent;
    color: var(--text-secondary);
    font-weight: 650;
    cursor: pointer;
  }
  .filters button:hover, .filters button[aria-pressed='true'] { color: var(--primary); border-color: currentColor; }
  .filters button:focus-visible { outline-offset: -1px; }
  .board-space {
    flex: 1 0 122px;
    min-height: 0;
    background: var(--bg-subtle);
    color: var(--brand-dark);
  }
  .board-space.compact { flex-basis: 136px; }
  .message {
    display: grid;
    align-content: center;
    justify-items: center;
    gap: .75rem;
    padding: 1rem var(--gutter);
    height: 100%;
    overflow: auto;
    text-align: center;
    overflow-wrap: anywhere;
    font-size: 1.125rem;
  }
  .board { height: 100%; overflow: auto; }
  .headings, .entry {
    display: grid;
    grid-template-columns: 13fr 22fr 30fr 20fr 15fr;
    align-items: center;
    column-gap: 1.5vw;
    padding-inline: var(--gutter);
    overflow-wrap: anywhere;
  }
  .headings {
    position: sticky;
    top: 0;
    z-index: 1;
    height: var(--heading-height);
    background: var(--bg-subtle);
    color: var(--brand-dark);
    font-size: clamp(.75rem, .95vw, 1rem);
    font-weight: 650;
    letter-spacing: .075em;
    text-transform: uppercase;
  }
  .entry {
    min-height: var(--row-height);
    padding-block: .5rem;
    border-bottom: 1px solid var(--border-strong);
    font-size: clamp(.9375rem, 1.35vw, 1.375rem);
    line-height: 1.3;
  }
  .entry > :nth-child(1), .entry > :nth-child(2) {
    font: 500 clamp(.8125rem, 1.28vw, 1.25rem)/1.35 var(--font-mono);
    color: var(--text-main);
  }
  .entry > :nth-child(3) { font-weight: 700; color: var(--brand-dark); }
  .entry > :nth-child(4) { color: var(--hint); font-weight: 600; }
  .entry span { margin-inline-end: .45rem; color: var(--text-secondary); font-size: .8125rem; }
  .compact .headings, .page-number span {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .compact .entry {
    grid-template-columns: auto 1fr;
    align-content: center;
    gap: .25rem .75rem;
    font-size: .9375rem;
  }
  .compact .entry > :nth-child(2) { text-align: right; }
  .compact .entry > :nth-child(n+3) { grid-column: 1 / -1; }
  .compact .entry > :nth-child(3) { font-size: 1.0625rem; }
  footer {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    min-height: 70px;
    padding: .5rem var(--gutter);
    gap: .75rem;
  }
  .total strong { color: var(--brand-dark); }
  .pager button:disabled { opacity: .45; cursor: default; }
  .page-number { font-family: var(--font-mono); font-weight: 600; text-align: center; }
  .playback { justify-self: end; }
  @media (prefers-reduced-motion: no-preference) {
    .board { animation: arrive 180ms ease-out; }
    .filters button { transition: border-color 140ms ease, color 140ms ease; }
    @keyframes arrive {
      from { transform: translateY(4px); opacity: .6; }
      to { transform: translateY(0); opacity: 1; }
    }
  }
  @media (max-width: 900px), (max-height: 560px) {
    header { gap: .1rem .875rem; padding-block: .75rem .375rem; }
    h2 { font-size: 2.25rem; }
    time strong { font-size: 1.625rem; }
    .dataset, time span { font-size: .875rem; }
    .filters { gap: 0 1.25rem; font-size: .9375rem; }
    footer { min-height: 54px; padding-block: .375rem; }
  }
  @media (max-width: 700px) {
    .broadcast-panel { --gutter: .875rem; }
    header { grid-template-areas: 'title tools' 'dataset dataset' 'clock clock'; grid-template-columns: minmax(0, 1fr) auto; }
    h2 { font-size: 1.875rem; }
    time { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: .25rem; margin-top: .25rem; }
    time strong { font-size: 1rem; }
    time small, time span { font-size: .75rem; }
    .tools, .pager { gap: .375rem; }
    .filters { justify-content: space-between; column-gap: .375rem; font-size: .875rem; }
    .filters span, .playback span { display: none; }
    footer { grid-template-columns: 1fr auto auto; gap: .5rem; }
    .page-number, .total { font-size: .8125rem; }
    .total { overflow-wrap: anywhere; }
  }
  @media (max-width: 380px) {
    h2 { font-size: 1.5rem; }
    .compact .entry > :nth-child(-n+2) { font-size: .75rem; }
    .filters { font-size: .8125rem; }
  }
  @media (max-height: 420px) {
    header { padding-block: .25rem; }
    .filters button { min-height: 42px; }
    h2 { font-size: 1.5rem; }
    .dataset { font-size: .8125rem; }
  }
</style>
