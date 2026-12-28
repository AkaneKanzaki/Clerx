import type { QueryFilter, QuerySpec, RowsRequest } from '@sistem-informasi/shared';

export type Grain = 'day' | 'month';
export type TabId = 'bulanan' | 'harian' | 'detail' | 'insight' | 'chart' | 'tabel';

export interface DashboardUrlState {
  tab: TabId;
  grain: Grain;
  from: string;
  to: string;
  filters: QueryFilter[];
  measures: QuerySpec['measures'];
  groupBy: string[];
  view?: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function digits(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export function defaultRange(grain: Grain): { from: string; to: string } {
  const to = todayIso();
  const currYear = Number(to.slice(0, 4)) || 2026;
  if (grain === 'month') {
    const from = `${currYear - 1}-01-01`;
    const maxTo = `${currYear + 1}-12-31`;
    return { from, to: maxTo };
  }
  return { from: isoDaysAgo(60), to };
}

export function readDashboardUrl(params: URLSearchParams): DashboardUrlState {
  const tabRaw = params.get('tab');
  let tab: TabId = 'bulanan';
  if (tabRaw === 'detail' || tabRaw === 'tabel') tab = 'detail';
  else if (tabRaw === 'insight') tab = 'insight';
  else if (tabRaw === 'harian') tab = 'harian';
  else if (tabRaw === 'bulanan' || tabRaw === 'chart') tab = 'bulanan';
  const grainRaw = params.get('grain');
  const grain: Grain = grainRaw === 'day' || tabRaw === 'harian' ? 'day' : 'month';
  const range = defaultRange(grain);
  const fromRaw = params.get('from');
  const toRaw = params.get('to');
  const from = fromRaw && ISO_DATE.test(fromRaw) ? fromRaw : range.from;
  const to = toRaw && ISO_DATE.test(toRaw) ? toRaw : range.to;
  const filters = parseJson<QueryFilter[]>(params.get('filters'), []);
  const measures = parseJson<QuerySpec['measures']>(params.get('measures'), []);
  const groupBy = parseJson<string[]>(params.get('groupBy'), []);
  const view = params.get('view') ?? undefined;
  return { tab, grain, from: from <= to ? from : to, to: from <= to ? to : from, filters, measures, groupBy, view };
}

export function writeDashboardUrl(state: Partial<DashboardUrlState>, mode: 'push' | 'replace' = 'replace'): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  if (state.tab) params.set('tab', state.tab);
  if (state.grain) params.set('grain', state.grain);
  if (state.from) params.set('from', state.from);
  if (state.to) params.set('to', state.to);
  if (state.filters) params.set('filters', state.filters.length ? JSON.stringify(state.filters) : '');
  if (state.measures) params.set('measures', state.measures.length ? JSON.stringify(state.measures) : '');
  if (state.groupBy) params.set('groupBy', state.groupBy.length ? JSON.stringify(state.groupBy) : '');
  if (state.view !== undefined) params.set('view', state.view);
  for (const [key, value] of [...params.entries()]) {
    if (value === '') params.delete(key);
  }
  const next = `${window.location.pathname}${params.size ? `?${params.toString()}` : ''}`;
  if (mode === 'push') window.history.pushState(null, '', next);
  else window.history.replaceState(null, '', next);
}

export function onUrlPop(callback: (params: URLSearchParams) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = () => callback(new URLSearchParams(window.location.search));
  window.addEventListener('popstate', handler);
  return () => window.removeEventListener('popstate', handler);
}

export function buildQuerySpec(dataset: string, state: DashboardUrlState): QuerySpec {
  const from = (state.from && ISO_DATE.test(state.from)) ? state.from : '2020-01-01';
  const to = (state.to && ISO_DATE.test(state.to)) ? state.to : '2030-12-31';
  const rawMeasures = state.measures && state.measures.length ? state.measures : [{ fn: 'count' as const, as: 'rows' }];
  const measures = rawMeasures.map((m) => ({
    fn: m.fn,
    col: m.col,
    as: m.as || (m as { alias?: string }).alias || m.col || 'rows',
  }));

  return {
    dataset,
    grain: state.grain || 'month',
    range: { from: from <= to ? from : to, to: from <= to ? to : from },
    measures,
    groupBy: state.groupBy || [],
    filters: state.filters || [],
    limit: 5000,
  };
}

export function buildRowsRequest(params: URLSearchParams): RowsRequest {
  const cursorValue = params.get('cursorValue');
  const cursorRid = params.get('cursorRid');
  const sortCol = params.get('sortCol');
  const sortDir = params.get('sortDir');
  const request: RowsRequest = {
    limit: digits(params.get('limit'), 100, 1, 200),
    filters: parseJson<QueryFilter[]>(params.get('filters'), []),
  };
  if (cursorValue !== null && cursorRid !== null && /^\d+$/.test(cursorRid)) {
    let value: string | number | boolean | null = cursorValue;
    const numeric = Number(cursorValue);
    if (cursorValue !== '' && Number.isFinite(numeric) && String(numeric) === cursorValue) value = numeric;
    else if (cursorValue === 'true' || cursorValue === 'false') value = cursorValue === 'true';
    else if (cursorValue === 'null') value = null;
    request.cursor = { value, rid: Number(cursorRid) };
  }
  if (sortCol) {
    request.sort = { col: sortCol, direction: sortDir === 'desc' ? 'desc' : 'asc' };
  }
  return request;
}

export function writeRowsUrl(request: RowsRequest, mode: 'push' | 'replace' = 'replace'): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  params.delete('cursorValue');
  params.delete('cursorRid');
  params.set('limit', String(request.limit ?? 100));
  params.set('filters', request.filters?.length ? JSON.stringify(request.filters) : '');
  if (request.sort) {
    params.set('sortCol', request.sort.col);
    params.set('sortDir', request.sort.direction ?? 'asc');
  } else {
    params.delete('sortCol');
    params.delete('sortDir');
  }
  if (request.cursor) {
    params.set('cursorValue', request.cursor.value === null ? 'null' : String(request.cursor.value));
    params.set('cursorRid', String(request.cursor.rid));
  }
  for (const [key, value] of [...params.entries()]) {
    if (value === '') params.delete(key);
  }
  const next = `${window.location.pathname}${params.size ? `?${params.toString()}` : ''}`;
  if (mode === 'push') window.history.pushState(null, '', next);
  else window.history.replaceState(null, '', next);
}
