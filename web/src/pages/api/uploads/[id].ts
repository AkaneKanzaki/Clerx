import type { APIRoute } from 'astro';
import { apiError, serviceStream } from '../../../lib/api/service';

export const prerender = false;

const uploadIdPattern = /^[a-f0-9]{32}$/;

const forward: APIRoute = async ({ params, request }) => {
  const id = params.id;
  if (typeof id !== 'string' || !uploadIdPattern.test(id)) return apiError(400, 'Invalid upload ID');
  return serviceStream(`/api/uploads/${encodeURIComponent(id)}`, request);
};

export const GET = forward;
export const HEAD = forward;
export const PATCH = forward;
export const DELETE = forward;
export const OPTIONS = forward;
