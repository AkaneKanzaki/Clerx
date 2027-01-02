<script lang="ts">
  import { untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { Virtualizer, type VirtualItem, observeElementOffset, observeElementRect, elementScroll } from '@tanstack/virtual-core';
  import { apiFetch, ApiError, errorMessage, isAbort } from '../../lib/state/api.js';
  import type { DatasetSummary } from '@sistem-informasi/shared';
  import type { DashboardUrlState } from '../../lib/state/urlState.js';

  interface Props {
    dataset: DatasetSummary;
    filters: DashboardUrlState['filters'];
    canEdit: boolean;
    onDataChange?: () => void;
  }

  let { dataset, filters, canEdit, onDataChange }: Props = $props();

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
  const pinnedCols = $derived(visibleCols.filter(col => col === dataset.dateColumn || /status/i.test(col)).slice(0, 2));

  const dateTimeFormat = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  const numericFormat = new Intl.NumberFormat('id-ID');

  function pinnedLeft(col: string) {
    const index = pinnedCols.indexOf(col);
    return ROW_GUTTER + pinnedCols.slice(0, index).reduce((width, key) => width + columnWidth(key), 0);
  }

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
    let next: number;
    if (event.key === grow) next = size + 8;
    else if (event.key === shrink) next = size - 8;
    else if (event.key === 'Home') next = axis === 'x' ? COLUMN_MIN : ROW_MIN;
    else if (event.key === 'End') next = axis === 'x' ? COLUMN_MAX : ROW_MAX;
    else return;
    event.preventDefault();
    resize(next);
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
  let pendingUndo = $state('');
  let undoBusy = $state(false);
  let auditEntries = $state<Array<{ id: string; action: string; actor: string; createdAt: string; before: unknown; after: unknown }>>([]);
  let deleteDialog = $state<HTMLDialogElement | null>(null);
  let pendingDeleteRid = $state<string | null>(null);
  let deleteBusy = $state(false);
  let deleteOpener: HTMLElement | null = null;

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
    if (filters.length) params.set('filters', JSON.stringify(filters));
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


  function loadNextPage() {
    if (nextCursor && !loadingMore) void loadPage(nextCursor);
  }

  // ── Virtual scrolling ─────────────────────────────────────────────────────
  let scrollEl = $state<HTMLDivElement | null>(null);
  let virtualizer = $state<Virtualizer<HTMLDivElement, HTMLTableRowElement> | null>(null);
  let virtualItems = $state<VirtualItem[]>([]);
  let totalVirtualSize = $state(0);
  const topSpace = $derived(virtualItems[0]?.start ?? 0);
  const bottomSpace = $derived(Math.max(0, totalVirtualSize - (virtualItems.at(-1)?.end ?? 0)));

  $effect(() => {
    const element = scrollEl;
    if (!element) return;
    const v = new Virtualizer<HTMLDivElement, HTMLTableRowElement>({
      count: 0,
      getScrollElement: () => element,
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
          rows.length < MAX_LOADED_ROWS
        ) {
          loadNextPage();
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
    void filters;
    void sortCol;
    void sortDir;
    void dataset.id;
    editCell = null;
    nextCursor = null;
    loadPage(undefined, true);
  });

  $effect(() => {
    const datasetId = dataset.id;
    pendingUndo = '';
    undoBusy = false;
    auditEntries = [];
    if (!deleteBusy) deleteDialog?.close();
    void loadAudit(datasetId);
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
  function focusEditor(node: HTMLInputElement | HTMLSelectElement) {
    node.focus();
  }

  function startEdit(row: Row, col: string) {
    const rid = String(row._rid);
    if (!canEdit || editSaving || row._deleted || maskedColumns.includes(col)) return;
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
      onDataChange?.();
      await loadAudit();
      showToast('Perubahan tersimpan dan tercatat.', 'info');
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
    if (!editSaving) editCell = null;
  }

  // ── Soft delete ───────────────────────────────────────────────────────────
  function requestDelete(rid: string, opener: HTMLElement) {
    if (!canEdit || deleteBusy || !deleteDialog) return;
    pendingDeleteRid = rid;
    deleteOpener = opener;
    deleteDialog.showModal();
  }

  async function deleteRow() {
    const rid = pendingDeleteRid;
    if (!canEdit || !rid || deleteBusy) return;
    deleteBusy = true;
    const datasetId = dataset.id;
    try {
      const result = await apiFetch<{ changesetId: string }>(`/api/datasets/${datasetId}/rows/bulk-delete`, {
        method: 'POST',
        body: {
          filters: [{ col: '_rid', op: 'eq', value: Number(rid) }],
          expectedRows: 1,
          permanent: false,
        },
      });
      if (dataset.id !== datasetId) return;
      rows = rows.filter(row => String(row._rid) !== rid);
      total = Math.max(0, total - 1);
      pendingUndo = result.changesetId;
      editCell = null;
      deleteDialog?.close();
      onDataChange?.();
      showToast('Baris dihapus dari hasil. Perubahan dapat dibatalkan.', 'info');
    } catch (e) {
      showToast(errorMessage(e), 'error');
    } finally {
      deleteBusy = false;
    }
  }

  function blockDeleteCancel(event: Event) {
    if (deleteBusy) event.preventDefault();
  }

  function restoreDeleteFocus() {
    requestAnimationFrame(() => {
      if (deleteOpener?.isConnected) deleteOpener.focus({ preventScroll: true });
      else scrollEl?.focus({ preventScroll: true });
      deleteOpener = null;
      pendingDeleteRid = null;
    });
  }

  async function undoDelete() {
    if (!pendingUndo || undoBusy) return;
    undoBusy = true;
    const datasetId = dataset.id;
    const changesetId = pendingUndo;
    try {
      await apiFetch(`/api/datasets/${datasetId}/restore`, { method: 'POST', body: { changesetId } });
      if (dataset.id !== datasetId) return;
      pendingUndo = '';
      await loadPage(undefined, true);
      onDataChange?.();
      await loadAudit(datasetId);
      showToast('Baris dipulihkan.', 'info');
    } catch (error) {
      if (dataset.id === datasetId) showToast(errorMessage(error), 'error');
    } finally {
      undoBusy = false;
    }
  }

  async function loadAudit(datasetId = dataset.id) {
    try {
      const entries = await apiFetch<Array<{ id: string; action: string; actor: string; createdAt: string; before: unknown; after: unknown }>>(`/api/datasets/${datasetId}/audit?limit=5`);
      if (dataset.id === datasetId) auditEntries = entries;
    } catch {
      if (dataset.id === datasetId) auditEntries = [];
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
    <span class="row-count">Menampilkan {numericFormat.format(rows.length)} dari {numericFormat.format(total)} baris cocok</span>
    {#if nextCursor && rows.length < MAX_LOADED_ROWS}
      <button class="ui-button secondary" type="button" disabled={loadingMore} aria-busy={loadingMore} onclick={loadNextPage}>{loadingMore ? 'Memuat…' : `Muat lagi (${numericFormat.format(Math.min(100, total - rows.length))})`}</button>
    {:else if nextCursor}
      <span>Gunakan filter untuk mempersempit lebih dari {MAX_LOADED_ROWS.toLocaleString('id-ID')} baris.</span>
    {/if}
  </div>
  {#if pendingUndo}
    <div class="ui-notice undo-notice" role="status">Baris terhapus. <button type="button" class="ui-button secondary" disabled={undoBusy} onclick={undoDelete}>{undoBusy ? 'Memulihkan…' : 'Urungkan'}</button></div>
  {/if}
  {#if auditEntries.length}
    <details class="audit-summary"><summary>Riwayat perubahan terbaru</summary><ol>{#each auditEntries as entry (entry.id)}<li><strong>{entry.action}</strong><span>{entry.actor} · {dateTimeFormat.format(new Date(entry.createdAt))}</span><code>{JSON.stringify(entry.before)} → {JSON.stringify(entry.after)}</code></li>{/each}</ol></details>
  {/if}

  {#if loading}
    <p class="status-msg" role="status">Memuat tabel…</p>
  {:else if error}
    <p class="ui-notice error" role="alert">{error}</p>
  {:else if rows.length === 0}
    <p class="status-msg">Tidak ada baris yang cocok.</p>
  {:else}
    <div class="ui-scroll scroll-container" role="region" aria-label="Baris dataset" bind:this={scrollEl}>
      <table class="data-table" style:width={`${tableWidth}px`}>
        <caption class="visually-hidden">{dataset.name}: tabel data, gunakan gulir horizontal untuk melihat kolom lainnya.</caption>
        <colgroup>
          <col style:width={`${ROW_GUTTER}px`} />
          {#each visibleCols as col (col)}<col style:width={`${columnWidth(col)}px`} />{/each}
          {#if canEdit}<col style:width={`${ACTION_WIDTH}px`} />{/if}
        </colgroup>
        <thead>
          <tr>
            <th scope="col" class="row-gutter">No.</th>
            {#each visibleCols as col (col)}
              <th scope="col" class:pinned-key={pinnedCols.includes(col)} style:left={pinnedCols.includes(col) ? `${pinnedLeft(col)}px` : undefined} aria-sort={sortCol === col ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}>
                {#if maskedColumns.includes(col)}
                  <span class="column-label" title={col} class:sticky-key={dataset.dateColumn === col || /status/i.test(col)}>{col}</span>
                {:else}
                  <button class="sort-btn" class:sticky-key={dataset.dateColumn === col || /status/i.test(col)} onclick={() => handleSort(col)} type="button" title={col}>
                    <span>{col}</span><span class="sort-icon" aria-hidden="true">{sortIcon(col)}</span>
                  </button>
                {/if}
                <span class="resize-handle column-resize" role="slider" tabindex="0" aria-orientation="horizontal"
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
                  <span class="resize-handle row-resize" role="slider" tabindex="0" aria-orientation="vertical"
                    aria-label={`Tinggi baris ${vrow.index + 1}`} aria-valuemin={ROW_MIN} aria-valuemax={ROW_MAX} aria-valuenow={vrow.size}
                    onpointerdown={(event) => dragResize(event, 'y', vrow.size, size => resizeRow(vrow.index, String(vrow.key), size))}
                    onkeydown={(event) => resizeWithKey(event, 'y', vrow.size, size => resizeRow(vrow.index, String(vrow.key), size))}></span>
                </td>
                {#each visibleCols as col (col)}
                  {@const masked = maskedColumns.includes(col)}
                  {@const value = displayValue(row, col)}
                  <td class:masked class:pinned-key={pinnedCols.includes(col)} class:pinned-secondary={pinnedCols[1] === col} style:left={pinnedCols.includes(col) ? `${pinnedLeft(col)}px` : undefined}>
                    {#if editCell?.rid === String(row._rid) && editCell?.col === col}
                      <form class="cell-editor" aria-label={`Ubah ${col}`} onsubmit={(event) => { event.preventDefault(); void commitEdit(row); }}>
                        {#if dataset.columns.find(definition => definition.name === col)?.type === 'BOOLEAN'}
                          <select class="cell-input" aria-label={`Ubah ${col}`} bind:value={editValue} disabled={editSaving} use:focusEditor>
                            <option value="">Kosong</option>
                            <option value="true">Ya</option>
                            <option value="false">Tidak</option>
                          </select>
                        {:else}
                          <input class="cell-input" type={dataset.columns.find(definition => definition.name === col)?.type === 'DATE' ? 'date' : dataset.columns.find(definition => definition.name === col)?.type === 'DOUBLE' ? 'number' : 'text'} step={dataset.columns.find(definition => definition.name === col)?.type === 'DOUBLE' ? 'any' : undefined} inputmode={dataset.columns.find(definition => definition.name === col)?.type === 'BIGINT' ? 'decimal' : undefined} aria-label={`Ubah ${col}`} bind:value={editValue} disabled={editSaving} onkeydown={(event) => { if (event.key === 'Escape') cancelEdit(); }} use:focusEditor />
                        {/if}
                        <button type="submit" class="cell-save" disabled={editSaving} aria-busy={editSaving}>{editSaving ? 'Menyimpan…' : 'Simpan'}</button>
                        <button type="button" class="cell-cancel" disabled={editSaving} onclick={cancelEdit}>Batal</button>
                      </form>
                    {:else if canEdit && !masked && !row._deleted}
                      <button class="cell-button" type="button" title={value || 'Kosong'} aria-label={`Ubah ${col}: ${value || 'kosong'}`} disabled={editSaving} onclick={() => startEdit(row, col)}><span class="cell-text">{value || '–'}</span></button>
                    {:else}
                      <span class="cell-text" title={value}>{value || '–'}</span>
                    {/if}
                  </td>
                {/each}
                {#if canEdit}
                  <td class="action-head">
                    {#if !row._deleted}<button class="btn-delete" type="button" disabled={deleteBusy || editSaving} onclick={(event) => requestDelete(String(row._rid), event.currentTarget)} aria-label={`Hapus baris ${numericFormat.format(vrow.index + 1)}`}>Hapus</button>{/if}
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
        <button type="button" class="ui-button secondary load-more-btn" onclick={loadNextPage}>Muat 100 baris lagi</button>
      </div>
    {/if}
  {/if}

  {#if canEdit}
    <dialog class="surface delete-dialog" bind:this={deleteDialog} aria-labelledby="delete-row-title" aria-describedby="delete-row-description" oncancel={blockDeleteCancel} onclose={restoreDeleteFocus}>
      <form class="delete-dialog-form" onsubmit={(event) => { event.preventDefault(); void deleteRow(); }}>
        <div class="delete-dialog-body">
          <span class="delete-mark" aria-hidden="true">!</span>
          <div class="delete-copy">
            <h2 id="delete-row-title">Hapus baris ini?</h2>
            <p id="delete-row-description">Baris akan dihapus dari hasil tabel. Anda masih bisa memulihkannya.</p>
          </div>
        </div>
        <div class="delete-dialog-actions">
          <button class="ui-button secondary" type="button" disabled={deleteBusy} onclick={() => deleteDialog?.close()}>Batal</button>
          <button class="ui-button danger-btn" type="submit" disabled={deleteBusy} aria-busy={deleteBusy}>{deleteBusy ? 'Menghapus…' : 'Hapus baris'}</button>
        </div>
      </form>
    </dialog>
  {/if}
</div>

<style>
  .detail-table-wrap { display: grid; gap: 0.55rem; min-width: 0; }
  .table-meta, .status-msg { margin: 0; color: var(--text-secondary); font-size: 0.875rem; }
  .table-meta { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .6rem; }
  .undo-notice { display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
  .audit-summary { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: .75rem 1rem; color: var(--text-secondary); }
  .audit-summary summary { color: var(--text-primary); cursor: pointer; font-weight: 650; }
  .audit-summary ol { display: grid; gap: .5rem; padding-inline-start: 1.2rem; }
  .audit-summary li { display: grid; gap: .15rem; }
  .audit-summary li span { font-size: .78rem; }
  .audit-summary li code { overflow-wrap: anywhere; white-space: pre-wrap; font-size: .76rem; }
  .cell-editor { display: grid; gap: .25rem; padding: .2rem; }
  .cell-editor button { min-height: 1.8rem; border: 1px solid var(--border-strong); border-radius: 6px; padding: .15rem .4rem; background: var(--bg-surface); color: var(--text-primary); cursor: pointer; }
  .cell-editor button:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
  .scroll-container { max-height: 60vh; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); overflow-x: auto; }
  .data-table { border-spacing: 0; table-layout: fixed; font-size: 0.875rem; }
  .data-table thead { position: sticky; top: 0; z-index: 2; background: var(--bg-subtle); }
  .data-table th, .data-table td { padding: 0 .45rem; border-bottom: 1px solid var(--border); text-align: start; line-height: 1.35; }
  .data-table th { color: var(--text-secondary); font-size: .8rem; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; }
  .data-table tbody .pinned-key { position: sticky; z-index: 1; background: var(--bg-surface); box-shadow: 1px 0 var(--border); }
  .data-table tbody .pinned-secondary { background: var(--bg-subtle); box-shadow: 1px 0 var(--border-strong); }
  .data-table thead .pinned-key { position: sticky; top: 0; z-index: 3; background: var(--bg-subtle); }
  .data-table thead th { position: relative; }
  .data-table .row-gutter { position: sticky; inset-inline-start: 0; z-index: 1; background: var(--bg-surface); border-inline-end: 1px solid var(--border); }
  .data-table thead .row-gutter { z-index: 2; background: var(--bg-subtle); }
  .striped .row-gutter { background: var(--bg-app); }
  .data-table .row-gutter { text-align: center; font-variant-numeric: tabular-nums; }
  .row-number { font-variant-numeric: tabular-nums; color: var(--text-secondary); }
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
  .sort-btn { display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; font-weight: 700; color: var(--text-main); }
  .sort-btn > span:first-child { overflow: hidden; text-overflow: ellipsis; }
  .sort-icon { flex: none; color: var(--primary); }
  .column-label { display: block; }
  .cell-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: var(--cell-lines); line-clamp: var(--cell-lines); line-height: 20px; white-space: normal; overflow-wrap: anywhere; }
  .cell-button .cell-text { padding-inline: 0; }
  .cell-button:hover, .sort-btn:hover { background: var(--primary-subtle); }
  .data-table :is(button, input):focus-visible { outline-offset: -2px; }
  .striped { background: var(--bg-app); }
  .masked { color: var(--text-muted); letter-spacing: 0.08em; opacity: .85; }
  .row-deleted { text-decoration: line-through; }
  .cell-input { display: block; width: 100%; padding: 0.2rem 0.45rem; border: 1px solid var(--primary); border-radius: var(--radius-sm); background: var(--bg-surface); color: var(--text-main); }
  .data-table .action-head { text-align: center; }
  .btn-delete { margin: auto; padding-inline: 0.55rem; color: var(--error); font-weight: 650; }
  .btn-delete:hover { background: var(--error-subtle); }
  .table-cap-notice { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; padding: 0.5rem 0.75rem; background: var(--bg-surface); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: 0.8125rem; color: var(--text-secondary); }
  .load-more-btn { font-size: 0.75rem; padding: 0.25rem 0.6rem; cursor: pointer; }
</style>
