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

  function applyChart(data: QueryRow[], anomalies: Set<string>) {
    if (!chart) return;
    const measure = getActiveMeasure();
    const measureKey = measure.as;

    if (!data.length) {
      chart.clear();
      return;
    }

    const fgColor = '#182c25';
    const mutedColor = '#51665c';
    const accentColor = '#14685e';
    const errorColor = '#9d3530';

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
      tooltip: {
        trigger: 'axis',
        renderMode: 'richText',
        backgroundColor: '#12352e',
        borderColor: '#12352e',
        textStyle: { color: '#ffffff', fontSize: 12 },
        formatter(params: Array<{ name: string; value: number | null; dataIndex: number }>) {
          const p = params[0];
          if (!p) return '';
          const prev = data[p.dataIndex - 1];
          let txt = `${p.name}\n${measure.col ?? 'Jumlah baris'}: ${p.value ?? '–'}`;
          if (prev) {
            const prevVal = prev[measure.as] as number | null;
            if (prevVal != null && p.value != null) {
              const diff = p.value - prevVal;
              const sign = diff > 0 ? '+' : '';
              txt += `\nvs sebelumnya: ${sign}${diff.toFixed(1)}`;
            }
          }
          return txt;
        },
      },
      grid: { left: '2%', right: '4%', top: 12, bottom: 46, containLabel: true },
      dataZoom: [
        { type: 'slider', bottom: 0, height: 20 },
        { type: 'inside' },
      ],
      xAxis: {
        type: 'category',
        data: periods,
        axisLabel: {
          color: mutedColor,
          rotate: periods.length > 30 ? 30 : 0,
          formatter(val: string) {
            return val.slice(5); // show MM-DD
          },
        },
        axisLine: { lineStyle: { color: '#e2e8f0' } },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: mutedColor, formatter: (value: number) => axisNumber.format(value) },
        splitLine: { lineStyle: { color: '#e2e8f0', type: 'dashed' } },
      },
      series: [
        {
          name: measure.as,
          type: 'line',
          data: values,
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
        ).catch(() => ({})),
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
  <div class="chart-wrap" class:hidden={loading || Boolean(error) || rows.length === 0} role="img" aria-label="Grafik garis tren harian" bind:this={chartEl}></div>
</div>

<style>
  .chart-wrap { width: 100%; height: 300px; }
  .chart-wrap.hidden { display: none; }
  .chart-status { display: grid; align-content: center; justify-items: center; gap: 0.35rem; min-height: 300px; padding: 1rem; background: var(--bg-subtle); border-radius: var(--radius-sm); color: var(--text-secondary); text-align: center; }
</style>
