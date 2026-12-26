import { createDb, createMessageBus } from '@mirro/server-core';
import { createSyncServer } from './server.js';

export { createSyncServer, MSG_AWARENESS, MSG_EVENT, MSG_SYNC } from './server.js';

async function main() {
  const db = await createDb();
  const bus = createMessageBus();
  const handle = await createSyncServer({ db, bus });

  const shutdown = async () => {
    console.log(`[sync:${handle.instanceId}] shutting down...`);
    await handle.close();
    await bus.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[sync] fatal', err);
    process.exit(1);
  });
}
