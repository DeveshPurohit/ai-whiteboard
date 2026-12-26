import type { BoardObject } from '@mirro/shared';

export interface Camera {
  x: number; // world x at screen (0,0)
  y: number; // world y at screen (0,0)
  zoom: number;
}

export type HandleCorner = 'nw' | 'ne' | 'sw' | 'se';

export function screenToWorld(sx: number, sy: number, cam: Camera): { x: number; y: number } {
  return {
    x: sx / cam.zoom + cam.x,
    y: sy / cam.zoom + cam.y,
  };
}

export function worldToScreen(wx: number, wy: number, cam: Camera): { x: number; y: number } {
  return {
    x: (wx - cam.x) * cam.zoom,
    y: (wy - cam.y) * cam.zoom,
  };
}

export function getConnectorEndpoints(
  obj: BoardObject,
  byId: Map<string, BoardObject>
): { x1: number; y1: number; x2: number; y2: number } {
  const from = obj.fromId ? byId.get(obj.fromId) : undefined;
  const to = obj.toId ? byId.get(obj.toId) : undefined;

  if (from && to) {
    const fcx = from.x + from.w / 2;
    const fcy = from.y + from.h / 2;
    const tcx = to.x + to.w / 2;
    const tcy = to.y + to.h / 2;
    return {
      x1: edgeAnchor(from, tcx, tcy).x,
      y1: edgeAnchor(from, tcx, tcy).y,
      x2: edgeAnchor(to, fcx, fcy).x,
      y2: edgeAnchor(to, fcx, fcy).y,
    };
  }

  return {
    x1: obj.x,
    y1: obj.y,
    x2: obj.x + obj.w,
    y2: obj.y + obj.h,
  };
}

function edgeAnchor(rect: BoardObject, tx: number, ty: number): { x: number; y: number } {
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const hw = rect.w / 2;
  const hh = rect.h / 2;
  const scale = 1 / Math.max(Math.abs(dx) / Math.max(hw, 1), Math.abs(dy) / Math.max(hh, 1));
  return { x: cx + dx * scale, y: cy + dy * scale };
}

export function getObjectBounds(
  obj: BoardObject,
  byId: Map<string, BoardObject>
): { minX: number; minY: number; maxX: number; maxY: number } {
  if (obj.type === 'connector') {
    const { x1, y1, x2, y2 } = getConnectorEndpoints(obj, byId);
    return {
      minX: Math.min(x1, x2) - 8,
      minY: Math.min(y1, y2) - 8,
      maxX: Math.max(x1, x2) + 8,
      maxY: Math.max(y1, y2) + 8,
    };
  }
  return {
    minX: obj.x,
    minY: obj.y,
    maxX: obj.x + obj.w,
    maxY: obj.y + obj.h,
  };
}

export function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function hitTestObject(
  wx: number,
  wy: number,
  objects: BoardObject[],
  byId: Map<string, BoardObject>
): BoardObject | null {
  // Reverse order so topmost object wins. Frames are at lower zIndex so stickies inside win.
  for (let i = objects.length - 1; i >= 0; i--) {
    const o = objects[i];
    if (o.type === 'connector') {
      const { x1, y1, x2, y2 } = getConnectorEndpoints(o, byId);
      if (pointToSegmentDist(wx, wy, x1, y1, x2, y2) <= 10) return o;
      continue;
    }
    if (wx >= o.x && wx <= o.x + o.w && wy >= o.y && wy <= o.y + o.h) {
      return o;
    }
  }
  return null;
}

export function hitTestResizeHandle(
  wx: number,
  wy: number,
  obj: BoardObject,
  zoom: number
): HandleCorner | null {
  if (obj.type === 'connector') return null;
  const r = 8 / zoom;
  const corners: Array<[HandleCorner, number, number]> = [
    ['nw', obj.x, obj.y],
    ['ne', obj.x + obj.w, obj.y],
    ['sw', obj.x, obj.y + obj.h],
    ['se', obj.x + obj.w, obj.y + obj.h],
  ];
  for (const [corner, cx, cy] of corners) {
    if (Math.abs(wx - cx) <= r && Math.abs(wy - cy) <= r) return corner;
  }
  return null;
}

export function computeContentBounds(
  objects: BoardObject[]
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (objects.length === 0) return null;
  const byId = new Map(objects.map((o) => [o.id, o]));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const o of objects) {
    const b = getObjectBounds(o, byId);
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  return { minX, minY, maxX, maxY };
}
