# Mirro — Code Walkthrough Guide

This document walks through the three core architectural questions with exact file and symbol references.

---

## 1. How our CRDT resolves a conflict

**Files:** [`packages/shared/src/crdt.ts`](../packages/shared/src/crdt.ts), [`services/sync/src/server.ts`](../services/sync/src/server.ts), [`apps/web/src/collab/BoardSyncClient.ts`](../apps/web/src/collab/BoardSyncClient.ts)

Each board is backed by a single `Y.Doc` containing a nested map structure:

```ts
doc.getMap<Y.Map<unknown>>('objects') // objectId -> Y.Map of fields
```

Why nested `Y.Map`s instead of storing each object as a JSON string?

1. **Field-level merge (no lost edits):** If User A drags sticky `S1` (`x`, `y`) while User B concurrently changes `S1`'s `text` and User C changes `S1`'s `color`, Yjs merges all three updates without any of them overwriting the others.
2. **Same-field concurrent edit:** If two users edit the exact same field (e.g., `x` or `text`) while offline or within the same millisecond, Yjs resolves the conflict deterministically using Lamport logical clocks + unique client IDs, so every peer converges to the exact same value with zero coordination lock.
3. **Delete vs. update:** Removing an object calls `objects.delete(id)`. Yjs keeps lightweight tombstones so stale updates from an offline peer do not resurrect a deleted object, while newly created objects with different IDs survive cleanly.
4. **Connectors:** Connectors store `fromId` and `toId` references; their endpoints are computed dynamically from the target objects' current bounds during rendering ([`apps/web/src/canvas/geometry.ts`](../apps/web/src/canvas/geometry.ts)), so dragging connected nodes concurrently never breaks edges.
5. **REST API parity:** `POST/PATCH/DELETE /api/boards/:boardId/objects` mutate the same `Y.Doc` via `mutateBoardDoc()`, append the encoded Yjs delta to `board_updates`, and publish it over Redis pub/sub (`mirro:sync:<boardId>`), so browser clients see REST mutations live just like another WebSocket editor.

---

## 2. How snapshots and incremental updates are stored & compacted

**Files:** [`packages/server-core/src/db.ts`](../packages/server-core/src/db.ts), [`packages/server-core/src/crdt-store.ts`](../packages/server-core/src/crdt-store.ts)

Two PostgreSQL tables separate fast writes from fast reads:

- **`board_snapshots`**: periodic/manual compacted Yjs full states (`seq`, `snapshot BYTEA`, `state_vector BYTEA`, `object_count`, `label`, `is_manual`).
- **`board_updates`**: append-only incremental Yjs deltas (`id BIGSERIAL`, `board_id`, `update_blob BYTEA`, `origin_user_id`).

Lifecycle:

1. **Write path (`appendBoardUpdate`)**: every mutation (WebSocket update, REST PATCH, AI job result, or restore) inserts one small binary row into `board_updates`.
2. **Auto-compaction (`compactBoard`)**: once the count of uncompacted rows hits `COMPACT_THRESHOLD` (default `50`), or when a room closes with dirty updates, or when a user clicks **Save Version**, we:
   - Load latest snapshot + tail `board_updates` into a `Y.Doc`.
   - Encode the full state (`Y.encodeStateAsUpdate`) and state vector (`Y.encodeStateVector`).
   - Insert a new row into `board_snapshots` with `seq = latestSeq + 1`.
   - Delete **only** the `board_updates` rows with `id <= lastUpdateId` so concurrent writes arriving during compaction are never lost.
   - Older rows in `board_snapshots` remain intact for **version history**.
3. **Read path (`loadBoardDoc` + `/snapshot/binary`)**: loads **1 snapshot** + the small tail of merged updates (`Y.mergeUpdates`). On the web client, `BoardView` fetches `/api/boards/:boardId/snapshot/binary` and feeds it straight into `Y.applyUpdate`, loading a 2,000-object board in well under 2 seconds.
4. **Non-destructive version restore (`restoreBoardSnapshot`)**: restoring an old snapshot does **not** truncate the DB or force-reload clients. It loads the target snapshot into a temp `Y.Doc`, computes the minimal create/patch/delete delta via `createSnapshotDiffOps(currentDoc, targetDoc)`, and applies it inside **one Yjs transaction**. That keeps Yjs clocks monotonic, broadcasts live to all connected browsers, and makes even the restore undoable.

---

## 3. How the AI edit stays undoable for everyone

**Files:** [`services/ai-worker/src/processor.ts`](../services/ai-worker/src/processor.ts), [`packages/shared/src/crdt.ts`](../packages/shared/src/crdt.ts), [`services/api/src/app.ts`](../services/api/src/app.ts)

Normal Yjs `UndoManager` is client-local and ephemeral — it cannot survive a page refresh and does not automatically cover edits produced by a remote async AI worker. Mirro solves both:

1. **Per-user local edits (`BoardSyncClient.ts`)**: `Y.UndoManager` tracks only `ORIGIN_LOCAL`, so User A pressing `Ctrl+Z` never undoes User B's work.
2. **Atomic AI transaction (`processor.ts`)**: the async AI worker applies all created frames, repositioned stickies, diagram shapes, and connectors inside **one `doc.transact(..., 'ai:<jobId>')`** call via `mutateBoardDoc()`, then broadcasts it over Redis so every connected user receives the entire AI action atomically.
3. **Persistent, conflict-safe inverse diff (`computeObjectsDiff` & `applyInverseDiff`)**: before committing the AI transaction, the worker snapshots `beforeObjects`; after committing, it computes a compact `AiActionDiff` (`created`, `updated: [{id, before, after}]`, `deleted`) and stores it in `ai_jobs.diff`.
4. **Undo by any editor at any time (`POST /api/boards/:id/ai/jobs/:jobId/undo`)**: clicking **Undo AI Edit** in the AI panel or completion toast invokes `applyInverseDiff()` inside one CRDT transaction:
   - Deletes objects created by the AI job.
   - Restores objects deleted by the AI job.
   - For modified fields (like a sticky moved during clustering), reverts a field **only if its current value still equals `after`**. If a human moved that sticky again after the AI ran, their newer edit is preserved (`skippedConflicts` counter is surfaced in the toast).
   - Marks `ai_jobs.status = 'undone'` and broadcasts `ai_undone` so all collaborators stay in sync, even after a full browser refresh.

---

## 4. Server-side RBAC & 2-instance horizontal scaling

- **RBAC (`services/api/src/app.ts` & `services/sync/src/server.ts`)**: role checks (`owner > editor > commenter > viewer`) run on every REST route AND on WebSocket upgrade + every incoming Yjs sync frame. If a `viewer` or `commenter` crafts a raw WebSocket Yjs `Update` packet, the sync server drops it and emits `permission_denied`.
- **Redis pub/sub scaling (`packages/server-core/src/bus.ts`)**: every `sync` instance carries a unique `SYNC_INSTANCE_ID` (`sync-1`, `sync-2`). Local updates publish to `mirro:sync:<boardId>` with `instanceId`; sibling instances ignore messages matching their own `instanceId` (dedup) and apply foreign messages without re-persisting to Postgres. Live cursors (`awareness`) ride the same channel so users on `sync-1` and `sync-2` see each other seamlessly.
