import type { APIRoute } from 'astro';
import { importConfirmSchema } from '@sistem-informasi/shared';
import { apiError, proxyJson, validDatasetId } from '../../../../../lib/api/service';

export const prerender = false;

export const POST: APIRoute = async ({ params, request }) => {
  const id = validDatasetId(params.id);
  if (!id) return apiError(400, 'Invalid dataset ID');
  return proxyJson(`/api/datasets/${encodeURIComponent(id)}/imports`, request, importConfirmSchema);
};
