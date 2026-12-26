import type {
  AiJob,
  AiJobType,
  Board,
  BoardMember,
  BoardSnapshotMeta,
  CommentItem,
  NotificationItem,
  Role,
  TemplateId,
  UserSummary,
  Workspace,
} from '@mirro/shared';

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') ?? '';
const WS_BASE =
  (import.meta.env.VITE_WS_URL as string | undefined)?.replace(/\/$/, '') ??
  `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}`;

export const TOKEN_KEY = 'mirro_auth_token';

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function getWsBoardUrl(boardId: string, token?: string | null, shareToken?: string | null): string {
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  if (shareToken) params.set('share', shareToken);
  const qs = params.toString();
  return `${WS_BASE}/ws/${encodeURIComponent(boardId)}${qs ? `?${qs}` : ''}`;
}

async function request<T>(
  path: string,
  opts: RequestInit & { token?: string | null; shareToken?: string | null } = {}
): Promise<T> {
  const headers = new Headers(opts.headers);
  if (!headers.has('Content-Type') && opts.body) {
    headers.set('Content-Type', 'application/json');
  }
  const token = opts.token ?? getStoredToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (opts.shareToken) headers.set('x-share-token', opts.shareToken);

  const res = await fetch(`${API_BASE}${path}`, { ...opts, headers });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      // ignore json parse failure
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  register(email: string, name: string, password: string) {
    return request<{ token: string; user: UserSummary }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, name, password }),
    });
  },
  login(email: string, password: string) {
    return request<{ token: string; user: UserSummary }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  },
  me(token?: string | null) {
    return request<{ user: UserSummary }>('/api/auth/me', { token });
  },
  listWorkspaces() {
    return request<{ workspaces: Workspace[] }>('/api/workspaces');
  },
  createWorkspace(name: string) {
    return request<{ workspace: Workspace }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  },
  listBoards() {
    return request<{ boards: Board[] }>('/api/boards');
  },
  createBoard(input: { title: string; workspaceId?: string; templateId?: TemplateId }) {
    return request<{ board: Board }>('/api/boards', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  getBoard(boardId: string, token?: string | null, shareToken?: string | null) {
    return request<{ board: Board }>(`/api/boards/${boardId}`, { token, shareToken });
  },
  renameBoard(boardId: string, title: string) {
    return request<{ ok: boolean; title: string }>(`/api/boards/${boardId}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    });
  },
  deleteBoard(boardId: string) {
    return request<{ deleted: boolean }>(`/api/boards/${boardId}`, { method: 'DELETE' });
  },
  getShareInfo(shareToken: string) {
    return request<{ boardId: string; title: string; role: Role }>(`/api/share/${shareToken}`);
  },
  listMembers(boardId: string, token?: string | null, shareToken?: string | null) {
    return request<{ members: BoardMember[] }>(`/api/boards/${boardId}/members`, {
      token,
      shareToken,
    });
  },
  inviteMember(boardId: string, email: string, role: Exclude<Role, 'owner'>) {
    return request<{ member: BoardMember }>(`/api/boards/${boardId}/members`, {
      method: 'POST',
      body: JSON.stringify({ email, role }),
    });
  },
  updateShare(boardId: string, enabled: boolean, role: Exclude<Role, 'owner'>, regenerate = false) {
    return request<{ shareEnabled: boolean; shareRole: Role; shareToken: string }>(
      `/api/boards/${boardId}/share`,
      { method: 'POST', body: JSON.stringify({ enabled, role, regenerate }) }
    );
  },
  applyTemplate(boardId: string, templateId: TemplateId, x = 80, y = 80) {
    return request<{ createdCount: number }>(`/api/boards/${boardId}/templates/${templateId}`, {
      method: 'POST',
      body: JSON.stringify({ x, y }),
    });
  },
  seedBoard(boardId: string, count = 2000) {
    return request<{ seeded: number }>(`/api/boards/${boardId}/seed`, {
      method: 'POST',
      body: JSON.stringify({ count }),
    });
  },
  async fetchBinarySnapshot(boardId: string, token?: string | null, shareToken?: string | null) {
    const headers = new Headers();
    const t = token ?? getStoredToken();
    if (t) headers.set('Authorization', `Bearer ${t}`);
    if (shareToken) headers.set('x-share-token', shareToken);
    const res = await fetch(`${API_BASE}/api/boards/${boardId}/snapshot/binary`, { headers });
    if (!res.ok) throw new Error(`Failed loading snapshot (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  },
  listHistory(boardId: string, token?: string | null, shareToken?: string | null) {
    return request<{ snapshots: BoardSnapshotMeta[] }>(`/api/boards/${boardId}/history`, {
      token,
      shareToken,
    });
  },
  createSnapshot(boardId: string, label?: string) {
    return request<{ snapshot: BoardSnapshotMeta }>(`/api/boards/${boardId}/history`, {
      method: 'POST',
      body: JSON.stringify({ label }),
    });
  },
  restoreSnapshot(boardId: string, snapshotId: string) {
    return request<{ restored: boolean; objectCount: number; opsApplied: number }>(
      `/api/boards/${boardId}/history/${snapshotId}/restore`,
      { method: 'POST' }
    );
  },
  listComments(boardId: string, token?: string | null, shareToken?: string | null) {
    return request<{ comments: CommentItem[] }>(`/api/boards/${boardId}/comments`, {
      token,
      shareToken,
    });
  },
  createComment(boardId: string, body: string, objectId?: string | null, parentId?: string | null, token?: string | null, shareToken?: string | null) {
    return request<{ comment: CommentItem }>(`/api/boards/${boardId}/comments`, {
      method: 'POST',
      token,
      shareToken,
      body: JSON.stringify({ body, objectId, parentId }),
    });
  },
  resolveComment(boardId: string, commentId: string, resolved: boolean) {
    return request<{ id: string; resolved: boolean }>(
      `/api/boards/${boardId}/comments/${commentId}`,
      { method: 'PATCH', body: JSON.stringify({ resolved }) }
    );
  },
  listNotifications() {
    return request<{ notifications: NotificationItem[] }>('/api/notifications');
  },
  markNotificationRead(id: string) {
    return request<{ ok: boolean }>(`/api/notifications/${id}/read`, { method: 'POST' });
  },
  markAllNotificationsRead() {
    return request<{ ok: boolean }>('/api/notifications/read-all', { method: 'POST' });
  },
  createAiJob(boardId: string, type: AiJobType, prompt?: string, selectedIds: string[] = []) {
    return request<{ job: AiJob }>(`/api/boards/${boardId}/ai/jobs`, {
      method: 'POST',
      body: JSON.stringify({ type, prompt, selectedIds }),
    });
  },
  listAiJobs(boardId: string, token?: string | null, shareToken?: string | null) {
    return request<{ jobs: AiJob[] }>(`/api/boards/${boardId}/ai/jobs`, { token, shareToken });
  },
  undoAiJob(boardId: string, jobId: string) {
    return request<{ undone: boolean; revertedCount: number; skippedConflicts: number }>(
      `/api/boards/${boardId}/ai/jobs/${jobId}/undo`,
      { method: 'POST' }
    );
  },
};
