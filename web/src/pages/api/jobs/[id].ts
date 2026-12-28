import type { APIRoute } from 'astro';
import { jobStatusSchema } from '@sistem-informasi/shared';
import { apiError, proxyJson, serviceRequest, validResourceId } from '../../../lib/api/service';

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
  const id = validResourceId(params.id);
  if (!id) return apiError(400, 'Invalid job ID');
  const response = await serviceRequest(`/api/jobs/${encodeURIComponent(id)}`, {}, request);
  if (!response.ok) return response;
  const parsed = jobStatusSchema.safeParse(await response.json());
  return parsed.success
    ? Response.json(parsed.data, { headers: { 'cache-control': 'no-store' } })
    : apiError(502, 'Invalid data service response');
};

export const DELETE: APIRoute = async ({ params, request }) => {
  const id = validResourceId(params.id);
  if (!id) return apiError(400, 'Invalid job ID');
  return proxyJson(`/api/jobs/${encodeURIComponent(id)}`, request);
};
