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

  const numberFmt = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 });
  const COLOR_PALETTE = ['#14685e', '#3b6790', '#b66b22', '#7b5294', '#9e3d5a', '#3f7856', '#597081'];

  function applyChart(data: Array<{ name: string; value: number }>) {
    if (!chart) return;
    if (data.length === 0) {
      chart.clear();
      return;
    }

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'item',
        backgroundColor: '#12352e',
        borderColor: '#12352e',
        textStyle: { color: '#ffffff', fontSize: 12 },
        formatter: (params: { name: string; value: number; percent: number }) => {
          return `<strong>${params.name}</strong><br/>${numberFmt.format(params.value)} (${params.percent.toFixed(1)}%)`;
        },
      },
      legend: {
        orient: 'horizontal',
        bottom: 0,
        type: 'scroll',
        textStyle: { color: '#51665c', fontSize: 11 },
        itemWidth: 10,
        itemHeight: 10,
      },
      series: [
        {
          name: dimension,
          type: 'pie',
          radius: ['45%', '72%'],
          center: ['50%', '44%'],
          avoidLabelOverlap: true,
          itemStyle: {
            borderRadius: 4,
            borderColor: '#fffefa',
            borderWidth: 2,
          },
          label: {
            show: false,
          },
          emphasis: {
            label: {
              show: true,
              fontSize: 12,
              fontWeight: 'bold',
            },
          },
          color: COLOR_PALETTE,
          data,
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
      const pieData = [...totals].map(([name, value]) => ({ name, value }))
        .filter(item => item.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 7);

      applyChart(pieData);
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

<div class="donut-card">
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
  .donut-card {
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
