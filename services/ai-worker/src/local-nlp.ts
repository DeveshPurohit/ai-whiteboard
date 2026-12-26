import type { BoardObject } from '@mirro/shared';
import type {
  LlmClusterResult,
  LlmCritiqueResult,
  LlmDiagramResult,
  LlmSummaryResult,
} from './llm.js';

const THEME_RULES: Array<{ theme: string; color: string; keywords: string[] }> = [
  { theme: 'Performance & Scale', color: '#dbeafe', keywords: ['slow', 'fast', 'perf', 'latency', 'cache', 'redis', 'scale', 'load', 'memory', 'cpu', 'fps', '2000', 'speed', 'lag'] },
  { theme: 'Reliability & Sync', color: '#dcfce7', keywords: ['bug', 'crash', 'offline', 'sync', 'crdt', 'merge', 'conflict', 'retry', 'fail', 'error', 'uptime', 'backup', 'reconnect', 'snapshot'] },
  { theme: 'UX & Collaboration', color: '#fef9c3', keywords: ['ui', 'ux', 'design', 'cursor', 'zoom', 'pan', 'canvas', 'mobile', 'onboarding', 'confusing', 'export', 'undo', 'keyboard', 'dark', 'theme'] },
  { theme: 'Security & Permissions', color: '#fee2e2', keywords: ['auth', 'login', 'role', 'permission', 'security', 'token', 'jwt', 'rbac', 'access', 'share', 'privacy', 'leak', 'limit'] },
  { theme: 'Process & Team', color: '#f3e8ff', keywords: ['meeting', 'review', 'pr', 'deploy', 'ci', 'cd', 'test', 'doc', 'standup', 'retro', 'deadline', 'team', 'communication', 'ship', 'plan'] },
];

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'need', 'should',
  'could', 'would', 'about', 'into', 'more', 'some', 'very', 'just', 'like', 'make',
  'they', 'them', 'been', 'will', 'when', 'what', 'your', 'our', 'are', 'was', 'not',
  'but', 'can', 'too', 'also', 'all', 'any', 'how', 'why', 'out', 'has', 'had',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

export function localClusterStickies(stickies: BoardObject[]): LlmClusterResult {
  const buckets = new Map<string, { theme: string; color: string; noteIds: string[] }>();

  for (const note of stickies) {
    const words = tokenize(note.text);
    let bestRule: (typeof THEME_RULES)[number] | null = null;
    let bestScore = 0;

    for (const rule of THEME_RULES) {
      let score = 0;
      for (const w of words) {
        if (rule.keywords.some((k) => w === k || w.includes(k))) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestRule = rule;
      }
    }

    const chosen = bestRule ?? { theme: 'General Ideas', color: '#e2e8f0' };
    let bucket = buckets.get(chosen.theme);
    if (!bucket) {
      bucket = { theme: chosen.theme, color: chosen.color, noteIds: [] };
      buckets.set(chosen.theme, bucket);
    }
    bucket.noteIds.push(note.id);
  }

  // If everything landed in General Ideas, split by top frequent keyword or color so clustering still feels smart.
  if (buckets.size === 1 && buckets.has('General Ideas') && stickies.length >= 4) {
    buckets.clear();
    const byColor = new Map<string, BoardObject[]>();
    for (const n of stickies) {
      const c = n.color || '#fef08a';
      const arr = byColor.get(c) ?? [];
      arr.push(n);
      byColor.set(c, arr);
    }
    if (byColor.size >= 2) {
      let idx = 1;
      for (const [color, notes] of byColor) {
        const labelWord = topKeyword(notes.map((n) => n.text)) || `Group ${idx}`;
        const theme = `Theme: ${labelWord.charAt(0).toUpperCase() + labelWord.slice(1)}`;
        buckets.set(theme, { theme, color: '#f1f5f9', noteIds: notes.map((n) => n.id) });
        idx++;
      }
    } else {
      const mid = Math.ceil(stickies.length / 2);
      buckets.set('Theme A: Core Topics', { theme: 'Theme A: Core Topics', color: '#dbeafe', noteIds: stickies.slice(0, mid).map((s) => s.id) });
      buckets.set('Theme B: Follow-ups', { theme: 'Theme B: Follow-ups', color: '#dcfce7', noteIds: stickies.slice(mid).map((s) => s.id) });
    }
  }

  return { clusters: Array.from(buckets.values()) };
}

function topKeyword(texts: string[]): string | null {
  const counts = new Map<string, number>();
  for (const t of texts) {
    for (const w of tokenize(t)) {
      if (w.length < 3) continue;
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let max = 0;
  for (const [w, c] of counts) {
    if (c > max) {
      max = c;
      best = w;
    }
  }
  return best;
}

export function localGenerateDiagram(prompt: string): LlmDiagramResult {
  const p = prompt.toLowerCase();

  if (p.includes('url') || p.includes('shorten') || p.includes('bitly')) {
    return {
      title: 'URL Shortener Architecture',
      nodes: [
        { key: 'client', label: 'Client\n(Web / Mobile)', kind: 'ellipse', col: 0, row: 1, color: '#e0f2fe' },
        { key: 'cdn', label: 'CDN / WAF\n(Edge Redirect)', kind: 'rect', col: 1, row: 1, color: '#fef9c3' },
        { key: 'lb', label: 'Load Balancer\n(L7 + TLS)', kind: 'rect', col: 2, row: 1, color: '#dbeafe' },
        { key: 'api', label: 'Shortener API\n(Write / Read)', kind: 'rect', col: 3, row: 0.5, color: '#dcfce7' },
        { key: 'keygen', label: 'ID / Base62\nKey Generator', kind: 'rect', col: 3, row: 2, color: '#f3e8ff' },
        { key: 'redis', label: 'Redis Cache\n(Hot URLs LRU)', kind: 'ellipse', col: 4, row: 0, color: '#fee2e2' },
        { key: 'db', label: 'Primary DB\n(Postgres Shards)', kind: 'ellipse', col: 4, row: 1.5, color: '#e2e8f0' },
        { key: 'queue', label: 'Kafka / Queue\n(Click Events)', kind: 'rect', col: 4, row: 3, color: '#ffedd5' },
        { key: 'analytics', label: 'Analytics Worker\n& OLAP Store', kind: 'rect', col: 5, row: 3, color: '#cffafe' },
      ],
      edges: [
        { from: 'client', to: 'cdn', label: 'HTTPS' },
        { from: 'cdn', to: 'lb', label: 'Miss' },
        { from: 'lb', to: 'api', label: 'Route' },
        { from: 'api', to: 'keygen', label: 'Next ID' },
        { from: 'api', to: 'redis', label: 'GET/SET' },
        { from: 'api', to: 'db', label: 'Persist' },
        { from: 'api', to: 'queue', label: 'Click log' },
        { from: 'queue', to: 'analytics', label: 'Consume' },
      ],
    };
  }

  if (p.includes('chat') || p.includes('slack') || p.includes('message') || p.includes('whatsapp')) {
    return {
      title: 'Realtime Chat Architecture',
      nodes: [
        { key: 'client', label: 'Clients\n(Web / iOS / Android)', kind: 'ellipse', col: 0, row: 1, color: '#e0f2fe' },
        { key: 'gw', label: 'WS Gateway\n(Stateful Pool)', kind: 'rect', col: 1, row: 1, color: '#dbeafe' },
        { key: 'redis', label: 'Redis Pub/Sub\n(Presence & Fanout)', kind: 'ellipse', col: 2, row: 0, color: '#fee2e2' },
        { key: 'msgsvc', label: 'Message Service\n(API & Ordering)', kind: 'rect', col: 2, row: 2, color: '#dcfce7' },
        { key: 'db', label: 'Messages DB\n(Partitioned)', kind: 'ellipse', col: 3, row: 2, color: '#e2e8f0' },
        { key: 'push', label: 'Push Worker\n(APNS / FCM)', kind: 'rect', col: 3, row: 0, color: '#fef9c3' },
      ],
      edges: [
        { from: 'client', to: 'gw', label: 'WebSocket' },
        { from: 'gw', to: 'redis', label: 'Broadcast' },
        { from: 'gw', to: 'msgsvc', label: 'Send' },
        { from: 'msgsvc', to: 'db', label: 'Append' },
        { from: 'redis', to: 'push', label: 'Offline' },
      ],
    };
  }

  if (p.includes('auth') || p.includes('oauth') || p.includes('login')) {
    return {
      title: 'Authentication & RBAC Flow',
      nodes: [
        { key: 'user', label: 'User Agent\n(Browser)', kind: 'ellipse', col: 0, row: 1, color: '#e0f2fe' },
        { key: 'gw', label: 'API Gateway\n(Rate Limit)', kind: 'rect', col: 1, row: 1, color: '#dbeafe' },
        { key: 'auth', label: 'Auth Service\n(JWT + Scrypt)', kind: 'rect', col: 2, row: 0, color: '#dcfce7' },
        { key: 'app', label: 'Resource API\n(RBAC Guard)', kind: 'rect', col: 2, row: 2, color: '#fef9c3' },
        { key: 'db', label: 'Users & Roles\n(Postgres)', kind: 'ellipse', col: 3, row: 1, color: '#e2e8f0' },
      ],
      edges: [
        { from: 'user', to: 'gw', label: 'HTTPS' },
        { from: 'gw', to: 'auth', label: '/login' },
        { from: 'auth', to: 'db', label: 'Verify' },
        { from: 'gw', to: 'app', label: 'Bearer JWT' },
        { from: 'app', to: 'db', label: 'Check role' },
      ],
    };
  }

  // Generic pipeline derived from the prompt
  const cleanTitle = prompt.trim().slice(0, 48) || 'System Architecture';
  return {
    title: cleanTitle,
    nodes: [
      { key: 'client', label: 'Client\n(UI / SDK)', kind: 'ellipse', col: 0, row: 1, color: '#e0f2fe' },
      { key: 'gateway', label: 'API Gateway\n& Load Balancer', kind: 'rect', col: 1, row: 1, color: '#dbeafe' },
      { key: 'service', label: 'Core Service\n(Business Logic)', kind: 'rect', col: 2, row: 1, color: '#dcfce7' },
      { key: 'cache', label: 'Redis Cache\n(Fast Reads)', kind: 'ellipse', col: 3, row: 0, color: '#fee2e2' },
      { key: 'db', label: 'Primary DB\n(Postgres)', kind: 'ellipse', col: 3, row: 1.5, color: '#e2e8f0' },
      { key: 'worker', label: 'Async Worker\n(Job Queue)', kind: 'rect', col: 3, row: 3, color: '#f3e8ff' },
    ],
    edges: [
      { from: 'client', to: 'gateway', label: 'HTTPS / WS' },
      { from: 'gateway', to: 'service', label: 'Forward' },
      { from: 'service', to: 'cache', label: 'Read-through' },
      { from: 'service', to: 'db', label: 'Read / Write' },
      { from: 'service', to: 'worker', label: 'Enqueue' },
    ],
  };
}

export function localSummarizeBoard(objects: BoardObject[]): LlmSummaryResult {
  const stickies = objects.filter((o) => o.type === 'sticky' && o.text.trim());
  const frames = objects.filter((o) => o.type === 'frame' && o.text.trim());
  const shapes = objects.filter((o) => o.type === 'rect' || o.type === 'ellipse');
  const connectors = objects.filter((o) => o.type === 'connector');

  const themes: string[] = [];
  if (frames.length > 0) {
    themes.push(...frames.slice(0, 6).map((f) => f.text.trim()));
  } else if (stickies.length > 0) {
    const clustered = localClusterStickies(stickies);
    themes.push(...clustered.clusters.map((c) => `${c.theme} (${c.noteIds.length})`));
  }

  const actionPattern = /\b(todo|action|fix|add|build|ship|create|update|investigate|automate|write|review|deploy|migrate|improve)\b/i;
  const actionCandidates = stickies
    .filter((s) => actionPattern.test(s.text))
    .slice(0, 5)
    .map((s) => s.text.replace(/\s+/g, ' ').trim());

  const actionItems =
    actionCandidates.length > 0
      ? actionCandidates
      : [
          ...(themes[0] ? [`Prioritize top items inside "${themes[0]}"`] : ['Capture key decisions as sticky notes']),
          'Assign owners and due dates to the highest-impact items',
          'Schedule a follow-up check-in after implementing changes',
        ];

  return {
    title: 'Board Summary & Action Items',
    overview: `This board contains ${objects.length} objects (${stickies.length} sticky notes, ${frames.length} frames, ${shapes.length} shapes, ${connectors.length} connectors).`,
    themes: themes.length > 0 ? themes : ['General brainstorming'],
    actionItems,
  };
}

export function localCritiqueSystemDesign(objects: BoardObject[]): LlmCritiqueResult {
  const nodes = objects.filter((o) => o.type === 'rect' || o.type === 'ellipse' || o.type === 'sticky');
  const textAll = nodes.map((n) => n.text.toLowerCase()).join(' ');
  const connectors = objects.filter((o) => o.type === 'connector');
  const findings: LlmCritiqueResult['findings'] = [];

  const findBy = (re: RegExp) => nodes.find((n) => re.test(n.text.toLowerCase()))?.id ?? nodes[0]?.id ?? null;

  if (!/cache|redis|cdn|memcached/.test(textAll)) {
    findings.push({
      targetObjectId: findBy(/db|postgres|database|sql|api|service/),
      severity: 'high',
      title: 'Missing caching layer',
      comment: 'No CDN or Redis cache detected. Under read-heavy spikes, hot queries will hammer the primary database directly. Consider adding read-through caching with TTLs.',
    });
  }

  if (!/rate limit|waf|auth|oauth|jwt|firewall/.test(textAll)) {
    findings.push({
      targetObjectId: findBy(/gateway|lb|load balancer|client|api/),
      severity: 'high',
      title: 'Security & rate limiting gap',
      comment: 'No auth guard, WAF, or rate limiter is shown on the ingress path. Add per-tenant/IP rate limiting and token verification at the gateway to mitigate abuse.',
    });
  }

  if (!/metric|log|trace|monitor|alert|observab|prometheus|grafana/.test(textAll)) {
    findings.push({
      targetObjectId: findBy(/service|api|worker/),
      severity: 'medium',
      title: 'No observability pipeline',
      comment: 'Add structured logging, distributed tracing, and SLO alerts (latency p99, error rate, queue lag) so bottlenecks surface before users notice.',
    });
  }

  if (/db|postgres|mysql|mongo|database/.test(textAll) && !/replica|shard|backup|failover|multi-az/.test(textAll)) {
    findings.push({
      targetObjectId: findBy(/db|postgres|mysql|mongo|database/),
      severity: 'high',
      title: 'Single point of failure at database',
      comment: 'The database appears to be a single node. Consider read replicas, automated backups with PITR, and multi-AZ failover to protect durability.',
    });
  }

  if (nodes.length >= 3 && connectors.length === 0) {
    findings.push({
      targetObjectId: nodes[0]?.id ?? null,
      severity: 'medium',
      title: 'Unconnected components',
      comment: 'Several components are present without connectors. Draw data-flow arrows with protocols (HTTPS, WS, gRPC, async queue) to clarify failure boundaries.',
    });
  }

  if (findings.length === 0) {
    findings.push({
      targetObjectId: nodes[0]?.id ?? null,
      severity: 'low',
      title: 'Solid baseline architecture',
      comment: 'Core layers (caching, persistence, scaling) look covered. Next step: document failure modes, idempotency keys, and load-test targets.',
    });
  }

  return { findings };
}
