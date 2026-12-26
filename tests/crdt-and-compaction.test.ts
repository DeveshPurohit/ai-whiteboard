import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyInverseDiff,
  applyObjectsBatch,
  computeObjectsDiff,
  createSnapshotDiffOps,
  getBoardObject,
  getBoardObjects,
  hasRole,
  normalizeObjectInput,
  ORIGIN_LOCAL,
  patchBoardObject,
  upsertBoardObject,
} from '../packages/shared/src/index.js';
import {
  appendBoardUpdate,
  compactBoard,
  createDb,
  createMessageBus,
  listSnapshots,
  loadBoardDoc,
  restoreBoardSnapshot,
} from '../packages/server-core/src/index.js';

describe('CRDT conflict resolution & permissions', () => {
  it('merges concurrent field-level edits from two peers without losing either', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const sticky = normalizeObjectInput('s1', {
      type: 'sticky',
      x: 10,
      y: 20,
      w: 200,
      h: 150,
      text: 'Initial',
      color: '#fef08a',
    });
    upsertBoardObject(docA, sticky, ORIGIN_LOCAL);
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

    // Offline concurrent edits on the SAME sticky note:
    // Peer A moves it, Peer B edits its text & color.
    patchBoardObject(docA, 's1', { x: 250, y: 310 }, 'userA', ORIGIN_LOCAL);
    patchBoardObject(docB, 's1', { text: 'Updated text', color: '#bbf7d0' }, 'userB', ORIGIN_LOCAL);

    // Exchange state updates (reconnect)
    const updateA = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
    const updateB = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));
    Y.applyUpdate(docB, updateA);
    Y.applyUpdate(docA, updateB);

    const a = getBoardObject(docA, 's1');
    const b = getBoardObject(docB, 's1');
    expect(a).toEqual(b);
    expect(a?.x).toBe(250);
    expect(a?.y).toBe(310);
    expect(a?.text).toBe('Updated text');
    expect(a?.color).toBe('#bbf7d0');
  });

  it('keeps per-user UndoManager isolated when remote peer edits concurrently', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const undoA = new Y.UndoManager(docA.getMap('objects'), {
      trackedOrigins: new Set([ORIGIN_LOCAL]),
    });

    upsertBoardObject(
      docA,
      normalizeObjectInput('a1', { type: 'sticky', x: 0, y: 0, text: 'A note' }),
      ORIGIN_LOCAL
    );
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

    upsertBoardObject(
      docB,
      normalizeObjectInput('b1', { type: 'sticky', x: 300, y: 0, text: 'B note' }),
      ORIGIN_LOCAL
    );
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB), 'remote-ws');

    // User A presses Ctrl+Z: should ONLY remove a1, leaving b1 untouched.
    undoA.undo();
    expect(getBoardObject(docA, 'a1')).toBeNull();
    expect(getBoardObject(docA, 'b1')?.text).toBe('B note');
  });

  it('applies conflict-safe inverse AI diff preserving newer human edits', () => {
    const doc = new Y.Doc();
    const s1 = normalizeObjectInput('s1', { type: 'sticky', x: 0, y: 0, text: 'Note 1' });
    upsertBoardObject(doc, s1);
    const before = getBoardObjects(doc);

    // AI creates a frame and moves s1 inside it.
    applyObjectsBatch(
      doc,
      [
        {
          kind: 'upsert',
          object: normalizeObjectInput('f1', { type: 'frame', x: 100, y: 100, w: 400, h: 300, text: 'Theme' }),
        },
        { kind: 'patch', id: 's1', patch: { x: 120, y: 140, parentId: 'f1' } },
      ],
      'ai',
      'ai:job1'
    );
    const after = getBoardObjects(doc);
    const diff = computeObjectsDiff(before, after);

    // Human edits s1's x position AFTER the AI ran.
    patchBoardObject(doc, 's1', { x: 999 }, 'human', ORIGIN_LOCAL);

    const outcome = applyInverseDiff(doc, diff);
    expect(getBoardObject(doc, 'f1')).toBeNull(); // frame removed
    expect(getBoardObject(doc, 's1')?.y).toBe(0); // untouched field reverted
    expect(getBoardObject(doc, 's1')?.x).toBe(999); // newer human edit preserved!
    expect(outcome.skippedConflicts).toBeGreaterThanOrEqual(1);
  });

  it('enforces role hierarchy accurately', () => {
    expect(hasRole('owner', 'editor')).toBe(true);
    expect(hasRole('editor', 'commenter')).toBe(true);
    expect(hasRole('commenter', 'editor')).toBe(false);
    expect(hasRole('viewer', 'commenter')).toBe(false);
    expect(hasRole('viewer', 'viewer')).toBe(true);
  });
});

describe('Snapshot compaction & non-destructive restore', () => {
  it('compacts incremental updates and restores an earlier snapshot cleanly', async () => {
    const db = await createDb('pglite://memory');
    const bus = createMessageBus('');

    await db.query(`INSERT INTO users (id, email, name, password_hash) VALUES ('u1', 'u1@t.dev', 'U1', 'x')`);
    await db.query(`INSERT INTO workspaces (id, name, owner_id) VALUES ('w1', 'WS', 'u1')`);
    await db.query(`INSERT INTO boards (id, workspace_id, title, created_by) VALUES ('b1', 'w1', 'B1', 'u1')`);

    const doc = new Y.Doc();
    let lastUpdate: Uint8Array | null = null;
    doc.on('update', (u: Uint8Array) => {
      lastUpdate = u;
    });

    // Save v1 with 1 sticky
    upsertBoardObject(doc, normalizeObjectInput('s1', { type: 'sticky', x: 10, y: 10, text: 'v1' }));
    await appendBoardUpdate(db, 'b1', lastUpdate!, 'u1', 100);
    const snap1 = await compactBoard(db, 'b1', { isManual: true, label: 'Checkpoint 1', createdBy: 'u1' });

    // Append 5 incremental updates triggering auto-compaction (threshold=5)
    let autoCompacted = false;
    for (let i = 0; i < 5; i++) {
      upsertBoardObject(doc, normalizeObjectInput(`extra_${i}`, { type: 'sticky', x: i * 50, y: 0, text: `e${i}` }));
      const res = await appendBoardUpdate(db, 'b1', lastUpdate!, 'u1', 5);
      if (res.compacted) autoCompacted = true;
    }
    expect(autoCompacted).toBe(true);

    const snaps = await listSnapshots(db, 'b1');
    expect(snaps.length).toBeGreaterThanOrEqual(2);

    // Restore back to Checkpoint 1 non-destructively
    const restored = await restoreBoardSnapshot(db, 'b1', snap1.id, 'u1', bus);
    expect(restored.objectCount).toBe(1);

    const loaded = await loadBoardDoc(db, 'b1');
    expect(getBoardObjects(loaded.doc).map((o) => o.id)).toEqual(['s1']);

    // Check snapshot diff helper returns empty diff when identical
    const temp = new Y.Doc();
    Y.applyUpdate(temp, Y.encodeStateAsUpdate(loaded.doc));
    expect(createSnapshotDiffOps(loaded.doc, temp)).toEqual([]);

    loaded.doc.destroy();
    temp.destroy();
    doc.destroy();
    await bus.close();
    await db.close();
  });
});
