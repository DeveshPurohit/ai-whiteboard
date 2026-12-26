import type { BoardObject, PresenceState } from '@mirro/shared';
import { getConnectorEndpoints, getObjectBounds, type Camera } from './geometry';

export interface RenderOptions {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  camera: Camera;
  objects: BoardObject[];
  byId: Map<string, BoardObject>;
  selectedIds: Set<string>;
  commentCounts: Map<string, number>;
  peers: PresenceState[];
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
  draftConnector: { x1: number; y1: number; x2: number; y2: number } | null;
  drawGrid?: boolean;
  showCursors?: boolean;
}

/** High-performance HTML5 Canvas 2D renderer.
 *  Uses viewport frustum culling so boards with 2,000+ objects pan smoothly at 60 FPS:
 *  only objects intersecting the visible camera rect are rasterized on each frame.
 */
export function renderBoard(opts: RenderOptions): { drawn: number; total: number } {
  const {
    ctx,
    width,
    height,
    camera,
    objects,
    byId,
    selectedIds,
    commentCounts,
    peers,
    marquee,
    draftConnector,
    drawGrid = true,
    showCursors = true,
  } = opts;

  ctx.save();
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, width, height);

  // Subtle infinite dot grid
  if (drawGrid && camera.zoom >= 0.22) {
    const step = camera.zoom < 0.45 ? 64 : 28;
    const screenStep = step * camera.zoom;
    const startX = ((-camera.x * camera.zoom) % screenStep + screenStep) % screenStep;
    const startY = ((-camera.y * camera.zoom) % screenStep + screenStep) % screenStep;
    ctx.fillStyle = '#cbd5e1';
    const dotSize = Math.max(1, Math.min(2, camera.zoom * 1.4));
    for (let x = startX; x < width; x += screenStep) {
      for (let y = startY; y < height; y += screenStep) {
        ctx.fillRect(x, y, dotSize, dotSize);
      }
    }
  }

  // Camera transform
  ctx.translate(-camera.x * camera.zoom, -camera.y * camera.zoom);
  ctx.scale(camera.zoom, camera.zoom);

  // Visible world-space bounds for frustum culling
  const margin = 80 / camera.zoom;
  const viewMinX = camera.x - margin;
  const viewMinY = camera.y - margin;
  const viewMaxX = camera.x + width / camera.zoom + margin;
  const viewMaxY = camera.y + height / camera.zoom + margin;

  // Map remote selections so we can highlight what collaborators are editing
  const peerSelColor = new Map<string, string>();
  for (const p of peers) {
    for (const id of p.selection || []) {
      peerSelColor.set(id, p.color);
    }
  }

  const lowDetail = camera.zoom < 0.25;
  let drawn = 0;

  for (let i = 0; i < objects.length; i++) {
    const o = objects[i];
    const b = getObjectBounds(o, byId);
    if (b.maxX < viewMinX || b.minX > viewMaxX || b.maxY < viewMinY || b.minY > viewMaxY) {
      continue;
    }
    drawn++;
    drawObject(ctx, o, byId, lowDetail);

    // Comment pill indicator
    const cCount = commentCounts.get(o.id) ?? 0;
    if (cCount > 0 && !lowDetail && o.type !== 'connector') {
      drawCommentBadge(ctx, o.x + o.w - 4, o.y - 4, cCount, camera.zoom);
    }

    // Remote collaborator selection outline
    const pColor = peerSelColor.get(o.id);
    if (pColor && !selectedIds.has(o.id) && o.type !== 'connector') {
      ctx.save();
      ctx.strokeStyle = pColor;
      ctx.lineWidth = 2 / camera.zoom;
      ctx.setLineDash([5 / camera.zoom, 4 / camera.zoom]);
      ctx.strokeRect(o.x - 2, o.y - 2, o.w + 4, o.h + 4);
      ctx.restore();
    }

    // Local selection outline + resize handles
    if (selectedIds.has(o.id)) {
      drawSelection(ctx, o, byId, camera.zoom, selectedIds.size === 1);
    }
  }

  // Draft connector while dragging with Connector tool
  if (draftConnector) {
    ctx.save();
    ctx.strokeStyle = '#4f46e5';
    ctx.lineWidth = 2 / camera.zoom;
    ctx.setLineDash([6 / camera.zoom, 4 / camera.zoom]);
    ctx.beginPath();
    ctx.moveTo(draftConnector.x1, draftConnector.y1);
    ctx.lineTo(draftConnector.x2, draftConnector.y2);
    ctx.stroke();
    ctx.restore();
  }

  // Marquee selection box
  if (marquee) {
    const mx = Math.min(marquee.x1, marquee.x2);
    const my = Math.min(marquee.y1, marquee.y2);
    const mw = Math.abs(marquee.x2 - marquee.x1);
    const mh = Math.abs(marquee.y2 - marquee.y1);
    ctx.save();
    ctx.fillStyle = 'rgba(79, 70, 229, 0.1)';
    ctx.strokeStyle = '#4f46e5';
    ctx.lineWidth = 1.5 / camera.zoom;
    ctx.fillRect(mx, my, mw, mh);
    ctx.strokeRect(mx, my, mw, mh);
    ctx.restore();
  }

  ctx.restore();

  // Remote live cursors in screen space so labels always stay crisp at any zoom
  if (showCursors) {
    for (const p of peers) {
      if (!p.cursor) continue;
      const sx = (p.cursor.x - camera.x) * camera.zoom;
      const sy = (p.cursor.y - camera.y) * camera.zoom;
      if (sx < -40 || sy < -40 || sx > width + 40 || sy > height + 40) continue;
      drawRemoteCursor(ctx, sx, sy, p.name, p.color);
    }
  }

  return { drawn, total: objects.length };
}

function drawObject(
  ctx: CanvasRenderingContext2D,
  o: BoardObject,
  byId: Map<string, BoardObject>,
  lowDetail: boolean
) {
  ctx.save();
  if (o.type === 'frame') {
    ctx.fillStyle = o.color || '#f8fafc';
    ctx.strokeStyle = o.stroke || '#94a3b8';
    ctx.lineWidth = 1.5;
    roundRect(ctx, o.x, o.y, o.w, o.h, 12);
    ctx.fill();
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    if (!lowDetail && o.text) {
      ctx.fillStyle = o.textColor || '#0f172a';
      ctx.font = `600 ${o.fontSize ?? 16}px Inter, system-ui, sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(o.text, o.x + 14, o.y + 12, Math.max(40, o.w - 28));
    }
  } else if (o.type === 'sticky') {
    if (!lowDetail) {
      ctx.shadowColor = 'rgba(15, 23, 42, 0.12)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 4;
    }
    ctx.fillStyle = o.color || '#fef08a';
    roundRect(ctx, o.x, o.y, o.w, o.h, 8);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.08)';
    ctx.lineWidth = 1;
    ctx.stroke();
    if (!lowDetail && o.text) {
      drawWrappedText(
        ctx,
        o.text,
        o.x + 14,
        o.y + 14,
        Math.max(20, o.w - 28),
        Math.max(20, o.h - 28),
        o.fontSize ?? 14,
        o.textColor || '#0f172a',
        'left'
      );
    }
  } else if (o.type === 'rect') {
    ctx.fillStyle = o.color || '#ffffff';
    ctx.strokeStyle = o.stroke || '#334155';
    ctx.lineWidth = 2;
    roundRect(ctx, o.x, o.y, o.w, o.h, 8);
    ctx.fill();
    ctx.stroke();
    if (!lowDetail && o.text) {
      drawWrappedText(
        ctx,
        o.text,
        o.x + 10,
        o.y + 8,
        Math.max(20, o.w - 20),
        Math.max(16, o.h - 16),
        o.fontSize ?? 13,
        o.textColor || '#0f172a',
        'center'
      );
    }
  } else if (o.type === 'ellipse') {
    ctx.fillStyle = o.color || '#e0f2fe';
    ctx.strokeStyle = o.stroke || '#0284c7';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(o.x + o.w / 2, o.y + o.h / 2, Math.max(4, o.w / 2), Math.max(4, o.h / 2), 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (!lowDetail && o.text) {
      drawWrappedText(
        ctx,
        o.text,
        o.x + 14,
        o.y + 10,
        Math.max(20, o.w - 28),
        Math.max(16, o.h - 20),
        o.fontSize ?? 13,
        o.textColor || '#0f172a',
        'center'
      );
    }
  } else if (o.type === 'text') {
    if (!lowDetail) {
      drawWrappedText(
        ctx,
        o.text || 'Text',
        o.x + 4,
        o.y + 4,
        Math.max(20, o.w - 8),
        Math.max(16, o.h - 8),
        o.fontSize ?? 20,
        o.textColor || '#0f172a',
        'left'
      );
    }
  } else if (o.type === 'connector') {
    const { x1, y1, x2, y2 } = getConnectorEndpoints(o, byId);
    ctx.strokeStyle = o.stroke || '#475569';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    if (o.arrow !== 'none') {
      drawArrowhead(ctx, x1, y1, x2, y2, o.stroke || '#475569');
      if (o.arrow === 'both') {
        drawArrowhead(ctx, x2, y2, x1, y1, o.stroke || '#475569');
      }
    }
    if (!lowDetail && o.text) {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      ctx.font = `500 ${o.fontSize ?? 12}px Inter, system-ui, sans-serif`;
      const tw = ctx.measureText(o.text).width;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      roundRect(ctx, mx - tw / 2 - 5, my - 10, tw + 10, 20, 5);
      ctx.fill();
      ctx.fillStyle = o.textColor || '#334155';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(o.text, mx, my);
    }
  }
  ctx.restore();
}

function drawSelection(
  ctx: CanvasRenderingContext2D,
  o: BoardObject,
  byId: Map<string, BoardObject>,
  zoom: number,
  showHandles: boolean
) {
  ctx.save();
  ctx.strokeStyle = '#4f46e5';
  ctx.lineWidth = 2 / zoom;
  if (o.type === 'connector') {
    const { x1, y1, x2, y2 } = getConnectorEndpoints(o, byId);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    for (const [hx, hy] of [
      [x1, y1],
      [x2, y2],
    ]) {
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(hx, hy, 5 / zoom, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  } else {
    ctx.strokeRect(o.x - 1, o.y - 1, o.w + 2, o.h + 2);
    if (showHandles) {
      const hs = 8 / zoom;
      const pts: Array<[number, number]> = [
        [o.x, o.y],
        [o.x + o.w, o.y],
        [o.x, o.y + o.h],
        [o.x + o.w, o.y + o.h],
      ];
      ctx.fillStyle = '#ffffff';
      for (const [px, py] of pts) {
        ctx.fillRect(px - hs / 2, py - hs / 2, hs, hs);
        ctx.strokeRect(px - hs / 2, py - hs / 2, hs, hs);
      }
    }
  }
  ctx.restore();
}

function drawCommentBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  count: number,
  zoom: number
) {
  const r = Math.max(9, 10 / Math.max(0.7, zoom));
  ctx.save();
  ctx.fillStyle = '#4f46e5';
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.font = `700 ${Math.round(r * 1.1)}px Inter, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(count), x, y + 0.5);
  ctx.restore();
}

function drawRemoteCursor(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  name: string,
  color: string
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 16);
  ctx.lineTo(4.5, 12.5);
  ctx.lineTo(11, 12.5);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.font = '600 11px Inter, system-ui, sans-serif';
  const tw = ctx.measureText(name).width;
  roundRect(ctx, 10, 14, tw + 12, 20, 6);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(name, 16, 24);
  ctx.restore();
}

function drawArrowhead(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string
) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const len = 11;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - len * Math.cos(angle - Math.PI / 6), y2 - len * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(x2 - len * Math.cos(angle + Math.PI / 6), y2 - len * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxW: number,
  maxH: number,
  fontSize: number,
  color: string,
  align: 'left' | 'center'
) {
  ctx.fillStyle = color;
  ctx.font = `400 ${fontSize}px Inter, system-ui, sans-serif`;
  ctx.textBaseline = 'top';
  ctx.textAlign = align;
  const lineH = fontSize * 1.35;
  const lines: string[] = [];

  for (const rawLine of text.split('\n')) {
    if (!rawLine) {
      lines.push('');
      continue;
    }
    const words = rawLine.split(/\s+/);
    let cur = '';
    for (const w of words) {
      const test = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(test).width > maxW && cur) {
        lines.push(cur);
        cur = w;
      } else {
        cur = test;
      }
    }
    if (cur) lines.push(cur);
  }

  const maxLines = Math.max(1, Math.floor(maxH / lineH));
  const clipped = lines.slice(0, maxLines);
  const startY =
    align === 'center' ? y + Math.max(0, (maxH - clipped.length * lineH) / 2) : y;
  const anchorX = align === 'center' ? x + maxW / 2 : x;

  clipped.forEach((line, idx) => {
    ctx.fillText(line, anchorX, startY + idx * lineH, maxW);
  });
}
