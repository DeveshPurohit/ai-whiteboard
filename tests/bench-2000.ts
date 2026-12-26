import * as Y from 'yjs';
import {
  applyObjectsBatch,
  getBoardObjects,
  randomId,
  STICKY_COLORS,
} from '../packages/shared/src/index.js';
import { appendBoardUpdate, compactBoard, createDb, loadBoardDoc } from '../packages/server-core/src/index.js';

async function main() {
  const count = 2000;
  const db = await createDb('pglite://memory');
  await db.query(`INSERT INTO users (id, email, name, password_hash) VALUES ('u1', 'b@t.dev', 'Bench', 'x')`);
  await db.query(`INSERT INTO workspaces (id, name, owner_id) VALUES ('w1', 'WS', 'u1')`);
  await db.query(`INSERT INTO boards (id, workspace_id, title, created_by) VALUES ('b1', 'w1', '2K Bench', 'u1')`);

  const doc = new Y.Doc();
  const cols = Math.ceil(Math.sqrt(count));
  const ops = Array.from({ length: count }, (_, i) => ({
    kind: 'upsert' as const,
    object: {
      id: randomId('s'),
      type: 'sticky' as const,
      x: (i % cols) * 230,
      y: Math.floor(i / cols) * 190,
      w: 200,
      h: 160,
      text: `Sticky note #${i + 1} for performance benchmark`,
      color: STICKY_COLORS[i % STICKY_COLORS.length],
      stroke: '#eab308',
      textColor: '#0f172a',
      fontSize: 13,
      zIndex: i,
    },
  }));

  const tCreate = performance.now();
  applyObjectsBatch(doc, ops, 'u1', 'bench');
  const update = Y.encodeStateAsUpdate(doc);
  await appendBoardUpdate(db, 'b1', update, 'u1', 1000);
  const createMs = performance.now() - tCreate;

  const tCompact = performance.now();
  const snap = await compactBoard(db, 'b1', { isManual: true, label: '2k-bench', createdBy: 'u1' });
  const compactMs = performance.now() - tCompact;

  const tLoad = performance.now();
  const loaded = await loadBoardDoc(db, 'b1');
  const objs = getBoardObjects(loaded.doc);
  const loadMs = performance.now() - tLoad;

  console.log({
    objects: objs.length,
    snapshotSeq: snap.seq,
    snapshotBytes: update.byteLength,
    createAndPersistMs: Math.round(createMs),
    compactMs: Math.round(compactMs),
    coldLoadAndDeserializeMs: Math.round(loadMs),
    under2Seconds: loadMs < 2000,
  });

  if (objs.length !== count || loadMs >= 2000) {
    process.exitCode = 1;
  }

  loaded.doc.destroy();
  doc.destroy();
  await db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
