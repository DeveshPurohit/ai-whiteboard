export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';

export type ObjectType =
  | 'sticky'
  | 'rect'
  | 'ellipse'
  | 'text'
  | 'connector'
  | 'frame';

export interface BoardObject {
  id: string;
  type: ObjectType;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color?: string;
  stroke?: string;
  textColor?: string;
  fontSize?: number;
  zIndex?: number;
  fromId?: string;
  toId?: string;
  arrow?: 'none' | 'end' | 'both';
  parentId?: string;
  createdBy?: string;
  updatedBy?: string;
  createdAt?: number;
  updatedAt?: number;
  aiJobId?: string;
}

export type BoardObjectInput = Partial<BoardObject> & {
  type: ObjectType;
  x: number;
  y: number;
  w?: number;
  h?: number;
  text?: string;
};

export type BoardObjectPatch = Partial<Omit<BoardObject, 'id'>>;

export type BatchOp =
  | { kind: 'upsert'; object: BoardObject }
  | { kind: 'patch'; id: string; patch: BoardObjectPatch }
  | { kind: 'delete'; id: string };

export interface AiActionDiff {
  created: BoardObject[];
  updated: Array<{
    id: string;
    before: Partial<BoardObject>;
    after: Partial<BoardObject>;
  }>;
  deleted: Array<{
    id: string;
    before: BoardObject;
  }>;
}

export interface UserSummary {
  id: string;
  email: string;
  name: string;
  color: string;
}

export interface Workspace {
  id: string;
  name: string;
  ownerId: string;
  createdAt: string;
}

export interface Board {
  id: string;
  workspaceId: string;
  title: string;
  shareEnabled: boolean;
  shareToken: string | null;
  shareRole: Exclude<Role, 'owner'>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  role?: Role;
}

export interface BoardMember {
  userId: string;
  email: string;
  name: string;
  color: string;
  role: Role;
  createdAt: string;
}

export interface BoardSnapshotMeta {
  id: string;
  boardId: string;
  seq: number;
  objectCount: number;
  label: string | null;
  isManual: boolean;
  createdBy: string | null;
  createdAt: string;
}

export interface CommentItem {
  id: string;
  boardId: string;
  objectId: string | null;
  parentId: string | null;
  authorId: string;
  authorName: string;
  authorColor: string;
  body: string;
  mentions: string[];
  resolved: boolean;
  createdAt: string;
}

export interface NotificationItem {
  id: string;
  userId: string;
  boardId: string;
  commentId: string | null;
  kind: 'mention' | 'comment' | 'ai_complete' | 'invite';
  message: string;
  read: boolean;
  createdAt: string;
}

export type AiJobType = 'cluster' | 'diagram' | 'summary' | 'critique';
export type AiJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'undone';

export interface AiJob {
  id: string;
  boardId: string;
  type: AiJobType;
  status: AiJobStatus;
  progress: number;
  stage: string;
  prompt: string | null;
  selectedIds: string[];
  engine: string | null;
  result: Record<string, unknown> | null;
  diff: AiActionDiff | null;
  error: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type TemplateId = 'retro' | 'user-journey';

export interface PresenceState {
  userId: string;
  name: string;
  color: string;
  role: Role;
  cursor: { x: number; y: number } | null;
  selection: string[];
}

export const OBJECT_TYPES: readonly ObjectType[] = [
  'sticky',
  'rect',
  'ellipse',
  'text',
  'connector',
  'frame',
] as const;

export const STICKY_COLORS = [
  '#fef08a', // warm yellow
  '#bbf7d0', // mint green
  '#bfdbfe', // sky blue
  '#fecdd3', // soft rose
  '#fde68a', // amber
  '#ddd6fe', // lavender
] as const;

export const USER_COLORS = [
  '#2563eb',
  '#dc2626',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#db2777',
  '#0891b2',
  '#4f46e5',
] as const;

export function pickUserColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return USER_COLORS[Math.abs(hash) % USER_COLORS.length];
}
