<script lang="ts">
  import * as echarts from '../../lib/dashboardCharts';
  import { mount, onMount, tick, unmount } from 'svelte';
  import DashboardToolbar from './DashboardToolbar.svelte';
  import type { AnalysisMetricConfig, DatasetSummary, DatasetVersion, JobStatus } from '@sistem-informasi/shared';
  import type { DashboardUrlState } from '../../lib/state/urlState.js';
  import {
    readDashboardUrl,
    buildQuerySpec,
    onUrlPop,
  } from '../../lib/state/urlState.js';
  import {
    apiFetch,
    errorMessage as fmtError,
    isAbort,
    sleep,
  } from '../../lib/state/api.js';
  import ChartMonthly from './ChartMonthly.svelte';
  import DetailTable from './DetailTable.svelte';
  import UploadDropzone from '../upload/UploadDropzone.svelte';

  // ----- Props ----------------------------------------------------------------
  const { dataset, title, canEdit, isAdmin, initialSearch }: { dataset: DatasetSummary; title: string; canEdit: boolean; isAdmin: boolean; initialSearch: string } = $props();

  let columnManager: HTMLDialogElement;
  let columnAction = $state<'add' | 'rename' | 'remove'>('add');
  const columnActions = [
    { id: 'add', label: 'Tambah kolom' },
    { id: 'rename', label: 'Ubah nama' },
    { id: 'remove', label: 'Hapus kolom' },
  ] as const;
  let columnTarget = $state('');
  let columnName = $state('');
  let columnBusy = $state(false);
  let columnError = $state('');
  let columnDialog: HTMLDialogElement;

  async function saveColumn(event: SubmitEvent, confirmed = false) {
    event.preventDefault();
    if (columnBusy) return;
    if (columnAction === 'remove' && !confirmed) {
      if (!columnTarget) return;
      columnError = '';
      columnDialog.showModal();
      return;
    }
    columnError = '';
    columnBusy = true;
    try {
      await apiFetch(`/api/datasets/${dataset.id}/columns`, {
        method: 'POST',
        body: columnAction === 'add' ? { action: 'add', name: columnName }
          : columnAction === 'rename' ? { action: 'rename', name: columnTarget, nextName: columnName }
          : { action: 'remove', name: columnTarget, confirmName: columnTarget },
      });
      window.location.replace('/dashboard.web?table=open');
    } catch (error) {
      columnError = fmtError(error);
    } finally {
      columnBusy = false;
    }
  }

  // ----- URL State ------------------------------------------------------------
  const initialParams = new URLSearchParams(initialSearch);
  let urlState = $state<DashboardUrlState>({ ...readDashboardUrl(initialParams), measures: [] });
  let allowInitialStatusFallback = $state(true);

  $effect(() => {
    return onUrlPop((params) => {
      urlState = { ...readDashboardUrl(params), measures: [] };
    });
  });
  let analysisMetrics = $state<string[]>([]);
  let availableDimensions = $state<string[]>([]);
  let metricConfigLoading = $state(true);
  const diagnosisViews = [
    { id: 'Belum', label: 'Belum terisi' },
    { id: 'Terisi', label: 'Sudah terisi' },
    { id: 'running', label: 'Jadwal pelatihan' },
  ] as const;
  let diagnosisView = $state<(typeof diagnosisViews)[number]['id']>('Belum');
  const statusColumns = $derived(analysisMetrics.filter(name =>
    (name === 'Status Honor' || name === 'Status Uang Saku') && availableDimensions.includes(name)));
  const statusChartState = $derived({ ...urlState, grain: trendGrain, from: '0001-01-01', to: '9999-12-31', filters: [], measures: [], groupBy: [] });
  const trainingCode = 'Kode Pelatihan';
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date());
  let scheduleMonth = $state(today.slice(0, 7));
  let scheduleWeek = $state('');
  let scheduleDay = $state('');
  const scheduleDateFormat = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeZone: 'UTC' });
  const scheduleWeeks = $derived.by(() => {
    const [year, month] = scheduleMonth.split('-').map(Number);
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const firstWeekEnd = 7 - ((new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7);
    const iso = (day: number) => `${scheduleMonth}-${String(day).padStart(2, '0')}`;
    const weeks = [];
    for (let start = 1, end = firstWeekEnd; start <= last; start = end + 1, end += 7) {
      weeks.push({ from: iso(start), to: iso(Math.min(end, last)) });
    }
    return weeks;
  });
  const scheduleRange = $derived(scheduleWeeks.find(week => week.from === scheduleWeek)
    ?? { from: scheduleWeeks[0].from, to: scheduleWeeks[scheduleWeeks.length - 1].to });
  type TrainingDetails = { programs: Set<string>; classkeepers: Set<string> };
  const programColumn = 'Nama Program';
  const classkeeperColumn = 'Classkeeper';
  let scheduleBars = $state.raw<{ date: string; trainings: [string, TrainingDetails][] }[]>([]);
  let selectedScheduleDate = $state('');
  let scheduleChartEl = $state<HTMLDivElement>();
  const selectedTraining = $derived(scheduleBars.find(bar => bar.date === selectedScheduleDate));

  $effect(() => {
    if (!scheduleChartEl) return;
    const chart = echarts.init(scheduleChartEl);
    const gridTop = 12;
    const scheduleColors = { normal: '#1f5a49', selected: '#d99a1c' };
    const renderer = chart.getZr();
    const shadow = new echarts.graphic.Rect({ silent: true, invisible: true, style: { fill: 'rgba(24, 44, 37, 0.13)' } });
    renderer.add(shadow);
    let hoveredIndex: number | undefined;
    const clearShadow = () => {
      if (hoveredIndex === undefined) return;
      hoveredIndex = undefined;
      shadow.attr('invisible', true);
      chart.dispatchAction({ type: 'hideTip' });
    };
    const observer = new ResizeObserver(() => { clearShadow(); chart.resize(); });
    observer.observe(scheduleChartEl);

    $effect(() => {
      const bars = scheduleBars;
      const selected = selectedScheduleDate;
      clearShadow();
      chart.setOption({
        animation: false,
        tooltip: { trigger: 'item', triggerOn: 'none', confine: true, renderMode: 'richText', backgroundColor: '#0c241f', borderColor: '#0c241f', textStyle: { color: '#fff', fontSize: 12 } },
        grid: { left: '2%', right: '2%', bottom: '2%', top: gridTop, containLabel: true },
        xAxis: { type: 'category', data: bars.map(bar => scheduleDateFormat.format(new Date(`${bar.date}T00:00:00Z`))), axisLabel: { color: '#51665c', fontSize: 11, rotate: bars.length > 10 ? 30 : 0 }, axisLine: { lineStyle: { color: '#e0dac6' } }, axisTick: { show: false } },
        yAxis: { type: 'value', minInterval: 1, axisLabel: { color: '#51665c', fontSize: 11 }, splitLine: { lineStyle: { color: '#e0dac6', type: 'dashed' } } },
        series: [{
          name: 'Kode pelatihan unik', type: 'bar', barMaxWidth: 48,
          emphasis: { disabled: true },
          data: bars.map(bar => ({ value: bar.trainings.length, itemStyle: { color: bar.date === selected ? scheduleColors.selected : scheduleColors.normal, borderRadius: [2, 2, 0, 0] } })),
        }],
      });
    });
    renderer.on('globalout', clearShadow);
    renderer.on('mousemove', ({ offsetX, offsetY }) => {
      if (offsetY < gridTop) return clearShadow();
      for (const item of renderer.storage.getDisplayList()) {
        if (item.type !== 'rect' || !('fill' in item.style) || (item.style.fill !== scheduleColors.normal && item.style.fill !== scheduleColors.selected)) continue;
        const { x, y, width, height } = item.getBoundingRect();
        const baseline = y + height;
        if (height <= 0 || offsetX < x || offsetX > x + width || offsetY > baseline) continue;
        const dataIndex = chart.convertFromPixel({ xAxisIndex: 0 }, x + width / 2);
        if (typeof dataIndex !== 'number' || !scheduleBars[dataIndex]) continue;
        if (hoveredIndex !== dataIndex) {
          hoveredIndex = dataIndex;
          shadow.setShape({ x, y: gridTop, width, height: baseline - gridTop });
          shadow.attr('invisible', false);
        }
        chart.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex, position: [offsetX + 12, offsetY + 12] });
        return;
      }
      clearShadow();
    });
    chart.on('click', 'series', ({ dataIndex }) => {
      const bar = scheduleBars[dataIndex];
      if (!bar) return;
      const { date } = bar;
      selectedScheduleDate = selectedScheduleDate === date ? '' : date;
      if (selectedScheduleDate) void scrollToDetails();
    });
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  });
  let runningLoading = $state(false);
  let runningError = $state('');
  let statusSelection = $state.raw<{ period: string; column: string; status: 'Belum' | 'Terisi'; state: DashboardUrlState }>();
  let statusRows = $state<Record<string, unknown>[]>([]);
  let statusLoading = $state(false);
  let statusError = $state('');
  const activeStatusSelection = $derived(statusSelection?.state === statusChartState && statusSelection.status === diagnosisView ? statusSelection : undefined);

  function selectStatusBar(period: string, column: string) {
    if (diagnosisView === 'running') return;
    statusSelection = activeStatusSelection?.period === period && activeStatusSelection.column === column
      ? undefined : { period, column, status: diagnosisView, state: statusChartState };
  }

  let detailPanel: HTMLElement | undefined;
  async function scrollToDetails(signal?: AbortSignal) {
    await tick();
    if (!signal?.aborted) detailPanel?.scrollIntoView({ block: 'start' });
  }

  let diagnosisPanel: HTMLElement | undefined;
  async function closeDetails() {
    statusSelection = undefined;
    selectedScheduleDate = '';
    await tick();
    diagnosisPanel?.scrollIntoView({ block: 'start' });
    diagnosisPanel?.querySelector<HTMLButtonElement>('.grain-btn[aria-pressed="true"]')?.focus({ preventScroll: true });
  }

  $effect(() => {
    const selection = activeStatusSelection;
    if (!selection) return;
    if (!availableDimensions.includes(trainingCode)) {
      statusRows = [];
      statusLoading = false;
      statusError = '';
      void scrollToDetails();
      return;
    }
    const { period, column, status, state } = selection;
    const month = period.slice(0, 7);
    const [year, monthNumber] = month.split('-').map(Number);
    const day = period.slice(0, 10);
    const start = state.grain === 'month' ? `${month}-01` : day;
    const end = state.grain === 'month' ? `${month}-${new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()}` : day;
    const controller = new AbortController();
    statusLoading = true;
    statusError = '';
    statusRows = [];
    const spec = buildQuerySpec(dataset.id, {
      ...state, from: start < state.from ? state.from : start, to: end > state.to ? state.to : end,
      grain: 'day',
      groupBy: [trainingCode, programColumn, classkeeperColumn].filter(name => availableDimensions.includes(name)),
      measures: [{ fn: 'count', as: 'rows' }],
      filters: [...state.filters, { col: column, op: 'eq', value: status }],
    });
    apiFetch<Record<string, unknown>[]>(`/api/datasets/${dataset.id}/query`, {
      method: 'POST', body: { ...spec, limit: 5000 }, signal: controller.signal,
    }).then(rows => {
      if (controller.signal.aborted) return;
      statusRows = rows.filter(row => String(row[trainingCode] ?? '').trim())
        .sort((a, b) => String(b.period).localeCompare(String(a.period)));
    }).catch(err => {
      if (!controller.signal.aborted) statusError = fmtError(err);
    }).finally(() => {
      if (controller.signal.aborted) return;
      statusLoading = false;
      void scrollToDetails(controller.signal);
    });
    return () => controller.abort();
  });

  $effect(() => {
    if (diagnosisView !== 'running' || metricConfigLoading || !dataset.dateColumn || !availableDimensions.includes(trainingCode)) {
      scheduleBars = [];
      selectedScheduleDate = '';
      runningError = '';
      runningLoading = false;
      return;
    }
    const controller = new AbortController();
    runningLoading = true;
    runningError = '';
    scheduleBars = [];
    selectedScheduleDate = '';
    const spec = buildQuerySpec(dataset.id, {
      ...urlState, from: scheduleDay || scheduleRange.from, to: scheduleDay || scheduleRange.to,
      grain: 'day', groupBy: [trainingCode, programColumn, classkeeperColumn]
        .filter(column => availableDimensions.includes(column)),
      measures: [{ fn: 'count', as: 'rows' }],
    });
    apiFetch<Record<string, unknown>[]>(`/api/datasets/${dataset.id}/query`, {
      method: 'POST', body: { ...spec, limit: 5000 }, signal: controller.signal,
    }).then(rows => {
      if (controller.signal.aborted) return;
      const codesByDate = new Map<string, Map<string, TrainingDetails>>();
      for (const row of rows) {
        const code = String(row[trainingCode] ?? '').trim();
        if (!code || typeof row.period !== 'string') continue;
        const date = row.period.slice(0, 10);
        let dailyCodes = codesByDate.get(date);
        if (!dailyCodes) codesByDate.set(date, dailyCodes = new Map());
        let details = dailyCodes.get(code);
        if (!details) dailyCodes.set(code, details = { programs: new Set(), classkeepers: new Set() });
        const program = String(row[programColumn] ?? '').trim();
        const classkeeper = String(row[classkeeperColumn] ?? '').trim();
        if (program) details.programs.add(program);
        if (classkeeper) details.classkeepers.add(classkeeper);
      }
      scheduleBars = [...codesByDate].sort(([a], [b]) => a.localeCompare(b))
        .map(([date, dailyCodes]) => ({ date, trainings: [...dailyCodes].sort(([a], [b]) => a.localeCompare(b)) }));
    }).catch(err => {
      if (!controller.signal.aborted) runningError = fmtError(err);
    }).finally(() => {
      if (!controller.signal.aborted) runningLoading = false;
    });
    return () => controller.abort();
  });

  $effect(() => {
    const controller = new AbortController();
    metricConfigLoading = true;
    apiFetch<AnalysisMetricConfig>('/api/analysis-metrics', { signal: controller.signal })
      .then(config => {
        if (controller.signal.aborted) return;
        analysisMetrics = config.columns;
        availableDimensions = config.available;
      })
      .catch(err => {
        if (!controller.signal.aborted && !isAbort(err)) {
          analysisMetrics = [];
          availableDimensions = [];
        }
      })
      .finally(() => { if (!controller.signal.aborted) metricConfigLoading = false; });
    return () => controller.abort();
  });


  // UI view options for PowerBI dashboard
  let trendGrain = $state<'month' | 'day'>('month');
  let showImportModal = $state(false);
  let showHistoryModal = $state(false);
  let showDataPreview = $state(initialParams.get('table') === 'open');
  $effect(() => {
    const params = new URLSearchParams(location.search);
    if (!canEdit || params.get('import') !== 'open') return;
    showImportModal = true;
    params.delete('import');
    const query = params.toString();
    history.replaceState({}, '', `${location.pathname}${query ? `?${query}` : ''}`);
  });

  const metricNumber = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 });
  const drillActive = $derived(Boolean(activeStatusSelection || (diagnosisView === 'running' && selectedTraining)));
  const detailTitle = $derived(activeStatusSelection
    ? `${activeStatusSelection.column} · ${diagnosisView === 'Terisi' ? 'Sudah' : 'Belum'} · ${activeStatusSelection.period.slice(0, trendGrain === 'month' ? 7 : 10)}`
    : `Jadwal · ${selectedTraining?.date ?? ''}`);
  const detailRecords = $derived.by(() => {
    if (activeStatusSelection) return statusRows.map(row => ({
      code: String(row[trainingCode]), date: String(row.period).slice(0, 10),
      program: String(row[programColumn] ?? ''), keeper: String(row[classkeeperColumn] ?? ''),
    }));
    if (diagnosisView !== 'running' || !selectedTraining) return [];
    return selectedTraining.trainings.map(([code, details]) => ({
      code, date: selectedTraining.date, program: [...details.programs].join(', '), keeper: [...details.classkeepers].join(', '),
    }));
  });

  // ----- Export ---------------------------------------------------------------
  let exportLoading = $state(false);
  let exportError = $state('');
  let exportUrl = $state('');
  let exportController: AbortController | undefined;
  $effect(() => () => exportController?.abort());
  $effect(() => {
    if (!exportUrl) return;
    const timeout = setTimeout(() => { exportUrl = ''; }, 60_000);
    return () => clearTimeout(timeout);
  });

  async function handleExport() {
    if (exportLoading) return;
    const controller = new AbortController();
    exportController = controller;
    exportLoading = true;
    exportError = '';
    exportUrl = '';
    try {
      const spec = buildQuerySpec(dataset.id, { ...urlState, grain: trendGrain, measures: [], groupBy: [] });
      let job = await apiFetch<JobStatus>(`/api/datasets/${dataset.id}/exports`, {
        method: 'POST',
        signal: controller.signal,
        body: {
          format: 'csv',
          scope: 'filtered',
          query: spec,
          delimiter: ',',
          bom: true,
        },
      });
      while (!controller.signal.aborted && (job.status === 'queued' || job.status === 'running')) {
        await sleep(600);
        if (controller.signal.aborted) return;
        job = await apiFetch<JobStatus>(`/api/jobs/${encodeURIComponent(job.id)}`, { signal: controller.signal });
      }
      if (controller.signal.aborted) return;
      const exportId = job.result?.exportId;
      if (job.status !== 'completed' || typeof exportId !== 'string') {
        throw new Error(job.error ?? 'Ekspor CSV gagal diselesaikan.');
      }
      exportUrl = `/api/exports/${encodeURIComponent(exportId)}/download`;
    } catch (err) {
      if (!isAbort(err)) exportError = fmtError(err);
    } finally {
      exportController = undefined;
      exportLoading = false;
    }
  }
  let versions = $state<DatasetVersion[]>([]);
  let versionsLoading = $state(false);
  let versionsError = $state('');
  let targetRollback = $state<DatasetVersion | null>(null);
  let rollbackLoading = $state(false);
  let rollbackError = $state('');
  let targetDeletion = $state<DatasetVersion | null>(null);
  let versionDeleting = $state(false);
  let deletionError = $state('');

  async function deleteVersion() {
    if (!targetDeletion || versionDeleting) return;
    const versionId = targetDeletion.id;
    versionDeleting = true;
    deletionError = '';
    try {
      await apiFetch(`/api/datasets/${encodeURIComponent(dataset.id)}/versions/${encodeURIComponent(versionId)}`, { method: 'DELETE' });
      versions = versions.filter(version => version.id !== versionId);
      targetDeletion = null;
    } catch (err) {
      deletionError = fmtError(err);
    } finally {
      versionDeleting = false;
    }
  }

  async function loadVersions() {
    showHistoryModal = true;
    versionsLoading = true;
    versionsError = '';
    rollbackError = '';
    targetRollback = null;
    targetDeletion = null;
    deletionError = '';
    try {
      versions = await apiFetch<DatasetVersion[]>(`/api/datasets/${encodeURIComponent(dataset.id)}/versions`);
    } catch (err) {
      versionsError = fmtError(err);
    } finally {
      versionsLoading = false;
    }
  }

  async function rollbackVersion() {
    if (!targetRollback || !canEdit) return;
    rollbackLoading = true;
    rollbackError = '';
    try {
      await apiFetch(`/api/datasets/${encodeURIComponent(dataset.id)}/rollback`, {
        method: 'POST',
        body: { versionId: targetRollback.id },
      });
      window.location.reload();
    } catch (err) {
      rollbackError = fmtError(err);
    } finally {
      rollbackLoading = false;
    }
  }

  function formatVersionDate(value: string) {
    if (!value) return 'Versi saat ini';
    return new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
  }
  let dataMenu: HTMLDetailsElement;
  function closeMenu() {
    dataMenu.open = false;
    dataMenu.querySelector('summary')?.focus();
  }
  onMount(() => {
    const target = document.getElementById('dashboard-toolbar');
    if (!target) return;
    const toolbar = mount(DashboardToolbar, { target, props: { actions } });
    const events = new AbortController();
    document.addEventListener('click', event => {
      if (dataMenu.open && event.target instanceof Node && !dataMenu.contains(event.target)) dataMenu.open = false;
    }, { signal: events.signal });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && dataMenu.open) closeMenu();
    }, { signal: events.signal });
    return () => { events.abort(); void unmount(toolbar); };
  });
</script>

{#snippet closeIcon()}
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="m6 6 12 12M18 6 6 18" /></svg>
{/snippet}

{#snippet actions()}
    <div class="head-actions">
      {#if canEdit}
        <button type="button" class="nav-action desktop-import" onclick={() => (showImportModal = true)}>Impor data</button>
      {/if}
      <details class="data-menu" bind:this={dataMenu}>
        <summary class="nav-action">Data <span aria-hidden="true">▾</span></summary>
        <div class="data-options">
          {#if canEdit}
            <button class="mobile-import" onclick={() => { closeMenu(); showImportModal = true; }}>Impor data</button>
          {/if}
          <button onclick={() => { closeMenu(); showDataPreview = !showDataPreview; }}>Lihat tabel data</button>
          <button onclick={() => { closeMenu(); loadVersions(); }}>Riwayat data</button>
          <button disabled={exportLoading} aria-busy={exportLoading} onclick={() => { closeMenu(); handleExport(); }}>{exportLoading ? 'Menyiapkan CSV…' : 'Ekspor CSV'}</button>
        </div>
      </details>
    </div>
{/snippet}
<div class="dashboard-shell">
  <header class="page-head page-enter">
    <h1 class="page-title">{title}</h1>
  </header>

  {#if exportError}
    <p class="ui-notice error" role="alert">{exportError}</p>
  {/if}
  {#if exportUrl}
    <div class="ui-notice export-notice" role="status">
      <span>CSV siap diunduh.</span>
      <a href={exportUrl}>Unduh CSV</a>
    </div>
  {/if}

  {#if showDataPreview}
    <section class="surface table-preview-surface panel-enter" aria-labelledby="table-preview-title">
      <div class="table-preview-header">
        <h2 id="table-preview-title" class="panel-heading">Tabel data pelatihan</h2>
        <div class="table-preview-actions">
          {#if isAdmin}
            <button type="button" class="ui-button secondary" aria-haspopup="dialog" aria-controls="column-manager" onclick={() => columnManager.showModal()}>Kelola kolom tabel</button>
          {/if}
          <button type="button" class="ui-button secondary" onclick={() => (showDataPreview = false)}>Tutup</button>
        </div>
      </div>
      {#if isAdmin}
        <dialog id="column-manager" class="surface confirm-dialog column-manager" bind:this={columnManager} aria-labelledby="column-manager-title" oncancel={(event) => { if (columnBusy) event.preventDefault(); }}>
          <header class="modal-header">
            <h2 id="column-manager-title">Kelola kolom tabel</h2>
            <button type="button" class="ui-icon-button control-motion" aria-label="Tutup kelola kolom" disabled={columnBusy} onclick={() => columnManager.close()}>{@render closeIcon()}</button>
          </header>
          <form id="table-column-form" class="modal-body column-form" onsubmit={saveColumn}>
            <div class="column-actions" role="group" aria-label="Tindakan kolom">
              {#each columnActions as action (action.id)}
                <button type="button" class="ui-button secondary" aria-pressed={columnAction === action.id} disabled={columnBusy} onclick={() => {
                  if (columnAction === action.id) return;
                  columnAction = action.id;
                  columnName = '';
                  columnTarget = '';
                  columnError = '';
                }}>{action.label}</button>
              {/each}
            </div>
            {#if columnAction !== 'add'}
              <label class="ui-field">Kolom
                <select class="ui-input" bind:value={columnTarget} required disabled={columnBusy}>
                  <option value="">Pilih kolom</option>
                  {#each dataset.columns as column (column.name)}
                    <option value={column.name} disabled={columnAction === 'remove' && (column.name === dataset.dateColumn || dataset.columns.length === 1)}>{column.name}</option>
                  {/each}
                </select>
              </label>
            {/if}
            {#if columnAction !== 'remove'}
              <label class="ui-field">Nama kolom baru
                <input class="ui-input" bind:value={columnName} required maxlength="256" disabled={columnBusy} />
              </label>
            {/if}
            {#if columnError}<p class="ui-notice error" role="alert">{columnError}</p>{/if}
            <button class="ui-button" class:danger-btn={columnAction === 'remove'} type="submit" disabled={columnBusy || (columnAction !== 'add' && !columnTarget) || (columnAction !== 'remove' && !columnName.trim())}>{columnBusy ? 'Menyimpan…' : columnAction === 'remove' ? 'Hapus kolom' : columnAction === 'rename' ? 'Simpan nama' : 'Tambah kolom'}</button>
          </form>
        </dialog>
      {/if}
      {#if isAdmin}
        <dialog class="surface confirm-dialog column-dialog" bind:this={columnDialog} aria-labelledby="delete-column-title" aria-describedby="delete-column-description" oncancel={(event) => { if (columnBusy) event.preventDefault(); }}>
          <header class="modal-header">
            <h2 id="delete-column-title">Hapus kolom?</h2>
          </header>
          <form class="modal-body" onsubmit={(event) => saveColumn(event, true)}>
            <p id="delete-column-description" class="modal-description">Kolom <strong>{columnTarget}</strong> beserta isinya akan dihapus dari tabel aktif. Versi sebelumnya tersedia di Riwayat data.</p>
            {#if columnError}<p class="ui-notice error" role="alert">{columnError}</p>{/if}
            <div class="history-actions">
              <button type="button" class="ui-button secondary" disabled={columnBusy} onclick={() => { columnError = ''; columnDialog.close(); }}>Batal</button>
              <button type="submit" class="ui-button danger-btn" disabled={columnBusy}>{columnBusy ? 'Menghapus…' : 'Hapus kolom'}</button>
            </div>
          </form>
        </dialog>
      {/if}
      <DetailTable {dataset} {urlState} {canEdit} />
    </section>
  {/if}

  <section class="surface bi-card" aria-labelledby="visual-title" bind:this={diagnosisPanel}>
    <div class="card-header-bar"><h2 id="visual-title" class="panel-heading">Status dan Jadwal Pelatihan</h2></div>
    <div class="grain-toggle" role="group" aria-label="Tampilan grafik">
      {#each diagnosisViews as view (view.id)}
        <button type="button" class="grain-btn control-motion" aria-pressed={diagnosisView === view.id} onclick={() => {
          allowInitialStatusFallback = false;
          if (diagnosisView !== view.id) statusSelection = undefined;
          diagnosisView = view.id;
        }}>{view.label}</button>
      {/each}
    </div>
    {#if diagnosisView !== 'running'}
    {#if statusColumns.length && dataset.dateColumn}
      <div class="grain-toggle" role="group" aria-label="Pengelompokan tanggal">
        <button type="button" class="grain-btn control-motion" aria-pressed={trendGrain === 'month'} onclick={() => (trendGrain = 'month')}>Bulanan</button>
        <button type="button" class="grain-btn control-motion" aria-pressed={trendGrain === 'day'} onclick={() => (trendGrain = 'day')}>Harian</button>
      </div>
      <div class="chart-box">
        {#key `${diagnosisView}:${trendGrain}`}
          <ChartMonthly
            {dataset}
            {statusColumns}
            status={diagnosisView}
            urlState={statusChartState}
            onSelectBar={selectStatusBar}
            autoFallback={allowInitialStatusFallback}
            onStatusFallback={(nextStatus) => {
              if (!allowInitialStatusFallback) return;
              allowInitialStatusFallback = false;
              statusSelection = undefined;
              diagnosisView = nextStatus;
            }}
            onInitialProbeComplete={() => { allowInitialStatusFallback = false; }}
          />
        {/key}
      </div>
    {:else if metricConfigLoading}
      <p class="ui-notice" role="status">Memuat pengaturan grafik…</p>
    {:else}
      <p class="ui-notice">Grafik memerlukan kolom tanggal serta kolom Status Honor atau Status Uang Saku.</p>
    {/if}
    {:else if metricConfigLoading}
      <p class="ui-notice" role="status">Memuat pengaturan grafik…</p>
    {:else if dataset.dateColumn && availableDimensions.includes(trainingCode)}
      <div class="running-training">
        <p class="panel-intro">Klik batang untuk melihat jadwal pada tanggal tersebut (WIB).</p>
        <div class="schedule-filters">
          <label class="ui-field">Bulan
            <input class="ui-input" type="month" value={scheduleMonth} onchange={(event) => {
              const value = event.currentTarget.value;
              scheduleMonth = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value) ? value : today.slice(0, 7);
              event.currentTarget.value = scheduleMonth;
              scheduleWeek = '';
              scheduleDay = '';
            }} />
          </label>
          <label class="ui-field">Minggu
            <select class="ui-input" value={scheduleWeek} onchange={(event) => {
              scheduleWeek = event.currentTarget.value;
              scheduleDay = '';
            }}>
              <option value="">Semua minggu</option>
              {#each scheduleWeeks as week, index (week.from)}
                <option value={week.from}>Minggu {index + 1} ({Number(week.from.slice(-2))}–{Number(week.to.slice(-2))})</option>
              {/each}
            </select>
          </label>
          <label class="ui-field">Tanggal
            <select class="ui-input" bind:value={scheduleDay}>
              <option value="">Semua tanggal</option>
              {#each Array.from({ length: Number(scheduleRange.to.slice(-2)) - Number(scheduleRange.from.slice(-2)) + 1 }, (_, index) => `${scheduleMonth}-${String(Number(scheduleRange.from.slice(-2)) + index).padStart(2, '0')}`) as day (day)}
                <option value={day}>{scheduleDateFormat.format(new Date(`${day}T00:00:00Z`))}</option>
              {/each}
            </select>
          </label>
        </div>
        {#if runningLoading}
          <div class="schedule-loading" role="status">Memuat grafik jadwal…</div>
        {:else if runningError}
          <p class="ui-notice error" role="alert">{runningError}</p>
        {:else if scheduleBars.length}
          <div class="schedule-chart" role="img" aria-label="Grafik batang jumlah kode pelatihan unik per tanggal" bind:this={scheduleChartEl}></div>
        {:else}
          <p>Tidak ada pelatihan terjadwal pada periode yang dipilih.</p>
        {/if}
      </div>
    {:else}
      <p class="ui-notice">Jadwal hanya tersedia jika data memiliki kolom tanggal dan Kode Pelatihan.</p>
    {/if}
  </section>

  {#if drillActive}
    <section class="surface bi-card panel-enter" aria-labelledby="training-detail-title" bind:this={detailPanel}>
      <div class="card-header-bar">
        <h2 id="training-detail-title" class="panel-heading">{detailTitle}</h2>
        <button type="button" class="ui-button secondary" onclick={closeDetails}>Tutup rincian</button>
      </div>
      {#if activeStatusSelection && statusLoading}
        <p role="status">Memuat rincian…</p>
      {:else if activeStatusSelection && statusError}
        <p class="ui-notice error" role="alert">{statusError}</p>
    {:else if detailRecords.length}
      <div class="ui-scroll training-summary-table" role="region" aria-label="Rincian pelatihan" tabindex="0">
        <table class="ui-table">
          <thead><tr><th scope="col">Tanggal</th><th scope="col">Kode Pelatihan</th><th scope="col">Nama Program</th><th scope="col">Classkeeper</th></tr></thead>
          <tbody>
            {#each detailRecords as record}
              <tr>
                <td>{scheduleDateFormat.format(new Date(`${record.date}T00:00:00Z`))}</td>
                <th scope="row"><code>{record.code}</code></th>
                <td>{record.program || '—'}</td>
                <td>{record.keeper || '—'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <p class="ui-notice">Tidak ada data untuk pilihan ini.</p>
      {/if}
    </section>
  {/if}

  {#if canEdit && showImportModal}
    <div class="modal-overlay overlay-enter" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) showImportModal = false; }}>
      <section class="modal-card modal-wide panel-enter" role="dialog" aria-modal="true" aria-labelledby="import-modal-title">
        <header class="modal-header">
          <h2 id="import-modal-title">Impor data pelatihan</h2>
          <button type="button" class="ui-icon-button control-motion" aria-label="Tutup impor" onclick={() => (showImportModal = false)}>{@render closeIcon()}</button>
        </header>
        <div class="modal-body">
          <p class="modal-description">Versi sebelumnya tersedia di Riwayat data.</p>
          <UploadDropzone
            targetDatasetId={dataset.id}
            onImportComplete={() => window.location.reload()}
          />
        </div>
      </section>
    </div>
  {/if}

  {#if showHistoryModal}
    <div class="modal-overlay overlay-enter" role="presentation" onclick={(event) => { if (!versionDeleting && event.target === event.currentTarget) showHistoryModal = false; }}>
      <section class="modal-card panel-enter" role="dialog" aria-modal="true" aria-labelledby="history-modal-title">
        <header class="modal-header">
          <h2 id="history-modal-title">Riwayat data</h2>
          <button type="button" class="ui-icon-button control-motion" aria-label="Tutup riwayat" disabled={versionDeleting} onclick={() => (showHistoryModal = false)}>{@render closeIcon()}</button>
        </header>
        <div class="modal-body">
          {#if rollbackError}<p class="ui-notice error" role="alert">{rollbackError}</p>{/if}
          {#if versionsLoading}
            <p class="history-state" role="status">Memuat versi data…</p>
          {:else if versionsError}
            <p class="ui-notice error" role="alert">{versionsError}</p>
          {:else if targetDeletion}
            <div class="rollback-confirm">
              <h3>Hapus versi {targetDeletion.version}?</h3>
              <p>Salinan versi ini akan dihapus permanen dari riwayat. Data aktif tetap tersedia.</p>
              {#if deletionError}<p class="ui-notice error" role="alert">{deletionError}</p>{/if}
              <div class="history-actions">
                <button type="button" class="ui-button secondary" disabled={versionDeleting} onclick={() => (targetDeletion = null)}>Batal</button>
                <button type="button" class="ui-button danger-btn" disabled={versionDeleting} onclick={deleteVersion}>{versionDeleting ? 'Menghapus…' : 'Hapus versi'}</button>
              </div>
            </div>
          {:else if targetRollback}
            <div class="rollback-confirm">
              <h3>Pulihkan versi {targetRollback.version}?</h3>
              <p>Versi ini akan menggantikan data aktif. Data aktif saat ini disimpan di riwayat.</p>
              <div class="confirm-summary">
                <span>{targetRollback.description}</span>
                <span>{metricNumber.format(targetRollback.rowCount)} baris</span>
                <span>{formatVersionDate(targetRollback.createdAt)}</span>
              </div>
              <div class="history-actions">
                <button type="button" class="ui-button secondary" onclick={() => (targetRollback = null)} disabled={rollbackLoading}>Batal</button>
                <button type="button" class="ui-button danger-btn" onclick={rollbackVersion} disabled={rollbackLoading} aria-busy={rollbackLoading}>{rollbackLoading ? 'Memulihkan…' : 'Pulihkan versi'}</button>
              </div>
            </div>
          {:else if versions.length === 0}
            <p class="history-state">Belum ada riwayat versi.</p>
          {:else}
            <ol class="version-list">
              {#each versions as version (version.id || 'current')}
                <li class:current-version={version.isCurrent}>
                  <span class="version-number">V{version.version}</span>
                  <div class="version-detail">
                    <strong>{version.description || 'Pembaruan data'}</strong>
                    <span>{metricNumber.format(version.rowCount)} baris{version.createdAt ? ` · ${formatVersionDate(version.createdAt)}` : ''}{version.createdBy ? ` · ${version.createdBy}` : ''}</span>
                  </div>
                  {#if version.isCurrent}
                    <span class="version-current">Aktif</span>
                  {:else if canEdit && version.id}
                    <div class="version-actions">
                      <button type="button" class="ui-button secondary" onclick={() => (targetRollback = version)}>Pulihkan</button>
                      {#if isAdmin}
                        <button type="button" class="ui-button danger-btn" aria-label={`Hapus versi ${version.version}`} onclick={() => { deletionError = ''; targetDeletion = version; }}>Hapus</button>
                      {/if}
                    </div>
                  {/if}
                </li>
              {/each}
            </ol>
          {/if}
        </div>
      </section>
    </div>
  {/if}
</div>

<style>
  .dashboard-shell {
    display: grid;
    gap: 1.15rem;
    min-width: 0;
    font-variant-numeric: tabular-nums;
    --training-chart-height: clamp(19rem, 43dvh, 22.5rem);
  }

  .head-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .data-menu { position: relative; }
  .data-menu summary { gap: .4rem; list-style: none; }
  .data-menu summary::-webkit-details-marker { display: none; }
  .data-options { position: absolute; z-index: 20; inset-inline-end: 0; top: 100%; min-width: 10rem; padding: .25rem; background: var(--bg-surface); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); box-shadow: 0 6px 18px #0c241f20; }
  .data-options button { display: block; width: 100%; min-height: 44px; padding-inline: .75rem; text-align: start; color: var(--text-main); background: transparent; border: 0; cursor: pointer; }
  .data-options button:is(:hover, :focus-visible) { background: var(--bg-hover); outline-offset: -2px; }
  .data-options .mobile-import { display: none; }
  @media (max-width: 700px) {
    .desktop-import { display: none; }
    .data-options .mobile-import { display: block; }
  }


  .training-summary-table { max-height: 22rem; border: 1px solid var(--border); border-radius: var(--radius-sm); }
  .training-summary-table table { min-width: 26rem; }
  .training-summary-table thead { position: sticky; top: 0; }
  .training-summary-table :is(th, td) { padding-block: 0.35rem; }
  .training-summary-table code { white-space: nowrap; }

  .bi-card {
    padding: var(--panel-space);
    border-radius: var(--radius-md);
  }

  .schedule-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: 0.75rem; margin-block: 1rem; }
  .schedule-chart { width: 100%; height: var(--training-chart-height); }
  .schedule-loading { display: grid; place-content: center; min-height: var(--training-chart-height); padding: 1rem; background: var(--bg-subtle); border-radius: var(--radius-sm); color: var(--text-secondary); text-align: center; }

  .card-header-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    margin-bottom: 0.85rem;
  }


  .grain-toggle {
    display: flex;
    flex-wrap: wrap;
    max-width: 100%;
    gap: 2px;
    padding: 2px;
    width: fit-content;
    margin-bottom: 0.65rem;
    background: var(--bg-subtle);
    border-radius: var(--radius-sm);
  }

  .grain-btn {
    min-height: 36px;
    padding: 0.15rem 0.6rem;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary);
    font-size: 0.775rem;
    cursor: pointer;
  }

  .grain-btn[aria-pressed='true'] {
    background: var(--primary);
    color: #ffffff;
    font-weight: 600;
  }

  .chart-box {
    min-height: 310px;
  }

  /* Integrated Table Preview */
  .table-preview-surface {
    padding: var(--panel-space);
    border-radius: var(--radius-md);
  }

  .table-preview-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    margin-bottom: 0.85rem;
    padding-bottom: 0.75rem;
    border-bottom: 1px solid var(--border);
  }
  .table-preview-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .column-manager { width: min(calc(100% - 2rem), 36rem); max-height: calc(100dvh - 2rem); }
  .column-form { display: grid; gap: 0.85rem; }
  .column-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .column-actions [aria-pressed='true'] { background: var(--primary-subtle); border-color: var(--primary); color: var(--primary-hover); }
  .column-form button { justify-self: start; }


  .export-notice { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.5rem 1rem; }
  .export-notice a { font-weight: 700; }



  @media (max-width: 560px) {
    .grain-btn { min-height: 44px; }
    .card-header-bar { align-items: start; flex-direction: column; gap: 0.55rem; }
  }
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: grid;
  place-items: center;
  padding: 1.25rem;
  background: rgb(18 53 46 / 50%);
}
.modal-card {
  display: flex;
  flex-direction: column;
  width: min(100%, 46rem);
  max-height: min(90dvh, 58rem);
  overflow: hidden;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
}
.modal-card.modal-wide { width: min(100%, 64rem); }
.modal-header, .modal-body { padding: var(--panel-space); }
.modal-header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; border-bottom: 1px solid var(--border); }
.modal-header h2 { min-width: 0; margin: 0; font-size: 1.15rem; line-height: 1.3; overflow-wrap: anywhere; }
.modal-body { min-width: 0; overflow: auto; }
.modal-description { margin: 0 0 1rem; color: var(--text-secondary); }
.version-list { display: grid; gap: 0.6rem; list-style: none; margin: 0; padding: 0; }
.version-list li { display: grid; grid-template-columns: 4.4rem minmax(0,1fr) auto; align-items: center; gap: 0.85rem; padding: 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-sm); }
.version-list li.current-version { border-color: var(--primary); background: var(--primary-subtle); }
.version-number { font-family: var(--font-mono); color: var(--primary); font-weight: 750; }
.version-detail { display: grid; min-width: 0; gap: 0.15rem; }
.version-detail strong { overflow-wrap: anywhere; font-size: 0.9rem; }
.version-detail span { color: var(--text-muted); font-size: 0.8125rem; overflow-wrap: anywhere; }
.version-current { color: var(--success); font-size: 0.8rem; font-weight: 700; }
.version-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.rollback-confirm { display: grid; gap: 0.75rem; padding: 1rem; border: 1px solid var(--error-border); border-radius: var(--radius-sm); background: var(--error-subtle); }
.rollback-confirm h3, .rollback-confirm p { margin: 0; }
.rollback-confirm h3 { color: var(--error); }
.confirm-summary { display: grid; gap: 0.35rem; padding: 0.75rem; border-radius: var(--radius-sm); background: var(--bg-surface); font-size: 0.85rem; }
.history-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 0.5rem; }
.column-dialog .history-actions { margin-top: 1rem; }
.column-dialog strong { overflow-wrap: anywhere; }
.history-state { padding: 1rem; color: var(--text-muted); }
@media (max-width: 560px) {
  .modal-overlay { padding: 0; align-items: end; }
  .modal-card, .modal-card.modal-wide { width: 100%; max-height: 92dvh; border-radius: var(--radius-md) var(--radius-md) 0 0; }
  .version-list li { grid-template-columns: 3.5rem minmax(0,1fr); }
  .version-list li > :last-child { grid-column: 2; justify-self: start; }
}
/* tema-kartu */
.bi-card, .table-preview-surface { box-shadow: 0 12px 30px -18px #0c241f55; }
.bi-card { border-top: 4px solid var(--brand-light); }
/* tema-lega */
.dashboard-shell { gap: 2rem; }
.bi-card, .table-preview-surface { padding: clamp(1.25rem, 3vw, 2rem); }
.table-preview-header, .card-header-bar { margin-bottom: 1.25rem; padding-bottom: 1rem; border-bottom: 1px solid var(--border); }
.grain-toggle { gap: 4px; padding: 4px; margin-bottom: 1rem; border-radius: 999px; }
.grain-btn { padding-inline: 1rem; border-radius: 999px; font-size: 0.85rem; }
.schedule-filters { gap: 1.25rem; margin-block: 1.25rem; }
.chart-box { margin-top: 0.5rem; }
</style>
