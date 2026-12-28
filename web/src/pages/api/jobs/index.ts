import type { APIRoute } from 'astro';
import { jobStatusSchema } from '@sistem-informasi/shared';
import { apiError, serviceRequest } from '../../../lib/api/service';

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const response = await serviceRequest('/api/jobs', {}, request);
  if (!response.ok) return response;
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) return apiError(502, 'Invalid data service response');
  const parsed = [];
  for (const item of payload) {
    const job = jobStatusSchema.safeParse(item);
    if (!job.success) return apiError(502, 'Invalid data service response');
    parsed.push(job.data);
  }
  return Response.json(parsed, { headers: { 'cache-control': 'no-store' } });
};
