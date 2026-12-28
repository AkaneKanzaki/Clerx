import { createService } from './server.js';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}
async function main(): Promise<void> {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = intEnv('PORT', 4000);
  const origin = process.env.APP_ORIGIN?.trim() || undefined;
  const service = await createService({
    directory: process.env.DATA_DIR?.trim() || './data',
    memoryLimit: process.env.DUCKDB_MEMORY_LIMIT?.trim() || '1GB',
    threads: intEnv('DUCKDB_THREADS', 2),
    origin,
    maxUploadBytes: intEnv('MAX_UPLOAD_BYTES', 104857600),
    maxWorkBytes: intEnv('MAX_WORK_BYTES', 1073741824),
    maxQueuedJobs: intEnv('MAX_QUEUED_JOBS', 8),
    retentionHours: intEnv('RETENTION_HOURS', 24),
  });
  const server = service.app.listen(port, host, () => {
    console.log(`clerx-data-service listening on http://${host}:${port}`);
  });
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`Received ${signal}, shutting down`);
    server.close(async () => {
      await service.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 15000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
