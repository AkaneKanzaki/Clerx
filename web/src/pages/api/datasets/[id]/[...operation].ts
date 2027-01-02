import type { APIRoute } from 'astro';
import {
  bulkDeleteSchema,
  bulkEditSchema,
  exportRequestSchema,
  querySpecSchema,
  restoreSchema,
  rollbackSchema,
  rowEditSchema,
} from '@sistem-informasi/shared';
import {
  apiError,
  proxyJson,
  serviceStream,
  validDatasetId,
  validResourceId,
  validRowsQuery,
} from '../../../../lib/api/service';

export const prerender = false;

type Schema = NonNullable<Parameters<typeof proxyJson>[2]>;

function target(operation: string, method: string): { path: string; schema?: Schema } | null {
  if (operation === 'query') return method === 'POST' ? { path: 'query', schema: querySpecSchema } : null;
  if (operation === 'rows') return method === 'GET' ? { path: 'rows' } : null;
  if (operation === 'columns') return method === 'POST' ? { path: 'columns' } : null;
  if (operation === 'rows/count') return method === 'GET' ? { path: 'rows/count' } : null;
  if (operation === 'overview') return method === 'GET' ? { path: 'overview' } : null;
  const row = /^rows\/(.+)$/.exec(operation);
  if (row) {
    if (method === 'PATCH') {
      const rowId = validResourceId(row[1]);
      return rowId ? { path: `rows/${encodeURIComponent(rowId)}`, schema: rowEditSchema } : null;
    }
    if (method === 'POST' && row[1] === 'bulk-update') return { path: 'rows/bulk-update', schema: bulkEditSchema };
    if (method === 'POST' && row[1] === 'bulk-delete') return { path: 'rows/bulk-delete', schema: bulkDeleteSchema };
    return null;
  }
  if (operation === 'restore') return method === 'POST' ? { path: 'restore', schema: restoreSchema } : null;
  if (operation === 'versions') return method === 'GET' ? { path: 'versions' } : null;
  if (operation.startsWith('versions/') && method === 'DELETE') {
    const versionId = validResourceId(operation.slice('versions/'.length));
    return versionId ? { path: `versions/${encodeURIComponent(versionId)}` } : null;
  }
  if (operation === 'rollback') return method === 'POST' ? { path: 'rollback', schema: rollbackSchema } : null;
  if (operation === 'compact') return method === 'POST' ? { path: 'compact' } : null;
  if (operation === 'audit') return method === 'GET' ? { path: 'audit' } : null;
  if (operation === 'views') return method === 'GET' || method === 'POST' ? { path: 'views' } : null;
  if (operation.startsWith('views/')) {
    const view = operation.slice('views/'.length);
    return method === 'DELETE' && view && !view.includes('/')
      ? { path: `views/${encodeURIComponent(view)}` }
      : null;
  }
  if (operation === 'exports') {
    if (method === 'GET') return { path: 'exports' };
    if (method === 'POST') return { path: 'exports', schema: exportRequestSchema };
    return null;
  }
  if (operation === 'insights') return method === 'GET' ? { path: 'insights' } : null;
  return null;
}

async function proxy(context: Parameters<APIRoute>[0]) {
  const id = validDatasetId(context.params.id);
  const operation = context.params.operation;
  if (!id || !operation) return apiError(400, 'Invalid route');
  if (operation === 'changes' && context.request.method === 'GET') {
    return serviceStream(`/api/datasets/${encodeURIComponent(id)}/changes`, context.request);
  }
  const match = target(operation, context.request.method);
  if (!match) return apiError(404, 'Not found');
  if (match.path === 'rows' && !validRowsQuery(context.url.searchParams)) return apiError(400, 'Invalid request');
  return proxyJson(`/api/datasets/${encodeURIComponent(id)}/${match.path}${context.url.search}`, context.request, match.schema);
}

export const GET: APIRoute = proxy;
export const POST: APIRoute = proxy;
export const PATCH: APIRoute = proxy;
export const DELETE: APIRoute = proxy;
