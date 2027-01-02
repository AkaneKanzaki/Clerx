<script lang="ts">
  import * as echarts from '../../lib/dashboardCharts';
  import type { TooltipComponentOption } from 'echarts/components';
  import { apiFetch, debounce, errorMessage, isAbort } from '../../lib/state/api.js';
  import { buildQuerySpec } from '../../lib/state/urlState.js';
  import type { DatasetSummary } from '@sistem-informasi/shared';
  import type { DashboardUrlState } from '../../lib/state/urlState.js';

  interface Props {
    dataset: DatasetSummary;
    urlState: DashboardUrlState;
    statusColumns: string[];
    status: 'Belum' | 'Terisi';
    onSelectBar: (period: string, column: string) => void;
    autoFallback: boolean;
    onStatusFallback: (status: 'Belum' | 'Terisi') => void;
    onInitialProbeComplete: () => void;
  }

  let { dataset, urlState, statusColumns, status, onSelectBar, autoFallback, onStatusFallback, onInitialProbeComplete }: Props = $props();

  type QueryRow = { period: string; [alias: string]: string | number | null };

  let chartEl = $state<HTMLDivElement | null>(null);
  let loading = $state(true);
  let periods = $state<string[]>([]);
  let activePeriodIndex = $state(0);
  let activeSeriesIndex = $state(0);
  let error = $state('');

  // ECharts instance lives outside $state to avoid proxy wrapping.
  let chart: echarts.ECharts | null = null;
  const axisNumber = new Intl.NumberFormat('id-ID', { notation: 'compact', maximumFractionDigits: 1 });

  const periodLabel = $derived(new Intl.DateTimeFormat('id-ID', {
    month: 'short', year: 'numeric', timeZone: 'UTC',
    ...(urlState.grain === 'day' ? { day: 'numeric' } : {}),
  }));

  function formatPeriod(period: string): string {
    const date = new Date(`${period.length === 7 ? `${period}-01` : period.slice(0, 10)}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? period : periodLabel.format(date);
  }
  const dailyWindow = 14;
  const visiblePeriods = $derived(urlState.grain === 'day' ? dailyWindow : 12);
  const showSlider = $derived(periods.length > visiblePeriods);
  const activeBarLabel = $derived(periods.length
    ? `${formatPeriod(periods[activePeriodIndex] ?? periods[0])}, ${statusColumns[activeSeriesIndex] ?? ''}, status ${status === 'Terisi' ? 'sudah terisi' : 'belum terisi'}.`
    : '');

  const barColors = ['#006cb8', '#43bcff'];

  function handleChartKeydown(event: KeyboardEvent) {
    if (loading || error || periods.length === 0 || statusColumns.length === 0) return;
    let handled = true;
    if (event.key === 'ArrowRight') activePeriodIndex = (activePeriodIndex + 1) % periods.length;
    else if (event.key === 'ArrowLeft') activePeriodIndex = (activePeriodIndex - 1 + periods.length) % periods.length;
    else if (event.key === 'ArrowDown') activeSeriesIndex = (activeSeriesIndex + 1) % statusColumns.length;
    else if (event.key === 'ArrowUp') activeSeriesIndex = (activeSeriesIndex - 1 + statusColumns.length) % statusColumns.length;
    else if (event.key === 'Home') activePeriodIndex = 0;
    else if (event.key === 'End') activePeriodIndex = periods.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') onSelectBar(periods[activePeriodIndex], statusColumns[activeSeriesIndex]);
    else handled = false;
    if (handled) event.preventDefault();
    if (handled && event.key !== 'Enter' && event.key !== ' ') {
      chart?.dispatchAction({ type: 'showTip', seriesIndex: activeSeriesIndex, dataIndex: activePeriodIndex });
    }
  }

  function buildSeries(data: QueryRow[][]) {
    const dates = [...new Set(data.flatMap(rows => rows.map(row => row.period)))].sort();
    const series = statusColumns.map((column, index) => {
      const totals = new Map(data[index].map(row => [`${row.period}:${row[column]}`, Number(row.rows)]));
      return {
        name: `${column.replace('Status ', '')} ${status === 'Terisi' ? 'sudah terisi' : 'belum terisi'}`,
        type: 'bar' as const,
        barMaxWidth: urlState.grain === 'day' ? 28 : 36,
        data: dates.map(date => totals.get(`${date}:${status}`) ?? 0),
        itemStyle: { color: barColors[index], borderRadius: [3, 3, 0, 0] },
        emphasis: { disabled: true },
      };
    });
    return { dates, series };
  }

  function applyChart(data: QueryRow[][]) {
    const { dates, series } = buildSeries(data);
    periods = dates;
    activePeriodIndex = Math.min(activePeriodIndex, Math.max(0, dates.length - 1));
    activeSeriesIndex = Math.min(activeSeriesIndex, Math.max(0, statusColumns.length - 1));
    if (!chart) return;
    if (dates.length === 0) {
      chart.clear();
      return;
    }

    const daily = urlState.grain === 'day';
    const scrollable = dates.length > visiblePeriods;
    const gridTop = series.length > 1 ? 44 : 14;
    chartEl?.style.setProperty('--grid-top', `${gridTop}px`);
    chartEl?.classList.remove('bar-hover');
    chart.setOption({
      animation: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      animationDuration: 220,
      animationDurationUpdate: 180,
      animationEasing: 'cubicOut',
      animationEasingUpdate: 'cubicOut',
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'item',
        triggerOn: 'none',
        renderMode: 'richText',
        confine: true,
        formatter: '{b}\n{a}: {c}',
        position: (point, _params, _dom, _rect, size) => {
          const gap = 12;
          const [x, y] = point;
          const left = Math.min(x + gap, size.viewSize[0] - size.contentSize[0] - gap);
          const above = y - size.contentSize[1] - gap;
          const top = above >= gap ? above : Math.min(y + gap, size.viewSize[1] - size.contentSize[1] - gap);
          return [Math.max(gap, left), Math.max(gap, top)];
        },
        backgroundColor: '#f1f8ff',
        borderColor: '#006cb8',
        textStyle: { color: '#082f56', fontSize: 12 },
      } satisfies TooltipComponentOption,
      legend: series.length > 1 ? { type: 'scroll', top: 3, itemWidth: 11, itemHeight: 11, itemGap: 14, pageIconColor: '#006cb8', pageIconInactiveColor: '#a6aca4', textStyle: { color: '#2e698d', fontSize: 12 } } : undefined,
      grid: { left: '3%', right: '4%', bottom: scrollable ? 44 : 18, top: gridTop, containLabel: true },
      dataZoom: scrollable ? [{
        type: 'slider', xAxisIndex: 0, startValue: dates.length - visiblePeriods, endValue: dates.length - 1,
        height: 22, bottom: 8, showDetail: false, brushSelect: false,
      }] : [],
      xAxis: {
        type: 'category',
        data: dates.map(formatPeriod),
        axisLabel: {
          color: '#2e698d', fontSize: 11, hideOverlap: true,
          formatter: daily ? (label: string) => label : undefined,
        },
        axisLine: { lineStyle: { color: 'transparent' } },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        min: 0,
        minInterval: 1,
        axisLabel: {
          color: '#2e698d',
          fontSize: 11,
          formatter: (value: number) => axisNumber.format(value),
        },
        splitLine: { lineStyle: { color: '#e4f4ff', type: 'dashed' } },
      },
      series,
    }, true);
  }

  const doFetch = debounce(async (ac: AbortController) => {
    const fetchStatus = (value: 'Belum' | 'Terisi') => Promise.all(statusColumns.map(column => {
      const spec = buildQuerySpec(dataset.id, {
        ...urlState,
        groupBy: [column],
        measures: [{ fn: 'count', as: 'rows' }],
        filters: [...urlState.filters, { col: column, op: 'eq', value }],
      });
      return apiFetch<QueryRow[]>(`/api/datasets/${dataset.id}/query`, {
        method: 'POST', body: { ...spec, limit: 5000 }, signal: ac.signal,
      });
    }));
    try {
      let data = await fetchStatus(status);
      if (autoFallback && status === 'Belum' && data.every(rows => rows.length === 0)) {
        const completed = await fetchStatus('Terisi');
        if (ac.signal.aborted) return;
        if (completed.some(rows => rows.length > 0)) {
          onStatusFallback('Terisi');
          return;
        }
      }
      if (!ac.signal.aborted) applyChart(data);
    } catch (err) {
      if (!ac.signal.aborted && !isAbort(err)) error = errorMessage(err);
    } finally {
      if (!ac.signal.aborted) {
        loading = false;
        if (autoFallback) onInitialProbeComplete();
      }
    }
  }, 150);

  $effect(() => {
    if (!chartEl) return;

    // Init chart once the element is available.
    chart = echarts.init(chartEl);

    const node = chartEl;
    const clearShadow = () => {
      if (node.classList.contains('bar-hover')) chart?.dispatchAction({ type: 'hideTip' });
      node.classList.remove('bar-hover');
    };
    const ro = new ResizeObserver(() => { clearShadow(); chart?.resize(); });
    ro.observe(node);
    const renderer = chart.getZr();
    renderer.on('mousemove', ({ offsetX, offsetY }) => {
      const gridTop = Number.parseFloat(node.style.getPropertyValue('--grid-top'));
      if (offsetY < gridTop) return clearShadow();
      for (const item of renderer.storage.getDisplayList()) {
        if (item.type !== 'rect' || !('fill' in item.style) || !barColors.includes(String(item.style.fill))) continue;
        const rect = item.getBoundingRect();
        const baseline = rect.y + rect.height;
        if (rect.height <= 0 || offsetY > baseline || offsetX < rect.x || offsetX > rect.x + rect.width) continue;
        node.style.setProperty('--shadow-left', `${rect.x}px`);
        node.style.setProperty('--shadow-top', `${gridTop}px`);
        node.style.setProperty('--shadow-width', `${rect.width}px`);
        node.style.setProperty('--shadow-height', `${baseline - gridTop}px`);
        node.classList.add('bar-hover');
        const index = chart?.convertFromPixel({ xAxisIndex: 0 }, rect.x + rect.width / 2);
        if (typeof index === 'number') {
          chart?.dispatchAction({ type: 'showTip', seriesIndex: barColors.indexOf(String(item.style.fill)), dataIndex: index, position: [offsetX + 10, offsetY + 10] });
        } else {
          chart?.dispatchAction({ type: 'hideTip' });
        }
        return;
      }
      clearShadow();
    });
    renderer.on('globalout', clearShadow);
    chart.on('datazoom', clearShadow);
    chart.on('legendselectchanged', clearShadow);

    chart.on('click', 'series', ({ dataIndex, seriesIndex }) => {
      if (seriesIndex === undefined) return;
      const period = periods[dataIndex];
      const column = statusColumns[seriesIndex];
      if (!loading && !error && period && column) onSelectBar(period, column);
    });

    return () => {
      doFetch.cancel();
      chart?.dispose();
      chart = null;
      ro.disconnect();
    };
  });

  $effect(() => {
    // Re-fetch when dataset id or query state changes.
    // Access reactive fields explicitly so Svelte tracks them.
    void dataset.id;
    void urlState.from;
    void urlState.to;
    void urlState.grain;
    void statusColumns;
    void status;
    void urlState.filters;
    loading = true;
    error = '';
    const ac = new AbortController();
    doFetch(ac);
    return () => {
      ac.abort();
      doFetch.cancel();
    };
  });

</script>

<div class="chart-monthly">
  {#if loading}
    <div class="chart-status" role="status">Memuat grafik…</div>
  {:else if error}
    <p class="ui-notice error" role="alert">{error}</p>
  {:else if periods.length === 0}
    <div class="chart-status">
      <strong>Tidak ada baris berstatus “{status}” di seluruh data.</strong>
      <span>Pilih “{status === 'Belum' ? 'Sudah terisi' : 'Belum terisi'}” untuk melihat status lainnya.</span>
    </div>
  {/if}

  {#if !loading && !error && periods.length}
    <p class="chart-hint">Klik batang untuk melihat rincian.{showSlider ? ' Geser rentang di bawah grafik untuk melihat periode lain.' : ''}</p>
  {/if}
  <div
    class="chart-wrap" class:daily={urlState.grain === 'day'} class:hidden={loading || Boolean(error) || periods.length === 0}
    role="slider" aria-roledescription="grafik batang interaktif"
    aria-label="Grafik batang status. Gunakan panah kiri dan kanan untuk periode, panah atas dan bawah untuk kolom status, Home atau End untuk melompat, dan Enter untuk membuka rincian."
    aria-valuemin={1} aria-valuemax={periods.length || 1} aria-valuenow={activePeriodIndex + 1} aria-valuetext={activeBarLabel}
    tabindex="0" onkeydown={handleChartKeydown} onfocus={() => { if (!loading && !error && periods.length) chart?.dispatchAction({ type: 'showTip', seriesIndex: activeSeriesIndex, dataIndex: activePeriodIndex }); }}
    bind:this={chartEl}
  ></div>
  <span class="chart-announcement" aria-live="polite" aria-atomic="true">{activeBarLabel}</span>
</div>

<style>
  .chart-monthly { position: relative; }
  .chart-wrap { position: relative; width: 100%; height: var(--training-chart-height); }
  .chart-wrap::before {
    content: ''; position: absolute; z-index: 1; pointer-events: none;
    inset: var(--shadow-top, 0px) auto auto 0;
    width: var(--shadow-width, 0px); height: var(--shadow-height, 0px);
    transform: translateX(var(--shadow-left, 0px));
    background: rgba(8,47,86,0.07);
    border-radius: 2px 2px 0 0;
    opacity: 0; transition: opacity 140ms ease-out;
  }
  .chart-wrap:global(.bar-hover)::before { opacity: 1; }
  .chart-wrap:focus-visible { outline: 2px solid var(--primary, #006cb8); outline-offset: -2px; border-radius: var(--radius-sm, 7px); }
  @media (prefers-reduced-motion: reduce) { .chart-wrap::before { transition: none; } }
  .chart-hint { margin: 0 0 0.5rem; color: var(--text-muted); font-size: 0.8125rem; }
  .chart-announcement { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; clip-path: inset(50%); }
  .chart-wrap.hidden { position: absolute; inset: 0 auto auto 0; visibility: hidden; pointer-events: none; }
  .chart-status { display: grid; place-content: center; min-height: var(--training-chart-height); padding: 1rem; background: var(--bg-subtle); border-radius: var(--radius-sm); color: var(--text-secondary); text-align: center; }
</style>
