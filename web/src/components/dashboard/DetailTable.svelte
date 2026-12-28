<script lang="ts">
  import { untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { Virtualizer, observeElementOffset, observeElementRect, elementScroll } from '@tanstack/virtual-core';
  import { apiFetch, ApiError, errorMessage, isAbort } from '../../lib/state/api.js';
  import type { DatasetSummary } from '@sistem-informasi/shared';
  import type { DashboardUrlState } from '../../lib/state/urlState.js';

  interface Props {
    dataset: DatasetSummary;
    urlState: DashboardUrlState;
    canEdit: boolean;
  }

  const { dataset, urlState, canEdit }: Props = $props();

  // ── Types ─────────────────────────────────────────────────────────────────
  type Row = Record<string, unknown>;
  interface Cursor { value: unknown; rid: number }

  const MAX_LOADED_ROWS = 1_000;
  let pageController: AbortController | null = null;
  $effect(() => () => { pageController?.abort(); });
  // ── Visible columns ───────────────────────────────────────────────────────
  const visibleCols = $derived(
    dataset.columns.filter(c => c.role !== 'ignore').map(c => c.name)
  );

  const COLUMN_WIDTH = 176;
  const COLUMN_MIN = 72;
  const COLUMN_MAX = 800;
  const ROW_HEIGHT = 44;
  const ROW_MIN = 36;
  const ROW_MAX = 240;
  const ROW_GUTTER = 64;
  const ACTION_WIDTH = 80;
  const columnWidths = new SvelteMap<string, number>();
  const rowHeights = new Map<string, number>();
  const tableWidth = $derived(ROW_GUTTER + (canEdit ? ACTION_WIDTH : 0)
    + visibleCols.reduce((width, col) => width + columnWidth(col), 0));

  function columnWidth(col: string) {
    return columnWidths.get(col) ?? COLUMN_WIDTH;
  }

  function resizeColumn(col: string, size: number) {
    const width = Math.max(COLUMN_MIN, Math.min(size, COLUMN_MAX));
    if (width !== columnWidth(col)) columnWidths.set(col, width);
  }

  function resizeRow(index: number, key: string, size: number) {
    if (!virtualizer || virtualizer.options.getItemKey(index) !== key) return;
    const height = Math.max(ROW_MIN, Math.min(size, ROW_MAX));
    if (height === (rowHeights.get(key) ?? ROW_HEIGHT)) return;
    if (height === ROW_HEIGHT) rowHeights.delete(key);
    else rowHeights.set(key, height);
    virtualizer.resizeItem(index, height);
  }

  function dragResize(event: PointerEvent, axis: 'x' | 'y', size: number, resize: (size: number) => void) {
    if (event.button !== 0 || !event.isPrimary || !(event.currentTarget instanceof HTMLElement)) return;
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const start = axis === 'x' ? event.clientX : event.clientY;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(pointerId);
    const drag = new AbortController();
    handle.addEventListener('pointermove', move => {
      if (move.pointerId !== pointerId) return;
      const point = axis === 'x' ? move.clientX : move.clientY;
      resize(size + point - start);
    }, { signal: drag.signal });
    handle.addEventListener('lostpointercapture', () => drag.abort(), { once: true });
  }

  function resizeWithKey(event: KeyboardEvent, axis: 'x' | 'y', size: number, resize: (size: number) => void) {
    const grow = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    const shrink = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    if (event.key !== grow && event.key !== shrink) return;
    event.preventDefault();
    resize(size + (event.key === grow ? 8 : -8));
  }

  function rowSizing(currentRows: Row[]) {
    const getItemKey = (index: number) => String(currentRows[index]?._rid ?? index);
    return { getItemKey, estimateSize: (index: number) => rowHeights.get(getItemKey(index)) ?? ROW_HEIGHT };
  }
  // ── State ─────────────────────────────────────────────────────────────────
  let rows = $state<Row[]>([]);
  let total = $state(0);
  let nextCursor = $state<Cursor | null>(null);
  let maskedColumns = $state<string[]>([]);
  let loading = $state(true);
  let loadingMore = $state(false);
  let error = $state<string | null>(null);

  let sortCol = $state<string | null>(null);
  let sortDir = $state<'asc' | 'desc'>('asc');

  // Inline edit
  let editCell = $state<{ rid: string; col: string } | null>(null);
  let editValue = $state('');
  let editSaving = $state(false);
  let toast = $state<{ msg: string; kind: 'error' | 'info' } | null>(null);

  // ── Load pages ────────────────────────────────────────────────────────────
  function buildQuery(cursor?: Cursor): string {
    const params = new URLSearchParams();
    params.set('limit', '100');
    if (sortCol) {
      params.set('sort', JSON.stringify({ col: sortCol, direction: sortDir }));
    }
    if (cursor) {
      params.set('cursor', JSON.stringify(cursor));
    }
    // forward active filters from DashboardUrlState
    if (urlState.filters.length > 0) {
      params.set('filters', JSON.stringify(urlState.filters));
    }
    return params.toString();
  }

  async function loadPage(cursor?: Cursor, replace = false): Promise<void> {
    pageController?.abort();
    pageController = new AbortController();
    const signal = pageController.signal;
    if (replace) loading = true;
    else loadingMore = true;
    error = null;
    try {
      const qs = buildQuery(cursor);
      const result = await apiFetch<{
        rows: Row[];
        total: number;
        nextCursor: { value: unknown; rid: number } | null;
        maskedColumns: string[];
      }>(`/api/datasets/${dataset.id}/rows?${qs}`, { signal });
      if (signal.aborted) return;
      if (replace) rows = result.rows;
      else rows = [...rows, ...result.rows];
      total = result.total;
      nextCursor = result.nextCursor;
      maskedColumns = result.maskedColumns;
    } catch (e) {
      if (signal.aborted || isAbort(e)) return;
      error = errorMessage(e);
    } finally {
      if (!signal.aborted) {
        loading = false;
        loadingMore = false;
      }
    }
  }


  // ── Virtual scrolling ─────────────────────────────────────────────────────
  let scrollEl = $state<HTMLDivElement | null>(null);
  let virtualizer = $state<Virtualizer<HTMLDivElement, HTMLTableRowElement> | null>(null);
  let virtualItems = $state<ReturnType<typeof virtualizer.getVirtualItems>>([]);
  let totalVirtualSize = $state(0);
  const topSpace = $derived(virtualItems[0]?.start ?? 0);
  const bottomSpace = $derived(Math.max(0, totalVirtualSize - (virtualItems.at(-1)?.end ?? 0)));

  $effect(() => {
    if (!scrollEl) return;
    const v = new Virtualizer<HTMLDivElement, HTMLTableRowElement>({
      count: 0,
      getScrollElement: () => scrollEl!,
      estimateSize: () => ROW_HEIGHT,
      overscan: 10,
      observeElementOffset,
      observeElementRect,
      scrollToFn: elementScroll,
      onChange: (instance) => untrack(() => {
        virtualItems = instance.getVirtualItems();
        totalVirtualSize = instance.getTotalSize();
        // fetch next page when near bottom
        const range = instance.range;
        if (
          range &&
          range.endIndex >= rows.length - 20 &&
          rows.length < MAX_LOADED_ROWS &&
          nextCursor &&
          !loadingMore
        ) {
          loadPage(nextCursor);
        }
      }),
    });
    v._willUpdate();
    const cleanup = v._didMount();
    virtualizer = v;
    virtualItems = v.getVirtualItems();
    totalVirtualSize = v.getTotalSize();
    return () => {
      cleanup();
    };
  });

  // Re-trigger virtualizer count when rows change
  $effect(() => {
    if (virtualizer) {
      virtualizer.setOptions({ ...virtualizer.options, count: rows.length, ...rowSizing(rows) });
      virtualizer._willUpdate();
      virtualItems = virtualizer.getVirtualItems();
      totalVirtualSize = virtualizer.getTotalSize();
    }
  });

  // ── Initial load + re-load on sort/filter change ──────────────────────────
  $effect(() => {
    // track reactive dependencies: state.filters, sortCol, sortDir, dataset.id
    void urlState.filters;
    void sortCol;
    void sortDir;
    void dataset.id;
    nextCursor = null;
    loadPage(undefined, true);
  });

  // ── Sort ──────────────────────────────────────────────────────────────────
  function handleSort(col: string) {
    if (sortCol === col) {
      sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      sortCol = col;
      sortDir = 'asc';
    }
  }

  // ── Inline edit ───────────────────────────────────────────────────────────
  function startEdit(row: Row, col: string) {
    const rid = String(row._rid);
    if (!canEdit || row._deleted || maskedColumns.includes(col)) return;
    editCell = { rid, col };
    editValue = row[col] == null ? '' : String(row[col]);
  }

  async function commitEdit(row: Row) {
    if (!editCell || editSaving) return;
    const rid = editCell.rid;
    const col = editCell.col;
    const version = Number(row._version);
    editSaving = true;
    try {
      const result = await apiFetch<{ row: Row; changesetId: string }>(
        `/api/datasets/${dataset.id}/rows/${rid}`,
        { method: 'PATCH', body: { version, changes: { [col]: editValue } } }
      );
      // update in place
      const idx = rows.findIndex(r => String(r._rid) === rid);
      if (idx !== -1) rows[idx] = result.row;
      editCell = null;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        showToast('Data sudah berubah, muat ulang', 'error');
        // reload the single row by reloading the page
        await loadPage(undefined, true);
      } else {
        showToast(errorMessage(e), 'error');
      }
      editCell = null;
    } finally {
      editSaving = false;
    }
  }

  function cancelEdit() {
    editCell = null;
  }

  // ── Soft delete ───────────────────────────────────────────────────────────
  async function deleteRow(row: Row) {
    if (!canEdit || !confirm('Hapus baris ini dari dataset?')) return;
    const rid = row._rid;
    try {
      await apiFetch(`/api/datasets/${dataset.id}/rows/bulk-delete`, {
        method: 'POST',
        body: {
          filters: [{ col: '_rid', op: 'eq', value: rid }],
          expectedRows: 1,
          permanent: false,
        },
      });
      rows = rows.filter(r => r._rid !== rid);
      total = Math.max(0, total - 1);
    } catch (e) {
      showToast(errorMessage(e), 'error');
    }
  }

  // ── Toast ─────────────────────────────────────────────────────────────────
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  function showToast(msg: string, kind: 'error' | 'info') {
    if (toastTimer) clearTimeout(toastTimer);
    toast = { msg, kind };
    toastTimer = setTimeout(() => { toast = null; }, 4000);
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  function displayValue(row: Row, col: string): string {
    if (maskedColumns.includes(col)) return '***';
    const v = row[col];
    if (v == null) return '';
    return String(v);
  }

  function sortIcon(col: string): string {
    if (sortCol !== col) return '↕';
    return sortDir === 'asc' ? '↑' : '↓';
  }
</script>

<div class="detail-table-wrap">
  {#if toast}
    <div class:list={['ui-notice', { error: toast.kind === 'error' }]} role="alert">{toast.msg}</div>
  {/if}

  <div class="table-meta">
    <span class="row-count">{total.toLocaleString('id-ID')} baris</span>
  </div>

  {#if loading}
    <p class="status-msg" role="status">Memuat tabel…</p>
  {:else if error}
    <p class="ui-notice error" role="alert">{error}</p>
  {:else if rows.length === 0}
    <p class="status-msg">Tidak ada baris yang cocok.</p>
  {:else}
    <div class="ui-scroll scroll-container" role="region" aria-label="Baris dataset" tabindex="0" bind:this={scrollEl}>
      <table class="data-table" style:width={`${tableWidth}px`}>
        <colgroup>
          <col style:width={`${ROW_GUTTER}px`} />
          {#each visibleCols as col (col)}<col style:width={`${columnWidth(col)}px`} />{/each}
          {#if canEdit}<col style:width={`${ACTION_WIDTH}px`} />{/if}
        </colgroup>
        <thead>
          <tr>
            <th scope="col" class="row-gutter">No.</th>
            {#each visibleCols as col (col)}
              <th scope="col" aria-sort={sortCol === col ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}>
                {#if maskedColumns.includes(col)}
                  <span class="column-label" title={col}>{col}</span>
                {:else}
                  <button class="sort-btn" onclick={() => handleSort(col)} type="button" title={col}>
                    <span>{col}</span><span class="sort-icon" aria-hidden="true">{sortIcon(col)}</span>
                  </button>
                {/if}
                <span class="resize-handle column-resize" role="separator" tabindex="0" aria-orientation="vertical"
                  aria-label={`Lebar kolom ${col}`} aria-valuemin={COLUMN_MIN} aria-valuemax={COLUMN_MAX} aria-valuenow={columnWidth(col)}
                  onpointerdown={(event) => dragResize(event, 'x', columnWidth(col), size => resizeColumn(col, size))}
                  onkeydown={(event) => resizeWithKey(event, 'x', columnWidth(col), size => resizeColumn(col, size))}></span>
              </th>
            {/each}
            {#if canEdit}<th scope="col" class="action-head">Aksi</th>{/if}
          </tr>
        </thead>
        <tbody>
          {#if topSpace > 0}<tr class="spacer" aria-hidden="true"><td colspan={visibleCols.length + Number(canEdit) + 1} style:height={`${topSpace}px`}></td></tr>{/if}
          {#each virtualItems as vrow (vrow.key)}
            {@const row = rows[vrow.index]}
            {#if row}
              <tr class:row-deleted={row._deleted} class:striped={vrow.index % 2 === 1}
                style:height={`${vrow.size}px`} style:--row-size={`${vrow.size}px`} style:--cell-lines={Math.floor((vrow.size - 8) / 20)}>
                <td class="row-gutter">
                  <span class="row-number">{vrow.index + 1}</span>
                  <span class="resize-handle row-resize" role="separator" tabindex="0" aria-orientation="horizontal"
                    aria-label={`Tinggi baris ${vrow.index + 1}`} aria-valuemin={ROW_MIN} aria-valuemax={ROW_MAX} aria-valuenow={vrow.size}
                    onpointerdown={(event) => dragResize(event, 'y', vrow.size, size => resizeRow(vrow.index, String(vrow.key), size))}
                    onkeydown={(event) => resizeWithKey(event, 'y', vrow.size, size => resizeRow(vrow.index, String(vrow.key), size))}></span>
                </td>
                {#each visibleCols as col (col)}
                  {@const masked = maskedColumns.includes(col)}
                  {@const value = displayValue(row, col)}
                  <td class:masked>
                    {#if editCell?.rid === String(row._rid) && editCell?.col === col}
                      <input class="cell-input" aria-label={`Ubah ${col}`} bind:value={editValue} disabled={editSaving}
                        onblur={() => commitEdit(row)} onkeydown={(e) => {
                          if (e.key === 'Enter') void commitEdit(row);
                          if (e.key === 'Escape') cancelEdit();
                        }} autofocus />
                    {:else if canEdit && !masked && !row._deleted}
                      <button class="cell-button" type="button" title={value || 'Kosong'} aria-label={`Ubah ${col}: ${value || 'kosong'}`} onclick={() => startEdit(row, col)}><span class="cell-text">{value || '–'}</span></button>
                    {:else}
                      <span class="cell-text" title={value}>{value || '–'}</span>
                    {/if}
                  </td>
                {/each}
                {#if canEdit}
                  <td class="action-head">
                    {#if !row._deleted}<button class="btn-delete" type="button" onclick={() => deleteRow(row)} aria-label="Hapus baris {vrow.index + 1}">Hapus</button>{/if}
                  </td>
                {/if}
              </tr>
            {/if}
          {/each}
          {#if bottomSpace > 0}<tr class="spacer" aria-hidden="true"><td colspan={visibleCols.length + Number(canEdit) + 1} style:height={`${bottomSpace}px`}></td></tr>{/if}
        </tbody>
      </table>
    </div>
    {#if loadingMore}
      <p class="status-msg" role="status">Memuat lebih banyak baris…</p>
    {:else if nextCursor && rows.length >= MAX_LOADED_ROWS}
      <div class="table-cap-notice">
        <span>Menampilkan {rows.length.toLocaleString('id-ID')} baris pertama dari total {total.toLocaleString('id-ID')}.</span>
        <button type="button" class="ui-button secondary load-more-btn" onclick={() => loadPage(nextCursor)}>Muat 100 baris lagi</button>
      </div>
    {/if}
  {/if}
</div>

<style>
  .detail-table-wrap { display: grid; gap: 0.55rem; min-width: 0; }
  .table-meta, .status-msg { margin: 0; color: var(--text-muted); font-size: 0.875rem; }
  .scroll-container { max-height: 60vh; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }
  .data-table { border-spacing: 0; table-layout: fixed; font-size: 0.875rem; }
  .data-table thead { position: sticky; top: 0; z-index: 2; background: var(--bg-subtle); }
  .data-table th, .data-table td { padding: 0; border-bottom: 1px solid var(--border); text-align: start; }
  .data-table th { color: var(--text-secondary); }
  .data-table thead th { position: relative; }
  .data-table .row-gutter { position: sticky; inset-inline-start: 0; z-index: 1; background: var(--bg-surface); border-inline-end: 1px solid var(--border); }
  .data-table thead .row-gutter { z-index: 2; background: var(--bg-subtle); }
  .striped .row-gutter { background: var(--bg-app); }
  .data-table .row-gutter { text-align: center; font-variant-numeric: tabular-nums; }
  .row-number { display: block; padding-bottom: 12px; line-height: 18px; }
  .resize-handle { position: absolute; display: block; touch-action: none; user-select: none; color: var(--control-border); }
  .resize-handle::after { content: ''; position: absolute; inset: 50% auto auto 50%; transform: translate(-50%, -50%); border-radius: 2px; background: currentColor; }
  .resize-handle:is(:hover, :active, :focus-visible) { color: var(--primary); background: var(--primary-subtle); outline-offset: -2px; }
  .column-resize { inset: 0 0 0 auto; width: 14px; cursor: col-resize; }
  .column-resize::after { width: 2px; height: 1rem; }
  .row-resize { inset: auto 0 0; height: 18px; cursor: row-resize; }
  .row-resize::after { width: 1rem; height: 2px; }
  .data-table .spacer td { border-bottom: 0; }
  .sort-btn, .cell-button, .btn-delete { display: block; min-height: 42px; border: 0; border-radius: 0; background: transparent; color: inherit; text-align: start; cursor: pointer; }
  .cell-button, .btn-delete { min-height: min(42px, calc(var(--row-size) - 1px)); }
  .sort-btn, .column-label { max-width: calc(100% - 14px); }
  .sort-btn, .cell-button, .cell-text, .column-label { width: 100%; padding-inline: 0.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sort-btn { display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; font-weight: 700; }
  .sort-btn > span:first-child { overflow: hidden; text-overflow: ellipsis; }
  .sort-icon { flex: none; color: var(--primary); }
  .column-label { display: block; }
  .cell-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: var(--cell-lines); line-height: 20px; white-space: normal; overflow-wrap: anywhere; }
  .cell-button .cell-text { padding-inline: 0; }
  .cell-button:hover, .sort-btn:hover { background: var(--primary-subtle); }
  .data-table :is(button, input):focus-visible { outline-offset: -2px; }
  .striped { background: var(--bg-app); }
  .masked { color: var(--text-muted); letter-spacing: 0.08em; }
  .row-deleted { text-decoration: line-through; }
  .cell-input { display: block; width: 100%; padding: 0.2rem 0.45rem; border: 1px solid var(--primary); border-radius: var(--radius-sm); background: var(--bg-surface); color: var(--text-main); }
  .data-table .action-head { text-align: center; }
  .btn-delete { margin: auto; padding-inline: 0.55rem; color: var(--error); font-weight: 650; }
  .btn-delete:hover { background: var(--error-subtle); }
  .table-cap-notice { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; padding: 0.5rem 0.75rem; background: var(--bg-surface); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: 0.8125rem; color: var(--text-secondary); }
  .load-more-btn { font-size: 0.75rem; padding: 0.25rem 0.6rem; cursor: pointer; }
</style>
