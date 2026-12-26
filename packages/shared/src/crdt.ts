import * as Y from 'yjs';
import type {
  AiActionDiff,
  BatchOp,
  BoardObject,
  BoardObjectInput,
  BoardObjectPatch,
  ObjectType,
} from './types.js';
import { OBJECT_TYPES } from './types.js';

/** Top-level Yjs map storing each whiteboard object as a nested Y.Map<unknown>.
 *  Nested Y.Maps give field-level LWW conflict resolution: moving an object (x, y)
 *  and editing its text concurrently from two peers merges cleanly without losing either edit.
 */
export const OBJECTS_MAP = 'objects';

/** Top-level Yjs map for lightweight board metadata (e.g., last AI action notification). */
export const META_MAP = 'meta';

/** Transaction origins used by Y.UndoManager to distinguish local vs remote vs AI edits. */
export const ORIGIN_LOCAL = 'local';
export const ORIGIN_REMOTE = 'remote';
export const ORIGIN_REST_PREFIX = 'rest:';
export const ORIGIN_AI_PREFIX = 'ai:';
export const ORIGIN_RESTORE_PREFIX = 'restore:';
export const ORIGIN_UNDO_AI_PREFIX = 'undo-ai:';

export const DEFAULT_DIMENSIONS: Record<ObjectType, { w: number; h: number; color: string; stroke: string }> = {
  sticky: { w: 200, h: 160, color: '#fef08a', stroke: '#eab308' },
  rect: { w: 180, h: 100, color: '#ffffff', stroke: '#334155' },
  ellipse: { w: 160, h: 110, color: '#e0f2fe', stroke: '#0284c7' },
  text: { w: 220, h: 48, color: 'transparent', stroke: 'transparent' },
  connector: { w: 120, h: 0, color: 'transparent', stroke: '#475569' },
  frame: { w: 520, h: 360, color: '#f8fafc', stroke: '#94a3b8' },
};

const OBJECT_FIELDS: readonly (keyof BoardObject)[] = [
  'id',
  'type',
  'x',
  'y',
  'w',
  'h',
  'text',
  'color',
  'stroke',
  'textColor',
  'fontSize',
  'zIndex',
  'fromId',
  'toId',
  'arrow',
  'parentId',
  'createdBy',
  'updatedBy',
  'createdAt',
  'updatedAt',
  'aiJobId',
];

export function isValidObjectType(value: unknown): value is ObjectType {
  return typeof value === 'string' && (OBJECT_TYPES as readonly string[]).includes(value);
}

export function getObjectsMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>(OBJECTS_MAP);
}

export function getMetaMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>(META_MAP);
}

export function normalizeObjectInput(
  id: string,
  input: BoardObjectInput,
  actorId?: string,
  zIndex?: number
): BoardObject {
  const type: ObjectType = isValidObjectType(input.type) ? input.type : 'sticky';
  const defaults = DEFAULT_DIMENSIONS[type];
  const now = Date.now();
  return {
    id,
    type,
    x: Number.isFinite(input.x) ? input.x : 0,
    y: Number.isFinite(input.y) ? input.y : 0,
    w: Number.isFinite(input.w) ? (input.w as number) : defaults.w,
    h: Number.isFinite(input.h) ? (input.h as number) : defaults.h,
    text: typeof input.text === 'string' ? input.text : '',
    color: input.color ?? defaults.color,
    stroke: input.stroke ?? defaults.stroke,
    textColor: input.textColor ?? '#0f172a',
    fontSize: input.fontSize ?? (type === 'frame' ? 16 : type === 'text' ? 20 : 14),
    zIndex: input.zIndex ?? zIndex ?? (type === 'frame' ? -100 : type === 'connector' ? -10 : now),
    fromId: input.fromId,
    toId: input.toId,
    arrow: input.arrow ?? (type === 'connector' ? 'end' : undefined),
    parentId: input.parentId,
    createdBy: input.createdBy ?? actorId,
    updatedBy: actorId ?? input.updatedBy,
    createdAt: input.createdAt ?? now,
    updatedAt: now,
    aiJobId: input.aiJobId,
  };
}

export function yObjectToPlain(id: string, yObj: Y.Map<unknown>): BoardObject {
  const rawType = yObj.get('type');
  const type: ObjectType = isValidObjectType(rawType) ? rawType : 'sticky';
  const obj: BoardObject = {
    id: (yObj.get('id') as string) ?? id,
    type,
    x: Number(yObj.get('x') ?? 0),
    y: Number(yObj.get('y') ?? 0),
    w: Number(yObj.get('w') ?? DEFAULT_DIMENSIONS[type].w),
    h: Number(yObj.get('h') ?? DEFAULT_DIMENSIONS[type].h),
    text: typeof yObj.get('text') === 'string' ? (yObj.get('text') as string) : '',
  };

  const color = yObj.get('color');
  if (typeof color === 'string') obj.color = color;
  const stroke = yObj.get('stroke');
  if (typeof stroke === 'string') obj.stroke = stroke;
  const textColor = yObj.get('textColor');
  if (typeof textColor === 'string') obj.textColor = textColor;
  const fontSize = yObj.get('fontSize');
  if (typeof fontSize === 'number') obj.fontSize = fontSize;
  const zIndex = yObj.get('zIndex');
  if (typeof zIndex === 'number') obj.zIndex = zIndex;
  const fromId = yObj.get('fromId');
  if (typeof fromId === 'string') obj.fromId = fromId;
  const toId = yObj.get('toId');
  if (typeof toId === 'string') obj.toId = toId;
  const arrow = yObj.get('arrow');
  if (arrow === 'none' || arrow === 'end' || arrow === 'both') obj.arrow = arrow;
  const parentId = yObj.get('parentId');
  if (typeof parentId === 'string') obj.parentId = parentId;
  const createdBy = yObj.get('createdBy');
  if (typeof createdBy === 'string') obj.createdBy = createdBy;
  const updatedBy = yObj.get('updatedBy');
  if (typeof updatedBy === 'string') obj.updatedBy = updatedBy;
  const createdAt = yObj.get('createdAt');
  if (typeof createdAt === 'number') obj.createdAt = createdAt;
  const updatedAt = yObj.get('updatedAt');
  if (typeof updatedAt === 'number') obj.updatedAt = updatedAt;
  const aiJobId = yObj.get('aiJobId');
  if (typeof aiJobId === 'string') obj.aiJobId = aiJobId;

  return obj;
}

export function getBoardObjects(doc: Y.Doc): BoardObject[] {
  const map = getObjectsMap(doc);
  const result: BoardObject[] = [];
  map.forEach((value, key) => {
    if (value instanceof Y.Map) {
      result.push(yObjectToPlain(key, value));
    }
  });
  result.sort((a, b) => {
    const za = a.zIndex ?? 0;
    const zb = b.zIndex ?? 0;
    if (za !== zb) return za - zb;
    return a.id.localeCompare(b.id);
  });
  return result;
}

export function getBoardObject(doc: Y.Doc, id: string): BoardObject | null {
  const map = getObjectsMap(doc);
  const value = map.get(id);
  if (!(value instanceof Y.Map)) return null;
  return yObjectToPlain(id, value);
}

function writeObjectFields(yObj: Y.Map<unknown>, fields: Partial<BoardObject>): void {
  for (const key of OBJECT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      const val = fields[key];
      if (val === undefined) {
        yObj.delete(key);
      } else {
        yObj.set(key, val);
      }
    }
  }
}

export function upsertBoardObject(
  doc: Y.Doc,
  obj: BoardObject,
  origin: unknown = ORIGIN_LOCAL
): void {
  doc.transact(() => {
    const map = getObjectsMap(doc);
    let yObj = map.get(obj.id);
    if (!(yObj instanceof Y.Map)) {
      yObj = new Y.Map<unknown>();
      map.set(obj.id, yObj);
    }
    writeObjectFields(yObj, obj);
  }, origin);
}

export function patchBoardObject(
  doc: Y.Doc,
  id: string,
  patch: BoardObjectPatch,
  actorId?: string,
  origin: unknown = ORIGIN_LOCAL
): BoardObject | null {
  let updated: BoardObject | null = null;
  doc.transact(() => {
    const map = getObjectsMap(doc);
    const yObj = map.get(id);
    if (!(yObj instanceof Y.Map)) return;
    const nextPatch: Partial<BoardObject> = {
      ...patch,
      updatedAt: Date.now(),
    };
    if (actorId) nextPatch.updatedBy = actorId;
    writeObjectFields(yObj, nextPatch);
    updated = yObjectToPlain(id, yObj);
  }, origin);
  return updated;
}

export function deleteBoardObject(
  doc: Y.Doc,
  id: string,
  origin: unknown = ORIGIN_LOCAL
): boolean {
  let existed = false;
  doc.transact(() => {
    const map = getObjectsMap(doc);
    if (map.has(id)) {
      map.delete(id);
      existed = true;
    }
  }, origin);
  return existed;
}

/** Applies multiple create/patch/delete ops inside ONE Yjs transaction
 *  so that all peers receive one atomic update and UndoManager reverts it in one step.
 */
export function applyObjectsBatch(
  doc: Y.Doc,
  ops: BatchOp[],
  actorId?: string,
  origin: unknown = ORIGIN_LOCAL
): void {
  if (ops.length === 0) return;
  doc.transact(() => {
    const map = getObjectsMap(doc);
    const now = Date.now();
    for (const op of ops) {
      if (op.kind === 'upsert') {
        let yObj = map.get(op.object.id);
        if (!(yObj instanceof Y.Map)) {
          yObj = new Y.Map<unknown>();
          map.set(op.object.id, yObj);
        }
        writeObjectFields(yObj, {
          ...op.object,
          updatedBy: actorId ?? op.object.updatedBy,
          updatedAt: op.object.updatedAt ?? now,
        });
      } else if (op.kind === 'patch') {
        const yObj = map.get(op.id);
        if (yObj instanceof Y.Map) {
          writeObjectFields(yObj, {
            ...op.patch,
            updatedBy: actorId ?? op.patch.updatedBy,
            updatedAt: now,
          });
        }
      } else if (op.kind === 'delete') {
        map.delete(op.id);
      }
    }
  }, origin);
}

/** Computes a compact reversible diff from two board object snapshots. */
export function computeObjectsDiff(
  beforeObjects: BoardObject[],
  afterObjects: BoardObject[]
): AiActionDiff {
  const beforeMap = new Map(beforeObjects.map((o) => [o.id, o]));
  const afterMap = new Map(afterObjects.map((o) => [o.id, o]));

  const created: BoardObject[] = [];
  const updated: AiActionDiff['updated'] = [];
  const deleted: AiActionDiff['deleted'] = [];

  for (const [id, after] of afterMap) {
    const before = beforeMap.get(id);
    if (!before) {
      created.push(after);
      continue;
    }
    const diffBefore: Partial<BoardObject> = {};
    const diffAfter: Partial<BoardObject> = {};
    let changed = false;
    for (const key of OBJECT_FIELDS) {
      if (key === 'updatedAt' || key === 'updatedBy') continue;
      if (before[key] !== after[key]) {
        (diffBefore as Record<string, unknown>)[key] = before[key];
        (diffAfter as Record<string, unknown>)[key] = after[key];
        changed = true;
      }
    }
    if (changed) {
      updated.push({ id, before: diffBefore, after: diffAfter });
    }
  }

  for (const [id, before] of beforeMap) {
    if (!afterMap.has(id)) {
      deleted.push({ id, before });
    }
  }

  return { created, updated, deleted };
}

/** Conflict-safe inverse diff application:
 *  - Deletes objects created by the AI action (if they still exist).
 *  - Restores objects deleted by the AI action (if absent).
 *  - For modified fields, reverts ONLY fields whose current value still equals `after`
 *    so subsequent concurrent human edits are never clobbered.
 */
export function applyInverseDiff(
  doc: Y.Doc,
  diff: AiActionDiff,
  origin: unknown = `${ORIGIN_UNDO_AI_PREFIX}manual`
): { revertedCount: number; skippedConflicts: number } {
  let revertedCount = 0;
  let skippedConflicts = 0;

  doc.transact(() => {
    const map = getObjectsMap(doc);

    for (const obj of diff.created) {
      if (map.has(obj.id)) {
        map.delete(obj.id);
        revertedCount++;
      }
    }

    for (const entry of diff.deleted) {
      if (!map.has(entry.id)) {
        const yObj = new Y.Map<unknown>();
        writeObjectFields(yObj, entry.before);
        map.set(entry.id, yObj);
        revertedCount++;
      }
    }

    for (const entry of diff.updated) {
      const yObj = map.get(entry.id);
      if (!(yObj instanceof Y.Map)) continue;
      for (const key of Object.keys(entry.after) as (keyof BoardObject)[]) {
        const currentVal = yObj.get(key);
        const aiVal = entry.after[key];
        if (currentVal === aiVal) {
          const prevVal = entry.before[key];
          if (prevVal === undefined) {
            yObj.delete(key);
          } else {
            yObj.set(key, prevVal);
          }
          revertedCount++;
        } else {
          skippedConflicts++;
        }
      }
    }
  }, origin);

  return { revertedCount, skippedConflicts };
}

/** Computes batch ops to restore `currentDoc` to match `targetDoc` non-destructively.
 *  This keeps Yjs state vectors monotonic so every connected peer converges cleanly
 *  and even the version restore itself is undoable.
 */
export function createSnapshotDiffOps(currentDoc: Y.Doc, targetDoc: Y.Doc): BatchOp[] {
  const current = new Map(getBoardObjects(currentDoc).map((o) => [o.id, o]));
  const target = new Map(getBoardObjects(targetDoc).map((o) => [o.id, o]));
  const ops: BatchOp[] = [];

  for (const [id, targetObj] of target) {
    const curObj = current.get(id);
    if (!curObj) {
      ops.push({ kind: 'upsert', object: targetObj });
      continue;
    }
    const patch: BoardObjectPatch = {};
    let changed = false;
    for (const key of OBJECT_FIELDS) {
      if (key === 'id' || key === 'updatedAt' || key === 'updatedBy') continue;
      if (curObj[key] !== targetObj[key]) {
        (patch as Record<string, unknown>)[key] = targetObj[key];
        changed = true;
      }
    }
    if (changed) {
      ops.push({ kind: 'patch', id, patch });
    }
  }

  for (const id of current.keys()) {
    if (!target.has(id)) {
      ops.push({ kind: 'delete', id });
    }
  }

  return ops;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUint8(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function randomId(prefix = 'obj'): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 14)}`;
}
