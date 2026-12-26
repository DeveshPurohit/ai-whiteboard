import http from 'node:http';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createDb, createMessageBus } from '@mirro/server-core';
import { processAiJob } from '@mirro/ai-worker';
import { createSyncServer } from '@mirro/sync';
import { createApiApp } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Single-container production entrypoint (ideal for Railway free plan).
 *  Serves on ONE public PORT:
 *    - /api/* & /health   -> Express REST API + eval hooks
 *    - /ws/:boardId       -> Yjs WebSocket realtime sync server
 *    - /*                 -> Built React SPA (apps/web/dist)
 *    - Background consumer -> Async AI facilitator worker
 */
async function main() {
  const port = Number(process.env.PORT || process.env.API_PORT || 8080);
  const dbUrl = process.env.DATABASE_URL || 'pglite://./data/pglite';
  const db = await createDb(dbUrl);
  const bus = createMessageBus();

  const stopWorker = await bus.startAiJobConsumer(async (envelope) => {
    console.log(`[single] processing AI job ${envelope.jobId} for board ${envelope.boardId}`);
    await processAiJob(db, bus, envelope.jobId);
  });

  const app = createApiApp({
    db,
    bus,
    enableEvalHooks: process.env.ENABLE_EVAL_HOOKS !== 'false',
  });

  const webDist = process.env.WEB_DIST_DIR || path.resolve(__dirname, '../../../apps/web/dist');
  if (existsSync(webDist)) {
    app.use(express.static(webDist));
    // SPA fallback for client routes (/boards/:id, /share/:token)
    app.get(/^(?!\/api\/|\/ws\/|\/health$).*/, (_req, res) => {
      res.sendFile(path.join(webDist, 'index.html'));
    });
    console.log(`[single] serving static frontend from ${webDist}`);
  } else {
    console.warn(`[single] WEB_DIST_DIR not found (${webDist}); API + WS only`);
  }

  const server = http.createServer(app);
  const syncHandle = await createSyncServer({
    db,
    bus,
    httpServer: server,
    instanceId: process.env.SYNC_INSTANCE_ID || 'single-1',
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(
      `[single] Mirro listening on http://0.0.0.0:${port} (db=${db.kind}, bus=${bus.kind}, evalHooks=${process.env.ENABLE_EVAL_HOOKS !== 'false'})`
    );
  });

  const shutdown = async () => {
    console.log('[single] shutting down...');
    await stopWorker();
    await syncHandle.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await bus.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[single] fatal', err);
  process.exit(1);
});
