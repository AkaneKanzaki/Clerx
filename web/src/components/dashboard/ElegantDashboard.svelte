<script lang="ts">
  import type { DashboardMonth } from '../../lib/api/dashboard.server';

  let { monthly }: { monthly: DashboardMonth[] } = $props();
  let period = $state('');
  const visible = $derived(period ? monthly.filter(row => row.period === period) : monthly);
  const measures = [
    { label: 'Honor', filled: 'honorFilled', missing: 'honorMissing' },
    { label: 'Uang saku', filled: 'allowanceFilled', missing: 'allowanceMissing' },
  ] as const;
  const format = new Intl.NumberFormat('id-ID');
</script>

<div class="toolbar">
  <p>Jumlah catatan menurut kelengkapan data.</p>
  <label>Periode <select bind:value={period} data-testid="period-filter">
    <option value="">Semua periode</option>
    {#each monthly as row}<option value={row.period}>{row.period}</option>{/each}
  </select></label>
</div>
<div class="charts" data-testid="dashboard-charts" aria-live="polite">
  {#each measures as measure}
    {@const filled = visible.reduce((sum, row) => sum + row[measure.filled], 0)}
    {@const missing = visible.reduce((sum, row) => sum + row[measure.missing], 0)}
    <section>
      <h3>{measure.label}</h3>
      <dl><div><dt>Terisi</dt><dd data-testid={measure.filled}>{format.format(filled)}</dd></div>
        <div><dt>Belum terisi</dt><dd data-testid={measure.missing}>{format.format(missing)}</dd></div></dl>
      <div class="bar" class:empty={filled + missing === 0} aria-hidden="true"><span style:width={`${filled + missing ? 100 * filled / (filled + missing) : 0}%`}></span></div>
      <table><caption>Catatan per periode · {measure.label}</caption>
        <thead><tr><th scope="col">Periode</th><th scope="col">Terisi</th><th scope="col">Belum terisi</th></tr></thead>
        <tbody>{#each visible as row}<tr><th scope="row">{row.period}</th><td>{format.format(row[measure.filled])}</td><td>{format.format(row[measure.missing])}</td></tr>{/each}</tbody>
      </table>
    </section>
  {/each}
</div>
<style>
  .toolbar, label { display:flex; align-items:center; gap:.75rem; flex-wrap:wrap; }
  .toolbar { justify-content:space-between; margin:1rem 0 1.5rem; }
  select { font:inherit; color:inherit; padding:.6rem; background:var(--bg-surface); border:1px solid #879991; border-radius:.4rem; }
  .charts { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%, 22rem),1fr)); gap:1rem; }
  section { background:var(--bg-surface); border:1px solid #cdd9d3; border-radius:.8rem; padding:clamp(1rem,3vw,2rem); min-width:0; }
  h3 { font-size:1.4rem; margin:0; }
  dl { display:flex; flex-wrap:wrap; gap:2rem; margin:1.5rem 0 .75rem; }
  dt::before { content:''; display:inline-block; width:.65rem; height:.65rem; background:#17644b; border-radius:50%; margin-right:.4rem; }
  dl div+div dt::before { background:#bf812c; }
  dd { margin:0; font-weight:700; font-size:2rem; }
  .bar { height:.85rem; background:#bf812c; border-radius:.4rem; overflow:hidden; }
  .bar.empty { background:#dbe1de; }
  .bar span { display:block; height:100%; background:#17644b; }
  table { margin-top:2rem; width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
  caption { text-align:left; font-weight:600; padding-bottom:.6rem; }
  th, td { padding:.55rem .15rem; border-bottom:1px solid #dbe1de; text-align:right; overflow-wrap:anywhere; }
  th:first-child { text-align:left; }
</style>
