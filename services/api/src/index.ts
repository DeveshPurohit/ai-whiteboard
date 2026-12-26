import http from 'node:http';
import { createDb, createMessageBus } from '@mirro/server-core';
import { processAiJob } from '@mirro/ai-worker';
import { createApiApp } from './app.js';

export { createApiApp } from './app.js';

async function main() {
  const db = await createDb();
  const bus = createMessageBus();
  const port = Number(process.env.API_PORT || 4000);

  // When running without Redis (single-node dev fallback), start the AI consumer in-process
  // so async AI jobs still execute seamlessly out of the box.
  let stopInlineWorker: (() => Promise<void>) | null = null;
  if (bus.kind === 'memory' || process.env.ENABLE_INLINE_AI_WORKER === 'true') {
    stopInlineWorker = await bus.startAiJobConsumer(async (envelope) => {
      await processAiJob(db, bus, envelope.jobId);
    });
    console.log('[api] inline AI worker consumer active');
  }

  const app = createApiApp({ db, bus });
  const server = http.createServer(app);

  server.listen(port, () => {
    console.log(
      `[api] listening on :${port} (db=${db.kind}, bus=${bus.kind}, evalHooks=${process.env.ENABLE_EVAL_HOOKS === 'true'})`
    );
  });

  const shutdown = async () => {
    console.log('[api] shutting down...');
    if (stopInlineWorker) await stopInlineWorker();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await bus.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[api] fatal', err);
    process.exit(1);
  });
}
