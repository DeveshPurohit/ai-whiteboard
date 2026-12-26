import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  getBoardObject,
  getBoardObjects,
  normalizeObjectInput,
  upsertBoardObject,
} from '../packages/shared/src/index.js';
import { createDb, createMessageBus, type DbClient, type MessageBus } from '../packages/server-core/src/index.js';
import { createApiApp } from '../services/api/src/index.js';
import { createSyncServer, MSG_SYNC, type SyncServerHandle } from '../services/sync/src/index.js';
import { processAiJob } from '../services/ai-worker/src/index.js';

function connectWsClient(wsUrl: string, doc: Y.Doc): Promise<{ ws: WebSocket; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    let settled = false;

    ws.on('open', () => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, doc);
      ws.send(encoding.toUint8Array(enc));
    });

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote-ws') return;
      if (ws.readyState === WebSocket.OPEN) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        ws.send(encoding.toUint8Array(enc));
      }
    });

    ws.on('message', (data: ArrayBuffer | Buffer) => {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
      const dec = decoding.createDecoder(bytes);
      const msgType = decoding.readVarUint(dec);
      if (msgType === MSG_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        const syncType = syncProtocol.readSyncMessage(dec, enc, doc, 'remote-ws');
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (!settled && syncType === syncProtocol.messageYjsSyncStep2) {
          settled = true;
          resolve({
            ws,
            close: () =>
              new Promise<void>((r) => {
                if (ws.readyState === WebSocket.CLOSED) return r();
                ws.once('close', () => r());
                ws.close();
              }),
          });
        }
      }
    });

    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('End-to-end API, RBAC, 2-instance sync, AI facilitator & undo', () => {
  let db: DbClient;
  let bus: MessageBus;
  let apiServer: http.Server;
  let apiBase: string;
  let sync1: SyncServerHandle;
  let sync2: SyncServerHandle;
  let stopWorker: () => Promise<void>;

  beforeAll(async () => {
    db = await createDb('pglite://memory');
    bus = createMessageBus('');

    stopWorker = await bus.startAiJobConsumer(async (env) => {
      await processAiJob(db, bus, env.jobId);
    });

    const app = createApiApp({ db, bus, enableEvalHooks: true });
    apiServer = http.createServer(app);
    await new Promise<void>((r) => apiServer.listen(0, r));
    const addr = apiServer.address() as { port: number };
    apiBase = `http://127.0.0.1:${addr.port}`;

    // Start TWO separate realtime sync server instances sharing the same DB + bus!
    sync1 = await createSyncServer({ db, bus, port: 0, instanceId: 'sync-test-1' });
    sync2 = await createSyncServer({ db, bus, port: 0, instanceId: 'sync-test-2' });
  });

  afterAll(async () => {
    await stopWorker();
    await sync1.close();
    await sync2.close();
    await new Promise<void>((r) => apiServer.close(() => r()));
    await bus.close();
    await db.close();
  });

  it('supports exact eval hooks, server-side RBAC, and REST -> live CRDT sync', async () => {
    const sessRes = await fetch(`${apiBase}/api/eval/session`, { method: 'POST' });
    expect(sessRes.status).toBe(201);
    const sess = (await sessRes.json()) as {
      board_id: string;
      owner_token: string;
      editor_token: string;
      commenter_token: string;
      viewer_token: string;
    };
    expect(sess.board_id).toBeTruthy();

    // Connect a live browser-like client to sync-1
    const clientDoc = new Y.Doc();
    const c1 = await connectWsClient(
      `ws://127.0.0.1:${sync1.port}/ws/${sess.board_id}?token=${sess.viewer_token}`,
      clientDoc
    );

    // Viewer & commenter MUST be blocked from creating objects via REST
    const vCreate = await fetch(`${apiBase}/api/boards/${sess.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sess.viewer_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 10, y: 10, w: 200, h: 150, text: 'hack' }),
    });
    expect(vCreate.status).toBe(403);

    const cCreate = await fetch(`${apiBase}/api/boards/${sess.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sess.commenter_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 10, y: 10, w: 200, h: 150, text: 'hack' }),
    });
    expect(cCreate.status).toBe(403);

    // Editor creates an object via REST -> live WS viewer receives it in real time!
    const eCreate = await fetch(`${apiBase}/api/boards/${sess.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sess.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 100, y: 120, w: 200, h: 150, text: 'Hello live' }),
    });
    expect(eCreate.status).toBe(201);
    const { id } = (await eCreate.json()) as { id: string };

    await waitFor(() => getBoardObject(clientDoc, id)?.text === 'Hello live');

    // Editor patches object via REST -> live WS viewer sees the update!
    const ePatch = await fetch(`${apiBase}/api/boards/${sess.board_id}/objects/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${sess.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Patched live', x: 250 }),
    });
    expect(ePatch.status).toBe(200);
    await waitFor(() => getBoardObject(clientDoc, id)?.text === 'Patched live');

    // Viewer tries to push a malicious raw Yjs update over WS -> MUST be dropped server-side!
    upsertBoardObject(
      clientDoc,
      normalizeObjectInput('illegal_obj', { type: 'sticky', x: 0, y: 0, text: 'should not persist' })
    );
    await new Promise((r) => setTimeout(r, 150));

    const listRes = await fetch(`${apiBase}/api/boards/${sess.board_id}/objects`, {
      headers: { Authorization: `Bearer ${sess.owner_token}` },
    });
    const listData = (await listRes.json()) as { objects: Array<{ id: string }> };
    expect(listData.objects.some((o) => o.id === 'illegal_obj')).toBe(false);
    expect(listData.objects.some((o) => o.id === id)).toBe(true);

    await c1.close();
    clientDoc.destroy();
  });

  it('syncs 6 concurrent editors across TWO sync server instances with zero lost edits', async () => {
    const sessRes = await fetch(`${apiBase}/api/eval/session`, { method: 'POST' });
    const sess = (await sessRes.json()) as { board_id: string; owner_token: string; editor_token: string };

    const docs = Array.from({ length: 6 }, () => new Y.Doc());
    const conns = await Promise.all(
      docs.map((doc, idx) => {
        const srv = idx % 2 === 0 ? sync1 : sync2;
        const tok = idx === 0 ? sess.owner_token : sess.editor_token;
        return connectWsClient(`ws://127.0.0.1:${srv.port}/ws/${sess.board_id}?token=${tok}`, doc);
      })
    );

    // All 6 editors concurrently insert 5 stickies each (30 total)
    docs.forEach((doc, uIdx) => {
      for (let i = 0; i < 5; i++) {
        upsertBoardObject(
          doc,
          normalizeObjectInput(`u${uIdx}_n${i}`, {
            type: 'sticky',
            x: uIdx * 220,
            y: i * 180,
            text: `Editor ${uIdx} note ${i}`,
          })
        );
      }
    });

    await waitFor(() => docs.every((d) => getBoardObjects(d).length === 30), 5000);

    for (const c of conns) await c.close();
    for (const d of docs) d.destroy();
  });

  it('runs async AI cluster, diagram, summary, critique, and 1-click undo', async () => {
    const sessRes = await fetch(`${apiBase}/api/eval/session`, { method: 'POST' });
    const sess = (await sessRes.json()) as {
      board_id: string;
      owner_token: string;
      editor_token: string;
      commenter_token: string;
    };

    // Seed stickies via REST
    for (const text of [
      'Redis cache improves latency',
      'Postgres backup failed once',
      'Mobile zoom UX feels laggy',
      'Add JWT rate limit on API',
    ]) {
      await fetch(`${apiBase}/api/boards/${sess.board_id}/objects`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sess.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'sticky', x: 50, y: 50, w: 200, h: 150, text }),
      });
    }

    // Trigger AI diagram job
    const diagRes = await fetch(`${apiBase}/api/boards/${sess.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sess.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'Draw the architecture of a URL shortener' }),
    });
    expect(diagRes.status).toBe(202);
    const { job: diagJob } = (await diagRes.json()) as { job: { id: string } };

    let diagStatus = 'queued';
    await waitFor(() => {
      void fetch(`${apiBase}/api/boards/${sess.board_id}/ai/jobs/${diagJob.id}`, {
        headers: { Authorization: `Bearer ${sess.owner_token}` },
      })
        .then((r) => r.json())
        .then((j) => {
          diagStatus = (j as { job: { status: string } }).job.status;
        });
      return diagStatus === 'completed';
    }, 5000);

    const afterDiag = (await (
      await fetch(`${apiBase}/api/boards/${sess.board_id}/objects`, {
        headers: { Authorization: `Bearer ${sess.owner_token}` },
      })
    ).json()) as { objects: Array<{ id: string; type: string }> };
    expect(afterDiag.objects.length).toBeGreaterThan(10); // 4 stickies + frame + nodes + connectors

    // Undo AI diagram edit!
    const undoRes = await fetch(
      `${apiBase}/api/boards/${sess.board_id}/ai/jobs/${diagJob.id}/undo`,
      { method: 'POST', headers: { Authorization: `Bearer ${sess.owner_token}` } }
    );
    expect(undoRes.status).toBe(200);

    const afterUndo = (await (
      await fetch(`${apiBase}/api/boards/${sess.board_id}/objects`, {
        headers: { Authorization: `Bearer ${sess.owner_token}` },
      })
    ).json()) as { objects: Array<{ id: string }> };
    expect(afterUndo.objects.length).toBe(4);

    // Run AI critique -> posts review comments
    const critRes = await fetch(`${apiBase}/api/boards/${sess.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sess.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'critique' }),
    });
    const { job: critJob } = (await critRes.json()) as { job: { id: string } };
    let critStatus = 'queued';
    await waitFor(() => {
      void fetch(`${apiBase}/api/boards/${sess.board_id}/ai/jobs/${critJob.id}`, {
        headers: { Authorization: `Bearer ${sess.owner_token}` },
      })
        .then((r) => r.json())
        .then((j) => {
          critStatus = (j as { job: { status: string } }).job.status;
        });
      return critStatus === 'completed';
    }, 5000);

    const commentsRes = (await (
      await fetch(`${apiBase}/api/boards/${sess.board_id}/comments`, {
        headers: { Authorization: `Bearer ${sess.commenter_token}` },
      })
    ).json()) as { comments: Array<{ body: string }> };
    expect(commentsRes.comments.length).toBeGreaterThanOrEqual(1);
    expect(commentsRes.comments[0].body).toContain('AI Critique');
  });
});
