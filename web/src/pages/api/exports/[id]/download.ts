import type { APIRoute } from 'astro';
import { apiError, serviceStream, validResourceId } from '../../../../lib/api/service';

export const prerender = false;

export const GET: APIRoute = async ({ params, request }) => {
  const id = validResourceId(params.id);
  if (!id) return apiError(400, 'Invalid export ID');
  return serviceStream(`/api/exports/${encodeURIComponent(id)}/download`, request);
};
