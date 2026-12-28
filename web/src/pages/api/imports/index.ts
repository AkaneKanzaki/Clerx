import type { APIRoute } from 'astro';
import { importConfirmSchema } from '@sistem-informasi/shared';
import { proxyJson } from '../../../lib/api/service';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  return proxyJson('/api/imports', request, importConfirmSchema);
};
