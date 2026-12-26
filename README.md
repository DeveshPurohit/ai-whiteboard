# Mirro — Realtime Collaborative Whiteboard & AI Facilitator

Mirro is an infinite collaborative whiteboard built with a multi-service architecture: a high-performance HTML5 Canvas web client, a Yjs CRDT realtime sync server horizontally scaled with Redis pub/sub, PostgreSQL snapshot + incremental update persistence, an RBAC-enforced REST API, and an async AI facilitator worker.

## Architecture

```mermaid
flowchart LR
  Web["Web Client (React + HTML5 Canvas + Yjs + IndexedDB)"]
  Nginx["Nginx LB (/api + /ws)"]
  API["API Service (Express + RBAC + Eval Hooks)"]
  S1["Sync Server 1 (Yjs WS)"]
  S2["Sync Server 2 (Yjs WS)"]
  Redis["Redis (Pub/Sub + AI Job Queue)"]
  Worker["Async AI Worker (Gemini / OpenAI / Local NLP)"]
  PG["PostgreSQL (Snapshots + Incremental Updates)"]

  Web --> Nginx
  Nginx --> API
  Nginx --> S1
  Nginx --> S2
  API --> PG
  API --> Redis
  S1 --> PG
  S2 --> PG
  S1 <--> Redis
  S2 <--> Redis
  Redis <--> Worker
  Worker --> PG
```

## Monorepo Layout

| Path | Service / Package | Purpose |
| --- | --- | --- |
| `packages/shared` | `@mirro/shared` | Shared CRDT schema (`Y.Map<Y.Map>`), conflict-safe diff/undo helpers, RBAC role ranks, board templates |
| `packages/server-core` | `@mirro/server-core` | Postgres client (`pg` + zero-setup `pglite` fallback), scrypt/HMAC-JWT auth, Redis/in-memory bus, snapshot compaction & restore |
| `services/api` | `@mirro/api` | Auth, workspaces, boards, RBAC share links, CRDT-backed object REST endpoints, eval hooks, comments/mentions/notifications, history, AI job enqueue/undo |
| `services/sync` | `@mirro/sync` | WebSocket Yjs sync + awareness (live cursors), server-side RBAC enforcement, Redis pub/sub horizontal scaling across 2+ instances |
| `services/ai-worker` | `@mirro/ai-worker` | Async queue consumer for `cluster`, `diagram`, `summary`, and `critique` (Gemini / OpenAI / deterministic local NLP fallback) |
| `apps/web` | `@mirro/web` | Infinite HTML5 Canvas 2D client with frustum culling (60 FPS @ 2,000 objects), `y-indexeddb` offline mode, per-user `UndoManager`, export PNG/SVG/PDF, voice-to-sticky |

## Quick Start (Docker Compose — full multi-service stack with 2 sync instances)

```bash
cp .env.example .env
docker compose up --build
```

- Web app: `http://localhost:8080`
- API health: `http://localhost:4000/health`
- Realtime sync runs **two independent instances** (`sync-1` and `sync-2`) behind Nginx round-robin at `/ws/:boardId`, sharing updates & live cursors via Redis pub/sub.

## Local Development (Zero external setup required)

When `DATABASE_URL` and `REDIS_URL` are omitted, `@mirro/server-core` seamlessly uses embedded PostgreSQL (`@electric-sql/pglite`) and an in-memory bus, with the AI worker running inline inside the API process:

```bash
pnpm install
pnpm build
# Run services in separate terminals (or pnpm dev):
pnpm dev:api
pnpm dev:sync
pnpm dev:web
```

## Automated Evaluation Test Hooks

Enabled with `ENABLE_EVAL_HOOKS=true`:

1. **`POST /api/eval/session`**
   Creates a board with four users and returns:
   ```json
   {
     "board_id": "brd_...",
     "owner_token": "...",
     "editor_token": "...",
     "commenter_token": "...",
     "viewer_token": "..."
   }
   ```
2. **`GET /api/boards/{board_id}/objects`** (`Authorization: Bearer <token>`)
   Returns `{ "objects": [{ "id", "type", "x", "y", "w", "h", "text", ... }] }`.
3. **`POST /api/boards/{board_id}/objects`** (`owner`/`editor` only; `403` for `commenter`/`viewer`)
   Body: `{ "type": "sticky|rect|ellipse|text|connector|frame", "x", "y", "w", "h", "text" }`
   Returns `{ "id", "object" }`. Goes through the same `Y.Doc` + DB + Redis pub/sub pipeline so connected browsers see the change live.
4. **`PATCH /api/boards/{board_id}/objects/{id}`** (`owner`/`editor` only)
   Updates fields through the CRDT and broadcasts live to all browsers.

Tip: Open `/boards/{board_id}?token=<jwt>` directly in any browser to jump straight into a board as that eval user.

## Feature Checklist

- **M1 Workspaces & Permissions**: Scrypt + JWT auth, workspaces, boards, server-side RBAC (`owner`, `editor`, `commenter`, `viewer`) enforced on both REST and WebSocket upgrade/update, share links.
- **M2 Infinite Canvas**: Pan/zoom (wheel, trackpad, Space/Hand), sticky/rect/ellipse/text/connector/frame, select/marquee/move/resize, inline editing, per-user undo/redo.
- **M3 Realtime Collaboration**: Yjs CRDT sync, live cursors & names, remote selection highlights, offline persistence via `y-indexeddb`, reconnect merge with exponential backoff, tested with 6+ concurrent editors.
- **M4 Persistence & History**: Snapshots + incremental `board_updates`, automatic & manual compaction, non-destructive CRDT version restore, fast binary snapshot load (< 2s at 2,000 objects).
- **M5 Comments**: Anchored object threads, replies, `@mention` parsing, persistent notifications, resolve/reopen.
- **M6 AI Facilitator**: Async job queue with progress updates for (a) clustering stickies into labeled theme frames, (b) text-to-diagram editable shapes & connectors, (c) board summary with action items — all applied as atomic CRDT edits and 1-click undoable.
- **G1 Exports & Templates**: PNG (2×), SVG (vector), PDF exports; Sprint Retro & User Journey templates.
- **G2 Performance**: HTML5 Canvas 2D with viewport frustum culling + rAF coalescing for smooth panning at 2,000 objects.
- **Bonus**: Voice-to-sticky modal (Web Speech API + text fallback), AI "Critique my system design" posting anchored SRE comments, and 2-instance realtime scaling via Redis pub/sub.

## Verification

```bash
pnpm typecheck
pnpm test
pnpm bench   # 2,000-object compact + load latency benchmark
```

See [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) for deep technical answers to the architecture walkthrough questions.
