<script lang="ts">

  interface ImportReceiptData {
    datasetId: string;
    datasetName: string;
    mode: 'replace' | 'append' | 'upsert';
    rowsInserted: number;
    rowsUpdated: number;
    rowsAccepted: number;
    rowsRejected: number;
    rowCount: number;
    dateColumn: string | null;
    completedAt: string;
  }

  interface Props {
    targetDatasetId: string;
    targetDatasetName: string;
    confirming?: boolean;
  }

  let { targetDatasetId, targetDatasetName, confirming = $bindable(false) }: Props = $props();
  const number = new Intl.NumberFormat('id-ID');
  let receipt = $state<ImportReceiptData | null>(null);

  $effect(() => {
    const datasetId = targetDatasetId;
    try {
      const raw = localStorage.getItem('clerx:last-import-receipt:v1');
      if (!raw) { receipt = null; return; }
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') { receipt = null; return; }
      const candidate = parsed as Partial<ImportReceiptData>;
      const completedAt = Date.parse(candidate.completedAt ?? '');
      const counts = [candidate.rowsInserted, candidate.rowsUpdated, candidate.rowsAccepted, candidate.rowsRejected, candidate.rowCount];
      const isValid = candidate.datasetId === datasetId
        && typeof candidate.datasetName === 'string'
        && (candidate.mode === 'replace' || candidate.mode === 'append' || candidate.mode === 'upsert')
        && counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        && (candidate.dateColumn === null || typeof candidate.dateColumn === 'string')
        && Number.isFinite(completedAt)
        && completedAt <= Date.now()
        && Date.now() - completedAt <= 24 * 60 * 60 * 1000;
      receipt = isValid ? candidate as ImportReceiptData : null;
    } catch {
      receipt = null;
    }
  });

  function dismiss() {
    if (confirming) return;
    try { localStorage.removeItem('clerx:last-import-receipt:v1'); } catch { /* Keep the visible receipt even if storage is unavailable. */ }
    receipt = null;
  }
</script>

{#if receipt}
  <section class="surface import-receipt" aria-labelledby="import-receipt-title" aria-live="polite">
    <div class="receipt-copy">
      <p class="eyebrow">IMPOR SELESAI</p>
      <h2 id="import-receipt-title">{targetDatasetName || receipt.datasetName}</h2>
      <p class="receipt-total">{number.format(receipt.rowCount)} <span>baris saat ini tersedia</span></p>
      <div class="receipt-counts" aria-label="Ringkasan hasil impor">
        <span><strong>{number.format(receipt.rowsAccepted)}</strong> diterima</span>
        <span><strong>{number.format(receipt.rowsInserted)}</strong> baru</span>
        <span><strong>{number.format(receipt.rowsUpdated)}</strong> diperbarui</span>
        {#if receipt.rowsRejected > 0}<span class="receipt-rejected"><strong>{number.format(receipt.rowsRejected)}</strong> ditolak</span>{/if}
      </div>
      <p class="receipt-meta">{receipt.mode === 'replace' ? 'Ganti data' : receipt.mode === 'append' ? 'Tambah baris' : 'Perbarui atau tambah'}{receipt.dateColumn ? ` · Sumbu grafik: ${receipt.dateColumn}` : ''}</p>
    </div>
    <button class="receipt-close" type="button" aria-label="Tutup ringkasan impor" disabled={confirming} onclick={dismiss}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
    </button>
  </section>
{/if}

<style>
  .import-receipt { position: relative; display: flex; align-items: flex-start; justify-content: space-between; gap: 1.25rem; padding: 1rem; border-color: var(--border); background: var(--bg-surface); }
  .receipt-copy { min-width: 0; }
  .receipt-copy h2 { margin: 0.25rem 0 0.3rem; font-size: 1.3rem; line-height: 1.3; overflow-wrap: anywhere; }
  .receipt-total { margin: 0; font-variant-numeric: tabular-nums; font-size: 1.2rem; font-weight: 700; }
  .receipt-total span { color: var(--text-muted); font-size: 0.84rem; font-weight: 500; }
  .receipt-counts { display: flex; flex-wrap: wrap; gap: 0.35rem 1rem; margin-top: 0.55rem; color: var(--text-muted); font-size: 0.82rem; }
  .receipt-counts strong { color: var(--text-main); font-variant-numeric: tabular-nums; }
  .receipt-counts .receipt-rejected, .receipt-counts .receipt-rejected strong { color: var(--error); }
  .receipt-meta { margin: 0.45rem 0 0; color: var(--text-muted); font-size: 0.79rem; overflow-wrap: anywhere; }
  .receipt-close { display: grid; flex: none; place-items: center; width: 2.625rem; height: 2.625rem; border: 1px solid var(--border); border-radius: 50%; background: var(--bg-surface); color: var(--text-secondary); cursor: pointer; }
  .receipt-close:hover:not(:disabled) { background: var(--bg-subtle); color: var(--text-main); }
  .receipt-close:focus-visible { outline: 2px solid var(--primary); outline-offset: 3px; }
  .receipt-close:disabled { opacity: 0.5; cursor: not-allowed; }
  .receipt-close svg { width: 1rem; height: 1rem; }
  @media (max-width: 480px) {
    .import-receipt { gap: 0.6rem; padding: 0.85rem; }
    .receipt-total { display: grid; gap: 0.15rem; }
    .receipt-counts { gap: 0.4rem 0.65rem; }
  }
  .receipt-copy { min-width: 0; }
  .receipt-copy h2 { margin: 0.25rem 0 0.3rem; font-size: clamp(1.1rem, 2.2vw, 1.45rem); line-height: 1.3; overflow-wrap: anywhere; }
  .receipt-total { margin: 0; font-variant-numeric: tabular-nums; font-size: 1.2rem; font-weight: 700; }
  .receipt-total span { color: var(--text-muted); font-size: 0.84rem; font-weight: 500; }
  .receipt-counts { display: flex; flex-wrap: wrap; gap: 0.35rem 1rem; margin-top: 0.55rem; color: var(--text-muted); font-size: 0.82rem; }
  .receipt-counts strong { color: var(--text-main); font-variant-numeric: tabular-nums; }
  .receipt-counts .receipt-rejected, .receipt-counts .receipt-rejected strong { color: var(--error); }
  .receipt-meta { margin: 0.45rem 0 0; color: var(--text-muted); font-size: 0.79rem; }
  .receipt-close { display: grid; flex: none; place-items: center; width: 2.5rem; height: 2.5rem; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-surface); color: var(--text-secondary); cursor: pointer; }
  .receipt-close:hover:not(:disabled) { border-color: var(--primary-border); color: var(--primary); }
  .receipt-close:disabled { opacity: 0.5; cursor: wait; }
  .receipt-close svg { width: 1rem; height: 1rem; }
</style>
