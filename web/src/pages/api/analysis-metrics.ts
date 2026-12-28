import type { APIRoute } from 'astro';
import type { AnalysisMetricConfig } from '@sistem-informasi/shared';
import { apiError, serviceRequest } from '../../lib/api/service';

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const response = await serviceRequest('/api/analysis-metrics', {}, request);
  if (!response.ok) return response;
  const config = await response.json() as AnalysisMetricConfig;
  if (!Array.isArray(config.columns) || !Array.isArray(config.available)) return apiError(502, 'Invalid data service response');
  return Response.json(config, { headers: { 'cache-control': 'no-store' } });
};
