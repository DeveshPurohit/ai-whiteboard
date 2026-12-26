import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import * as Y from 'yjs';
import {
  applyInverseDiff,
  applyObjectsBatch,
  BOARD_TEMPLATES,
  canComment,
  canEdit,
  canManage,
  canRead,
  deleteBoardObject,
  getBoardObject,
  getBoardObjects,
  isValidObjectType,
  isValidRole,
  normalizeObjectInput,
  ORIGIN_REST_PREFIX,
  ORIGIN_UNDO_AI_PREFIX,
  patchBoardObject,
  pickUserColor,
  randomId,
  STICKY_COLORS,
  upsertBoardObject,
} from '@mirro/shared';
import type {
  AiActionDiff,
  AiJobType,
  BatchOp,
  BoardObject,
  BoardObjectInput,
  BoardObjectPatch,
  Role,
  TemplateId,
} from '@mirro/shared';
import {
  boardExists,
  compactBoard,
  extractBearerToken,
  hashPassword,
  listSnapshots,
  loadBoardDoc,
  mutateBoardDoc,
  resolveBoardRole,
  restoreBoardSnapshot,
  signToken,
  verifyPassword,
  verifyToken,
  type DbClient,
  type MessageBus,
  type TokenPayload,
} from '@mirro/server-core';

interface AuthedRequest extends Request {
  user?: TokenPayload | null;
  boardRole?: Role | null;
  shareToken?: string | null;
}

export interface ApiAppOptions {
  db: DbClient;
  bus: MessageBus;
  enableEvalHooks?: boolean;
  corsOrigin?: string;
}

function asyncHandler(
  fn: (req: AuthedRequest, res: Response, next: NextFunction) => Promise<void>
) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}

function mapAiJobRow(r: Record<string, unknown>) {
  return {
    id: r.id,
    boardId: r.board_id,
    type: r.type,
    status: r.status,
    progress: Number(r.progress ?? 0),
    stage: r.stage,
    prompt: r.prompt ?? null,
    selectedIds: typeof r.selected_ids === 'string' ? JSON.parse(r.selected_ids) : r.selected_ids ?? [],
    engine: r.engine ?? null,
    result: typeof r.result === 'string' ? JSON.parse(r.result) : r.result ?? null,
    diff: typeof r.diff === 'string' ? JSON.parse(r.diff) : r.diff ?? null,
    error: r.error ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
  };
}

export function createApiApp(opts: ApiAppOptions): Express {
  const { db, bus } = opts;
  const evalEnabled = opts.enableEvalHooks ?? process.env.ENABLE_EVAL_HOOKS === 'true';
  const app = express();

  app.use(
    cors({
      origin: opts.corsOrigin ?? process.env.CORS_ORIGIN ?? true,
      credentials: true,
    })
  );
  app.use(express.json({ limit: '10mb' }));

  // Attach parsed JWT user if present (does not reject anonymous share-link requests).
  app.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
    const token =
      extractBearerToken(req.headers.authorization) ??
      (typeof req.query.token === 'string' ? req.query.token : null);
    req.user = token ? verifyToken(token) : null;
    req.shareToken =
      typeof req.headers['x-share-token'] === 'string'
        ? req.headers['x-share-token']
        : typeof req.query.share === 'string'
          ? req.query.share
          : null;
    next();
  });

  function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    next();
  }

  function requireBoardAccess(check: (role: Role | null | undefined) => boolean, minRoleLabel: string) {
    return async (req: AuthedRequest, res: Response, next: NextFunction) => {
      try {
        const boardId = String(req.params.boardId);
        const exists = await boardExists(db, boardId);
        if (!exists) {
          res.status(404).json({ error: 'Board not found' });
          return;
        }
        const role = await resolveBoardRole(db, boardId, req.user ?? null, req.shareToken);
        if (!role) {
          res.status(req.user ? 403 : 401).json({
            error: req.user ? 'Access denied for this board' : 'Authentication required',
          });
          return;
        }
        if (!check(role)) {
          res.status(403).json({ error: `Requires ${minRoleLabel} role (you have "${role}")` });
          return;
        }
        req.boardRole = role;
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', db: db.kind, bus: bus.kind, evalHooks: evalEnabled });
  });

  // ──────────────────────────────────────────────────────────────
  // Eval Test Hooks (Exact contract specified in brief)
  // ──────────────────────────────────────────────────────────────
  if (evalEnabled) {
    app.post(
      '/api/eval/session',
      asyncHandler(async (_req, res) => {
        const suffix = randomId('eval');
        const roles: Role[] = ['owner', 'editor', 'commenter', 'viewer'];
        const users: Record<Role, { id: string; email: string; name: string; color: string; token: string }> =
          {} as never;

        for (const role of roles) {
          const id = `${suffix}_${role}`;
          const email = `${role}+${suffix}@eval.mirro.local`;
          const name = `Eval ${role.charAt(0).toUpperCase() + role.slice(1)}`;
          const color = pickUserColor(id);
          await db.query(
            `INSERT INTO users (id, email, name, password_hash, color)
             VALUES ($1, $2, $3, $4, $5)`,
            [id, email, name, hashPassword(randomId('pw')), color]
          );
          const token = signToken({ sub: id, email, name, color });
          users[role] = { id, email, name, color, token };
        }

        const wsId = randomId('ws');
        const boardId = randomId('brd');
        await db.query(
          `INSERT INTO workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
          [wsId, `Eval Workspace ${suffix}`, users.owner.id]
        );
        await db.query(
          `INSERT INTO boards (id, workspace_id, title, created_by) VALUES ($1, $2, $3, $4)`,
          [boardId, wsId, `Eval Board ${suffix}`, users.owner.id]
        );
        for (const role of roles) {
          await db.query(
            `INSERT INTO board_members (board_id, user_id, role) VALUES ($1, $2, $3)`,
            [boardId, users[role].id, role]
          );
        }

        await compactBoard(db, boardId, { isManual: true, label: 'Initial state', createdBy: users.owner.id });

        res.status(201).json({
          board_id: boardId,
          owner_token: users.owner.token,
          editor_token: users.editor.token,
          commenter_token: users.commenter.token,
          viewer_token: users.viewer.token,
        });
      })
    );
  }

  // ──────────────────────────────────────────────────────────────
  // Auth
  // ──────────────────────────────────────────────────────────────
  app.post(
    '/api/auth/register',
    asyncHandler(async (req, res) => {
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const name = String(req.body?.name ?? '').trim();
      const password = String(req.body?.password ?? '');

      if (!email || !email.includes('@')) {
        res.status(400).json({ error: 'Valid email is required' });
        return;
      }
      if (!name) {
        res.status(400).json({ error: 'Name is required' });
        return;
      }
      if (password.length < 6) {
        res.status(400).json({ error: 'Password must be at least 6 characters' });
        return;
      }

      const existing = await db.query(`SELECT id FROM users WHERE email = $1`, [email]);
      if (existing.rows.length > 0) {
        res.status(409).json({ error: 'An account with this email already exists' });
        return;
      }

      const id = randomId('usr');
      const color = pickUserColor(id);
      await db.query(
        `INSERT INTO users (id, email, name, password_hash, color) VALUES ($1, $2, $3, $4, $5)`,
        [id, email, name, hashPassword(password), color]
      );

      // Provision a default workspace so new users land smoothly.
      await db.query(
        `INSERT INTO workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
        [randomId('ws'), `${name}'s Workspace`, id]
      );

      const token = signToken({ sub: id, email, name, color });
      res.status(201).json({
        token,
        user: { id, email, name, color },
      });
    })
  );

  app.post(
    '/api/auth/login',
    asyncHandler(async (req, res) => {
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      const result = await db.query<{
        id: string;
        email: string;
        name: string;
        password_hash: string;
        color: string;
      }>(`SELECT id, email, name, password_hash, color FROM users WHERE email = $1`, [email]);

      if (result.rows.length === 0 || !verifyPassword(password, result.rows[0].password_hash)) {
        res.status(401).json({ error: 'Invalid email or password' });
        return;
      }

      const user = result.rows[0];
      const token = signToken({
        sub: user.id,
        email: user.email,
        name: user.name,
        color: user.color,
      });
      res.json({
        token,
        user: { id: user.id, email: user.email, name: user.name, color: user.color },
      });
    })
  );

  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res: Response) => {
    const u = req.user!;
    res.json({ user: { id: u.sub, email: u.email, name: u.name, color: u.color } });
  });

  // ──────────────────────────────────────────────────────────────
  // Workspaces & Boards
  // ──────────────────────────────────────────────────────────────
  app.get(
    '/api/workspaces',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT DISTINCT w.id, w.name, w.owner_id AS "ownerId", w.created_at AS "createdAt"
         FROM workspaces w
         LEFT JOIN boards b ON b.workspace_id = w.id
         LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = $1
         WHERE w.owner_id = $1 OR bm.user_id = $1
         ORDER BY w.created_at DESC`,
        [req.user!.sub]
      );
      res.json({ workspaces: result.rows });
    })
  );

  app.post(
    '/api/workspaces',
    requireAuth,
    asyncHandler(async (req, res) => {
      const name = String(req.body?.name ?? '').trim();
      if (!name) {
        res.status(400).json({ error: 'Workspace name is required' });
        return;
      }
      const id = randomId('ws');
      await db.query(`INSERT INTO workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [
        id,
        name,
        req.user!.sub,
      ]);
      res.status(201).json({
        workspace: { id, name, ownerId: req.user!.sub, createdAt: new Date().toISOString() },
      });
    })
  );

  app.get(
    '/api/boards',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT b.id, b.workspace_id AS "workspaceId", b.title,
                b.share_enabled AS "shareEnabled", b.share_token AS "shareToken",
                b.share_role AS "shareRole", b.created_by AS "createdBy",
                b.created_at AS "createdAt", b.updated_at AS "updatedAt",
                bm.role
         FROM boards b
         JOIN board_members bm ON bm.board_id = b.id
         WHERE bm.user_id = $1
         ORDER BY b.updated_at DESC`,
        [req.user!.sub]
      );
      res.json({ boards: result.rows });
    })
  );

  app.post(
    '/api/boards',
    requireAuth,
    asyncHandler(async (req, res) => {
      const title = String(req.body?.title ?? 'Untitled Board').trim() || 'Untitled Board';
      let workspaceId = req.body?.workspaceId ? String(req.body.workspaceId) : '';
      const templateId = req.body?.templateId as TemplateId | undefined;

      if (!workspaceId) {
        const ws = await db.query<{ id: string }>(
          `SELECT id FROM workspaces WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 1`,
          [req.user!.sub]
        );
        if (ws.rows.length > 0) {
          workspaceId = ws.rows[0].id;
        } else {
          workspaceId = randomId('ws');
          await db.query(`INSERT INTO workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [
            workspaceId,
            `${req.user!.name}'s Workspace`,
            req.user!.sub,
          ]);
        }
      }

      const id = randomId('brd');
      await db.query(
        `INSERT INTO boards (id, workspace_id, title, created_by) VALUES ($1, $2, $3, $4)`,
        [id, workspaceId, title, req.user!.sub]
      );
      await db.query(
        `INSERT INTO board_members (board_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [id, req.user!.sub]
      );

      if (templateId && templateId in BOARD_TEMPLATES) {
        const objs = BOARD_TEMPLATES[templateId].build(60, 60, req.user!.sub);
        await mutateBoardDoc(
          db,
          id,
          (doc) => applyObjectsBatch(doc, objs.map((o) => ({ kind: 'upsert', object: o })), req.user!.sub, `${ORIGIN_REST_PREFIX}template`),
          { actorId: req.user!.sub, origin: `${ORIGIN_REST_PREFIX}template` }
        );
      }

      await compactBoard(db, id, { isManual: true, label: 'Initial state', createdBy: req.user!.sub });

      res.status(201).json({
        board: {
          id,
          workspaceId,
          title,
          shareEnabled: false,
          shareToken: null,
          shareRole: 'viewer',
          createdBy: req.user!.sub,
          role: 'owner',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      });
    })
  );

  app.get(
    '/api/boards/:boardId',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT id, workspace_id AS "workspaceId", title,
                share_enabled AS "shareEnabled", share_token AS "shareToken",
                share_role AS "shareRole", created_by AS "createdBy",
                created_at AS "createdAt", updated_at AS "updatedAt"
         FROM boards WHERE id = $1`,
        [String(req.params.boardId)]
      );
      const board = result.rows[0];
      res.json({ board: { ...board, role: req.boardRole } });
    })
  );

  app.patch(
    '/api/boards/:boardId',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const title = String(req.body?.title ?? '').trim();
      if (!title) {
        res.status(400).json({ error: 'Title is required' });
        return;
      }
      await db.query(`UPDATE boards SET title = $1, updated_at = NOW() WHERE id = $2`, [
        title,
        String(req.params.boardId),
      ]);
      res.json({ ok: true, title });
    })
  );

  app.delete(
    '/api/boards/:boardId',
    requireBoardAccess(canManage, 'owner'),
    asyncHandler(async (req, res) => {
      await db.query(`DELETE FROM boards WHERE id = $1`, [String(req.params.boardId)]);
      res.json({ deleted: true });
    })
  );

  // ──────────────────────────────────────────────────────────────
  // Members & Share Links (Owner-managed RBAC)
  // ──────────────────────────────────────────────────────────────
  app.get(
    '/api/boards/:boardId/members',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT u.id AS "userId", u.email, u.name, u.color, bm.role, bm.created_at AS "createdAt"
         FROM board_members bm
         JOIN users u ON u.id = bm.user_id
         WHERE bm.board_id = $1
         ORDER BY bm.created_at ASC`,
        [String(req.params.boardId)]
      );
      res.json({ members: result.rows });
    })
  );

  app.post(
    '/api/boards/:boardId/members',
    requireBoardAccess(canManage, 'owner'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const role = req.body?.role;
      if (!email || !isValidRole(role) || role === 'owner') {
        res.status(400).json({ error: 'Valid email and role (editor|commenter|viewer) required' });
        return;
      }

      const userRes = await db.query<{ id: string; name: string; color: string }>(
        `SELECT id, name, color FROM users WHERE email = $1`,
        [email]
      );
      if (userRes.rows.length === 0) {
        res.status(404).json({ error: 'User with that email was not found' });
        return;
      }
      const target = userRes.rows[0];

      await db.query(
        `INSERT INTO board_members (board_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (board_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [boardId, target.id, role]
      );

      const nid = randomId('ntf');
      const message = `${req.user?.name ?? 'Someone'} invited you to a board as ${role}`;
      await db.query(
        `INSERT INTO notifications (id, user_id, board_id, kind, message) VALUES ($1, $2, $3, 'invite', $4)`,
        [nid, target.id, boardId, message]
      );
      await bus.publishUserEvent({
        kind: 'notification',
        userId: target.id,
        data: { id: nid, boardId, kind: 'invite', message, read: false, createdAt: new Date().toISOString() },
      });

      res.status(201).json({ member: { userId: target.id, email, name: target.name, color: target.color, role } });
    })
  );

  app.patch(
    '/api/boards/:boardId/members/:userId',
    requireBoardAccess(canManage, 'owner'),
    asyncHandler(async (req, res) => {
      const role = req.body?.role;
      if (!isValidRole(role)) {
        res.status(400).json({ error: 'Invalid role' });
        return;
      }
      await db.query(
        `UPDATE board_members SET role = $1 WHERE board_id = $2 AND user_id = $3`,
        [role, String(req.params.boardId), String(req.params.userId)]
      );
      res.json({ ok: true, role });
    })
  );

  app.post(
    '/api/boards/:boardId/share',
    requireBoardAccess(canManage, 'owner'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const enabled = Boolean(req.body?.enabled);
      const rawRole = req.body?.role ?? 'viewer';
      const role: Exclude<Role, 'owner'> =
        rawRole === 'editor' || rawRole === 'commenter' || rawRole === 'viewer'
          ? rawRole
          : 'viewer';
      const regenerate = Boolean(req.body?.regenerate);

      const cur = await db.query<{ share_token: string | null }>(
        `SELECT share_token FROM boards WHERE id = $1`,
        [boardId]
      );
      const shareToken =
        regenerate || !cur.rows[0]?.share_token ? randomId('shr') : cur.rows[0].share_token;

      await db.query(
        `UPDATE boards SET share_enabled = $1, share_role = $2, share_token = $3, updated_at = NOW()
         WHERE id = $4`,
        [enabled, role, shareToken, boardId]
      );
      res.json({ shareEnabled: enabled, shareRole: role, shareToken });
    })
  );

  app.get(
    '/api/share/:shareToken',
    asyncHandler(async (req, res) => {
      const result = await db.query<{ id: string; title: string; share_role: Role }>(
        `SELECT id, title, share_role FROM boards WHERE share_token = $1 AND share_enabled = TRUE`,
        [String(req.params.shareToken)]
      );
      if (result.rows.length === 0) {
        res.status(404).json({ error: 'Share link is invalid or disabled' });
        return;
      }
      const b = result.rows[0];
      res.json({ boardId: b.id, title: b.title, role: b.share_role });
    })
  );

  // ──────────────────────────────────────────────────────────────
  // Board Objects (CRDT-backed REST API — live synced to browsers!)
  // ──────────────────────────────────────────────────────────────
  app.get(
    '/api/boards/:boardId/objects',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const loaded = await loadBoardDoc(db, String(req.params.boardId));
      const objects = getBoardObjects(loaded.doc);
      loaded.doc.destroy();
      res.json({ objects });
    })
  );

  app.post(
    '/api/boards/:boardId/objects',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const body = (req.body ?? {}) as BoardObjectInput;
      if (!isValidObjectType(body.type)) {
        res.status(400).json({ error: 'Invalid object type. Must be sticky|rect|ellipse|text|connector|frame' });
        return;
      }
      const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : randomId(body.type);
      const obj = normalizeObjectInput(id, body, req.user?.sub);

      const { doc } = await mutateBoardDoc(
        db,
        boardId,
        (d) => upsertBoardObject(d, obj, `${ORIGIN_REST_PREFIX}${req.user?.sub ?? 'api'}`),
        { actorId: req.user?.sub, origin: `${ORIGIN_REST_PREFIX}${req.user?.sub ?? 'api'}`, bus, instanceId: 'api' }
      );
      doc.destroy();

      res.status(201).json({ id: obj.id, object: obj });
    })
  );

  app.patch(
    '/api/boards/:boardId/objects/:id',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const objectId = String(req.params.id);
      const patch = (req.body ?? {}) as BoardObjectPatch;

      let updated: BoardObject | null = null;
      const { doc } = await mutateBoardDoc(
        db,
        boardId,
        (d) => {
          updated = patchBoardObject(
            d,
            objectId,
            patch,
            req.user?.sub,
            `${ORIGIN_REST_PREFIX}${req.user?.sub ?? 'api'}`
          );
        },
        { actorId: req.user?.sub, origin: `${ORIGIN_REST_PREFIX}${req.user?.sub ?? 'api'}`, bus, instanceId: 'api' }
      );
      doc.destroy();

      if (!updated) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      res.json({ id: objectId, object: updated });
    })
  );

  app.delete(
    '/api/boards/:boardId/objects/:id',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const objectId = String(req.params.id);
      let existed = false;

      const { doc } = await mutateBoardDoc(
        db,
        boardId,
        (d) => {
          existed = deleteBoardObject(d, objectId, `${ORIGIN_REST_PREFIX}${req.user?.sub ?? 'api'}`);
        },
        { actorId: req.user?.sub, origin: `${ORIGIN_REST_PREFIX}${req.user?.sub ?? 'api'}`, bus, instanceId: 'api' }
      );
      doc.destroy();

      if (!existed) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      res.json({ deleted: true, id: objectId });
    })
  );

  // Ultra-fast binary Yjs snapshot download (for 2,000-object board < 2s load).
  app.get(
    '/api/boards/:boardId/snapshot/binary',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const loaded = await loadBoardDoc(db, String(req.params.boardId));
      const state = Y.encodeStateAsUpdate(loaded.doc);
      const count = getBoardObjects(loaded.doc).length;
      loaded.doc.destroy();
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Object-Count', String(count));
      res.send(Buffer.from(state));
    })
  );

  // Instantiate built-in template (retro | user-journey) as a normal CRDT batch edit.
  app.post(
    '/api/boards/:boardId/templates/:templateId',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const templateId = String(req.params.templateId) as TemplateId;
      const tpl = BOARD_TEMPLATES[templateId];
      if (!tpl) {
        res.status(404).json({ error: 'Template not found' });
        return;
      }
      const ox = Number(req.body?.x ?? 80);
      const oy = Number(req.body?.y ?? 80);
      const objs = tpl.build(ox, oy, req.user?.sub);

      const { doc } = await mutateBoardDoc(
        db,
        boardId,
        (d) =>
          applyObjectsBatch(
            d,
            objs.map((o) => ({ kind: 'upsert', object: o })),
            req.user?.sub,
            `${ORIGIN_REST_PREFIX}template`
          ),
        { actorId: req.user?.sub, origin: `${ORIGIN_REST_PREFIX}template`, bus, instanceId: 'api' }
      );
      doc.destroy();

      res.status(201).json({ templateId, createdCount: objs.length });
    })
  );

  // Bulk seed endpoint for 2,000-object load & smooth-panning benchmark.
  app.post(
    '/api/boards/:boardId/seed',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const count = Math.min(5000, Math.max(1, Number(req.body?.count ?? 2000)));
      const cols = Math.ceil(Math.sqrt(count));
      const ops: BatchOp[] = [];
      const now = Date.now();
      const sampleTopics = [
        'Improve CRDT merge perf',
        'Add Redis failover',
        'Cache hot board snapshots',
        'Refine mobile pan gestures',
        'Audit share link RBAC',
        'Automate version pruning',
      ];
      for (let i = 0; i < count; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        ops.push({
          kind: 'upsert' as const,
          object: {
            id: randomId('seed'),
            type: 'sticky' as const,
            x: col * 230,
            y: row * 190,
            w: 200,
            h: 160,
            text: `#${i + 1} ${sampleTopics[i % sampleTopics.length]}`,
            color: STICKY_COLORS[i % STICKY_COLORS.length],
            stroke: '#eab308',
            textColor: '#0f172a',
            fontSize: 13,
            zIndex: i,
            createdBy: req.user?.sub,
            updatedBy: req.user?.sub,
            createdAt: now,
            updatedAt: now,
          },
        });
      }

      const { doc } = await mutateBoardDoc(
        db,
        boardId,
        (d) => applyObjectsBatch(d, ops, req.user?.sub, `${ORIGIN_REST_PREFIX}seed`),
        { actorId: req.user?.sub, origin: `${ORIGIN_REST_PREFIX}seed`, bus, instanceId: 'api' }
      );
      doc.destroy();

      await compactBoard(db, boardId, {
        isManual: true,
        label: `Seeded ${count} objects`,
        createdBy: req.user?.sub,
      });

      res.status(201).json({ seeded: count });
    })
  );

  // ──────────────────────────────────────────────────────────────
  // Version History & Snapshot Compaction / Restore
  // ──────────────────────────────────────────────────────────────
  app.get(
    '/api/boards/:boardId/history',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const snapshots = await listSnapshots(db, String(req.params.boardId));
      res.json({ snapshots });
    })
  );

  app.post(
    '/api/boards/:boardId/history',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const label = typeof req.body?.label === 'string' && req.body.label.trim()
        ? req.body.label.trim()
        : undefined;
      const snapshot = await compactBoard(db, boardId, {
        isManual: true,
        label,
        createdBy: req.user?.sub ?? null,
      });
      await bus.publishBoardEvent({
        kind: 'snapshot_created',
        boardId,
        data: { snapshot },
      });
      res.status(201).json({ snapshot });
    })
  );

  app.post(
    '/api/boards/:boardId/history/:snapshotId/restore',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const snapshotId = String(req.params.snapshotId);
      const result = await restoreBoardSnapshot(
        db,
        boardId,
        snapshotId,
        req.user?.sub ?? 'system',
        bus,
        'api'
      );
      res.json({ restored: true, ...result });
    })
  );

  // ──────────────────────────────────────────────────────────────
  // Comments, Mentions & Notifications
  // ──────────────────────────────────────────────────────────────
  app.get(
    '/api/boards/:boardId/comments',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT c.id, c.board_id AS "boardId", c.object_id AS "objectId",
                c.parent_id AS "parentId", c.author_id AS "authorId",
                u.name AS "authorName", u.color AS "authorColor",
                c.body, c.mentions, c.resolved, c.created_at AS "createdAt"
         FROM comments c
         JOIN users u ON u.id = c.author_id
         WHERE c.board_id = $1
         ORDER BY c.created_at ASC`,
        [String(req.params.boardId)]
      );
      res.json({ comments: result.rows });
    })
  );

  app.post(
    '/api/boards/:boardId/comments',
    requireBoardAccess(canComment, 'commenter'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const body = String(req.body?.body ?? '').trim();
      const objectId = req.body?.objectId ? String(req.body.objectId) : null;
      const parentId = req.body?.parentId ? String(req.body.parentId) : null;
      if (!body) {
        res.status(400).json({ error: 'Comment body is required' });
        return;
      }

      // Resolve @mentions against board members (matching email prefix or name token)
      const membersRes = await db.query<{ user_id: string; name: string; email: string }>(
        `SELECT u.id AS user_id, u.name, u.email
         FROM board_members bm
         JOIN users u ON u.id = bm.user_id
         WHERE bm.board_id = $1`,
        [boardId]
      );
      const lowerBody = body.toLowerCase();
      const mentionedUserIds: string[] = [];
      for (const m of membersRes.rows) {
        const emailPrefix = m.email.split('@')[0].toLowerCase();
        const firstName = m.name.split(/\s+/)[0].toLowerCase();
        if (
          lowerBody.includes(`@${emailPrefix}`) ||
          lowerBody.includes(`@${firstName}`) ||
          lowerBody.includes(`@${m.email.toLowerCase()}`)
        ) {
          mentionedUserIds.push(m.user_id);
        }
      }

      const id = randomId('cmt');
      await db.query(
        `INSERT INTO comments (id, board_id, object_id, parent_id, author_id, body, mentions)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, boardId, objectId, parentId, req.user!.sub, body, JSON.stringify(mentionedUserIds)]
      );

      const comment = {
        id,
        boardId,
        objectId,
        parentId,
        authorId: req.user!.sub,
        authorName: req.user!.name,
        authorColor: req.user!.color,
        body,
        mentions: mentionedUserIds,
        resolved: false,
        createdAt: new Date().toISOString(),
      };

      // Persist & push mention notifications
      for (const uid of mentionedUserIds) {
        if (uid === req.user!.sub) continue;
        const nid = randomId('ntf');
        const message = `${req.user!.name} mentioned you: "${body.slice(0, 80)}"`;
        await db.query(
          `INSERT INTO notifications (id, user_id, board_id, comment_id, kind, message)
           VALUES ($1, $2, $3, $4, 'mention', $5)`,
          [nid, uid, boardId, id, message]
        );
        await bus.publishUserEvent({
          kind: 'notification',
          userId: uid,
          data: { id: nid, boardId, commentId: id, kind: 'mention', message, read: false, createdAt: comment.createdAt },
        });
      }

      await bus.publishBoardEvent({
        kind: 'comment_created',
        boardId,
        data: comment,
      });

      res.status(201).json({ comment });
    })
  );

  app.patch(
    '/api/boards/:boardId/comments/:commentId',
    requireBoardAccess(canComment, 'commenter'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const commentId = String(req.params.commentId);
      const resolved = Boolean(req.body?.resolved);
      await db.query(
        `UPDATE comments SET resolved = $1 WHERE id = $2 AND board_id = $3`,
        [resolved, commentId, boardId]
      );
      await bus.publishBoardEvent({
        kind: 'comment_resolved',
        boardId,
        data: { id: commentId, resolved },
      });
      res.json({ id: commentId, resolved });
    })
  );

  app.get(
    '/api/notifications',
    requireAuth,
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT id, user_id AS "userId", board_id AS "boardId", comment_id AS "commentId",
                kind, message, read, created_at AS "createdAt"
         FROM notifications
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [req.user!.sub]
      );
      res.json({ notifications: result.rows });
    })
  );

  app.post(
    '/api/notifications/:id/read',
    requireAuth,
    asyncHandler(async (req, res) => {
      await db.query(`UPDATE notifications SET read = TRUE WHERE id = $1 AND user_id = $2`, [
        String(req.params.id),
        req.user!.sub,
      ]);
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/notifications/read-all',
    requireAuth,
    asyncHandler(async (req, res) => {
      await db.query(`UPDATE notifications SET read = TRUE WHERE user_id = $1`, [req.user!.sub]);
      res.json({ ok: true });
    })
  );

  // ──────────────────────────────────────────────────────────────
  // Async AI Facilitator & Conflict-Safe Undo
  // ──────────────────────────────────────────────────────────────
  app.post(
    '/api/boards/:boardId/ai/jobs',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const type = String(req.body?.type ?? '') as AiJobType;
      if (!['cluster', 'diagram', 'summary', 'critique'].includes(type)) {
        res.status(400).json({ error: 'Invalid AI job type. Must be cluster|diagram|summary|critique' });
        return;
      }
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : null;
      const selectedIds = Array.isArray(req.body?.selectedIds)
        ? req.body.selectedIds.map(String)
        : [];
      const jobId = randomId('ai');

      await db.query(
        `INSERT INTO ai_jobs (id, board_id, type, status, progress, stage, prompt, selected_ids, created_by)
         VALUES ($1, $2, $3, 'queued', 0, 'Queued for AI worker...', $4, $5, $6)`,
        [jobId, boardId, type, prompt, JSON.stringify(selectedIds), req.user!.sub]
      );

      await bus.enqueueAiJob({ jobId, boardId });

      const jobRow = await db.query(`SELECT * FROM ai_jobs WHERE id = $1`, [jobId]);
      res.status(202).json({ job: mapAiJobRow(jobRow.rows[0]) });
    })
  );

  app.get(
    '/api/boards/:boardId/ai/jobs',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT * FROM ai_jobs WHERE board_id = $1 ORDER BY created_at DESC LIMIT 30`,
        [String(req.params.boardId)]
      );
      res.json({ jobs: result.rows.map(mapAiJobRow) });
    })
  );

  app.get(
    '/api/boards/:boardId/ai/jobs/:jobId',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const result = await db.query(
        `SELECT * FROM ai_jobs WHERE id = $1 AND board_id = $2`,
        [String(req.params.jobId), String(req.params.boardId)]
      );
      if (result.rows.length === 0) {
        res.status(404).json({ error: 'AI job not found' });
        return;
      }
      res.json({ job: mapAiJobRow(result.rows[0]) });
    })
  );

  // Conflict-safe undo for ANY AI job (usable by any editor, survives refresh!).
  app.post(
    '/api/boards/:boardId/ai/jobs/:jobId/undo',
    requireBoardAccess(canEdit, 'editor'),
    asyncHandler(async (req, res) => {
      const boardId = String(req.params.boardId);
      const jobId = String(req.params.jobId);
      const result = await db.query<{ status: string; diff: unknown }>(
        `SELECT status, diff FROM ai_jobs WHERE id = $1 AND board_id = $2`,
        [jobId, boardId]
      );
      if (result.rows.length === 0) {
        res.status(404).json({ error: 'AI job not found' });
        return;
      }
      const row = result.rows[0];
      if (row.status === 'undone') {
        res.json({ undone: true, alreadyUndone: true });
        return;
      }
      const diff: AiActionDiff | null =
        typeof row.diff === 'string'
          ? (JSON.parse(row.diff) as AiActionDiff)
          : (row.diff as AiActionDiff | null);
      if (!diff) {
        res.status(400).json({ error: 'This AI job has no reversible canvas diff' });
        return;
      }

      let outcome = { revertedCount: 0, skippedConflicts: 0 };
      const origin = `${ORIGIN_UNDO_AI_PREFIX}${jobId}`;
      const { doc } = await mutateBoardDoc(
        db,
        boardId,
        (d) => {
          outcome = applyInverseDiff(d, diff, origin);
        },
        { actorId: req.user?.sub, origin, bus, instanceId: 'api' }
      );
      doc.destroy();

      await db.query(
        `UPDATE ai_jobs SET status = 'undone', stage = 'Undone by editor', updated_at = NOW() WHERE id = $1`,
        [jobId]
      );
      await bus.publishBoardEvent({
        kind: 'ai_undone',
        boardId,
        data: { jobId, ...outcome },
      });

      res.json({ undone: true, jobId, ...outcome });
    })
  );

  app.get(
    '/api/boards/:boardId/objects/:id',
    requireBoardAccess(canRead, 'viewer'),
    asyncHandler(async (req, res) => {
      const loaded = await loadBoardDoc(db, String(req.params.boardId));
      const obj = getBoardObject(loaded.doc, String(req.params.id));
      loaded.doc.destroy();
      if (!obj) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      res.json({ object: obj });
    })
  );

  // Error handler
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[api] unhandled error', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  });

  return app;
}
