<script lang="ts">
  import * as echarts from 'echarts';
  import { apiFetch, debounce, errorMessage, isAbort } from '../../lib/state/api.js';
  import { buildQuerySpec } from '../../lib/state/urlState.js';
  import type { DatasetSummary } from '@sistem-informasi/shared';
  import type { DashboardUrlState } from '../../lib/state/urlState.js';

  interface Props {
    dataset: DatasetSummary;
    urlState: DashboardUrlState;
    onDrillDetail?: (date: string) => void;
  }

  let { dataset, urlState, onDrillDetail }: Props = $props();

  type QueryRow = { period: string; [alias: string]: string | number | null };

  interface AnomalyPoint { date: string; value: number; reason?: string }
  interface InsightsPayload {
    anomalies?: AnomalyPoint[];
    [key: string]: unknown;
  }

  let chartEl = $state<HTMLDivElement | null>(null);
  let loading = $state(true);
  let rows = $state<QueryRow[]>([]);
  let activePointIndex = $state(0);
  let error = $state('');

  let chart: echarts.ECharts | null = null;
  const axisNumber = new Intl.NumberFormat('id-ID', { notation: 'compact', maximumFractionDigits: 1 });

  function getActiveMeasure() {
    if (urlState.measures && urlState.measures.length > 0) {
      const m = urlState.measures[0];
      return {
        fn: m.fn,
        col: m.col,
        as: m.as || (m as { alias?: string }).alias || m.col || 'rows',
      };
    }
    return { fn: 'count' as const, as: 'rows' };
  }

  const activePointLabel = $derived(rows.length
    ? `${new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${rows[activePointIndex]?.period.slice(0, 10)}T00:00:00Z`))}, ${getActiveMeasure().col ?? 'Jumlah baris'}, ${axisNumber.format(Number(rows[activePointIndex]?.[getActiveMeasure().as] ?? rows[activePointIndex]?.rows ?? 0))}.`
    : '');

  function handleChartKeydown(event: KeyboardEvent) {
    if (loading || error || rows.length === 0) return;
    if (event.key === 'ArrowRight') activePointIndex = (activePointIndex + 1) % rows.length;
    else if (event.key === 'ArrowLeft') activePointIndex = (activePointIndex - 1 + rows.length) % rows.length;
    else if (event.key === 'Home') activePointIndex = 0;
    else if (event.key === 'End') activePointIndex = rows.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (rows[activePointIndex] && onDrillDetail) onDrillDetail(rows[activePointIndex].period);
      return;
    } else return;
    event.preventDefault();
    chart?.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: activePointIndex });
  }

  function applyChart(data: QueryRow[], anomalies: Set<string>) {
    if (!chart) return;
    const measure = getActiveMeasure();
    const measureKey = measure.as;

    if (!data.length) {
      chart.clear();
      return;
    }

    const fgColor = '#082f56';
    const mutedColor = '#2e698d';
    const accentColor = '#006cb8';
    const errorColor = '#bb2441';

    activePointIndex = Math.min(activePointIndex, Math.max(0, data.length - 1));
    const periods = data.map((r) => r.period);
    const values = data.map((r) => {
      const v = r[measureKey] ?? r['rows'] ?? Object.values(r).find((x) => typeof x === 'number');
      return typeof v === 'number' ? v : (v != null ? Number(v) || 0 : 0);
    });
    // Build mark points for anomalies
    const markData = data
      .map((r, i) => ({ period: r.period, val: values[i], idx: i }))
      .filter((r) => anomalies.has(r.period))
      .map((r) => ({
        coord: [r.idx, r.val],
        symbolSize: 12,
        itemStyle: { color: errorColor },
        symbol: 'triangle',
      }));

    chart.setOption({
      animation: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      animationDuration: 220,
      animationDurationUpdate: 180,
      tooltip: {
        trigger: 'axis',
        renderMode: 'richText',
        backgroundColor: '#f1f8ff',
        borderColor: '#006cb8',
        textStyle: { color: '#082f56', fontSize: 12 },
    formatter(params: Array<{ name: string; value: number | null; dataIndex: number }>) {
      const p = params[0];
      if (!p) return '';
      const value = p.value == null ? '–' : axisNumber.format(p.value);
      const prev = data[p.dataIndex - 1];
      let txt = `${p.name}\n${measure.col ?? 'Jumlah baris'}: ${value}`;
      if (prev) {
        const prevValue = Number(prev[measure.as] ?? prev.rows ?? 0);
        if (Number.isFinite(prevValue) && p.value != null) {
          const diff = p.value - prevValue;
          const sign = diff > 0 ? '+' : '';
          txt += `\nvs sebelumnya: ${sign}${diff.toFixed(1)}`;
        }
      }
      return txt;
        },
      },
      grid: { left: '3%', right: '4%', top: 16, bottom: data.length > 1 ? 46 : 26, containLabel: true },
      dataZoom: data.length > 14 ? [
          { type: 'slider', bottom: 0, height: 20, showDetail: false, brushSelect: false, minSpan: 2 },
          { type: 'inside', disabled: true },
      ] : [],
      xAxis: {
        type: 'category',
        data: periods,
        axisLabel: {
          color: mutedColor,
          hideOverlap: true,
          formatter(val: string) {
            const date = new Date(`${val.slice(0, 10)}T00:00:00Z`);
            return Number.isNaN(date.getTime()) ? val : new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(date);
          },
        },
        axisLine: { lineStyle: { color: 'transparent' } },
      },
      yAxis: {
        type: 'value',
        min: 0,
        minInterval: 1,
        axisLine: { lineStyle: { color: 'transparent' } },
        axisTick: { show: false },
        axisLabel: { color: mutedColor, formatter: (value: number) => axisNumber.format(value) },
        splitLine: { lineStyle: { color: '#e4f4ff' } },
      },
      series: [
        {
          name: measure.as,
          type: 'line',
          data: values,
          showSymbol: values.length === 1,
          symbolSize: 6,
          connectNulls: false,
          lineStyle: { color: accentColor, width: 2 },
          itemStyle: { color: accentColor },
          markPoint: markData.length > 0 ? { data: markData } : undefined,
        },
      ],
      textStyle: { color: fgColor },
    }, true);
  }

  const doFetch = debounce(async (ac: AbortController) => {
    loading = true;
    error = '';
    try {
      const measure = getActiveMeasure();
      const spec = buildQuerySpec(dataset.id, {
        ...urlState,
        grain: 'day',
        measures: [measure],
      });
      spec.limit = 5000;
      const measureParam = urlState.measures?.[0]?.col ?? '';
      const [data, ins] = await Promise.all([
        apiFetch<QueryRow[]>(`/api/datasets/${dataset.id}/query`, {
          method: 'POST',
          body: spec,
          signal: ac.signal,
        }),
        apiFetch<InsightsPayload>(
          `/api/datasets/${dataset.id}/insights?from=${urlState.from}&to=${urlState.to}&measure=${encodeURIComponent(measureParam)}`,
          { signal: ac.signal }
        ).catch(() => undefined),
      ]);

      if (ac.signal.aborted) return;
      rows = data || [];
      const aSet = new Set<string>((ins?.anomalies ?? []).map((a) => a.date));
      applyChart(rows, aSet);
    } catch (err) {
      if (!ac.signal.aborted && !isAbort(err)) error = errorMessage(err);
    } finally {
      if (!ac.signal.aborted) loading = false;
    }
  }, 150);

  $effect(() => {
    if (!chartEl) return;

    chart = echarts.init(chartEl);

    const ro = new ResizeObserver(() => chart?.resize());
    ro.observe(chartEl);

    chart.on('click', (params: { dataIndex: number }) => {
      const row = rows[params.dataIndex];
      if (row && onDrillDetail) onDrillDetail(row.period);
    });

    return () => {
      doFetch.cancel();
      chart?.dispose();
      chart = null;
      ro.disconnect();
    };
  });

  $effect(() => {
    void dataset.id;
    void urlState.from;
    void urlState.to;
    void urlState.grain;
    void urlState.measures;
    void urlState.groupBy;
    void urlState.filters;
    const ac = new AbortController();
    doFetch(ac);
    return () => {
      ac.abort();
      doFetch.cancel();
    };
  });
</script>

<div class="chart-daily">
  {#if loading}
    <div class="chart-status" role="status">Memuat grafik harian…</div>
  {:else if error}
    <p class="ui-notice error" role="alert">{error}</p>
  {:else if rows.length === 0}
    <div class="chart-status">
      <strong>Tidak ada data pada rentang ini</strong>
      <span>Pilih rentang tanggal lain untuk melihat tren.</span>
    </div>
  {/if}
  <div
    class="chart-wrap" class:hidden={loading || Boolean(error) || rows.length === 0}
    role="slider" aria-roledescription="grafik garis interaktif"
    aria-label="Grafik tren harian. Gunakan panah kiri dan kanan untuk periode, Home atau End untuk melompat, dan Enter untuk melihat rincian tanggal."
    aria-valuemin={1} aria-valuemax={rows.length || 1} aria-valuenow={activePointIndex + 1} aria-valuetext={activePointLabel}
    tabindex="0" onkeydown={handleChartKeydown} onfocus={() => { if (!loading && !error && rows.length) chart?.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: activePointIndex }); }}
    bind:this={chartEl}
  ></div>
  <span class="chart-announcement" aria-live="polite" aria-atomic="true">{activePointLabel}</span>
</div>

<style>
  .chart-wrap { width: 100%; height: 300px; min-width: 0; }
  .chart-wrap.hidden { display: none; }
  .chart-wrap:focus-visible { outline: 2px solid var(--primary, #006cb8); outline-offset: -2px; border-radius: var(--radius-sm, 7px); }
  .chart-announcement { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; clip-path: inset(50%); }
  @media (max-width: 480px) { .chart-wrap { height: 260px; } }
  .chart-status { display: grid; align-content: center; justify-items: center; gap: 0.35rem; min-height: 300px; padding: 1rem; background: var(--bg-subtle); border-radius: var(--radius-sm); color: var(--text-secondary); text-align: center; }
</style>
