/**
 * Same-origin browser API client.
 *
 * Every call goes to `/api/**` on this origin.
 * The BFF normalises failures to `{ error: string }`.
 */

export interface ApiErrorPayload {
  error: string;
  details?: unknown;
}

export class ApiError extends Error {
  readonly status: number;
  readonly details: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

async function readError(res: Response): Promise<ApiErrorPayload> {
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      const body = (await res.json()) as Partial<ApiErrorPayload> & { message?: unknown };
      const message =
        typeof body.error === 'string' && body.error.length > 0
          ? body.error
          : typeof body.message === 'string' && body.message.length > 0
            ? body.message
            : `Permintaan gagal (${res.status})`;
      return { error: message, details: body.details };
    } catch {
      /* fall through */
    }
  }
  const text = await res.text().catch(() => '');
  return { error: text.trim() || `Permintaan gagal (${res.status})` };
}

export interface ApiFetchOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
}

export async function apiFetch<T = unknown>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { body, ...rest } = options;
  const method = (rest.method ?? 'GET').toUpperCase();
  const headers = new Headers(rest.headers);
  headers.set('Accept', 'application/json');

  let payload: BodyInit | undefined;

  if (body !== undefined && body !== null) {
    if (body instanceof FormData || body instanceof Blob) {
      payload = body;
    } else if (typeof body === 'string') {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      payload = body;
    } else {
      headers.set('Content-Type', 'application/json');
      payload = JSON.stringify(body);
    }
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...rest,
      method,
      headers,
      body: payload,
    });
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
    throw new ApiError(0, 'Tidak dapat menghubungi layanan data.');
  }

  if (!res.ok) {
    const parsed = await readError(res);
    throw new ApiError(res.status, parsed.error, parsed.details);
  }

  if (res.status === 204 || res.status === 205) return undefined as T;

  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}

/** Human readable message for a caught error. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'Terjadi kesalahan yang tidak dikenal.';
}

export function isAbort(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}

/** Callable trailing debounce with an explicit cancel. */
export interface Debounced<A extends unknown[]> {
  (...args: A): void;
  cancel(): void;
}

import { deferred } from '../deferred.js';

/** Trailing debounce. */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, delay = 150): Debounced<A> {
  let timer: number | undefined;
  const wrapped: Debounced<A> = (...args: A) => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, delay);
  };
  wrapped.cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return wrapped;
}

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = deferred<void>();
  setTimeout(() => resolve(undefined), ms);
  return promise;
}
