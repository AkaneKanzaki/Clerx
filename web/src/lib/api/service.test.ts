import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceRequest, serviceStream } from './service';

describe('same-origin service proxy', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not forward the browser origin to the loopback JSON service', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('origin')).toBeNull();
      expect(headers.get('content-type')).toBe('application/json');
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    const browserRequest = new Request('http://web.example.test/api/datasets/active', {
      headers: { origin: 'http://teammate-host.example.test:8080', 'content-type': 'application/json' },
    });
    const response = await serviceRequest('/api/datasets/active', {
      headers: { origin: 'http://stale-config.example.test:8080' },
    }, browserRequest);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not forward the browser origin with Tus byte streams', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('origin')).toBeNull();
      return new Response(null, { status: 204, headers: { 'upload-offset': '0' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const browserRequest = new Request('http://web.example.test/api/uploads', {
      method: 'POST',
      headers: { origin: 'http://teammate-host.example.test:8080', 'upload-length': '0' },
    });
    const response = await serviceStream('/api/uploads', browserRequest);

    expect(response.status).toBe(204);
    expect(response.headers.get('upload-offset')).toBe('0');
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
