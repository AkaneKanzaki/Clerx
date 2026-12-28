import type { APIRoute } from 'astro';
import { importPreviewOptionsSchema } from '@sistem-informasi/shared';
import { apiError, proxyJson } from '../../../lib/api/service';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return apiError(400, 'Invalid JSON');
  }
  if (payload === null || typeof payload !== 'object' || !('uploadId' in payload)) return apiError(400, 'Invalid request');
  if (typeof payload.uploadId !== 'string') return apiError(400, 'Invalid request');
  const parsed = importPreviewOptionsSchema.safeParse('options' in payload ? payload.options ?? {} : {});
  if (!parsed.success) {
    const message = parsed.error.issues.map(i => i.message).filter(Boolean).join(', ');
    return apiError(400, message || 'Invalid request');
  }
  return proxyJson('/api/imports/preview', request, undefined, { uploadId: payload.uploadId, options: parsed.data });
};
