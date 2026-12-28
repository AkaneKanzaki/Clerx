import type { APIRoute } from 'astro';
import { apiError, proxyJson } from '../../../lib/api/service';

export const prerender = false;

const ALLOWED_ADMIN_ROUTES: Record<string, string[]> = {
  'settings': ['GET', 'PUT'],
  'mask': ['GET', 'PUT'],
  'analysis-metrics': ['GET', 'PUT'],
  'backups': ['GET', 'POST', 'DELETE'],
};

async function proxy(context: Parameters<APIRoute>[0]): Promise<Response> {
  const route = context.params.route ?? '';
  const method = context.request.method.toUpperCase();

  // Handle datasets/:datasetId
  const dsSub = /^datasets\/([a-zA-Z0-9_-]+)$/.exec(route);
  if (dsSub) {
    if (method === 'DELETE') {
      return proxyJson(`/api/admin/datasets/${encodeURIComponent(dsSub[1])}`, context.request);
    }
    return apiError(405, 'Method not allowed');
  }

  const allowed = ALLOWED_ADMIN_ROUTES[route];
  if (!allowed || !allowed.includes(method)) {
    return apiError(404, 'Admin route not found');
  }

  return proxyJson(`/api/admin/${route}${context.url.search}`, context.request);
}

export const GET: APIRoute = proxy;
export const POST: APIRoute = proxy;
export const PUT: APIRoute = proxy;
export const DELETE: APIRoute = proxy;
