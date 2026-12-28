import { getSecret } from 'astro:env/server';
import { z } from 'zod';

const count = z.int().nonnegative();
const month = z.object({
  period: z.string().min(1), honorFilled: count, honorMissing: count,
  allowanceFilled: count, allowanceMissing: count,
});
export type DashboardMonth = z.infer<typeof month>;
const payload = z.union([
  z.object({ report: z.null() }),
  z.object({ report: z.object({ name: z.string() }), monthly: z.array(month) }),
]);

export async function loadDashboard(role: string) {
  const token = getSecret('CLERX_DASHBOARD_TOKEN');
  const url = new URL(getSecret('CLERX_DASHBOARD_URL') ?? 'http://127.0.0.1:4100/dashboard');
  if (!token?.trim() || !['viewer', 'editor', 'admin'].includes(role) || url.protocol !== 'http:' ||
      !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) {
    throw new Error('Dashboard configuration unavailable');
  }
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, 'X-Clerx-Role': role, accept: 'application/json' },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Dashboard unavailable');
  return payload.parse(await response.json());
}
