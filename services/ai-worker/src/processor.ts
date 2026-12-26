import {
  applyObjectsBatch,
  computeObjectsDiff,
  getBoardObjects,
  ORIGIN_AI_PREFIX,
  randomId,
} from '@mirro/shared';
import type { AiActionDiff, AiJobType, BatchOp, BoardObject } from '@mirro/shared';
import {
  loadBoardDoc,
  mutateBoardDoc,
  type DbClient,
  type MessageBus,
} from '@mirro/server-core';
import {
  callLlmJson,
  type LlmClusterResult,
  type LlmCritiqueResult,
  type LlmDiagramResult,
  type LlmSummaryResult,
} from './llm.js';
import {
  localClusterStickies,
  localCritiqueSystemDesign,
  localGenerateDiagram,
  localSummarizeBoard,
} from './local-nlp.js';

interface AiJobRow {
  id: string;
  board_id: string;
  type: AiJobType;
  prompt: string | null;
  selected_ids: string[] | string;
  created_by: string;
}

async function updateJob(
  db: DbClient,
  bus: MessageBus,
  jobId: string,
  boardId: string,
  fields: {
    status?: string;
    progress?: number;
    stage?: string;
    engine?: string | null;
    result?: Record<string, unknown> | null;
    diff?: AiActionDiff | null;
    error?: string | null;
  }
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: unknown[] = [];
  let idx = 1;

  if (fields.status !== undefined) {
    sets.push(`status = $${idx++}`);
    params.push(fields.status);
  }
  if (fields.progress !== undefined) {
    sets.push(`progress = $${idx++}`);
    params.push(fields.progress);
  }
  if (fields.stage !== undefined) {
    sets.push(`stage = $${idx++}`);
    params.push(fields.stage);
  }
  if (fields.engine !== undefined) {
    sets.push(`engine = $${idx++}`);
    params.push(fields.engine);
  }
  if (fields.result !== undefined) {
    sets.push(`result = $${idx++}`);
    params.push(fields.result ? JSON.stringify(fields.result) : null);
  }
  if (fields.diff !== undefined) {
    sets.push(`diff = $${idx++}`);
    params.push(fields.diff ? JSON.stringify(fields.diff) : null);
  }
  if (fields.error !== undefined) {
    sets.push(`error = $${idx++}`);
    params.push(fields.error);
  }

  params.push(jobId);
  await db.query(`UPDATE ai_jobs SET ${sets.join(', ')} WHERE id = $${idx}`, params);

  const eventKind =
    fields.status === 'completed'
      ? 'ai_complete'
      : fields.status === 'failed'
        ? 'ai_failed'
        : 'ai_progress';

  await bus.publishBoardEvent({
    kind: eventKind,
    boardId,
    data: {
      jobId,
      status: fields.status,
      progress: fields.progress,
      stage: fields.stage,
      engine: fields.engine,
      result: fields.result,
      error: fields.error,
    },
  });
}

export async function processAiJob(
  db: DbClient,
  bus: MessageBus,
  jobId: string
): Promise<void> {
  const res = await db.query<AiJobRow>(
    `SELECT id, board_id, type, prompt, selected_ids, created_by FROM ai_jobs WHERE id = $1`,
    [jobId]
  );
  if (res.rows.length === 0) return;
  const job = res.rows[0];
  const boardId = job.board_id;
  const selectedIds: string[] = Array.isArray(job.selected_ids)
    ? job.selected_ids
    : typeof job.selected_ids === 'string'
      ? (JSON.parse(job.selected_ids || '[]') as string[])
      : [];

  try {
    await updateJob(db, bus, jobId, boardId, {
      status: 'running',
      progress: 15,
      stage: 'Reading board state...',
    });

    const loaded = await loadBoardDoc(db, boardId);
    const beforeObjects = getBoardObjects(loaded.doc);
    loaded.doc.destroy();

    if (job.type === 'cluster') {
      await runClusterJob(db, bus, job, beforeObjects, selectedIds);
    } else if (job.type === 'diagram') {
      await runDiagramJob(db, bus, job, beforeObjects);
    } else if (job.type === 'summary') {
      await runSummaryJob(db, bus, job, beforeObjects);
    } else if (job.type === 'critique') {
      await runCritiqueJob(db, bus, job, beforeObjects);
    }
  } catch (err) {
    console.error('[ai-worker] job failed', jobId, err);
    await updateJob(db, bus, jobId, boardId, {
      status: 'failed',
      progress: 100,
      stage: 'Failed',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function runClusterJob(
  db: DbClient,
  bus: MessageBus,
  job: AiJobRow,
  beforeObjects: BoardObject[],
  selectedIds: string[]
) {
  const stickies = beforeObjects.filter(
    (o) => o.type === 'sticky' && (selectedIds.length === 0 || selectedIds.includes(o.id))
  );
  if (stickies.length === 0) {
    throw new Error('No sticky notes found to cluster');
  }

  await updateJob(db, bus, job.id, job.board_id, {
    progress: 40,
    stage: `Grouping ${stickies.length} sticky notes into themes...`,
  });

  const llm = await callLlmJson<LlmClusterResult>(
    'You are an expert workshop facilitator. Group the given sticky notes into 2 to 6 clear labeled themes. Return JSON: {"clusters":[{"theme":"string","color":"#hex light bg","noteIds":["id1"]}]} assigning every noteId exactly once.',
    JSON.stringify(stickies.map((s) => ({ id: s.id, text: s.text })))
  );

  const plan = llm?.data?.clusters?.length ? llm.data : localClusterStickies(stickies);
  const engine = llm ? llm.engine : 'local-nlp';

  await updateJob(db, bus, job.id, job.board_id, {
    progress: 75,
    stage: `Creating ${plan.clusters.length} labeled frames via CRDT...`,
    engine,
  });

  // Position cluster frames starting near the top-left of the selected stickies
  const anchorX = Math.min(...stickies.map((s) => s.x));
  const anchorY = Math.min(...stickies.map((s) => s.y));
  const noteById = new Map(stickies.map((s) => [s.id, s]));
  const assigned = new Set<string>();
  const ops: BatchOp[] = [];
  const now = Date.now();
  const cols = Math.min(3, Math.max(1, plan.clusters.length));
  const framePad = 24;
  const stickyGap = 18;
  const cardW = 200;
  const cardH = 150;
  let curX = anchorX;
  let curY = anchorY;
  let rowMaxH = 0;

  plan.clusters.forEach((cluster, idx) => {
    const validIds = cluster.noteIds.filter((id) => noteById.has(id) && !assigned.has(id));
    if (validIds.length === 0) return;
    validIds.forEach((id) => assigned.add(id));

    const innerCols = Math.min(2, Math.max(1, validIds.length));
    const innerRows = Math.ceil(validIds.length / innerCols);
    const frameW = innerCols * cardW + (innerCols - 1) * stickyGap + framePad * 2;
    const frameH = innerRows * cardH + (innerRows - 1) * stickyGap + framePad * 2 + 36;

    if (idx > 0 && idx % cols === 0) {
      curX = anchorX;
      curY += rowMaxH + 40;
      rowMaxH = 0;
    }

    const frameId = randomId('frame');
    ops.push({
      kind: 'upsert',
      object: {
        id: frameId,
        type: 'frame',
        x: curX,
        y: curY,
        w: frameW,
        h: frameH,
        text: cluster.theme,
        color: cluster.color || '#f1f5f9',
        stroke: '#64748b',
        textColor: '#0f172a',
        fontSize: 16,
        zIndex: -80 + idx,
        createdBy: 'ai-facilitator',
        updatedBy: 'ai-facilitator',
        createdAt: now,
        updatedAt: now,
        aiJobId: job.id,
      },
    });

    validIds.forEach((nid, nIdx) => {
      const c = nIdx % innerCols;
      const r = Math.floor(nIdx / innerCols);
      ops.push({
        kind: 'patch',
        id: nid,
        patch: {
          x: curX + framePad + c * (cardW + stickyGap),
          y: curY + framePad + 36 + r * (cardH + stickyGap),
          w: cardW,
          h: cardH,
          parentId: frameId,
          aiJobId: job.id,
        },
      });
    });

    curX += frameW + 40;
    rowMaxH = Math.max(rowMaxH, frameH);
  });

  const origin = `${ORIGIN_AI_PREFIX}${job.id}`;
  const { doc } = await mutateBoardDoc(
    db,
    job.board_id,
    (d) => applyObjectsBatch(d, ops, job.created_by, origin),
    { actorId: job.created_by, origin, bus, instanceId: 'ai-worker' }
  );
  const afterObjects = getBoardObjects(doc);
  doc.destroy();

  const diff = computeObjectsDiff(beforeObjects, afterObjects);
  await updateJob(db, bus, job.id, job.board_id, {
    status: 'completed',
    progress: 100,
    stage: `Clustered ${assigned.size} stickies into ${diff.created.length} themes`,
    engine,
    diff,
    result: {
      themes: plan.clusters.map((c) => ({ theme: c.theme, count: c.noteIds.length })),
      createdCount: diff.created.length,
      movedCount: diff.updated.length,
    },
  });
}

async function runDiagramJob(
  db: DbClient,
  bus: MessageBus,
  job: AiJobRow,
  beforeObjects: BoardObject[]
) {
  const prompt = (job.prompt || 'Architecture of a URL shortener').trim();
  await updateJob(db, bus, job.id, job.board_id, {
    progress: 40,
    stage: 'Designing architecture graph...',
  });

  const llm = await callLlmJson<LlmDiagramResult>(
    'You are a principal systems architect. Generate a clean editable diagram from the user prompt. Return JSON: {"title":"string","nodes":[{"key":"short_id","label":"Label\\n(detail)","kind":"rect|ellipse","col":0,"row":0,"color":"#hex"}],"edges":[{"from":"key1","to":"key2","label":"protocol"}]} with 5-10 nodes laid out left-to-right (col 0..5, row 0..3).',
    prompt
  );

  const plan = llm?.data?.nodes?.length ? llm.data : localGenerateDiagram(prompt);
  const engine = llm ? llm.engine : 'local-nlp';

  await updateJob(db, bus, job.id, job.board_id, {
    progress: 75,
    stage: `Placing ${plan.nodes.length} nodes & ${plan.edges.length} connectors...`,
    engine,
  });

  // Place diagram cleanly to the right of existing content if any
  const maxX = beforeObjects.length > 0 ? Math.max(...beforeObjects.map((o) => o.x + o.w)) + 120 : 80;
  const startX = beforeObjects.length > 0 ? Math.min(maxX, 1400) : 80;
  const startY = 80;
  const colStep = 240;
  const rowStep = 140;
  const nodeW = 180;
  const nodeH = 88;
  const now = Date.now();

  const maxCol = Math.max(...plan.nodes.map((n) => n.col), 1);
  const maxRow = Math.max(...plan.nodes.map((n) => n.row), 1);
  const frameId = randomId('frame');

  const ops: BatchOp[] = [
    {
      kind: 'upsert',
      object: {
        id: frameId,
        type: 'frame',
        x: startX - 36,
        y: startY - 56,
        w: (maxCol + 1) * colStep + 32,
        h: (maxRow + 1) * rowStep + 76,
        text: plan.title,
        color: '#f8fafc',
        stroke: '#64748b',
        textColor: '#0f172a',
        fontSize: 18,
        zIndex: -90,
        createdBy: 'ai-facilitator',
        updatedBy: 'ai-facilitator',
        createdAt: now,
        updatedAt: now,
        aiJobId: job.id,
      },
    },
  ];

  const keyToId = new Map<string, string>();
  const keyToCenter = new Map<string, { x: number; y: number; w: number; h: number }>();

  plan.nodes.forEach((n, idx) => {
    const id = randomId(n.kind === 'ellipse' ? 'ellipse' : 'rect');
    keyToId.set(n.key, id);
    const x = startX + n.col * colStep;
    const y = startY + n.row * rowStep;
    keyToCenter.set(n.key, { x, y, w: nodeW, h: nodeH });
    ops.push({
      kind: 'upsert',
      object: {
        id,
        type: n.kind === 'ellipse' ? 'ellipse' : n.kind === 'sticky' ? 'sticky' : 'rect',
        x,
        y,
        w: nodeW,
        h: nodeH,
        text: n.label,
        color: n.color || (n.kind === 'ellipse' ? '#e0f2fe' : '#ffffff'),
        stroke: '#334155',
        textColor: '#0f172a',
        fontSize: 13,
        zIndex: 10 + idx,
        parentId: frameId,
        createdBy: 'ai-facilitator',
        updatedBy: 'ai-facilitator',
        createdAt: now,
        updatedAt: now,
        aiJobId: job.id,
      },
    });
  });

  plan.edges.forEach((e, idx) => {
    const fromId = keyToId.get(e.from);
    const toId = keyToId.get(e.to);
    const fc = keyToCenter.get(e.from);
    const tc = keyToCenter.get(e.to);
    if (!fromId || !toId || !fc || !tc) return;
    ops.push({
      kind: 'upsert',
      object: {
        id: randomId('conn'),
        type: 'connector',
        x: fc.x + fc.w,
        y: fc.y + fc.h / 2,
        w: tc.x - (fc.x + fc.w),
        h: tc.y + tc.h / 2 - (fc.y + fc.h / 2),
        text: e.label ?? '',
        color: 'transparent',
        stroke: '#475569',
        textColor: '#334155',
        fontSize: 12,
        zIndex: -5 + idx,
        fromId,
        toId,
        arrow: 'end',
        createdBy: 'ai-facilitator',
        updatedBy: 'ai-facilitator',
        createdAt: now,
        updatedAt: now,
        aiJobId: job.id,
      },
    });
  });

  const origin = `${ORIGIN_AI_PREFIX}${job.id}`;
  const { doc } = await mutateBoardDoc(
    db,
    job.board_id,
    (d) => applyObjectsBatch(d, ops, job.created_by, origin),
    { actorId: job.created_by, origin, bus, instanceId: 'ai-worker' }
  );
  const afterObjects = getBoardObjects(doc);
  doc.destroy();

  const diff = computeObjectsDiff(beforeObjects, afterObjects);
  await updateJob(db, bus, job.id, job.board_id, {
    status: 'completed',
    progress: 100,
    stage: `Created diagram "${plan.title}" (${plan.nodes.length} nodes)`,
    engine,
    diff,
    result: {
      title: plan.title,
      nodeCount: plan.nodes.length,
      edgeCount: plan.edges.length,
      createdCount: diff.created.length,
    },
  });
}

async function runSummaryJob(
  db: DbClient,
  bus: MessageBus,
  job: AiJobRow,
  beforeObjects: BoardObject[]
) {
  await updateJob(db, bus, job.id, job.board_id, {
    progress: 45,
    stage: 'Synthesizing themes & action items...',
  });

  const readable = beforeObjects
    .filter((o) => o.text.trim())
    .slice(0, 120)
    .map((o) => `[${o.type}] ${o.text.replace(/\s+/g, ' ').trim()}`);

  const llm = await callLlmJson<LlmSummaryResult>(
    'You summarize collaborative whiteboards. Return JSON: {"title":"string","overview":"2 concise sentences","themes":["theme 1"],"actionItems":["action 1","action 2"]}.',
    readable.length > 0 ? readable.join('\n') : 'Empty board'
  );

  const plan = llm?.data?.overview ? llm.data : localSummarizeBoard(beforeObjects);
  const engine = llm ? llm.engine : 'local-nlp';

  await updateJob(db, bus, job.id, job.board_id, {
    progress: 80,
    stage: 'Adding summary card to board...',
    engine,
  });

  const minX = beforeObjects.length > 0 ? Math.min(...beforeObjects.map((o) => o.x)) : 80;
  const maxY = beforeObjects.length > 0 ? Math.max(...beforeObjects.map((o) => o.y + o.h)) + 60 : 80;
  const now = Date.now();
  const frameId = randomId('frame');

  const summaryText = [
    plan.overview,
    '',
    'Key Themes:',
    ...plan.themes.map((t) => `• ${t}`),
  ].join('\n');

  const ops: BatchOp[] = [
    {
      kind: 'upsert',
      object: {
        id: frameId,
        type: 'frame',
        x: minX,
        y: maxY,
        w: 620,
        h: 320,
        text: `AI Summary · ${plan.title}`,
        color: '#eef2ff',
        stroke: '#6366f1',
        textColor: '#1e1b4b',
        fontSize: 16,
        zIndex: -70,
        createdBy: 'ai-facilitator',
        updatedBy: 'ai-facilitator',
        createdAt: now,
        updatedAt: now,
        aiJobId: job.id,
      },
    },
    {
      kind: 'upsert',
      object: {
        id: randomId('sticky'),
        type: 'sticky',
        x: minX + 24,
        y: maxY + 52,
        w: 276,
        h: 240,
        text: summaryText,
        color: '#e0e7ff',
        stroke: '#6366f1',
        textColor: '#0f172a',
        fontSize: 13,
        zIndex: 20,
        parentId: frameId,
        createdBy: 'ai-facilitator',
        updatedBy: 'ai-facilitator',
        createdAt: now,
        updatedAt: now,
        aiJobId: job.id,
      },
    },
    {
      kind: 'upsert',
      object: {
        id: randomId('sticky'),
        type: 'sticky',
        x: minX + 320,
        y: maxY + 52,
        w: 276,
        h: 240,
        text: ['Action Items:', ...plan.actionItems.map((a, i) => `${i + 1}. ${a}`)].join('\n'),
        color: '#fef08a',
        stroke: '#eab308',
        textColor: '#0f172a',
        fontSize: 13,
        zIndex: 21,
        parentId: frameId,
        createdBy: 'ai-facilitator',
        updatedBy: 'ai-facilitator',
        createdAt: now,
        updatedAt: now,
        aiJobId: job.id,
      },
    },
  ];

  const origin = `${ORIGIN_AI_PREFIX}${job.id}`;
  const { doc } = await mutateBoardDoc(
    db,
    job.board_id,
    (d) => applyObjectsBatch(d, ops, job.created_by, origin),
    { actorId: job.created_by, origin, bus, instanceId: 'ai-worker' }
  );
  const afterObjects = getBoardObjects(doc);
  doc.destroy();

  const diff = computeObjectsDiff(beforeObjects, afterObjects);
  await updateJob(db, bus, job.id, job.board_id, {
    status: 'completed',
    progress: 100,
    stage: 'Summary & action items added to board',
    engine,
    diff,
    result: {
      overview: plan.overview,
      themes: plan.themes,
      actionItems: plan.actionItems,
      createdCount: diff.created.length,
    },
  });
}

async function runCritiqueJob(
  db: DbClient,
  bus: MessageBus,
  job: AiJobRow,
  beforeObjects: BoardObject[]
) {
  await updateJob(db, bus, job.id, job.board_id, {
    progress: 45,
    stage: 'Reviewing architecture for risks & gaps...',
  });

  const nodes = beforeObjects
    .filter((o) => o.type !== 'connector')
    .slice(0, 80)
    .map((o) => ({ id: o.id, type: o.type, text: o.text }));

  const llm = await callLlmJson<LlmCritiqueResult>(
    'You are a staff SRE reviewing a system design whiteboard. Return JSON: {"findings":[{"targetObjectId":"object id or null","severity":"high|medium|low","title":"short title","comment":"actionable critique"}]} with 3-5 concrete findings.',
    JSON.stringify({ nodes, connectors: beforeObjects.filter((o) => o.type === 'connector').length })
  );

  const plan = llm?.data?.findings?.length ? llm.data : localCritiqueSystemDesign(beforeObjects);
  const engine = llm ? llm.engine : 'local-nlp';

  await updateJob(db, bus, job.id, job.board_id, {
    progress: 80,
    stage: `Posting ${plan.findings.length} review comments...`,
    engine,
  });

  // Ensure a synthetic AI Reviewer user exists to author critique comments
  const aiUserId = 'ai-facilitator';
  await db.query(
    `INSERT INTO users (id, email, name, password_hash, color)
     VALUES ($1, 'ai@mirro.local', 'Mirro AI Reviewer', 'disabled', '#7c3aed')
     ON CONFLICT (id) DO NOTHING`,
    [aiUserId]
  );

  const createdCommentIds: string[] = [];
  for (const f of plan.findings) {
    const cid = randomId('cmt');
    const body = `[AI Critique · ${f.severity.toUpperCase()}] ${f.title}\n${f.comment}`;
    await db.query(
      `INSERT INTO comments (id, board_id, object_id, parent_id, author_id, body, mentions)
       VALUES ($1, $2, $3, NULL, $4, $5, '[]'::jsonb)`,
      [cid, job.board_id, f.targetObjectId, aiUserId, body]
    );
    createdCommentIds.push(cid);

    await bus.publishBoardEvent({
      kind: 'comment_created',
      boardId: job.board_id,
      data: {
        id: cid,
        boardId: job.board_id,
        objectId: f.targetObjectId,
        parentId: null,
        authorId: aiUserId,
        authorName: 'Mirro AI Reviewer',
        authorColor: '#7c3aed',
        body,
        mentions: [],
        resolved: false,
        createdAt: new Date().toISOString(),
      },
    });
  }

  await updateJob(db, bus, job.id, job.board_id, {
    status: 'completed',
    progress: 100,
    stage: `Posted ${plan.findings.length} design critique comments`,
    engine,
    result: {
      findings: plan.findings,
      commentIds: createdCommentIds,
    },
  });
}
