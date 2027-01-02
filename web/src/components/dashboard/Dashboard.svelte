<script lang="ts">
  import * as echarts from '../../lib/dashboardCharts';
  import { onMount, tick, untrack } from 'svelte';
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
  import ImportReceipt from '../../lib/imports/ImportReceipt.svelte';

  interface DatasetOverview {
    rowCount: number;
    undatedCount: number;
    updatedAt: string | null;
    statuses: Array<{ column: string; belum: number; terisi: number }>;
    minDate?: string | null;
    maxDate?: string | null;
  }

  // ----- Props ----------------------------------------------------------------
  let { dataset, title, canEdit, isAdmin, initialSearch }: { dataset: DatasetSummary; title: string; canEdit: boolean; isAdmin: boolean; initialSearch: string } = $props();

  let columnManager = $state<HTMLDialogElement>();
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
  let columnDialog = $state<HTMLDialogElement>();

  async function saveColumn(event: SubmitEvent, confirmed = false) {
    event.preventDefault();
    if (columnBusy) return;
    if (columnAction === 'remove' && !confirmed) {
      if (!columnTarget) return;
      columnError = '';
      columnDialog?.showModal();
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
  const initialParams = new URLSearchParams(untrack(() => initialSearch));
  let urlState = $state<DashboardUrlState>({ ...readDashboardUrl(initialParams), measures: [] });
  let allowInitialStatusFallback = $state(true);

  $effect(() => {
    return onUrlPop((params) => {
      urlState = { ...readDashboardUrl(params), measures: [] };
      useDateRange = params.get('dateFilter') === '1';
    });
  });
  let analysisMetrics = $state<string[]>([]);
  let availableDimensions = $state<string[]>([]);
  let metricConfigLoading = $state(true);
  const paymentStates = [
    { id: 'Belum', label: 'Belum terisi' },
    { id: 'Terisi', label: 'Sudah terisi' },
  ] as const;
  const diagnosisViews = [...paymentStates, { id: 'running', label: 'Jadwal pelatihan' }] as const;
  let diagnosisView = $state<(typeof diagnosisViews)[number]['id']>('Belum');
  const statusColumns = $derived(analysisMetrics.filter(name =>
    (name === 'Status Honor' || name === 'Status Uang Saku') && availableDimensions.includes(name)));
  let trendGrain = $state<'month' | 'day'>(initialParams.get('grain') === 'day' ? 'day' : 'month');
  let overview = $state<DatasetOverview | null>(null);
  const statusChartState = $derived({ ...urlState, grain: trendGrain, from: overview?.minDate ?? '1900-01-01', to: overview?.maxDate ?? new Date().toISOString().slice(0, 10), filters: [], measures: [], groupBy: [] });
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
    const scheduleColors = { normal: '#138ed6', selected: '#082f56' };
    const renderer = chart.getZr();
    const shadow = new echarts.graphic.Rect({ silent: true, invisible: true, style: { fill: 'rgba(0, 108, 184, 0.1)' } });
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
        tooltip: { trigger: 'item', triggerOn: 'none', confine: true, renderMode: 'richText', backgroundColor: '#082f56', borderColor: '#082f56', textStyle: { color: '#fff', fontSize: 12 } },
        grid: { left: '2%', right: '2%', bottom: '2%', top: gridTop, containLabel: true },
        xAxis: { type: 'category', data: bars.map(bar => scheduleDateFormat.format(new Date(`${bar.date}T00:00:00Z`))), axisLabel: { color: '#47667f', fontSize: 12, rotate: bars.length > 10 ? 30 : 0 }, axisLine: { lineStyle: { color: '#d3e6f5' } }, axisTick: { show: false } },
        yAxis: { type: 'value', minInterval: 1, axisLabel: { color: '#47667f', fontSize: 12 }, splitLine: { lineStyle: { color: '#d3e6f5', type: 'dashed' } } },
        series: [{
          name: 'Kode pelatihan unik', type: 'bar', barMaxWidth: 48,
          emphasis: { disabled: true },
          data: bars.map(bar => ({ value: bar.trainings.length, itemStyle: { color: bar.date === selected ? scheduleColors.selected : scheduleColors.normal, borderRadius: [5, 5, 0, 0] } })),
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
      if (bar) selectScheduleDate(selectedScheduleDate === bar.date ? '' : bar.date);
    });
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  });

  function selectScheduleDate(date: string) {
    selectedScheduleDate = date;
    if (date) void scrollToDetails();
  }

  function changeGrain(grain: 'month' | 'day') {
    if (grain === trendGrain) return;
    statusSelection = undefined;
    trendGrain = grain;
    urlState = { ...urlState, grain };
    const url = new URL(location.href);
    url.searchParams.set('grain', grain);
    history.replaceState(history.state, '', url);
  }

  let runningLoading = $state(false);
  let runningError = $state('');
  let statusSelection = $state.raw<{ period: string; column: string; status: 'Belum' | 'Terisi'; state: DashboardUrlState }>();
  let statusRows = $state<Record<string, unknown>[]>([]);
  let statusLoading = $state(false);
  let statusError = $state('');
  const activeStatusSelection = $derived(statusSelection && statusSelection.status === diagnosisView ? statusSelection : undefined);

  function selectStatusBar(period: string, column: string) {
    if (diagnosisView === 'running') return;
    statusSelection = activeStatusSelection?.period === period && activeStatusSelection.column === column
      ? undefined : { period, column, status: diagnosisView, state: { ...statusChartState } };
  }

  let detailPanel = $state<HTMLElement>();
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


  let showImportModal = $state(false);
  let importDialog = $state<HTMLDialogElement>();
  let historyDialog: HTMLDialogElement;
  let tableTitle = $state<HTMLHeadingElement>();
  let showDataPreview = $state(initialParams.get('table') === 'open');
  $effect(() => {
    const params = new URLSearchParams(location.search);
    if (!canEdit || params.get('import') !== 'open') return;
    showImportModal = true;
    params.delete('import');
    const query = params.toString();
    history.replaceState({}, '', `${location.pathname}${query ? `?${query}` : ''}`);
  });

  let overviewLoading = $state(true);
  let overviewError = $state('');
  let importConfirming = $state(false);
  let tableSearchColumn = $state('');
  let tableSearchValue = $state('');
  let globalStatus = $state<'Belum' | 'Terisi' | ''>('');
  let useDateRange = $state(initialParams.get('dateFilter') === '1');
  let globalStatusColumn = $state('');
  const summaryStatusColumns = $derived(overview?.statuses.map(status => status.column) ?? statusColumns);
  let rangeStart = $derived(useDateRange ? urlState.from : overview?.minDate ?? urlState.from);
  let rangeEnd = $derived(useDateRange ? urlState.to : overview?.maxDate ?? urlState.to);
  const statusOptions = $derived(summaryStatusColumns.flatMap(column =>
    (['Belum', 'Terisi'] as const).map(value => ({ column, value }))));
  const tableFilters = $derived.by(() => {
    const filters = [...urlState.filters];
    if (dataset.dateColumn && useDateRange) {
      filters.push({ col: dataset.dateColumn, op: 'gte', value: urlState.from }, { col: dataset.dateColumn, op: 'lte', value: urlState.to });
    }
    if (globalStatus && summaryStatusColumns.includes(globalStatusColumn)) {
      if (dataset.dateColumn && !useDateRange) filters.push({ col: dataset.dateColumn, op: 'isNotNull' });
      filters.push({ col: globalStatusColumn, op: 'eq', value: globalStatus });
    }
    if (tableSearchColumn && tableSearchValue.trim()) filters.push({ col: tableSearchColumn, op: 'contains', value: tableSearchValue.trim() });
    return filters;
  });
  const activeFilterLabels = $derived([
    ...(dataset.dateColumn && useDateRange ? [{ key: 'date-range', label: `Tanggal: ${urlState.from} – ${urlState.to}`, filter: undefined }] : []),
    ...urlState.filters.map(filter => ({ key: JSON.stringify(filter), label: `${filter.col}: ${String('value' in filter ? filter.value : 'vals' in filter ? filter.vals.join(', ') : 'values' in filter ? filter.values.join(' – ') : filter.op)}`, filter })),
    ...(globalStatus ? [{ key: `status:${globalStatusColumn}`, label: `${globalStatusColumn}: ${globalStatus}`, filter: undefined }] : []),
    ...(tableSearchColumn && tableSearchValue.trim() ? [{ key: 'search', label: `${tableSearchColumn}: “${tableSearchValue.trim()}”`, filter: undefined }] : []),
  ]);
  const lastUpdatedLabel = $derived(overview?.updatedAt
    ? new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(overview.updatedAt))
    : 'Belum tersedia');

  async function loadOverview() {
    overviewLoading = true;
    overviewError = '';
    try {
      overview = await apiFetch<DatasetOverview>(`/api/datasets/${encodeURIComponent(dataset.id)}/overview`);
    } catch (error) {
      overviewError = fmtError(error);
    } finally {
      overviewLoading = false;
    }
  }

  function saveRange(event: SubmitEvent) {
    event.preventDefault();
    const url = new URL(location.href);
    url.searchParams.set('from', rangeStart);
    url.searchParams.set('to', rangeEnd);
    url.searchParams.set('dateFilter', '1');
    history.replaceState(history.state, '', url);
    urlState = { ...urlState, from: rangeStart, to: rangeEnd };
    useDateRange = true;
  }

  function clearRange(url: URL) {
    for (const key of ['dateFilter', 'from', 'to']) url.searchParams.delete(key);
    useDateRange = false;
    rangeStart = overview?.minDate ?? urlState.from;
    rangeEnd = overview?.maxDate ?? urlState.to;
  }

  function clearTableFilters() {
    const url = new URL(location.href);
    clearRange(url);
    url.searchParams.delete('filters');
    history.replaceState(history.state, '', url);
    urlState = { ...urlState, filters: [] };
    globalStatus = '';
    tableSearchColumn = '';
    tableSearchValue = '';
  }

  function removeFilter(key: string) {
    if (key === 'search') { tableSearchValue = ''; return; }
    if (key.startsWith('status:')) { globalStatus = ''; return; }
    const url = new URL(location.href);
    if (key === 'date-range') clearRange(url);
    else {
      const filters = urlState.filters.filter(item => JSON.stringify(item) !== key);
      urlState = { ...urlState, filters };
      if (filters.length) url.searchParams.set('filters', JSON.stringify(filters));
      else url.searchParams.delete('filters');
    }
    history.replaceState(history.state, '', url);
  }
  const metricNumber = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 });
  $effect(() => { void dataset.id; void loadOverview(); });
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
      query: { ...spec, range: useDateRange ? spec.range : undefined, filters: tableFilters },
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
    historyDialog.showModal();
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
  async function setTableOpen(open: boolean) {
    showDataPreview = open;
    const url = new URL(location.href);
    if (open) url.searchParams.set('table', 'open');
    else url.searchParams.delete('table');
    history.replaceState(history.state, '', url);
    await tick();
    if (open) {
      tableTitle?.focus({ preventScroll: true });
      tableTitle?.scrollIntoView({ block: 'start' });
    } else dataMenu.querySelector('summary')?.focus();
  }
  function inspectStatus(column: string, value: 'Belum' | 'Terisi') {
    globalStatus = globalStatus === value && globalStatusColumn === column ? '' : value;
    globalStatusColumn = column;
    void setTableOpen(true);
  }
  function openImport() {
    showImportModal = true;
  }
  function closeImport() {
    if (!importDialog?.open || importConfirming) return;
    importDialog.close();
  }
  $effect(() => {
    if (!showImportModal || !importDialog || importDialog.open) return;
    importDialog.showModal();
    importDialog.querySelector<HTMLElement>('.dropzone button, .dropzone input, button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])')?.focus();
  });
  onMount(() => {
    const events = new AbortController();
    document.addEventListener('click', event => {
      if (dataMenu.open && event.target instanceof Node && !dataMenu.contains(event.target)) dataMenu.open = false;
    }, { signal: events.signal });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && dataMenu.open) closeMenu();
    }, { signal: events.signal });
    return () => events.abort();
  });
</script>

{#snippet icon(name: 'upload' | 'download' | 'table' | 'columns' | 'clock' | 'history' | 'arrow' | 'close' | 'chevron' | 'calendar' | 'reset')}
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    {#if name === 'upload' || name === 'download'}
      <path d="M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4" />
      <path d={name === 'upload' ? 'M12 16V3m-5 5 5-5 5 5' : 'M12 3v13m-5-5 5 5 5-5'} />
    {:else if name === 'table' || name === 'columns'}
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d={name === 'table' ? 'M3 9h18M3 14h18M9 9v11' : 'M9 4v16m6-16v16'} />
    {:else if name === 'calendar'}
      <rect x="3" y="5" width="18" height="16" rx="2" /><path d="M7 3v4m10-4v4M3 10h18m-12 6h6" />
    {:else if name === 'history' || name === 'clock'}
      {#if name === 'history'}<path d="M3 4v5h5M3 9a9 9 0 1 1 .5 7" />{:else}<circle cx="12" cy="12" r="9" />{/if}
      <path d="M12 7v5l3 2" />
    {:else if name === 'reset'}
      <path d="M3 4v5h5M3 9a9 9 0 1 1 .5 7" />
    {:else if name === 'arrow'}
      <path d="M5 12h14m-6-6 6 6-6 6" />
    {:else if name === 'chevron'}
      <path d="m6 9 6 6 6-6" />
    {:else}
      <path d="m6 6 12 12M18 6 6 18" />
    {/if}
  </svg>
{/snippet}

<div class="dashboard-shell">
  <ImportReceipt targetDatasetId={dataset.id} targetDatasetName={dataset.name} bind:confirming={importConfirming} />
  <header class="page-head page-enter">
    <div class="head-brand">
      <h1 class="page-title">{title}</h1>
      <div class="dataset-meta">
        <span>{@render icon('table')}{dataset.name}</span>
        {#if overview?.updatedAt}
          <span>{@render icon('clock')}Diperbarui {lastUpdatedLabel}</span>
        {/if}
      </div>
    </div>
    <div class="dash-toolbar">
      {#if canEdit}
        <button type="button" class="ui-button" aria-haspopup="dialog" onclick={openImport}>{@render icon('upload')}Impor data</button>
      {/if}
      <details class="data-menu" bind:this={dataMenu}>
        <summary class="ui-button secondary">Data {@render icon('chevron')}</summary>
        <div class="data-options">
          <button type="button" onclick={() => { closeMenu(); setTableOpen(!showDataPreview); }}>
            {@render icon('table')}{showDataPreview ? 'Tutup tabel data' : 'Lihat tabel data'}
          </button>
          <button type="button" aria-haspopup="dialog" onclick={() => { closeMenu(); loadVersions(); }}>{@render icon('history')}Riwayat data</button>
          <button type="button" disabled={exportLoading} aria-busy={exportLoading} onclick={() => { closeMenu(); handleExport(); }}>
            {@render icon('download')}{exportLoading ? 'Menyiapkan CSV…' : 'Ekspor CSV'}
          </button>
        </div>
      </details>
    </div>
  </header>

  <section class="surface dashboard-overview panel-enter" aria-label="Ringkasan data dan status pembayaran" aria-busy={overviewLoading}>
    {#if overviewError}
      <p class="ui-notice error overview-error" role="alert">Ringkasan gagal dimuat. <button class="ui-button secondary" type="button" onclick={loadOverview}>Coba lagi</button></p>
    {:else}
      <div class="row-summary">
        <h2>Total baris</h2>
        <strong class="total-count">{overviewLoading ? '…' : metricNumber.format(overview?.rowCount ?? 0)}</strong>
        <p class:undated={Boolean(overview?.undatedCount)}>
          {@render icon('calendar')}{overviewLoading ? '…' : metricNumber.format(overview?.undatedCount ?? 0)} tanpa tanggal
        </p>
      </div>
      {#each overview?.statuses ?? [] as status (status.column)}
        {@const total = status.belum + status.terisi}
        <div class="metric-pair" role="group" aria-label={status.column}>
          <div class="pair-head">
            <h2>{status.column}</h2>
            <span>{metricNumber.format(total)} baris</span>
          </div>
          <div class="pair-bar" class:empty={!total} aria-hidden="true">
            <span style:width={`${total ? status.belum / total * 100 : 0}%`}></span>
          </div>
          <div class="pair-actions">
            {#each paymentStates as { id: value, label } (value)}
              {@const missing = value === 'Belum'}
              {@const count = metricNumber.format(missing ? status.belum : status.terisi)}
              <button type="button" class="pair-btn" class:missing aria-label={`${status.column}, ${label}, ${count} baris`}
                aria-pressed={globalStatus === value && globalStatusColumn === status.column}
                onclick={() => inspectStatus(status.column, value)}>
                <span>{label}</span><strong>{count}</strong>{@render icon('arrow')}
              </button>
            {/each}
          </div>
        </div>
      {:else}
        <p class="status-empty" role="status">{overviewLoading ? 'Memuat ringkasan…' : 'Status pembayaran belum tersedia.'}</p>
      {/each}
    {/if}
  </section>

  {#if exportError}
    <p class="ui-notice error" role="alert">{exportError}</p>
  {/if}
  {#if exportLoading}
    <p class="ui-notice" role="status">Menyiapkan CSV…</p>
  {:else if exportUrl}
    <div class="ui-notice export-notice" role="status">
      <a href={exportUrl}>{@render icon('download')}Unduh CSV</a>
    </div>
  {/if}

  {#if showDataPreview}
    <section class="surface table-preview-surface panel-enter" aria-labelledby="table-preview-title">
      <div class="table-preview-header">
        <h2 id="table-preview-title" tabindex="-1" bind:this={tableTitle} class="panel-heading">Tabel data pelatihan</h2>
        <div class="table-preview-actions">
          {#if isAdmin}
            <button type="button" class="ui-button secondary" aria-haspopup="dialog" aria-controls="column-manager" onclick={() => columnManager?.showModal()}>{@render icon('columns')}Kelola kolom</button>
          {/if}
          <button type="button" class="ui-icon-button" aria-label="Tutup tabel data" onclick={() => setTableOpen(false)}>{@render icon('close')}</button>
        </div>
      </div>
      {#if isAdmin}
        <dialog id="column-manager" class="surface confirm-dialog column-manager" bind:this={columnManager} aria-labelledby="column-manager-title" oncancel={(event) => { if (columnBusy) event.preventDefault(); }}>
          <header class="modal-header">
            <h2 id="column-manager-title">Kelola kolom</h2>
            <button type="button" class="ui-icon-button control-motion" aria-label="Tutup kelola kolom" disabled={columnBusy} onclick={() => columnManager?.close()}>{@render icon('close')}</button>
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
            <p id="delete-column-description" class="modal-description"><strong>{columnTarget}</strong> dan isinya akan dihapus dari tabel aktif. Versi sebelumnya tersimpan di Riwayat data.</p>
            {#if columnError}<p class="ui-notice error" role="alert">{columnError}</p>{/if}
            <div class="history-actions">
              <button type="button" class="ui-button secondary" disabled={columnBusy} onclick={() => { columnError = ''; columnDialog?.close(); }}>Batal</button>
              <button type="submit" class="ui-button danger-btn" disabled={columnBusy}>{columnBusy ? 'Menghapus…' : 'Hapus kolom'}</button>
            </div>
          </form>
        </dialog>
      {/if}
      <form class="table-controls" aria-label="Filter tabel" onsubmit={saveRange}>
        <div class="search-controls">
          <label class="ui-field">Kolom pencarian
            <select class="ui-input" bind:value={tableSearchColumn}>
              <option value="">Pilih kolom</option>
              {#each dataset.columns.filter(column => column.role !== 'ignore') as column (column.name)}<option value={column.name}>{column.name}</option>{/each}
            </select>
          </label>
          <label class="ui-field">Cari nilai
            <input class="ui-input" bind:value={tableSearchValue} disabled={!tableSearchColumn} type="search" placeholder="Ketik nilai…" onkeydown={(event) => { if (event.key === 'Enter') event.preventDefault(); }} />
          </label>
          {#if statusOptions.length}
            <label class="ui-field status-field">Status pembayaran
              <select class="ui-input" value={statusOptions.findIndex(option => option.column === globalStatusColumn && option.value === globalStatus)} onchange={(event) => {
                const option = statusOptions[Number(event.currentTarget.value)];
                globalStatus = option?.value ?? '';
                globalStatusColumn = option?.column ?? '';
              }}>
                <option value={-1}>Semua status</option>
                {#each statusOptions as option, index}
                  <option value={index}>{option.column.replace(/^Status /i, '')} · {option.value === 'Belum' ? 'Belum terisi' : 'Sudah terisi'}</option>
                {/each}
              </select>
            </label>
          {/if}
        </div>
        <div class="range-controls">
          {#if dataset.dateColumn}
            <label class="ui-field">Mulai
              <input class="ui-input" type="date" required bind:value={rangeStart} max={rangeEnd} />
            </label>
            <label class="ui-field">Sampai
              <input class="ui-input" type="date" required bind:value={rangeEnd} min={rangeStart} />
            </label>
            <button type="submit" class="ui-button" aria-label="Terapkan rentang tanggal">Terapkan</button>
          {/if}
          <button type="button" class="ui-button secondary" onclick={clearTableFilters}>{@render icon('reset')}Atur ulang</button>
        </div>
      </form>
      {#if activeFilterLabels.length}
        <div class="filter-chips" role="group" aria-label="Filter aktif">
          {#each activeFilterLabels as item (item.key)}
            <button type="button" class="filter-chip" aria-label={`Hapus filter ${item.label}`} onclick={() => removeFilter(item.key)}>
              <span>{item.label}</span>{@render icon('close')}
            </button>
          {/each}
        </div>
      {/if}
      <DetailTable {dataset} filters={tableFilters} {canEdit} onDataChange={loadOverview} />
    </section>
  {/if}

  <section class="surface bi-card" aria-labelledby="visual-title" bind:this={diagnosisPanel}>
    <div class="chart-header">
      <h2 id="visual-title" class="panel-heading">Status dan jadwal</h2>
      <p class="scope-note">Status dan grafik hanya menghitung baris bertanggal.</p>
    </div>
    <div class="chart-controls">
      <div class="grain-toggle chart-views" role="group" aria-label="Tampilan grafik">
        {#each diagnosisViews as view (view.id)}
          <button type="button" class="grain-btn control-motion" aria-pressed={diagnosisView === view.id} onclick={() => {
            allowInitialStatusFallback = false;
            if (diagnosisView !== view.id) statusSelection = undefined;
            diagnosisView = view.id;
          }}>{#if view.id === 'running'}{@render icon('calendar')}{/if}{view.label}</button>
        {/each}
      </div>
      {#if diagnosisView !== 'running' && statusColumns.length && dataset.dateColumn}
        <div class="grain-toggle periods" role="group" aria-label="Pengelompokan tanggal">
          <button type="button" class="grain-btn" aria-pressed={trendGrain === 'month'} onclick={() => changeGrain('month')}>Bulanan</button>
          <button type="button" class="grain-btn" aria-pressed={trendGrain === 'day'} onclick={() => changeGrain('day')}>Harian</button>
        </div>
      {/if}
    </div>
    {#if diagnosisView !== 'running'}
      {#if statusColumns.length && dataset.dateColumn}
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
        <p class="ui-notice">Grafik perlu kolom tanggal dan Status Honor atau Status Uang Saku.</p>
      {/if}
    {:else if metricConfigLoading}
      <p class="ui-notice" role="status">Memuat pengaturan grafik…</p>
    {:else if dataset.dateColumn && availableDimensions.includes(trainingCode)}
      <div class="running-training">
        <p class="panel-intro">Pilih tanggal untuk melihat jadwal (WIB).</p>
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
            <label class="ui-field schedule-detail">Rincian jadwal
              <select class="ui-input" value={selectedScheduleDate} onchange={(event) => selectScheduleDate(event.currentTarget.value)}>
                <option value="">Pilih tanggal</option>
                {#each scheduleBars as bar (bar.date)}
                  <option value={bar.date}>{scheduleDateFormat.format(new Date(`${bar.date}T00:00:00Z`))} · {metricNumber.format(bar.trainings.length)} pelatihan</option>
                {/each}
              </select>
            </label>
        {:else}
          <p class="ui-notice">Tidak ada jadwal pada periode ini.</p>
        {/if}
      </div>
    {:else}
      <p class="ui-notice">Jadwal perlu kolom tanggal dan Kode Pelatihan.</p>
    {/if}
  </section>

  {#if drillActive}
    <section class="surface bi-card panel-enter" aria-labelledby="training-detail-title" bind:this={detailPanel}>
      <div class="card-header-bar">
        <h2 id="training-detail-title" class="panel-heading">{detailTitle}</h2>
        <button type="button" class="ui-icon-button" aria-label="Tutup rincian" onclick={closeDetails}>{@render icon('close')}</button>
      </div>
      {#if activeStatusSelection && statusLoading}
        <p role="status">Memuat rincian…</p>
      {:else if activeStatusSelection && statusError}
        <p class="ui-notice error" role="alert">{statusError}</p>
    {:else if detailRecords.length}
      <div class="ui-scroll training-summary-table" role="region" aria-label="Rincian pelatihan">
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
    <dialog class="surface confirm-dialog modal-card modal-wide" bind:this={importDialog} aria-labelledby="import-modal-title" onclose={() => { showImportModal = false; }} oncancel={(event) => { if (importConfirming) event.preventDefault(); }}>
      <header class="modal-header">
        <h2 id="import-modal-title">Impor data pelatihan</h2>
        <button type="button" class="ui-icon-button control-motion" aria-label="Tutup impor" disabled={importConfirming} onclick={closeImport}>{@render icon('close')}</button>
      </header>
      <div class="modal-body">
        <p class="modal-description">Versi sebelumnya tersedia di Riwayat data.</p>
        <UploadDropzone
          targetDatasetId={dataset.id}
          targetDatasetName={dataset.name}
          bind:confirming={importConfirming}
          onImportComplete={() => window.location.reload()}
        />
      </div>
    </dialog>
  {/if}

  <dialog class="surface confirm-dialog modal-card" bind:this={historyDialog} aria-labelledby="history-modal-title" oncancel={(event) => { if (versionDeleting || rollbackLoading) event.preventDefault(); }}>
        <header class="modal-header">
          <h2 id="history-modal-title">Riwayat data</h2>
          <button type="button" class="ui-icon-button control-motion" aria-label="Tutup riwayat" disabled={versionDeleting || rollbackLoading} onclick={() => historyDialog.close()}>{@render icon('close')}</button>
        </header>
        <div class="modal-body">
          {#if rollbackError}<p class="ui-notice error" role="alert">{rollbackError}</p>{/if}
          {#if versionsLoading}
            <p class="history-state" role="status">Memuat riwayat…</p>
          {:else if versionsError}
            <p class="ui-notice error" role="alert">{versionsError}</p>
          {:else if targetDeletion}
            <div class="rollback-confirm">
              <h3>Hapus versi {targetDeletion.version}?</h3>
              <p>Versi ini akan dihapus permanen. Data aktif tetap tersedia.</p>
              {#if deletionError}<p class="ui-notice error" role="alert">{deletionError}</p>{/if}
              <div class="history-actions">
                <button type="button" class="ui-button secondary" disabled={versionDeleting} onclick={() => (targetDeletion = null)}>Batal</button>
                <button type="button" class="ui-button danger-btn" disabled={versionDeleting} onclick={deleteVersion}>{versionDeleting ? 'Menghapus…' : 'Hapus versi'}</button>
              </div>
            </div>
          {:else if targetRollback}
            <div class="rollback-confirm">
              <h3>Pulihkan versi {targetRollback.version}?</h3>
              <p>Versi ini akan menggantikan data aktif. Data saat ini disimpan di riwayat.</p>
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
                        <button type="button" class="ui-button secondary delete-version" aria-label={`Hapus versi ${version.version}`} onclick={() => { deletionError = ''; targetDeletion = version; }}>Hapus</button>
                      {/if}
                    </div>
                  {/if}
                </li>
              {/each}
            </ol>
          {/if}
        </div>
  </dialog>
</div>

<style>
  .dashboard-shell {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1.25rem;
    font-variant-numeric: tabular-nums;
    container: dashboard / inline-size;
    --training-chart-height: clamp(19rem, 43dvh, 22.5rem);
  }
  svg { flex: none; }
  .page-head { position: relative; z-index: 2; margin: 0; align-items: center; }
  .head-brand { max-width: 100%; overflow-wrap: anywhere; }
  .dataset-meta, .dataset-meta span, .dash-toolbar, .data-options button, .export-notice a,
  .table-preview-actions, .card-header-bar, .table-preview-header, .chart-header, .chart-controls,
  .version-actions, .history-actions, .confirm-summary, .overview-error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: .6rem;
  }
  .dataset-meta { margin-top: .65rem; gap: .35rem 1.25rem; color: var(--text-muted); font-size: .84rem; }
  .dataset-meta span { min-width: 0; flex-wrap: nowrap; gap: .4rem; }
  .dataset-meta span:first-child { color: var(--text-secondary); font-weight: 660; }
  .dataset-meta svg { width: 16px; height: 16px; color: var(--primary); }
  .data-menu { position: relative; }
  .data-menu summary { list-style: none; }
  .data-menu summary::-webkit-details-marker { display: none; }
  .data-menu[open] summary svg { transform: rotate(180deg); }
  .data-options {
    position: absolute;
    inset-inline-end: 0;
    top: calc(100% + .4rem);
    width: min(13rem, 92cqi);
    padding: .3rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: 0 12px 32px rgb(8 47 86 / .16);
  }
  .data-options button {
    width: 100%; min-height: 44px; padding: .55rem .7rem; border: 0; border-radius: var(--radius-sm);
    background: transparent; color: var(--text-main); font-size: .875rem; font-weight: 610; cursor: pointer;
  }
  .data-options button svg { color: var(--primary); }
  .data-options button:is(:hover, :focus-visible) { background: var(--bg-subtle); outline-offset: -2px; }
  .export-notice a { width: fit-content; font-weight: 680; }

  .dashboard-overview {
    display: grid;
    grid-template-columns: minmax(0, .72fr) repeat(2, minmax(0, 1fr));
    overflow: hidden;
  }
  .overview-error { grid-column: 1 / -1; justify-content: space-between; }
  .row-summary, .metric-pair { min-width: 0; padding: var(--panel-space); }
  .row-summary {
    display: grid;
    align-content: center;
    justify-items: start;
    gap: .65rem;
    color: var(--brand-dark);
    background: var(--bg-subtle);
  }
  .dashboard-overview h2, .panel-heading { margin: 0; font-size: 1.125rem; line-height: 1.25; font-weight: 740; letter-spacing: -.025em; overflow-wrap: anywhere; }
  .total-count { font-size: clamp(2.35rem, 4.1cqi, 3.5rem); line-height: 1; letter-spacing: -.045em; overflow-wrap: anywhere; max-width: 100%; }
  .row-summary p { display: flex; align-items: center; gap: .4rem; margin: 0; font-size: .85rem; color: var(--text-secondary); font-weight: 580; }
  .row-summary p.undated svg { color: var(--error); }
  .metric-pair { display: grid; gap: .9rem; grid-template-rows: auto 9px 1fr; }
  .metric-pair + .metric-pair { border-left: 1px solid var(--border); }
  .metric-pair:last-child:nth-child(2), .status-empty { grid-column: 2 / -1; }
  .status-empty { align-self: center; margin: var(--panel-space); color: var(--text-muted); }
  .pair-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .25rem .65rem; }
  .pair-head span, .scope-note { font-size: .82rem; color: var(--text-muted); }
  .pair-bar { overflow: hidden; border-radius: 6px; background: var(--sky); }
  .pair-bar.empty { background: var(--border); }
  .pair-bar span { display: block; height: 100%; background: var(--hint); }
  .pair-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .65rem; }
  .pair-btn {
    --tone: var(--primary);
    --tint: var(--bg-subtle);
    display: grid;
    grid-template-columns: 1fr auto;
    align-items: center;
    gap: .3rem .1rem;
    min-width: 0;
    padding: .6rem .75rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    color: var(--tone);
    text-align: left;
    cursor: pointer;
  }
  .pair-btn.missing { --tone: var(--error); --tint: var(--error-subtle); }
  .pair-btn span { grid-column: 1 / -1; font-size: .8rem; font-weight: 680; }
  .pair-btn strong { min-width: 0; font-size: clamp(1.4rem, 2.2cqi, 2rem); line-height: 1.12; letter-spacing: -.035em; overflow-wrap: anywhere; }
  .pair-btn:is(:hover, :focus-visible) { border-color: var(--tone); background: var(--tint); }
  .pair-btn[aria-pressed='true'] { border-color: var(--tone); background: var(--tone); color: var(--bg-surface); }

  .table-preview-surface, .bi-card { padding: var(--panel-space); }
  .table-preview-surface { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; }
  .table-preview-header, .card-header-bar, .chart-header, .chart-controls { justify-content: space-between; }
  .table-preview-header h2 { scroll-margin-top: 1rem; }
  .table-controls, .search-controls, .range-controls, .schedule-filters {
    display: grid;
    gap: .75rem;
    align-items: end;
    min-width: 0;
  }
  .table-controls { padding-block: 1rem; border-block: 1px solid var(--border); }
  .search-controls { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .search-controls:has(.status-field) { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.25fr); }
  .range-controls { justify-items: start; }
  .range-controls:has(input) { grid-template-columns: repeat(2, minmax(0, 1fr)) auto auto; justify-items: stretch; }
  .ui-input { font-weight: 500; }
  .ui-input:disabled { background: var(--bg-app); }
  .filter-chips { display: flex; flex-wrap: wrap; gap: .5rem; }
  .filter-chip {
    display: inline-flex; align-items: center; gap: .6rem; padding: .4rem .6rem; min-height: 36px;
    font-size: .82rem; font-weight: 620; text-align: start; overflow-wrap: anywhere; cursor: pointer;
    color: var(--primary-hover); background: var(--bg-subtle); border: 1px solid var(--primary-border); border-radius: var(--radius-sm);
  }
  .filter-chip:is(:hover, :focus-visible) { color: var(--error); background: var(--error-subtle); border-color: var(--error-border); }

  .chart-header, .chart-controls, .card-header-bar { margin-bottom: 1rem; }
  .scope-note, .modal-description, .rollback-confirm :is(h3, p), .history-state { margin: 0; }
  .grain-toggle, .column-actions { display: flex; gap: .25rem; padding: .25rem; background: var(--bg-subtle); border-radius: 12px; }
  .grain-btn, .column-actions .ui-button {
    display: inline-flex; align-items: center; justify-content: center; gap: .4rem;
    min-height: 38px; padding: .45rem .9rem; border-radius: var(--radius-sm); border: 0;
    background: transparent; color: var(--text-secondary); font-size: .85rem; font-weight: 680;
    line-height: 1.22; cursor: pointer; white-space: normal;
  }
  .grain-btn:hover, .column-actions .ui-button:hover { background: var(--bg-hover); color: var(--brand-dark); }
  .grain-btn[aria-pressed='true'], .column-actions .ui-button[aria-pressed='true'] { background: var(--primary); color: var(--bg-surface); }
  .periods .grain-btn[aria-pressed='true'] { background: var(--bg-surface); color: var(--primary-hover); box-shadow: var(--shadow); }
  .chart-box { min-height: 310px; }
  .schedule-filters { grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); margin-block: 1rem; }
  .schedule-chart { width: 100%; height: var(--training-chart-height); }
  .schedule-loading { display: grid; place-content: center; min-height: var(--training-chart-height); background: var(--bg-app); border-radius: var(--radius-sm); color: var(--text-secondary); }
  .schedule-detail { margin-top: .75rem; max-width: 21rem; }
  .training-summary-table { max-height: 22rem; border: 1px solid var(--border); border-radius: var(--radius-sm); }
  .training-summary-table table { min-width: 32rem; }
  .training-summary-table thead { position: sticky; top: 0; }
  .training-summary-table code { white-space: nowrap; }

  .confirm-dialog[open] { display: grid; grid-template-rows: auto minmax(0, 1fr); max-height: 92dvh; overflow: hidden; }
  .modal-card { width: min(calc(100% - 2rem), 44rem); }
  .modal-wide { width: min(calc(100% - 2rem), 64rem); }
  .modal-header h2, .version-detail, .modal-description, .confirm-summary { overflow-wrap: anywhere; }
  .modal-header { padding-block: 1rem; }
  .modal-body { grid-template-columns: minmax(0, 1fr); overflow: auto; overscroll-behavior: contain; }
  .modal-description, .history-state, .rollback-confirm > p:not(.ui-notice) { color: var(--text-secondary); }
  .column-actions .ui-button { flex: 1; }
  .column-form > .ui-button { justify-self: end; }
  .version-list { margin: 0; padding: 0; list-style: none; }
  .version-list li { display: grid; grid-template-columns: 3.5rem minmax(0, 1fr) auto; align-items: center; gap: .8rem; padding: .9rem; }
  .version-list li + li { border-top: 1px solid var(--border); }
  .version-list .current-version, .confirm-summary { border-radius: var(--radius-sm); background: var(--bg-subtle); }
  .version-number, .version-current { font-weight: 740; color: var(--primary-hover); }
  .version-number { overflow-wrap: anywhere; }
  .version-detail, .rollback-confirm { display: grid; gap: .25rem; }
  .version-detail span, .confirm-summary { color: var(--text-muted); font-size: .85rem; }
  .version-actions, .history-actions { justify-content: flex-end; }
  .version-actions .delete-version { color: var(--error); border-color: var(--error-border); }
  .version-actions .delete-version:hover { color: var(--error-hover); background: var(--error-subtle); border-color: var(--error); }
  .rollback-confirm { gap: 1rem; }
  .confirm-summary { padding: .85rem 1rem; }
  .confirm-summary span:first-child { width: 100%; font-weight: 670; color: var(--text-main); }

  @container dashboard (min-width: 77rem) {
    .table-controls { grid-template-columns: minmax(0, 1fr) auto; }
    .range-controls:has(input) { grid-template-columns: repeat(2, 10rem) auto auto; }
  }
  @container dashboard (max-width: 61rem) {
    .dashboard-overview { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .row-summary { grid-column: 1 / -1; grid-template-columns: auto 1fr auto; align-items: center; padding-block: 1rem; }
    .total-count { font-size: 2rem; }
    .metric-pair:last-child:nth-child(2), .status-empty { grid-column: 1 / -1; }
  }
  @container dashboard (max-width: 44rem) {
    .dashboard-overview { grid-template-columns: minmax(0, 1fr); }
    .metric-pair { gap: .75rem; grid-template-rows: auto 7px 1fr; }
    .metric-pair + .metric-pair { border-left: 0; border-top: 1px solid var(--border); }
    .pair-btn strong { font-size: 1.6rem; }
    .search-controls:has(.status-field), .range-controls:has(input) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .status-field { grid-column: 1 / -1; }
    .chart-views { width: 100%; }
    .chart-views .grain-btn { flex: 1; padding-inline: .4rem; }
    .periods { margin-inline-start: auto; }
  }
  @container dashboard (max-width: 33rem) {
    .page-head { gap: .9rem; }
    .card-header-bar h2 { flex: 1; }
    .dash-toolbar { width: 100%; }
    .dash-toolbar > .ui-button { flex: 1; }
    .data-menu:only-child { margin-inline-start: auto; }
    .dataset-meta { display: grid; }
    .row-summary { grid-template-columns: minmax(0, 1fr) minmax(0, auto); gap: .25rem; }
    .total-count { grid-column: 2; grid-row: 1 / 3; justify-self: end; }
    .row-summary p { grid-column: 1; }
    .pair-actions { gap: .45rem; }
    .pair-btn { padding-inline: .55rem; }
    .pair-btn strong { font-size: 1.35rem; }
    .table-preview-actions { flex: 1 0 100%; justify-content: space-between; }
    .chart-views svg { display: none; }
    .chart-views .grain-btn { font-size: .8rem; padding-inline: .25rem; }
    .table-controls .ui-button { padding-inline: .4rem; white-space: normal; }
    .column-actions .ui-button { padding-inline: .3rem; }
    .version-list li { grid-template-columns: 2.5rem minmax(0, 1fr); padding: .75rem .5rem; gap: .5rem; }
    .version-actions, .version-current { grid-column: 1 / -1; justify-self: end; }
  }
  @container dashboard (max-width: 23rem) {
    .search-controls, .search-controls:has(.status-field), .range-controls:has(input) { grid-template-columns: minmax(0, 1fr); }
    .grain-toggle.chart-views { display: grid; }
    .pair-btn { grid-template-columns: minmax(0, 1fr); }
    .pair-btn svg { display: none; }
    .column-actions { flex-wrap: wrap; }
  }
  @media (prefers-reduced-motion: no-preference) {
    .data-menu summary svg { transition: transform .2s var(--ease); }
    .data-menu[open] .data-options, .confirm-dialog[open] { animation: show-panel .2s var(--ease); }
    @keyframes show-panel { from { opacity: 0; translate: 0 6px; } }
  }
</style>
