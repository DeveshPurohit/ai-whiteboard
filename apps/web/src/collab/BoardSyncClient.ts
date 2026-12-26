import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  applyObjectsBatch,
  deleteBoardObject,
  getBoardObjects,
  getObjectsMap,
  ORIGIN_LOCAL,
  patchBoardObject,
  upsertBoardObject,
} from '@mirro/shared';
import type {
  BatchOp,
  BoardObject,
  BoardObjectPatch,
  PresenceState,
  Role,
} from '@mirro/shared';
import { getWsBoardUrl } from '../api';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_EVENT = 3;

export type ConnectionStatus = 'connecting' | 'synced' | 'offline' | 'reconnecting';

export interface BoardEventPayload {
  kind: string;
  boardId?: string;
  instanceId?: string;
  role?: Role;
  message?: string;
  data?: Record<string, unknown>;
}

export interface SyncClientOptions {
  boardId: string;
  token?: string | null;
  shareToken?: string | null;
  user: { id: string; name: string; color: string; role: Role };
  onObjectsChange: (objects: BoardObject[]) => void;
  onPresenceChange: (peers: PresenceState[]) => void;
  onStatusChange: (status: ConnectionStatus, instanceId?: string | null) => void;
  onUndoStateChange: (state: { canUndo: boolean; canRedo: boolean }) => void;
  onEvent: (event: BoardEventPayload) => void;
}

/** Client-side CRDT controller:
 *  - Manages a single Y.Doc backed by IndexedDB (offline-first edits!)
 *  - Syncs over WebSocket using y-protocols/sync + awareness (live cursors)
 *  - Keeps a per-user Y.UndoManager tracking ORIGIN_LOCAL edits
 *  - Automatically reconnects with exponential backoff and merges offline deltas cleanly
 */
export class BoardSyncClient {
  readonly doc = new Y.Doc();
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  readonly undoManager: Y.UndoManager;

  private persistence: IndexeddbPersistence;
  private ws: WebSocket | null = null;
  private destroyed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private instanceId: string | null = null;
  private rafScheduled = false;
  private opts: SyncClientOptions;

  constructor(opts: SyncClientOptions) {
    this.opts = opts;

    // Track ONLY this user's local edits in UndoManager so User A pressing Ctrl+Z
    // never undoes User B's concurrent work!
    this.undoManager = new Y.UndoManager(getObjectsMap(this.doc), {
      trackedOrigins: new Set([ORIGIN_LOCAL]),
      captureTimeout: 400,
    });

    const emitUndoState = () => {
      this.opts.onUndoStateChange({
        canUndo: this.undoManager.undoStack.length > 0,
        canRedo: this.undoManager.redoStack.length > 0,
      });
    };
    this.undoManager.on('stack-item-added', emitUndoState);
    this.undoManager.on('stack-item-popped', emitUndoState);
    this.undoManager.on('stack-cleared', emitUndoState);

    // Local offline persistence in IndexedDB so offline edits survive refresh & merge on reconnect.
    this.persistence = new IndexeddbPersistence(`mirro-board-${opts.boardId}`, this.doc);
    this.persistence.on('synced', () => {
      this.scheduleObjectsEmit();
    });

    // Observe deep changes in the nested Y.Map<Y.Map> structure, coalesced per animation frame.
    getObjectsMap(this.doc).observeDeep(() => {
      this.scheduleObjectsEmit();
    });

    // Outgoing Yjs document updates -> push over WebSocket if connected.
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote-ws' || origin === this.persistence) return;
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.writeUpdate(encoder, update);
        this.ws.send(encoding.toUint8Array(encoder));
      }
    });

    // Set initial local presence & broadcast awareness changes.
    this.awareness.setLocalStateField('user', {
      userId: opts.user.id,
      name: opts.user.name,
      color: opts.user.color,
      role: opts.user.role,
      cursor: null,
      selection: [],
    } satisfies PresenceState);

    this.awareness.on(
      'update',
      ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        this.emitPeers();
        if (origin === 'remote-ws') return;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          const changed = added.concat(updated).concat(removed);
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, MSG_AWARENESS);
          encoding.writeVarUint8Array(
            encoder,
            awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
          );
          this.ws.send(encoding.toUint8Array(encoder));
        }
      }
    );

    window.addEventListener('online', this.handleOnline);
    window.addEventListener('offline', this.handleOffline);

    this.connect();
  }

  private handleOnline = () => {
    if (this.destroyed) return;
    this.reconnectAttempts = 0;
    this.connect();
  };

  private handleOffline = () => {
    this.opts.onStatusChange('offline', this.instanceId);
  };

  private scheduleObjectsEmit() {
    if (this.rafScheduled) return;
    this.rafScheduled = true;
    requestAnimationFrame(() => {
      this.rafScheduled = false;
      if (!this.destroyed) {
        this.opts.onObjectsChange(getBoardObjects(this.doc));
      }
    });
  }

  private emitPeers() {
    const peers: PresenceState[] = [];
    const localId = this.awareness.clientID;
    this.awareness.getStates().forEach((state, clientId) => {
      if (clientId === localId) return;
      const u = state?.user as PresenceState | undefined;
      if (u && u.userId) peers.push(u);
    });
    this.opts.onPresenceChange(peers);
  }

  private connect() {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (!navigator.onLine) {
      this.opts.onStatusChange('offline', this.instanceId);
      return;
    }

    this.opts.onStatusChange(this.reconnectAttempts === 0 ? 'connecting' : 'reconnecting', this.instanceId);
    const url = getWsBoardUrl(this.opts.boardId, this.opts.token, this.opts.shareToken);
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      // Send client SyncStep1 so server replies with missing updates.
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.writeSyncStep1(encoder, this.doc);
      ws.send(encoding.toUint8Array(encoder));

      // Push current awareness state.
      const awEncoder = encoding.createEncoder();
      encoding.writeVarUint(awEncoder, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        awEncoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.awareness.clientID])
      );
      ws.send(encoding.toUint8Array(awEncoder));

      this.opts.onStatusChange('synced', this.instanceId);
    };

    ws.onmessage = (evt) => {
      try {
        const bytes = new Uint8Array(evt.data as ArrayBuffer);
        const decoder = decoding.createDecoder(bytes);
        const msgType = decoding.readVarUint(decoder);

        if (msgType === MSG_SYNC) {
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, MSG_SYNC);
          const syncType = syncProtocol.readSyncMessage(decoder, encoder, this.doc, 'remote-ws');
          if (encoding.length(encoder) > 1) {
            ws.send(encoding.toUint8Array(encoder));
          }
          if (syncType === syncProtocol.messageYjsSyncStep2) {
            this.scheduleObjectsEmit();
            this.opts.onStatusChange('synced', this.instanceId);
          }
        } else if (msgType === MSG_AWARENESS) {
          const payload = decoding.readVarUint8Array(decoder);
          awarenessProtocol.applyAwarenessUpdate(this.awareness, payload, 'remote-ws');
        } else if (msgType === MSG_EVENT) {
          const raw = decoding.readVarString(decoder);
          const parsed = JSON.parse(raw) as BoardEventPayload;
          if (parsed.kind === 'connected' && parsed.instanceId) {
            this.instanceId = parsed.instanceId;
            this.opts.onStatusChange('synced', this.instanceId);
          }
          this.opts.onEvent(parsed);
        }
      } catch (err) {
        console.error('[BoardSyncClient] message error', err);
      }
    };

    ws.onclose = () => {
      this.ws = null;
      if (this.destroyed) return;
      this.opts.onStatusChange(navigator.onLine ? 'reconnecting' : 'offline', this.instanceId);
      const delay = Math.min(8000, 400 * Math.pow(1.6, this.reconnectAttempts++));
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  /** Apply a pre-fetched binary snapshot (fast path for 2,000-object cold load). */
  applyInitialSnapshot(snapshot: Uint8Array) {
    if (snapshot.byteLength === 0) return;
    Y.applyUpdate(this.doc, snapshot, 'remote-ws');
    this.scheduleObjectsEmit();
  }

  upsertObject(obj: BoardObject) {
    upsertBoardObject(this.doc, obj, ORIGIN_LOCAL);
  }

  patchObject(id: string, patch: BoardObjectPatch) {
    patchBoardObject(this.doc, id, patch, this.opts.user.id, ORIGIN_LOCAL);
  }

  deleteObjects(ids: string[]) {
    if (ids.length === 0) return;
    applyObjectsBatch(
      this.doc,
      ids.map((id) => ({ kind: 'delete', id })),
      this.opts.user.id,
      ORIGIN_LOCAL
    );
  }

  applyBatch(ops: BatchOp[]) {
    applyObjectsBatch(this.doc, ops, this.opts.user.id, ORIGIN_LOCAL);
  }

  undo() {
    this.undoManager.undo();
  }

  redo() {
    this.undoManager.redo();
  }

  setCursor(cursor: { x: number; y: number } | null) {
    const cur = (this.awareness.getLocalState()?.user ?? {}) as PresenceState;
    this.awareness.setLocalStateField('user', { ...cur, cursor });
  }

  setSelection(selection: string[]) {
    const cur = (this.awareness.getLocalState()?.user ?? {}) as PresenceState;
    this.awareness.setLocalStateField('user', { ...cur, selection });
  }

  simulateOffline(offline: boolean) {
    if (offline) {
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.ws?.close();
      this.ws = null;
      this.opts.onStatusChange('offline', this.instanceId);
    } else {
      this.reconnectAttempts = 0;
      this.connect();
    }
  }

  destroy() {
    this.destroyed = true;
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('offline', this.handleOffline);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.undoManager.destroy();
    this.awareness.destroy();
    this.persistence.destroy();
    this.doc.destroy();
  }
}
