import type { APIRoute } from 'astro';
import { datasetSummarySchema } from '@sistem-informasi/shared';
import { apiError, serviceRequest, validDatasetId } from '../../../lib/api/service';

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
  const id = validDatasetId(params.id);
  if (!id) return apiError(400, 'Invalid dataset ID');
  const response = await serviceRequest(`/api/datasets/${encodeURIComponent(id)}`, {}, request);
  if (!response.ok) return response;
  const parsed = datasetSummarySchema.safeParse(await response.json());
  return parsed.success
    ? Response.json(parsed.data, { headers: { 'cache-control': 'no-store' } })
    : apiError(502, 'Invalid data service response');
};
