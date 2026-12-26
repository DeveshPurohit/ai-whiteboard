import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Circle,
  Download,
  Frame,
  Hand,
  History,
  LayoutTemplate,
  MessageSquare,
  Mic,
  Minus,
  MousePointer2,
  MoveRight,
  Plus,
  Redo2,
  Share2,
  Sparkles,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import {
  canEdit,
  normalizeObjectInput,
  randomId,
  STICKY_COLORS,
} from '@mirro/shared';
import type {
  AiJob,
  AiJobType,
  Board,
  BoardMember,
  BoardObject,
  BoardSnapshotMeta,
  CommentItem,
  PresenceState,
  Role,
  TemplateId,
  UserSummary,
} from '@mirro/shared';
import { api } from '../api';
import { computeContentBounds, type Camera } from '../canvas/geometry';
import { exportBoardPdf, exportBoardPng, exportBoardSvg } from '../canvas/exporters';
import {
  BoardSyncClient,
  type BoardEventPayload,
  type ConnectionStatus,
} from '../collab/BoardSyncClient';
import { BoardCanvas, type ActiveTool } from './BoardCanvas';
import { RightPanel, type RightTab } from './RightPanel';
import { VoiceStickyModal } from './VoiceStickyModal';

interface Props {
  boardId: string;
  user: UserSummary;
  token?: string | null;
  shareToken?: string | null;
  onBack: () => void;
}

export function BoardView({ boardId, user, token, shareToken, onBack }: Props) {
  const [board, setBoard] = useState<Board | null>(null);
  const [role, setRole] = useState<Role>('viewer');
  const [objects, setObjects] = useState<BoardObject[]>([]);
  const [peers, setPeers] = useState<PresenceState[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [syncInstance, setSyncInstance] = useState<string | null>(null);
  const [undoState, setUndoState] = useState({ canUndo: false, canRedo: false });
  const [activeTool, setActiveTool] = useState<ActiveTool>('select');
  const [activeColor, setActiveColor] = useState<string>(STICKY_COLORS[0]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [camera, setCamera] = useState<Camera>({ x: -80, y: -60, zoom: 1 });
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<RightTab>('ai');
  const [showExport, setShowExport] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [showVoice, setShowVoice] = useState(false);
  const [offlineSim, setOfflineSim] = useState(false);
  const [metrics, setMetrics] = useState({ fps: 0, drawn: 0, total: 0 });
  const [toast, setToast] = useState<{ msg: string; actionLabel?: string; onAction?: () => void } | null>(null);
  const [aiJobs, setAiJobs] = useState<AiJob[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [snapshots, setSnapshots] = useState<BoardSnapshotMeta[]>([]);
  const [members, setMembers] = useState<BoardMember[]>([]);
  const [loadMs, setLoadMs] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const syncRef = useRef<BoardSyncClient | null>(null);
  const allowEdit = canEdit(role);

  const showToast = useCallback((msg: string, actionLabel?: string, onAction?: () => void) => {
    setToast({ msg, actionLabel, onAction });
    setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 4500);
  }, []);

  const refreshSideData = useCallback(async () => {
    try {
      const [hRes, cRes, mRes, aRes] = await Promise.all([
        api.listHistory(boardId, token, shareToken),
        api.listComments(boardId, token, shareToken),
        api.listMembers(boardId, token, shareToken),
        api.listAiJobs(boardId, token, shareToken),
      ]);
      setSnapshots(hRes.snapshots);
      setComments(cRes.comments);
      setMembers(mRes.members);
      setAiJobs(aRes.jobs);
    } catch {
      // ignore transient errors while offline
    }
  }, [boardId, token, shareToken]);

  const handleBoardEvent = useCallback(
    (evt: BoardEventPayload) => {
      if (evt.kind === 'permission_denied') {
        showToast(evt.message || 'Permission denied');
        return;
      }
      if (evt.kind === 'ai_progress' || evt.kind === 'ai_complete' || evt.kind === 'ai_failed' || evt.kind === 'ai_undone') {
        void api.listAiJobs(boardId, token, shareToken).then((r) => setAiJobs(r.jobs)).catch(() => {});
        if (evt.kind === 'ai_complete') {
          const jobId = String(evt.data?.jobId ?? '');
          const stage = String(evt.data?.stage ?? 'AI edit applied');
          showToast(
            stage,
            allowEdit && jobId ? 'Undo AI' : undefined,
            allowEdit && jobId ? () => void handleUndoAi(jobId) : undefined
          );
        }
        return;
      }
      if (evt.kind === 'comment_created' || evt.kind === 'comment_resolved') {
        void api.listComments(boardId, token, shareToken).then((r) => setComments(r.comments)).catch(() => {});
        return;
      }
      if (evt.kind === 'snapshot_created' || evt.kind === 'board_restored') {
        void api.listHistory(boardId, token, shareToken).then((r) => setSnapshots(r.snapshots)).catch(() => {});
        if (evt.kind === 'board_restored') showToast('Board restored to selected snapshot');
      }
    },
    [boardId, token, shareToken, allowEdit, showToast]
  );

  // Initialize board metadata + fast binary snapshot + CRDT sync client.
  useEffect(() => {
    let cancelled = false;
    const t0 = performance.now();

    (async () => {
      try {
        const { board: b } = await api.getBoard(boardId, token, shareToken);
        if (cancelled) return;
        setBoard(b);
        const resolvedRole: Role = b.role ?? 'viewer';
        setRole(resolvedRole);

        const client = new BoardSyncClient({
          boardId,
          token,
          shareToken,
          user: { id: user.id, name: user.name, color: user.color, role: resolvedRole },
          onObjectsChange: setObjects,
          onPresenceChange: setPeers,
          onStatusChange: (s, inst) => {
            setStatus(s);
            if (inst) setSyncInstance(inst);
          },
          onUndoStateChange: setUndoState,
          onEvent: (ev) => handleBoardEventRef.current(ev),
        });
        syncRef.current = client;

        // Fast binary snapshot path so a 2,000-object board renders in well under 2 seconds!
        const snap = await api.fetchBinarySnapshot(boardId, token, shareToken);
        if (!cancelled) {
          client.applyInitialSnapshot(snap);
          setLoadMs(Math.round(performance.now() - t0));
        }

        await refreshSideData();
      } catch (err) {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : 'Failed loading board');
      }
    })();

    return () => {
      cancelled = true;
      syncRef.current?.destroy();
      syncRef.current = null;
    };
  }, [boardId, token, shareToken, user.id, user.name, user.color]);

  const handleBoardEventRef = useRef(handleBoardEvent);
  handleBoardEventRef.current = handleBoardEvent;

  // Keyboard shortcuts: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo, Delete removes selected.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) syncRef.current?.redo();
        else syncRef.current?.undo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        syncRef.current?.redo();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.size > 0 && allowEdit) {
        e.preventDefault();
        syncRef.current?.deleteObjects(Array.from(selectedIds));
        setSelectedIds(new Set());
      }
      if (e.key === 'Escape') {
        setActiveTool('select');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedIds, allowEdit]);

  const commentCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of comments) {
      if (c.objectId && !c.resolved) {
        m.set(c.objectId, (m.get(c.objectId) ?? 0) + 1);
      }
    }
    return m;
  }, [comments]);

  async function handleRunAi(type: AiJobType, prompt?: string) {
    const { job } = await api.createAiJob(boardId, type, prompt, Array.from(selectedIds));
    setAiJobs((prev) => [job, ...prev]);
    showToast(`AI ${type} job queued...`);
  }

  async function handleUndoAi(jobId: string) {
    const res = await api.undoAiJob(boardId, jobId);
    const { jobs } = await api.listAiJobs(boardId, token, shareToken);
    setAiJobs(jobs);
    showToast(
      `Reverted ${res.revertedCount} AI changes${res.skippedConflicts > 0 ? ` (${res.skippedConflicts} kept newer edits)` : ''}`
    );
  }

  function handleFitContent() {
    const b = computeContentBounds(objects);
    if (!b) {
      setCamera({ x: -80, y: -60, zoom: 1 });
      return;
    }
    const vw = window.innerWidth - (rightOpen ? 370 : 40);
    const vh = window.innerHeight - 120;
    const cw = Math.max(100, b.maxX - b.minX + 120);
    const ch = Math.max(100, b.maxY - b.minY + 120);
    const zoom = Math.max(0.12, Math.min(1.5, Math.min(vw / cw, vh / ch)));
    setCamera({
      zoom,
      x: b.minX - 60 - (vw / zoom - cw) / 2,
      y: b.minY - 60 - (vh / zoom - ch) / 2,
    });
  }

  function handleJumpToObject(objectId: string) {
    const obj = objects.find((o) => o.id === objectId);
    if (!obj) return;
    const vw = window.innerWidth - (rightOpen ? 360 : 0);
    const vh = window.innerHeight;
    setCamera({
      zoom: 1,
      x: obj.x + obj.w / 2 - vw / 2,
      y: obj.y + obj.h / 2 - vh / 2,
    });
    setSelectedIds(new Set([objectId]));
  }

  function handleVoiceStickies(lines: string[]) {
    if (!syncRef.current) return;
    const startX = camera.x + 140 / camera.zoom;
    const startY = camera.y + 120 / camera.zoom;
    const ops = lines.map((text, idx) => ({
      kind: 'upsert' as const,
      object: normalizeObjectInput(randomId('sticky'), {
        type: 'sticky',
        x: startX + (idx % 4) * 220,
        y: startY + Math.floor(idx / 4) * 180,
        w: 200,
        h: 150,
        text,
        color: STICKY_COLORS[idx % STICKY_COLORS.length],
      }),
    }));
    syncRef.current.applyBatch(ops);
    showToast(`Added ${lines.length} sticky note${lines.length === 1 ? '' : 's'} from voice`);
  }

  async function handleApplyTemplate(tpl: TemplateId) {
    setShowTemplates(false);
    await api.applyTemplate(boardId, tpl, Math.round(camera.x + 120), Math.round(camera.y + 120));
    showToast(`Inserted ${tpl === 'retro' ? 'Sprint Retro' : 'User Journey'} template`);
  }

  async function handleSeed2000() {
    setShowTemplates(false);
    showToast('Seeding 2,000 sticky notes & compacting snapshot...');
    await api.seedBoard(boardId, 2000);
    const snap = await api.fetchBinarySnapshot(boardId, token, shareToken);
    syncRef.current?.applyInitialSnapshot(snap);
    await refreshSideData();
    showToast('2,000 objects loaded! Pan & zoom to check 60 FPS.');
  }

  if (loadError) {
    return (
      <div className="auth-page">
        <div className="auth-card" style={{ textAlign: 'center' }}>
          <h2 style={{ marginTop: 0 }}>Could not open board</h2>
          <p className="muted">{loadError}</p>
          <button className="btn btn-primary" onClick={onBack}>
            Back to dashboard
          </button>
        </div>
      </div>
    );
  }

  const statusBadge =
    status === 'synced'
      ? { cls: 'badge-success', dot: '#059669', label: 'Synced' }
      : status === 'offline'
        ? { cls: 'badge-warning', dot: '#d97706', label: 'Offline' }
        : { cls: 'badge-primary', dot: '#4f46e5', label: status === 'connecting' ? 'Connecting' : 'Reconnecting' };

  return (
    <div className="board-shell">
      {/* Infinite HTML5 Canvas */}
      {syncRef.current && (
        <BoardCanvas
          sync={syncRef.current}
          objects={objects}
          peers={peers}
          commentCounts={commentCounts}
          activeTool={activeTool}
          activeColor={activeColor}
          selectedIds={selectedIds}
          canEdit={allowEdit}
          camera={camera}
          onCameraChange={setCamera}
          onSelectionChange={setSelectedIds}
          onToolReset={() => setActiveTool('select')}
          onMetrics={setMetrics}
        />
      )}

      {/* Top Floating Bar */}
      <header className="top-bar">
        <div className="top-bar-group">
          <button className="btn btn-ghost btn-icon" onClick={onBack} title="Back to boards">
            <ArrowLeft size={16} />
          </button>
          <div className="brand-icon" style={{ width: 26, height: 26, fontSize: 13, borderRadius: 7 }}>
            M
          </div>
          <input
            className="board-title-input"
            value={board?.title ?? 'Loading...'}
            readOnly={!allowEdit}
            onChange={(e) => setBoard((b) => (b ? { ...b, title: e.target.value } : b))}
            onBlur={(e) => allowEdit && board && api.renameBoard(board.id, e.target.value).catch(() => {})}
          />
          <span className={`badge ${statusBadge.cls}`} title={syncInstance ? `Connected to ${syncInstance}` : undefined}>
            <span className="pulse-dot" style={{ background: statusBadge.dot }} />
            {statusBadge.label}
            {syncInstance ? ` · ${syncInstance}` : ''}
          </span>
          <span className="badge badge-muted" style={{ textTransform: 'capitalize' }}>
            {role}
          </span>
        </div>

        <div className="top-bar-group">
          {/* Active collaborators */}
          <div className="avatar-stack" title={`${peers.length + 1} active on this board`}>
            <div className="avatar" style={{ background: user.color }} title={`${user.name} (you)`}>
              {user.name.slice(0, 1).toUpperCase()}
            </div>
            {peers.slice(0, 5).map((p) => (
              <div key={p.userId} className="avatar" style={{ background: p.color }} title={`${p.name} (${p.role})`}>
                {p.name.slice(0, 1).toUpperCase()}
              </div>
            ))}
          </div>

          {/* Offline simulation toggle for easy testing/demo */}
          <button
            className={`btn btn-icon ${offlineSim ? 'active' : ''}`}
            title={offlineSim ? 'Reconnect & merge offline edits' : 'Simulate offline mode'}
            onClick={() => {
              const next = !offlineSim;
              setOfflineSim(next);
              syncRef.current?.simulateOffline(next);
              showToast(next ? 'Offline mode: edits saved to IndexedDB' : 'Reconnecting & merging edits...');
            }}
          >
            {offlineSim ? <WifiOff size={15} /> : <Wifi size={15} />}
          </button>

          {/* Templates + 2000-object seed */}
          {allowEdit && (
            <div className="dropdown-wrap">
              <button className="btn" onClick={() => setShowTemplates((v) => !v)}>
                <LayoutTemplate size={14} /> Templates
              </button>
              {showTemplates && (
                <div className="dropdown-menu">
                  <button className="dropdown-item" onClick={() => handleApplyTemplate('retro')}>
                    Sprint Retro Board
                  </button>
                  <button className="dropdown-item" onClick={() => handleApplyTemplate('user-journey')}>
                    User Journey Map
                  </button>
                  <div className="toolbar-divider" />
                  <button className="dropdown-item" onClick={handleSeed2000}>
                    <Zap size={14} color="#d97706" /> Seed 2,000 Objects (Perf)
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Export */}
          <div className="dropdown-wrap">
            <button className="btn" onClick={() => setShowExport((v) => !v)}>
              <Download size={14} /> Export
            </button>
            {showExport && (
              <div className="dropdown-menu">
                <button
                  className="dropdown-item"
                  onClick={() => {
                    setShowExport(false);
                    exportBoardPng(objects, board?.title ?? 'mirro-board');
                  }}
                >
                  Export PNG (2× crisp)
                </button>
                <button
                  className="dropdown-item"
                  onClick={() => {
                    setShowExport(false);
                    exportBoardSvg(objects, board?.title ?? 'mirro-board');
                  }}
                >
                  Export SVG (vector)
                </button>
                <button
                  className="dropdown-item"
                  onClick={() => {
                    setShowExport(false);
                    exportBoardPdf(objects, board?.title ?? 'mirro-board');
                  }}
                >
                  Export PDF
                </button>
              </div>
            )}
          </div>

          <button
            className={`btn btn-primary`}
            onClick={() => {
              setRightOpen(true);
              setRightTab('ai');
            }}
          >
            <Sparkles size={14} /> AI Facilitator
          </button>
          <button
            className="btn btn-icon"
            title="Comments"
            onClick={() => {
              setRightOpen(true);
              setRightTab('comments');
            }}
          >
            <MessageSquare size={15} />
          </button>
          <button
            className="btn btn-icon"
            title="Version History"
            onClick={() => {
              setRightOpen(true);
              setRightTab('history');
            }}
          >
            <History size={15} />
          </button>
          <button
            className="btn btn-icon"
            title="Share & Permissions"
            onClick={() => {
              setRightOpen(true);
              setRightTab('share');
            }}
          >
            <Share2 size={15} />
          </button>
        </div>
      </header>

      {/* Left Floating Creation Toolbar */}
      <nav className="left-toolbar" aria-label="Canvas tools">
        <ToolBtn icon={<MousePointer2 size={16} />} label="Select (V)" active={activeTool === 'select'} onClick={() => setActiveTool('select')} />
        <ToolBtn icon={<Hand size={16} />} label="Pan (Space)" active={activeTool === 'hand'} onClick={() => setActiveTool('hand')} />
        <div className="toolbar-divider" />
        <ToolBtn icon={<StickyNote size={16} />} label="Sticky note" disabled={!allowEdit} active={activeTool === 'sticky'} onClick={() => setActiveTool('sticky')} />
        <ToolBtn icon={<Square size={16} />} label="Rectangle" disabled={!allowEdit} active={activeTool === 'rect'} onClick={() => setActiveTool('rect')} />
        <ToolBtn icon={<Circle size={16} />} label="Ellipse" disabled={!allowEdit} active={activeTool === 'ellipse'} onClick={() => setActiveTool('ellipse')} />
        <ToolBtn icon={<Type size={16} />} label="Text" disabled={!allowEdit} active={activeTool === 'text'} onClick={() => setActiveTool('text')} />
        <ToolBtn icon={<MoveRight size={16} />} label="Connector" disabled={!allowEdit} active={activeTool === 'connector'} onClick={() => setActiveTool('connector')} />
        <ToolBtn icon={<Frame size={16} />} label="Frame" disabled={!allowEdit} active={activeTool === 'frame'} onClick={() => setActiveTool('frame')} />
        <div className="toolbar-divider" />
        <ToolBtn icon={<Mic size={16} />} label="Voice to stickies" disabled={!allowEdit} active={false} onClick={() => setShowVoice(true)} />
        <div className="toolbar-divider" />
        <ToolBtn icon={<Undo2 size={16} />} label="Undo (Ctrl+Z)" disabled={!allowEdit || !undoState.canUndo} active={false} onClick={() => syncRef.current?.undo()} />
        <ToolBtn icon={<Redo2 size={16} />} label="Redo (Ctrl+Y)" disabled={!allowEdit || !undoState.canRedo} active={false} onClick={() => syncRef.current?.redo()} />
      </nav>

      {/* Bottom Context Bar for Selected Objects */}
      {selectedIds.size > 0 && allowEdit && (
        <div className="context-bar">
          <span style={{ fontSize: 12, fontWeight: 600, marginRight: 4 }}>
            {selectedIds.size} selected
          </span>
          {STICKY_COLORS.map((c) => (
            <button
              key={c}
              className={`swatch ${activeColor === c ? 'active' : ''}`}
              style={{ background: c }}
              title={`Color ${c}`}
              onClick={() => {
                setActiveColor(c);
                syncRef.current?.applyBatch(
                  Array.from(selectedIds).map((id) => ({
                    kind: 'patch',
                    id,
                    patch: { color: c },
                  }))
                );
              }}
            />
          ))}
          <div className="toolbar-divider" style={{ width: 1, height: 20, margin: '0 4px' }} />
          <button
            className="btn"
            style={{ padding: '4px 8px', fontSize: 12 }}
            onClick={() => {
              setRightOpen(true);
              setRightTab('ai');
              void handleRunAi('cluster');
            }}
          >
            <Sparkles size={13} /> Cluster
          </button>
          <button
            className="btn btn-danger"
            style={{ padding: '4px 8px', fontSize: 12 }}
            onClick={() => {
              syncRef.current?.deleteObjects(Array.from(selectedIds));
              setSelectedIds(new Set());
            }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      )}

      {/* Bottom Left Zoom + Perf HUD */}
      <div className="bottom-left-hud">
        <button
          className="btn btn-ghost btn-icon"
          style={{ minWidth: 24, minHeight: 24, padding: 2 }}
          onClick={() => setCamera((c) => ({ ...c, zoom: Math.max(0.1, c.zoom * 0.85) }))}
          aria-label="Zoom out"
        >
          <Minus size={13} />
        </button>
        <button className="btn btn-ghost" style={{ padding: '2px 6px', fontSize: 11.5 }} onClick={handleFitContent}>
          {Math.round(camera.zoom * 100)}%
        </button>
        <button
          className="btn btn-ghost btn-icon"
          style={{ minWidth: 24, minHeight: 24, padding: 2 }}
          onClick={() => setCamera((c) => ({ ...c, zoom: Math.min(4, c.zoom * 1.15) }))}
          aria-label="Zoom in"
        >
          <Plus size={13} />
        </button>
        <div className="toolbar-divider" style={{ width: 1, height: 16, margin: '0 2px' }} />
        <span className="muted mono" style={{ fontSize: 10.5 }} title="Culled drawn / total objects & frame rate">
          {metrics.drawn}/{metrics.total} objs{loadMs !== null ? ` · ${loadMs}ms` : ''}
        </span>
      </div>

      {/* Right Sidebar */}
      {rightOpen && board && (
        <RightPanel
          tab={rightTab}
          onTabChange={setRightTab}
          onClose={() => setRightOpen(false)}
          board={board}
          role={role}
          selectedIds={selectedIds}
          objects={objects}
          aiJobs={aiJobs}
          comments={comments}
          snapshots={snapshots}
          members={members}
          onRunAi={handleRunAi}
          onUndoAi={handleUndoAi}
          onAddComment={async (body, objectId, parentId) => {
            await api.createComment(boardId, body, objectId, parentId, token, shareToken);
            const r = await api.listComments(boardId, token, shareToken);
            setComments(r.comments);
          }}
          onResolveComment={async (cid, resolved) => {
            await api.resolveComment(boardId, cid, resolved);
            const r = await api.listComments(boardId, token, shareToken);
            setComments(r.comments);
          }}
          onCreateSnapshot={async (label) => {
            await api.createSnapshot(boardId, label);
            const r = await api.listHistory(boardId, token, shareToken);
            setSnapshots(r.snapshots);
            showToast('Saved snapshot checkpoint');
          }}
          onRestoreSnapshot={async (snapshotId) => {
            await api.restoreSnapshot(boardId, snapshotId);
            const r = await api.listHistory(boardId, token, shareToken);
            setSnapshots(r.snapshots);
          }}
          onInviteMember={async (email, invRole) => {
            await api.inviteMember(boardId, email, invRole);
            const r = await api.listMembers(boardId, token, shareToken);
            setMembers(r.members);
            showToast(`Invited ${email} as ${invRole}`);
          }}
          onUpdateShare={async (enabled, sRole, regenerate) => {
            const res = await api.updateShare(boardId, enabled, sRole, regenerate);
            setBoard((b) =>
              b
                ? {
                    ...b,
                    shareEnabled: res.shareEnabled,
                    shareRole: res.shareRole as Exclude<Role, 'owner'>,
                    shareToken: res.shareToken,
                  }
                : b
            );
          }}
          onJumpToObject={handleJumpToObject}
        />
      )}

      <VoiceStickyModal
        open={showVoice}
        onClose={() => setShowVoice(false)}
        onCreateStickies={handleVoiceStickies}
      />

      {toast && (
        <div className="toast" role="status">
          <span>{toast.msg}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              className="btn"
              style={{ padding: '4px 9px', fontSize: 12, background: '#4f46e5', color: '#fff', borderColor: '#6366f1' }}
              onClick={() => {
                toast.onAction?.();
                setToast(null);
              }}
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ToolBtn({
  icon,
  label,
  active,
  disabled,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`btn btn-ghost btn-icon ${active ? 'active' : ''}`}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
    </button>
  );
}
