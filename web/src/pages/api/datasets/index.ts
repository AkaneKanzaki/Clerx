import type { APIRoute } from 'astro';
import { datasetSummarySchema } from '@sistem-informasi/shared';
import { apiError, serviceRequest } from '../../../lib/api/service';

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const response = await serviceRequest('/api/datasets/active', {}, request);
  if (!response.ok) return response;
  const parsed = datasetSummarySchema.safeParse(await response.json());
  return parsed.success
    ? Response.json([parsed.data], { headers: { 'cache-control': 'no-store' } })
    : apiError(502, 'Invalid data service response');
};
