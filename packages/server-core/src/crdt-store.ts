import * as Y from 'yjs';
import {
  applyObjectsBatch,
  createSnapshotDiffOps,
  getBoardObjects,
  ORIGIN_RESTORE_PREFIX,
  randomId,
  uint8ToBase64,
} from '@mirro/shared';
import type { BoardSnapshotMeta } from '@mirro/shared';
import { type DbClient, toBytes } from './db.js';
import type { MessageBus } from './bus.js';

export const DEFAULT_COMPACT_THRESHOLD = Number(process.env.COMPACT_THRESHOLD || 50);

interface SnapshotRow {
  id: string;
  board_id: string;
  seq: number;
  snapshot: unknown;
  state_vector: unknown;
  object_count: number;
  label: string | null;
  is_manual: boolean;
  created_by: string | null;
  created_at: string | Date;
}

interface UpdateRow {
  id: string | number;
  update_blob: unknown;
}

export interface LoadedBoardDoc {
  doc: Y.Doc;
  latestSnapshotSeq: number;
  pendingUpdateCount: number;
  lastUpdateId: number;
}

/** Reconstructs the authoritative Y.Doc from the latest compacted snapshot
 *  plus any subsequent incremental updates in `board_updates`.
 */
export async function loadBoardDoc(db: DbClient, boardId: string): Promise<LoadedBoardDoc> {
  const doc = new Y.Doc();

  const snapRes = await db.query<SnapshotRow>(
    `SELECT id, board_id, seq, snapshot, state_vector, object_count, label, is_manual, created_by, created_at
     FROM board_snapshots
     WHERE board_id = $1
     ORDER BY seq DESC
     LIMIT 1`,
    [boardId]
  );

  let latestSnapshotSeq = 0;
  if (snapRes.rows.length > 0) {
    latestSnapshotSeq = Number(snapRes.rows[0].seq);
    const snapBytes = toBytes(snapRes.rows[0].snapshot);
    if (snapBytes.byteLength > 0) {
      Y.applyUpdate(doc, snapBytes, 'db-snapshot');
    }
  }

  const updatesRes = await db.query<UpdateRow>(
    `SELECT id, update_blob
     FROM board_updates
     WHERE board_id = $1
     ORDER BY id ASC`,
    [boardId]
  );

  let lastUpdateId = 0;
  if (updatesRes.rows.length > 0) {
    const blobs: Uint8Array[] = [];
    for (const row of updatesRes.rows) {
      blobs.push(toBytes(row.update_blob));
      lastUpdateId = Math.max(lastUpdateId, Number(row.id));
    }
    const merged = Y.mergeUpdates(blobs);
    Y.applyUpdate(doc, merged, 'db-updates');
  }

  return {
    doc,
    latestSnapshotSeq,
    pendingUpdateCount: updatesRes.rows.length,
    lastUpdateId,
  };
}

/** Appends a single incremental Yjs update and auto-compacts once the threshold is crossed. */
export async function appendBoardUpdate(
  db: DbClient,
  boardId: string,
  update: Uint8Array,
  originUserId?: string | null,
  compactThreshold = DEFAULT_COMPACT_THRESHOLD
): Promise<{ updateId: number; compacted: boolean }> {
  const insertRes = await db.query<{ id: string | number }>(
    `INSERT INTO board_updates (board_id, update_blob, origin_user_id)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [boardId, Buffer.from(update), originUserId ?? null]
  );
  const updateId = Number(insertRes.rows[0]?.id ?? 0);

  await db.query(`UPDATE boards SET updated_at = NOW() WHERE id = $1`, [boardId]);

  const countRes = await db.query<{ cnt: string | number }>(
    `SELECT COUNT(*) AS cnt FROM board_updates WHERE board_id = $1`,
    [boardId]
  );
  const count = Number(countRes.rows[0]?.cnt ?? 0);
  if (count >= compactThreshold) {
    await compactBoard(db, boardId, { isManual: false, createdBy: originUserId ?? null });
    return { updateId, compacted: true };
  }
  return { updateId, compacted: false };
}

/** Compacts latest snapshot + incremental updates into a new snapshot row,
 *  then deletes only the compacted `board_updates` rows (`id <= lastUpdateId`).
 *  Older snapshots remain intact for version history & restore.
 */
export async function compactBoard(
  db: DbClient,
  boardId: string,
  opts: { isManual?: boolean; label?: string | null; createdBy?: string | null } = {}
): Promise<BoardSnapshotMeta> {
  const loaded = await loadBoardDoc(db, boardId);
  const snapshot = Y.encodeStateAsUpdate(loaded.doc);
  const stateVector = Y.encodeStateVector(loaded.doc);
  const objectCount = getBoardObjects(loaded.doc).length;
  const nextSeq = loaded.latestSnapshotSeq + 1;
  const id = randomId('snap');
  const label = opts.label ?? (opts.isManual ? `Version ${nextSeq}` : `Auto-snapshot #${nextSeq}`);

  await db.query(
    `INSERT INTO board_snapshots (id, board_id, seq, snapshot, state_vector, object_count, label, is_manual, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      boardId,
      nextSeq,
      Buffer.from(snapshot),
      Buffer.from(stateVector),
      objectCount,
      label,
      Boolean(opts.isManual),
      opts.createdBy ?? null,
    ]
  );

  // Only prune rows that were definitely included in this snapshot.
  if (loaded.lastUpdateId > 0) {
    await db.query(
      `DELETE FROM board_updates WHERE board_id = $1 AND id <= $2`,
      [boardId, loaded.lastUpdateId]
    );
  }

  loaded.doc.destroy();

  return {
    id,
    boardId,
    seq: nextSeq,
    objectCount,
    label,
    isManual: Boolean(opts.isManual),
    createdBy: opts.createdBy ?? null,
    createdAt: new Date().toISOString(),
  };
}

export async function listSnapshots(db: DbClient, boardId: string): Promise<BoardSnapshotMeta[]> {
  const res = await db.query<SnapshotRow>(
    `SELECT id, board_id, seq, object_count, label, is_manual, created_by, created_at
     FROM board_snapshots
     WHERE board_id = $1
     ORDER BY seq DESC
     LIMIT 100`,
    [boardId]
  );
  return res.rows.map((r) => ({
    id: r.id,
    boardId: r.board_id,
    seq: Number(r.seq),
    objectCount: Number(r.object_count),
    label: r.label,
    isManual: Boolean(r.is_manual),
    createdBy: r.created_by,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  }));
}

/** Restores a board to a historical snapshot non-destructively via a CRDT diff transaction.
 *  This keeps Yjs clocks monotonic so online/offline clients converge cleanly.
 */
export async function restoreBoardSnapshot(
  db: DbClient,
  boardId: string,
  snapshotId: string,
  actorId: string,
  bus?: MessageBus,
  instanceId = 'api'
): Promise<{ objectCount: number; opsApplied: number }> {
  const snapRes = await db.query<SnapshotRow>(
    `SELECT id, board_id, seq, snapshot FROM board_snapshots WHERE id = $1 AND board_id = $2`,
    [snapshotId, boardId]
  );
  if (snapRes.rows.length === 0) {
    throw new Error('Snapshot not found');
  }

  const targetDoc = new Y.Doc();
  Y.applyUpdate(targetDoc, toBytes(snapRes.rows[0].snapshot));

  const current = await loadBoardDoc(db, boardId);
  const ops = createSnapshotDiffOps(current.doc, targetDoc);

  let encodedDelta: Uint8Array | null = null;
  if (ops.length > 0) {
    const onUpdate = (u: Uint8Array) => {
      encodedDelta = encodedDelta ? Y.mergeUpdates([encodedDelta, u]) : u;
    };
    current.doc.on('update', onUpdate);
    applyObjectsBatch(current.doc, ops, actorId, `${ORIGIN_RESTORE_PREFIX}${snapshotId}`);
    current.doc.off('update', onUpdate);
  }

  if (encodedDelta) {
    await appendBoardUpdate(db, boardId, encodedDelta, actorId);
    if (bus) {
      await bus.publishSync({
        kind: 'update',
        boardId,
        payload: uint8ToBase64(encodedDelta),
        instanceId,
        actorId,
        origin: `${ORIGIN_RESTORE_PREFIX}${snapshotId}`,
      });
      await bus.publishBoardEvent({
        kind: 'board_restored',
        boardId,
        data: { snapshotId, seq: Number(snapRes.rows[0].seq), actorId },
      });
    }
  }

  const objectCount = getBoardObjects(current.doc).length;
  current.doc.destroy();
  targetDoc.destroy();
  return { objectCount, opsApplied: ops.length };
}

/** Convenience helper used by REST API and AI worker to apply a CRDT mutation
 *  through the exact same persistence + Redis broadcast pipeline as the canvas.
 */
export async function mutateBoardDoc(
  db: DbClient,
  boardId: string,
  mutator: (doc: Y.Doc) => void,
  opts: { actorId?: string; origin?: string; bus?: MessageBus; instanceId?: string } = {}
): Promise<{ update: Uint8Array | null; doc: Y.Doc }> {
  const loaded = await loadBoardDoc(db, boardId);
  let delta: Uint8Array | null = null;
  const onUpdate = (u: Uint8Array) => {
    delta = delta ? Y.mergeUpdates([delta, u]) : u;
  };
  loaded.doc.on('update', onUpdate);
  mutator(loaded.doc);
  loaded.doc.off('update', onUpdate);

  if (delta) {
    await appendBoardUpdate(db, boardId, delta, opts.actorId ?? null);
    if (opts.bus) {
      await opts.bus.publishSync({
        kind: 'update',
        boardId,
        payload: uint8ToBase64(delta),
        instanceId: opts.instanceId ?? 'api',
        actorId: opts.actorId,
        origin: opts.origin,
      });
    }
  }

  return { update: delta, doc: loaded.doc };
}
