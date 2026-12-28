import { datasetIdParamSchema, jobIdParamSchema, rowsRequestSchema } from '@sistem-informasi/shared';

const JSON_TIMEOUT_MS = 30_000;
type Schema = {
  safeParse(value: unknown):
    | { success: true; data: unknown }
    | { success: false; error: { issues: Array<{ message: string }> } };
};

const baseUrl = () => {
  const configured = process.env.DATA_SERVICE_URL ?? import.meta.env.DATA_SERVICE_URL;
  if (configured) return configured.replace(/\/$/, '');
  return 'http://localhost:4000';
};

export function apiError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
}

function requestHeaders(request: Request | undefined, init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('accept', 'application/json');
  headers.set('accept-encoding', 'identity');
  // Browser Origin belongs to the public web request. This is an internal BFF
  // hop to a loopback service, whose configured origin can differ by hostname.
  headers.delete('origin');
  if (request) {
    for (const name of ['content-type']) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
  }
  return headers;
}

function responseHeaders(response: Response, json: boolean): Headers {
  const headers = new Headers();
  for (const name of [
    'content-type', 'content-disposition', 'content-language', 'content-range', 'accept-ranges',
    'retry-after', 'www-authenticate', 'allow', 'etag', 'last-modified',
    'tus-resumable', 'tus-version', 'tus-extension', 'tus-max-size',
    'upload-offset', 'upload-length', 'upload-metadata', 'upload-expires', 'upload-defer-length',
  ]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // Fetch decodes compressed responses. Never send their encoded byte length or encoding.
  if (!json && !response.headers.has('content-encoding')) {
    const length = response.headers.get('content-length');
    if (length !== null) headers.set('content-length', length);
  }
  headers.set('cache-control', 'no-store');
  const location = response.headers.get('location');
  if (location) {
    const target = new URL(location, `${baseUrl()}/`);
    if (target.origin === new URL(baseUrl()).origin && target.pathname.startsWith('/api/')) {
      headers.set('location', `${target.pathname}${target.search}`);
    }
  }
  return headers;
}

function upstreamError(status: number): string {
  if (status === 401) return 'Authentication required';
  if (status === 403) return 'Access denied';
  if (status === 404) return 'Not found';
  if (status === 409) return 'Request conflicts with current state';
  if (status === 413) return 'Request too large';
  if (status === 429) return 'Too many requests';
  return status >= 500 ? 'Data service unavailable' : 'Request rejected';
}

async function jsonResponse(response: Response): Promise<Response> {
  const headers = responseHeaders(response, true);
  if ([204, 205, 304].includes(response.status)) return new Response(null, { status: response.status, headers });
  const isJson = /\bapplication\/(?:[\w.-]+\+)?json\b/i.test(response.headers.get('content-type') ?? '');
  if (!isJson || response.status >= 500) {
    await response.body?.cancel();
    headers.delete('content-disposition');
    return Response.json({ error: response.ok ? 'Invalid data service response' : upstreamError(response.status) }, { status: response.ok ? 502 : response.status, headers });
  }
  let payload: unknown;
  try { payload = await response.json(); }
  catch {
    return Response.json({ error: response.ok ? 'Invalid data service response' : upstreamError(response.status) }, { status: response.ok ? 502 : response.status, headers });
  }
  if (!response.ok) {
    let error: unknown;
    if (payload !== null && typeof payload === 'object' && 'error' in payload) error = payload.error;
    // Only the public error message crosses the boundary, never stack traces or SQL diagnostics.
    payload = { error: typeof error === 'string' ? error.replace(/https?:\/\/[^\s]+/gi, '[upstream]').slice(0, 2_000) : upstreamError(response.status) };
  }
  return Response.json(payload, { status: response.status, headers });
}

/** Server-only JSON transport. Timeout includes consuming the response, not just its headers. */
export async function serviceRequest(path: string, init: RequestInit = {}, request?: Request): Promise<Response> {
  const controller = new AbortController();
  const signals = [request?.signal, init.signal].filter((signal): signal is AbortSignal => !!signal);
  const abort = () => controller.abort();
  for (const signal of signals) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(abort, JSON_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl()}${path}`, {
      ...init, headers: requestHeaders(request, init.headers), signal: controller.signal, redirect: 'manual',
    });
    return await jsonResponse(response);
  } catch {
    return apiError(controller.signal.aborted ? 504 : 503, controller.signal.aborted ? 'Data service request cancelled or timed out' : 'Data service unavailable');
  } finally {
    clearTimeout(timer);
    for (const signal of signals) signal.removeEventListener('abort', abort);
  }
}

/** Byte-stream transport for tus and downloads. No timeout or request buffering. */
export async function serviceStream(path: string, request: Request): Promise<Response> {
  const headers = requestHeaders(request);
  headers.set('accept', '*/*');
  for (const name of [
    'content-type', 'content-length', 'content-encoding', 'tus-resumable', 'upload-length',
    'upload-offset', 'upload-metadata', 'upload-defer-length', 'upload-concat', 'upload-checksum',
    'range', 'if-range', 'if-none-match', 'if-modified-since',
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const hasBody = !['GET', 'HEAD'].includes(request.method) && request.body !== null;
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method, headers, redirect: 'manual', signal: request.signal,
    ...(hasBody ? { body: request.body, duplex: 'half' as const } : {}),
  };
  try {
    const response = await fetch(`${baseUrl()}${path}`, init);
    if (!response.ok && request.method !== 'HEAD') return await jsonResponse(response);
    const outgoing = responseHeaders(response, false);
    const noBody = request.method === 'HEAD' || [204, 205, 304].includes(response.status);
    if (noBody) await response.body?.cancel();
    return new Response(noBody ? null : response.body, { status: response.status, headers: outgoing });
  } catch {
    return apiError(503, 'Data service unavailable');
  }
}

export async function proxyJson(path: string, request: Request, schema?: Schema, bodyOverride?: unknown): Promise<Response> {
  let body: string | undefined;
  if (!['GET', 'HEAD'].includes(request.method)) {
    let input: unknown;
    if (bodyOverride !== undefined) {
      input = bodyOverride;
    } else {
      const text = await request.text().catch(() => '');
      if (text.trim().length > 0) {
        try { input = JSON.parse(text); }
        catch { return apiError(400, 'Invalid JSON'); }
      }
    }
    if (schema) {
      const parsed = schema.safeParse(input ?? {});
      if (!parsed.success) {
        const message = parsed.error.issues.map(i => i.message).filter(Boolean).join(', ');
        return apiError(400, message || 'Invalid request');
      }
      input = parsed.data;
    }
    if (input !== undefined) {
      body = JSON.stringify(input);
    }
  }
  return serviceRequest(path, {
    method: request.method, ...(body !== undefined ? { body, headers: { 'content-type': 'application/json' } } : {}),
  }, request);
}

/** Decode structured URL parameters before schema validation; never treat numeric limits as strings. */
export function validRowsQuery(search: URLSearchParams): boolean {
  try {
    const value: Record<string, unknown> = {};
    for (const key of ['cursor', 'sort', 'filters']) {
      const raw = search.get(key);
      if (raw !== null) value[key] = JSON.parse(raw);
    }
    const limit = search.get('limit');
    if (limit !== null) value.limit = /^\d+$/.test(limit) ? Number(limit) : NaN;
    return rowsRequestSchema.safeParse(value).success;
  } catch { return false; }
}

export function validDatasetId(id: string | undefined): string | null {
  const parsed = datasetIdParamSchema.safeParse({ id });
  return parsed.success ? parsed.data.id : null;
}

export function validResourceId(id: string | undefined): string | null {
  const parsed = jobIdParamSchema.safeParse({ id });
  return parsed.success ? parsed.data.id : null;
}
