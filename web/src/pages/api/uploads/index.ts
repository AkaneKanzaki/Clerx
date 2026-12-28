import type { APIRoute } from 'astro';
import { serviceStream } from '../../../lib/api/service';

export const prerender = false;

const forward: APIRoute = async ({ request }) => serviceStream('/api/uploads', request);

export const POST = forward;
export const OPTIONS = forward;
