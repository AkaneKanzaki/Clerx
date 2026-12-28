<script lang="ts">
  import * as echarts from 'echarts';
  import { apiFetch, debounce, errorMessage, isAbort } from '../../lib/state/api.js';
  import type { DatasetSummary } from '@sistem-informasi/shared';
  import type { DashboardUrlState } from '../../lib/state/urlState.js';

  interface Props {
    dataset: DatasetSummary;
    urlState: DashboardUrlState;
    dimension: string;
    title?: string;
  }

  let { dataset, urlState, dimension, title }: Props = $props();

  let chartEl = $state<HTMLDivElement | null>(null);
  let loading = $state(true);
  let error = $state('');
  let chart: echarts.ECharts | null = null;

  const numberFmt = new Intl.NumberFormat('id-ID', { notation: 'compact', maximumFractionDigits: 1 });

  function applyChart(data: Array<{ name: string; value: number }>) {
    if (!chart) return;
    if (data.length === 0) {
      chart.clear();
      return;
    }

    // Sort ascending so highest appears at the top for horizontal bar
    const sorted = [...data].reverse();
    const categories = sorted.map((d) => d.name);
    const values = sorted.map((d) => d.value);

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: '#12352e',
        borderColor: '#12352e',
        textStyle: { color: '#ffffff', fontSize: 12 },
        formatter: (params: Array<{ name: string; value: number }>) => {
          const p = params[0];
          return p ? `<strong>${p.name}</strong>: ${numberFmt.format(p.value)}` : '';
        },
      },
      grid: {
        left: '2%',
        right: '6%',
        top: '6%',
        bottom: '2%',
        containLabel: true,
      },
      xAxis: {
        type: 'value',
        axisLabel: {
          color: '#51665c',
          fontSize: 10,
          formatter: (val: number) => numberFmt.format(val),
        },
        splitLine: { lineStyle: { color: '#eef1e9', type: 'dashed' } },
      },
      yAxis: {
        type: 'category',
        data: categories,
        axisLabel: {
          color: '#182c25',
          fontSize: 11,
          width: 90,
          overflow: 'truncate',
        },
        axisLine: { lineStyle: { color: '#dce2d7' } },
        axisTick: { show: false },
      },
      series: [
        {
          name: dimension,
          type: 'bar',
          data: values,
          itemStyle: {
            color: '#14685e',
            borderRadius: [0, 3, 3, 0],
          },
          label: {
            show: true,
            position: 'right',
            formatter: (p: { value: number }) => numberFmt.format(p.value),
            fontSize: 10,
            color: '#51665c',
          },
        },
      ],
    }, true);
  }

  const doFetch = debounce(async (ac: AbortController) => {
    loading = true;
    error = '';
    try {
      const measureAlias = 'metric_val';
      const spec = {
        dataset: dataset.id,
        grain: 'month' as const,
        range: { from: urlState.from, to: urlState.to },
        measures: [{ fn: 'count' as const, as: measureAlias }],
        groupBy: [dimension],
        filters: urlState.filters ?? [],
        limit: 5000,
      };

      const result = await apiFetch<Array<Record<string, unknown>>>(`/api/datasets/${dataset.id}/query`, {
        method: 'POST',
        body: spec,
        signal: ac.signal,
      });

      if (ac.signal.aborted) return;

      const totals = new Map<string, number>();
      for (const row of result ?? []) {
        const name = String(row[dimension] ?? '(Kosong)');
        const value = Number(row[measureAlias] ?? 0);
        if (Number.isFinite(value)) totals.set(name, (totals.get(name) ?? 0) + value);
      }
      const barData = [...totals].map(([name, value]) => ({ name, value }))
        .filter(item => item.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 7);

      applyChart(barData);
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
    void urlState.measures;
    void urlState.filters;
    void dimension;
    const ac = new AbortController();
    doFetch(ac);
    return () => {
      ac.abort();
      doFetch.cancel();
    };
  });
</script>

<div class="ranking-card">
  {#if title}
    <h3 class="card-title">{title}</h3>
  {/if}
  {#if error}
    <div class="card-error" role="alert">{error}</div>
  {:else}
    <div class="chart-container" bind:this={chartEl} aria-busy={loading}></div>
  {/if}
</div>

<style>
  .ranking-card {
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 100%;
  }

  .card-title {
    margin: 0 0 0.5rem;
    font-size: 0.9375rem;
    font-weight: 700;
    color: var(--text-main);
  }

  .chart-container {
    width: 100%;
    height: 250px;
    min-width: 0;
  }

  .card-error {
    color: var(--error);
    font-size: 0.8125rem;
    padding: 1rem;
    text-align: center;
  }
</style>
