import { createDb, createMessageBus } from '@mirro/server-core';
import { processAiJob } from './processor.js';

export { processAiJob } from './processor.js';

async function main() {
  const db = await createDb();
  const bus = createMessageBus();
  console.log(`[ai-worker] started (db=${db.kind}, bus=${bus.kind})`);

  const stop = await bus.startAiJobConsumer(async (envelope) => {
    console.log(`[ai-worker] processing job ${envelope.jobId} for board ${envelope.boardId}`);
    await processAiJob(db, bus, envelope.jobId);
  });

  const shutdown = async () => {
    console.log('[ai-worker] shutting down...');
    await stop();
    await bus.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[ai-worker] fatal', err);
    process.exit(1);
  });
}
