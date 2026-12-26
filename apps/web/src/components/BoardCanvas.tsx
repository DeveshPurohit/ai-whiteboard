import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_DIMENSIONS,
  normalizeObjectInput,
  randomId,
} from '@mirro/shared';
import type { BoardObject, ObjectType, PresenceState } from '@mirro/shared';
import {
  hitTestObject,
  hitTestResizeHandle,
  screenToWorld,
  worldToScreen,
  type Camera,
  type HandleCorner,
} from '../canvas/geometry';
import { renderBoard } from '../canvas/renderer';
import type { BoardSyncClient } from '../collab/BoardSyncClient';

export type ActiveTool = 'select' | 'hand' | ObjectType;

interface Props {
  sync: BoardSyncClient;
  objects: BoardObject[];
  peers: PresenceState[];
  commentCounts: Map<string, number>;
  activeTool: ActiveTool;
  activeColor: string;
  selectedIds: Set<string>;
  canEdit: boolean;
  camera: Camera;
  onCameraChange: (cam: Camera) => void;
  onSelectionChange: (ids: Set<string>) => void;
  onToolReset: () => void;
  onMetrics?: (m: { fps: number; drawn: number; total: number }) => void;
}

type DragState =
  | { kind: 'pan'; startX: number; startY: number; camX: number; camY: number }
  | {
      kind: 'move';
      startWX: number;
      startWY: number;
      initial: Map<string, { x: number; y: number }>;
      moved: boolean;
    }
  | {
      kind: 'resize';
      id: string;
      corner: HandleCorner;
      startWX: number;
      startWY: number;
      orig: { x: number; y: number; w: number; h: number };
    }
  | { kind: 'marquee'; x1: number; y1: number; x2: number; y2: number }
  | { kind: 'connector'; fromId: string | null; x1: number; y1: number; x2: number; y2: number };

export function BoardCanvas({
  sync,
  objects,
  peers,
  commentCounts,
  activeTool,
  activeColor,
  selectedIds,
  canEdit,
  camera,
  onCameraChange,
  onSelectionChange,
  onToolReset,
  onMetrics,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const spaceDownRef = useRef(false);
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [draftConnector, setDraftConnector] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [size, setSize] = useState({ w: 1200, h: 800 });

  const byId = useMemo(() => new Map(objects.map((o) => [o.id, o])), [objects]);
  const lastCursorSentRef = useRef(0);
  const fpsFramesRef = useRef<number[]>([]);

  // Resize observer so canvas always matches container at full devicePixelRatio.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      setSize({ w: Math.max(1, Math.floor(r.width)), h: Math.max(1, Math.floor(r.height)) });
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Spacebar temporary hand-pan tool.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        spaceDownRef.current = true;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') spaceDownRef.current = false;
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  // Render on every state change (coalesced via rAF).
  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(size.w * dpr) || canvas.height !== Math.round(size.h * dpr)) {
      canvas.width = Math.round(size.w * dpr);
      canvas.height = Math.round(size.h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const stats = renderBoard({
      ctx,
      width: size.w,
      height: size.h,
      camera,
      objects,
      byId,
      selectedIds,
      commentCounts,
      peers,
      marquee,
      draftConnector,
    });

    if (onMetrics) {
      const now = performance.now();
      const frames = fpsFramesRef.current;
      frames.push(now);
      while (frames.length > 0 && now - frames[0] > 1000) frames.shift();
      onMetrics({ fps: frames.length, drawn: stats.drawn, total: stats.total });
    }
  }, [size, camera, objects, byId, selectedIds, commentCounts, peers, marquee, draftConnector, onMetrics]);

  useEffect(() => {
    const id = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(id);
  }, [drawFrame]);

  // Wheel zoom (Ctrl/Meta/trackpad pinch or plain wheel zooms around cursor; Shift+wheel pans).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) >= 40) {
        const before = screenToWorld(sx, sy, camera);
        const factor = Math.exp(-e.deltaY * 0.0018);
        const nextZoom = Math.max(0.1, Math.min(4, camera.zoom * factor));
        onCameraChange({
          zoom: nextZoom,
          x: before.x - sx / nextZoom,
          y: before.y - sy / nextZoom,
        });
      } else {
        onCameraChange({
          ...camera,
          x: camera.x + e.deltaX / camera.zoom,
          y: camera.y + e.deltaY / camera.zoom,
        });
      }
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [camera, onCameraChange]);

  function getPointerCoords(e: React.PointerEvent) {
    const rect = canvasRef.current!.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy, camera);
    return { sx, sy, wx: world.x, wy: world.y };
  }

  function handlePointerDown(e: React.PointerEvent) {
    if (editingId) commitInlineEdit();
    canvasRef.current?.setPointerCapture(e.pointerId);
    const { sx, sy, wx, wy } = getPointerCoords(e);

    // Middle mouse, Spacebar, or Hand tool -> Pan
    if (e.button === 1 || spaceDownRef.current || activeTool === 'hand') {
      dragRef.current = { kind: 'pan', startX: sx, startY: sy, camX: camera.x, camY: camera.y };
      return;
    }

    if (!canEdit && activeTool !== 'select') {
      onToolReset();
      return;
    }

    // Connector drawing tool
    if (activeTool === 'connector') {
      const hit = hitTestObject(wx, wy, objects, byId);
      const startX = hit && hit.type !== 'connector' ? hit.x + hit.w / 2 : wx;
      const startY = hit && hit.type !== 'connector' ? hit.y + hit.h / 2 : wy;
      dragRef.current = {
        kind: 'connector',
        fromId: hit && hit.type !== 'connector' ? hit.id : null,
        x1: startX,
        y1: startY,
        x2: wx,
        y2: wy,
      };
      setDraftConnector({ x1: startX, y1: startY, x2: wx, y2: wy });
      return;
    }

    // Creation tools (sticky, rect, ellipse, text, frame)
    if (activeTool !== 'select') {
      const dims = DEFAULT_DIMENSIONS[activeTool];
      const id = randomId(activeTool);
      const color = activeTool === 'sticky' ? activeColor : dims.color;
      const obj = normalizeObjectInput(id, {
        type: activeTool,
        x: wx - dims.w / 2,
        y: wy - dims.h / 2,
        w: dims.w,
        h: dims.h,
        text: activeTool === 'frame' ? 'Frame' : activeTool === 'text' ? 'Double-click to edit' : '',
        color,
        stroke: dims.stroke,
      });
      sync.upsertObject(obj);
      const nextSel = new Set([id]);
      onSelectionChange(nextSel);
      sync.setSelection([id]);
      onToolReset();
      if (activeTool === 'sticky' || activeTool === 'text' || activeTool === 'rect' || activeTool === 'ellipse') {
        setEditingId(id);
        setEditingText(obj.text);
      }
      return;
    }

    // Select tool: check resize handle first if single object selected
    if (canEdit && selectedIds.size === 1) {
      const selId = Array.from(selectedIds)[0];
      const selObj = byId.get(selId);
      if (selObj) {
        const corner = hitTestResizeHandle(wx, wy, selObj, camera.zoom);
        if (corner) {
          dragRef.current = {
            kind: 'resize',
            id: selId,
            corner,
            startWX: wx,
            startWY: wy,
            orig: { x: selObj.x, y: selObj.y, w: selObj.w, h: selObj.h },
          };
          return;
        }
      }
    }

    const hit = hitTestObject(wx, wy, objects, byId);
    if (hit) {
      let nextSel: Set<string>;
      if (e.shiftKey) {
        nextSel = new Set(selectedIds);
        if (nextSel.has(hit.id)) nextSel.delete(hit.id);
        else nextSel.add(hit.id);
      } else if (selectedIds.has(hit.id)) {
        nextSel = new Set(selectedIds);
      } else {
        nextSel = new Set([hit.id]);
      }
      onSelectionChange(nextSel);
      sync.setSelection(Array.from(nextSel));

      if (canEdit && hit.type !== 'connector') {
        const initial = new Map<string, { x: number; y: number }>();
        nextSel.forEach((id) => {
          const o = byId.get(id);
          if (o && o.type !== 'connector') initial.set(id, { x: o.x, y: o.y });
        });
        dragRef.current = { kind: 'move', startWX: wx, startWY: wy, initial, moved: false };
      }
    } else {
      onSelectionChange(new Set());
      sync.setSelection([]);
      dragRef.current = { kind: 'marquee', x1: wx, y1: wy, x2: wx, y2: wy };
      setMarquee({ x1: wx, y1: wy, x2: wx, y2: wy });
    }
  }

  function handlePointerMove(e: React.PointerEvent) {
    const { sx, sy, wx, wy } = getPointerCoords(e);

    // Throttled live cursor broadcast (~30 fps)
    const now = performance.now();
    if (now - lastCursorSentRef.current > 33) {
      lastCursorSentRef.current = now;
      sync.setCursor({ x: wx, y: wy });
    }

    const d = dragRef.current;
    if (!d) return;

    if (d.kind === 'pan') {
      onCameraChange({
        ...camera,
        x: d.camX - (sx - d.startX) / camera.zoom,
        y: d.camY - (sy - d.startY) / camera.zoom,
      });
    } else if (d.kind === 'move') {
      const dx = wx - d.startWX;
      const dy = wy - d.startWY;
      if (!d.moved && Math.hypot(dx, dy) < 2) return;
      d.moved = true;
      const ops = Array.from(d.initial.entries()).map(([id, orig]) => ({
        kind: 'patch' as const,
        id,
        patch: { x: Math.round(orig.x + dx), y: Math.round(orig.y + dy) },
      }));
      sync.applyBatch(ops);
    } else if (d.kind === 'resize') {
      const dx = wx - d.startWX;
      const dy = wy - d.startWY;
      let { x, y, w, h } = d.orig;
      if (d.corner.includes('e')) w = Math.max(40, d.orig.w + dx);
      if (d.corner.includes('s')) h = Math.max(32, d.orig.h + dy);
      if (d.corner.includes('w')) {
        const nw = Math.max(40, d.orig.w - dx);
        x = d.orig.x + (d.orig.w - nw);
        w = nw;
      }
      if (d.corner.includes('n')) {
        const nh = Math.max(32, d.orig.h - dy);
        y = d.orig.y + (d.orig.h - nh);
        h = nh;
      }
      sync.patchObject(d.id, {
        x: Math.round(x),
        y: Math.round(y),
        w: Math.round(w),
        h: Math.round(h),
      });
    } else if (d.kind === 'marquee') {
      d.x2 = wx;
      d.y2 = wy;
      setMarquee({ x1: d.x1, y1: d.y1, x2: wx, y2: wy });
    } else if (d.kind === 'connector') {
      d.x2 = wx;
      d.y2 = wy;
      setDraftConnector({ x1: d.x1, y1: d.y1, x2: wx, y2: wy });
    }
  }

  function handlePointerUp(e: React.PointerEvent) {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;

    if (d.kind === 'marquee') {
      const minX = Math.min(d.x1, d.x2);
      const maxX = Math.max(d.x1, d.x2);
      const minY = Math.min(d.y1, d.y2);
      const maxY = Math.max(d.y1, d.y2);
      if (maxX - minX > 4 || maxY - minY > 4) {
        const picked = new Set<string>();
        for (const o of objects) {
          if (o.type === 'frame' || o.type === 'connector') continue;
          if (o.x + o.w >= minX && o.x <= maxX && o.y + o.h >= minY && o.y <= maxY) {
            picked.add(o.id);
          }
        }
        onSelectionChange(picked);
        sync.setSelection(Array.from(picked));
      }
      setMarquee(null);
    } else if (d.kind === 'connector') {
      const { wx, wy } = getPointerCoords(e);
      const target = hitTestObject(wx, wy, objects, byId);
      const toId =
        target && target.type !== 'connector' && target.id !== d.fromId ? target.id : undefined;
      if (Math.hypot(d.x2 - d.x1, d.y2 - d.y1) > 12) {
        const id = randomId('conn');
        const obj = normalizeObjectInput(id, {
          type: 'connector',
          x: d.x1,
          y: d.y1,
          w: d.x2 - d.x1,
          h: d.y2 - d.y1,
          text: '',
          fromId: d.fromId ?? undefined,
          toId,
          arrow: 'end',
        });
        sync.upsertObject(obj);
        onSelectionChange(new Set([id]));
      }
      setDraftConnector(null);
      onToolReset();
    }
  }

  function handleDoubleClick(e: React.MouseEvent) {
    if (!canEdit) return;
    const rect = canvasRef.current!.getBoundingClientRect();
    const { x: wx, y: wy } = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, camera);
    const hit = hitTestObject(wx, wy, objects, byId);
    if (hit) {
      setEditingId(hit.id);
      setEditingText(hit.text);
      onSelectionChange(new Set([hit.id]));
    }
  }

  function commitInlineEdit() {
    if (!editingId) return;
    sync.patchObject(editingId, { text: editingText });
    setEditingId(null);
  }

  const editingObj = editingId ? byId.get(editingId) : null;
  const editorStyle = editingObj
    ? (() => {
        const tl = worldToScreen(editingObj.x, editingObj.y, camera);
        return {
          left: tl.x,
          top: tl.y,
          width: Math.max(140, editingObj.w * camera.zoom),
          height:
            editingObj.type === 'frame'
              ? 40
              : Math.max(60, editingObj.h * camera.zoom),
          fontSize: Math.max(12, Math.min(24, (editingObj.fontSize ?? 14) * camera.zoom)),
          background: editingObj.type === 'sticky' ? editingObj.color || '#fef08a' : '#ffffff',
        };
      })()
    : null;

  const cursor =
    activeTool === 'hand' || spaceDownRef.current
      ? 'grab'
      : activeTool === 'select'
        ? 'default'
        : 'crosshair';

  return (
    <div ref={containerRef} style={{ position: 'absolute', inset: 0, cursor }}>
      <canvas
        ref={canvasRef}
        style={{ display: 'block', width: '100%', height: '100%', touchAction: 'none' }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={() => sync.setCursor(null)}
        onDoubleClick={handleDoubleClick}
      />

      {editingObj && editorStyle && (
        <textarea
          autoFocus
          className="inline-editor"
          style={editorStyle}
          value={editingText}
          onChange={(e) => setEditingText(e.target.value)}
          onBlur={commitInlineEdit}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setEditingId(null);
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) commitInlineEdit();
          }}
        />
      )}
    </div>
  );
}
