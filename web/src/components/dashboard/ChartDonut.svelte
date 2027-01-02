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
  let hasData = $state(false);
  let chart: echarts.ECharts | null = null;

  const numberFmt = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 });
  const COLOR_PALETTE = ['#006cb8', '#bb2441', '#2e698d', '#43bcff', '#082f56', '#e03b51', '#7ab5e8'];

  function applyChart(data: Array<{ name: string; value: number }>) {
    if (!chart) return;
    hasData = data.length > 0;
    if (data.length === 0) {
      chart.clear();
      return;
    }

    chart.setOption({
      animation: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      animationDuration: 220,
      animationDurationUpdate: 180,
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'item',
        backgroundColor: '#f1f8ff',
        borderColor: '#006cb8',
        textStyle: { color: '#082f56', fontSize: 12 },
        formatter: (params: { name: string; value: number; percent: number }) => {
          return `<strong>${params.name}</strong><br/>${numberFmt.format(params.value)} (${params.percent.toFixed(1)}%)`;
        },
      },
      legend: {
        orient: 'horizontal',
        bottom: 0,
        type: 'scroll',
        pageIconColor: '#006cb8',
        pageIconInactiveColor: '#a6aca4',
        textStyle: { color: '#2e698d', fontSize: 11 },
        itemWidth: 10,
        itemHeight: 10,
      },
      series: [
        {
          name: dimension,
          type: 'pie',
          radius: ['42%', '66%'],
          center: ['50%', '42%'],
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
            scale: true,
            scaleSize: 5,
            label: {
              show: true,
              formatter: '{b}: {d}%',
              fontSize: 11,
              fontWeight: 600,
              color: '#082f56',
            },
          },
          animationType: 'expansion',
          animationEasing: 'cubicOut',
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
  {:else if loading}
    <div class="chart-status" role="status">Memuat sebaran…</div>
    <div class="chart-container hidden" aria-hidden="true" bind:this={chartEl}></div>
  {:else if !hasData}
    <div class="chart-status" role="status">Belum ada data untuk ditampilkan.</div>
    <div class="chart-container hidden" aria-hidden="true" bind:this={chartEl}></div>
  {:else}
    <div class="chart-container" role="img" aria-label={`Diagram donat ${dimension}, menampilkan hingga tujuh kategori dengan proporsi dan jumlah. Gunakan legenda untuk meninjau kategori.`} bind:this={chartEl}></div>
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

  .chart-container.hidden { display: none; }

  .chart-status {
    display: grid;
    place-content: center;
    min-width: 0;
    min-height: 250px;
    padding: 1rem;
    color: var(--text-secondary);
    text-align: center;
    background: var(--bg-subtle);
    border-radius: var(--radius-sm, 7px);
    font-size: 0.875rem;
  }

  .card-error {
    color: var(--error);
    font-size: 0.8125rem;
    padding: 1rem;
    text-align: center;
  }
</style>
