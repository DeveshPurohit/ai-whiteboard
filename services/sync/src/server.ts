import http from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  base64ToUint8,
  canEdit,
  randomId,
  uint8ToBase64,
} from '@mirro/shared';
import type { Role } from '@mirro/shared';
import {
  appendBoardUpdate,
  compactBoard,
  extractBearerToken,
  loadBoardDoc,
  resolveBoardRole,
  verifyToken,
  type BoardEventMessage,
  type DbClient,
  type MessageBus,
  type SyncBusMessage,
} from '@mirro/server-core';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_EVENT = 3;

interface ClientConn {
  ws: WebSocket;
  userId: string;
  userName: string;
  role: Role;
  awarenessIds: Set<number>;
}

interface Room {
  boardId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clients: Set<ClientConn>;
  unsubSync: () => Promise<void>;
  unsubEvents: () => Promise<void>;
  dirtySinceCompact: number;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

export interface SyncServerOptions {
  db: DbClient;
  bus: MessageBus;
  port?: number;
  instanceId?: string;
  /** Optional existing HTTP server to attach WebSocket upgrades to (single-container mode). */
  httpServer?: http.Server;
}

export interface SyncServerHandle {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
  instanceId: string;
  getRoomCount: () => number;
  close: () => Promise<void>;
}

function sendJsonEvent(ws: WebSocket, event: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_EVENT);
  encoding.writeVarString(encoder, JSON.stringify(event));
  ws.send(encoding.toUint8Array(encoder));
}

function broadcastBinary(clients: Set<ClientConn>, data: Uint8Array, exclude?: WebSocket): void {
  for (const c of clients) {
    if (c.ws !== exclude && c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(data);
    }
  }
}

export async function createSyncServer(opts: SyncServerOptions): Promise<SyncServerHandle> {
  const { db, bus } = opts;
  const instanceId = opts.instanceId ?? process.env.SYNC_INSTANCE_ID ?? randomId('sync');
  const port = opts.port ?? Number(process.env.SYNC_PORT || 4001);
  const rooms = new Map<string, Room>();
  const roomPromises = new Map<string, Promise<Room>>();

  async function getOrCreateRoom(boardId: string): Promise<Room> {
    const existing = rooms.get(boardId);
    if (existing) {
      if (existing.cleanupTimer) {
        clearTimeout(existing.cleanupTimer);
        existing.cleanupTimer = null;
      }
      return existing;
    }
    const inflight = roomPromises.get(boardId);
    if (inflight) return inflight;

    const promise = (async () => {
      const loaded = await loadBoardDoc(db, boardId);
      const awareness = new awarenessProtocol.Awareness(loaded.doc);
      const clients = new Set<ClientConn>();

      const room: Room = {
        boardId,
        doc: loaded.doc,
        awareness,
        clients,
        unsubSync: async () => {},
        unsubEvents: async () => {},
        dirtySinceCompact: loaded.pendingUpdateCount,
        cleanupTimer: null,
      };

      // Broadcast local doc updates to connected clients on THIS instance.
      // Persistence & Redis publish are handled explicitly on local writes so
      // remote Redis messages are never echoed back or double-persisted.
      room.doc.on('update', (update: Uint8Array, origin: unknown) => {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.writeUpdate(encoder, update);
        const msg = encoding.toUint8Array(encoder);
        const exclude = origin instanceof WebSocket ? origin : undefined;
        broadcastBinary(room.clients, msg, exclude);
      });

      awareness.on(
        'update',
        (
          { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
          origin: unknown
        ) => {
          const changed = added.concat(updated).concat(removed);
          const payload = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, MSG_AWARENESS);
          encoding.writeVarUint8Array(encoder, payload);
          const msg = encoding.toUint8Array(encoder);
          broadcastBinary(room.clients, msg);

          if (origin !== 'redis-bus' && origin !== 'disconnect') {
            bus
              .publishSync({
                kind: 'awareness',
                boardId,
                payload: uint8ToBase64(payload),
                instanceId,
              })
              .catch(() => {});
          }

          if (origin && typeof origin === 'object' && 'ws' in origin) {
            const client = origin as ClientConn;
            for (const id of added) client.awarenessIds.add(id);
            for (const id of removed) client.awarenessIds.delete(id);
          }
        }
      );

      // Subscribe to Redis pub/sub for horizontal scaling across sync instances
      // and for mutations originating from the REST API or AI worker.
      room.unsubSync = await bus.subscribeSync(boardId, (msg: SyncBusMessage) => {
        if (msg.instanceId === instanceId) return; // deduplicate own echo
        try {
          const bytes = base64ToUint8(msg.payload);
          if (msg.kind === 'update') {
            Y.applyUpdate(room.doc, bytes, msg.origin ?? 'redis-bus');
          } else if (msg.kind === 'awareness') {
            awarenessProtocol.applyAwarenessUpdate(room.awareness, bytes, 'redis-bus');
          }
        } catch (err) {
          console.error(`[sync:${instanceId}] failed applying bus message`, err);
        }
      });

      // Forward board-level events (AI progress, comments, snapshots) to connected clients.
      room.unsubEvents = await bus.subscribeBoardEvents(boardId, (evt: BoardEventMessage) => {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_EVENT);
        encoding.writeVarString(encoder, JSON.stringify(evt));
        broadcastBinary(room.clients, encoding.toUint8Array(encoder));
      });

      rooms.set(boardId, room);
      roomPromises.delete(boardId);
      return room;
    })();

    roomPromises.set(boardId, promise);
    return promise;
  }

  async function destroyRoom(room: Room) {
    rooms.delete(room.boardId);
    await room.unsubSync();
    await room.unsubEvents();
    if (room.dirtySinceCompact > 0) {
      await compactBoard(db, room.boardId, { isManual: false }).catch((err) =>
        console.error(`[sync:${instanceId}] compact on close failed`, err)
      );
    }
    room.awareness.destroy();
    room.doc.destroy();
  }

  const server =
    opts.httpServer ??
    http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            instanceId,
            rooms: rooms.size,
            bus: bus.kind,
            db: db.kind,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const parts = url.pathname.split('/').filter(Boolean);
      // Supports /ws/:boardId or /:boardId
      const boardId = parts[0] === 'ws' ? parts[1] : parts[0];
      if (!boardId) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }

      const rawToken =
        url.searchParams.get('token') ?? extractBearerToken(req.headers.authorization);
      const shareToken = url.searchParams.get('share');
      const user = rawToken ? verifyToken(rawToken) : null;

      const role = await resolveBoardRole(db, boardId, user, shareToken);
      if (!role) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, {
          boardId,
          userId: user?.sub ?? `guest_${randomId('g')}`,
          userName: user?.name ?? 'Guest',
          role,
        });
      });
    } catch (err) {
      console.error(`[sync:${instanceId}] upgrade error`, err);
      socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
      socket.destroy();
    }
  });

  wss.on(
    'connection',
    async (
      ws: WebSocket,
      ctx: { boardId: string; userId: string; userName: string; role: Role }
    ) => {
      const room = await getOrCreateRoom(ctx.boardId);
      const client: ClientConn = {
        ws,
        userId: ctx.userId,
        userName: ctx.userName,
        role: ctx.role,
        awarenessIds: new Set(),
      };
      room.clients.add(client);

      // Tell the client which sync instance it landed on and its resolved server-side role.
      sendJsonEvent(ws, {
        kind: 'connected',
        boardId: ctx.boardId,
        instanceId,
        role: ctx.role,
      });

      // Send initial SyncStep1 (server state vector) so client replies with missing updates.
      const syncEncoder = encoding.createEncoder();
      encoding.writeVarUint(syncEncoder, MSG_SYNC);
      syncProtocol.writeSyncStep1(syncEncoder, room.doc);
      ws.send(encoding.toUint8Array(syncEncoder));

      // Send current awareness states (live cursors) right away.
      const awarenessStates = room.awareness.getStates();
      if (awarenessStates.size > 0) {
        const awEncoder = encoding.createEncoder();
        encoding.writeVarUint(awEncoder, MSG_AWARENESS);
        encoding.writeVarUint8Array(
          awEncoder,
          awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(awarenessStates.keys()))
        );
        ws.send(encoding.toUint8Array(awEncoder));
      }

      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        try {
          const bytes =
            data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : Array.isArray(data)
                ? new Uint8Array(Buffer.concat(data))
                : new Uint8Array(data);

          const decoder = decoding.createDecoder(bytes);
          const msgType = decoding.readVarUint(decoder);

          if (msgType === MSG_SYNC) {
            const syncMsgType = decoding.readVarUint(decoder);
            if (syncMsgType === syncProtocol.messageYjsSyncStep1) {
              const sv = decoding.readVarUint8Array(decoder);
              const reply = encoding.createEncoder();
              encoding.writeVarUint(reply, MSG_SYNC);
              syncProtocol.writeSyncStep2(reply, room.doc, sv);
              ws.send(encoding.toUint8Array(reply));
              return;
            }

            if (
              syncMsgType === syncProtocol.messageYjsSyncStep2 ||
              syncMsgType === syncProtocol.messageYjsUpdate
            ) {
              // Server-side RBAC enforcement: reject mutations from viewers/commenters!
              if (!canEdit(client.role)) {
                sendJsonEvent(ws, {
                  kind: 'permission_denied',
                  boardId: ctx.boardId,
                  message: `Role "${client.role}" cannot edit board objects`,
                });
                return;
              }
              const update = decoding.readVarUint8Array(decoder);
              if (update.byteLength === 0) return;

              Y.applyUpdate(room.doc, update, ws);
              room.dirtySinceCompact++;

              // Persist incremental update & fan out to sibling sync instances via Redis.
              appendBoardUpdate(db, ctx.boardId, update, client.userId)
                .then((res) => {
                  if (res.compacted) room.dirtySinceCompact = 0;
                })
                .catch((err) =>
                  console.error(`[sync:${instanceId}] persist update error`, err)
                );

              bus
                .publishSync({
                  kind: 'update',
                  boardId: ctx.boardId,
                  payload: uint8ToBase64(update),
                  instanceId,
                  actorId: client.userId,
                })
                .catch((err) =>
                  console.error(`[sync:${instanceId}] publish update error`, err)
                );
            }
          } else if (msgType === MSG_AWARENESS) {
            const update = decoding.readVarUint8Array(decoder);
            awarenessProtocol.applyAwarenessUpdate(room.awareness, update, client);
          }
        } catch (err) {
          console.error(`[sync:${instanceId}] message handling error`, err);
        }
      });

      ws.on('close', () => {
        room.clients.delete(client);
        if (client.awarenessIds.size > 0) {
          awarenessProtocol.removeAwarenessStates(
            room.awareness,
            Array.from(client.awarenessIds),
            'disconnect'
          );
        }
        if (room.clients.size === 0) {
          // Grace period before compacting & freeing room from memory.
          room.cleanupTimer = setTimeout(() => {
            if (room.clients.size === 0) {
              destroyRoom(room).catch(() => {});
            }
          }, 15_000);
        }
      });
    }
  );

  let actualPort = port;
  if (!opts.httpServer) {
    await new Promise<void>((resolve) => {
      server.listen(port, () => resolve());
    });
    const addr = server.address();
    actualPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`[sync:${instanceId}] listening on :${actualPort} (db=${db.kind}, bus=${bus.kind})`);
  } else {
    console.log(`[sync:${instanceId}] attached WebSocket handler to shared HTTP server`);
  }

  return {
    server,
    wss,
    port: actualPort,
    instanceId,
    getRoomCount: () => rooms.size,
    async close() {
      for (const room of Array.from(rooms.values())) {
        if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
        await destroyRoom(room);
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (!opts.httpServer) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}
