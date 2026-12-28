import type { APIRoute } from 'astro';
import { apiError, proxyJson, validDatasetId, validResourceId } from '../../../../../../lib/api/service';

export const prerender = false;

export const POST: APIRoute = async ({ params, request }) => {
  const id = validDatasetId(params.id);
  if (!id) return apiError(400, 'Invalid dataset ID');
  const job = validResourceId(params.job);
  if (!job) return apiError(400, 'Invalid job ID');
  return proxyJson(
    `/api/datasets/${encodeURIComponent(id)}/imports/${encodeURIComponent(job)}/dry-run`,
    request,
  );
};
