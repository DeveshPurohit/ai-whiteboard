import { useState } from 'react';
import {
  Bot,
  Check,
  Copy,
  History,
  MessageSquare,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Undo2,
  UserPlus,
  X,
} from 'lucide-react';
import { canComment, canEdit, canManage } from '@mirro/shared';
import type {
  AiJob,
  AiJobType,
  Board,
  BoardMember,
  BoardObject,
  BoardSnapshotMeta,
  CommentItem,
  Role,
} from '@mirro/shared';

export type RightTab = 'ai' | 'comments' | 'history' | 'share';

interface Props {
  tab: RightTab;
  onTabChange: (t: RightTab) => void;
  onClose: () => void;
  board: Board;
  role: Role;
  selectedIds: Set<string>;
  objects: BoardObject[];
  aiJobs: AiJob[];
  comments: CommentItem[];
  snapshots: BoardSnapshotMeta[];
  members: BoardMember[];
  onRunAi: (type: AiJobType, prompt?: string) => Promise<void>;
  onUndoAi: (jobId: string) => Promise<void>;
  onAddComment: (body: string, objectId: string | null, parentId: string | null) => Promise<void>;
  onResolveComment: (commentId: string, resolved: boolean) => Promise<void>;
  onCreateSnapshot: (label?: string) => Promise<void>;
  onRestoreSnapshot: (snapshotId: string) => Promise<void>;
  onInviteMember: (email: string, role: Exclude<Role, 'owner'>) => Promise<void>;
  onUpdateShare: (enabled: boolean, role: Exclude<Role, 'owner'>, regenerate?: boolean) => Promise<void>;
  onJumpToObject: (objectId: string) => void;
}

export function RightPanel({
  tab,
  onTabChange,
  onClose,
  board,
  role,
  selectedIds,
  objects,
  aiJobs,
  comments,
  snapshots,
  members,
  onRunAi,
  onUndoAi,
  onAddComment,
  onResolveComment,
  onCreateSnapshot,
  onRestoreSnapshot,
  onInviteMember,
  onUpdateShare,
  onJumpToObject,
}: Props) {
  const [diagramPrompt, setDiagramPrompt] = useState('Draw the architecture of a URL shortener');
  const [commentBody, setCommentBody] = useState('');
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [snapLabel, setSnapLabel] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<Exclude<Role, 'owner'>>('editor');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const allowEdit = canEdit(role);
  const allowComment = canComment(role);
  const allowManage = canManage(role);

  const selectedStickies = objects.filter((o) => selectedIds.has(o.id) && o.type === 'sticky');
  const firstSelectedId = selectedIds.size > 0 ? Array.from(selectedIds)[0] : null;
  const shareUrl = board.shareToken ? `${window.location.origin}/share/${board.shareToken}` : '';

  const rootComments = comments.filter((c) => !c.parentId);
  const repliesByParent = new Map<string, CommentItem[]>();
  for (const c of comments) {
    if (!c.parentId) continue;
    const arr = repliesByParent.get(c.parentId) ?? [];
    arr.push(c);
    repliesByParent.set(c.parentId, arr);
  }

  async function safeRun(fn: () => Promise<void>) {
    setErr(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="right-panel" aria-label="Board sidebar">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px', borderBottom: '1px solid var(--border)' }}>
        <strong style={{ fontSize: 13 }}>Workspace Panel</strong>
        <button className="btn btn-ghost btn-icon" style={{ minWidth: 26, minHeight: 26, padding: 4 }} onClick={onClose} aria-label="Close panel">
          <X size={15} />
        </button>
      </div>

      <div className="panel-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'ai'} className={`panel-tab ${tab === 'ai' ? 'active' : ''}`} onClick={() => onTabChange('ai')}>
          <Sparkles size={13} /> AI
        </button>
        <button role="tab" aria-selected={tab === 'comments'} className={`panel-tab ${tab === 'comments' ? 'active' : ''}`} onClick={() => onTabChange('comments')}>
          <MessageSquare size={13} /> Chat
        </button>
        <button role="tab" aria-selected={tab === 'history'} className={`panel-tab ${tab === 'history' ? 'active' : ''}`} onClick={() => onTabChange('history')}>
          <History size={13} /> Hist
        </button>
        <button role="tab" aria-selected={tab === 'share'} className={`panel-tab ${tab === 'share' ? 'active' : ''}`} onClick={() => onTabChange('share')}>
          <ShieldCheck size={13} /> Share
        </button>
      </div>

      <div className="panel-body">
        {err && (
          <div style={{ padding: 8, borderRadius: 6, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
            {err}
          </div>
        )}

        {/* ─── AI FACILITATOR ─── */}
        {tab === 'ai' && (
          <>
            {!allowEdit && (
              <div className="badge badge-warning">View-only role: AI edits disabled</div>
            )}

            <div className="panel-card">
              <strong style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                <Bot size={15} color="#4f46e5" /> Cluster Sticky Notes
              </strong>
              <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                {selectedStickies.length > 0
                  ? `Group the ${selectedStickies.length} selected sticky notes into labeled theme frames.`
                  : 'Group all sticky notes on the board into labeled theme frames.'}
              </p>
              <button className="btn btn-primary" disabled={!allowEdit || busy} onClick={() => safeRun(() => onRunAi('cluster'))}>
                <Sparkles size={14} /> Cluster {selectedStickies.length > 0 ? `(${selectedStickies.length})` : 'All Stickies'}
              </button>
            </div>

            <div className="panel-card">
              <strong style={{ fontSize: 13 }}>Text to Diagram</strong>
              <textarea
                className="textarea"
                rows={2}
                value={diagramPrompt}
                onChange={(e) => setDiagramPrompt(e.target.value)}
                placeholder="e.g. draw the architecture of a URL shortener"
              />
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {['URL shortener', 'Realtime chat', 'OAuth auth flow'].map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="btn"
                    style={{ padding: '3px 8px', fontSize: 11 }}
                    onClick={() => setDiagramPrompt(`Draw the architecture of a ${p}`)}
                  >
                    {p}
                  </button>
                ))}
              </div>
              <button
                className="btn btn-primary"
                disabled={!allowEdit || busy || !diagramPrompt.trim()}
                onClick={() => safeRun(() => onRunAi('diagram', diagramPrompt))}
              >
                Generate Diagram
              </button>
            </div>

            <div className="panel-card">
              <strong style={{ fontSize: 13 }}>Synthesize &amp; Review</strong>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn" style={{ flex: 1 }} disabled={!allowEdit || busy} onClick={() => safeRun(() => onRunAi('summary'))}>
                  Summarize
                </button>
                <button className="btn" style={{ flex: 1 }} disabled={!allowEdit || busy} onClick={() => safeRun(() => onRunAi('critique'))}>
                  Critique Design
                </button>
              </div>
              <span className="muted" style={{ fontSize: 11 }}>
                Critique posts anchored SRE review comments on diagram nodes.
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <strong style={{ fontSize: 12 }} className="muted">
                AI ACTIVITY ({aiJobs.length})
              </strong>
              {aiJobs.length === 0 ? (
                <div className="muted" style={{ fontSize: 12 }}>
                  No AI runs yet. Results sync live via CRDT and are 1-click undoable.
                </div>
              ) : (
                aiJobs.map((job) => (
                  <div key={job.id} className="panel-card" style={{ padding: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong style={{ fontSize: 12, textTransform: 'capitalize' }}>{job.type}</strong>
                      <span
                        className={`badge ${
                          job.status === 'completed'
                            ? 'badge-success'
                            : job.status === 'failed'
                              ? 'badge-danger'
                              : job.status === 'undone'
                                ? 'badge-muted'
                                : 'badge-primary'
                        }`}
                      >
                        {job.status}
                      </span>
                    </div>
                    <span className="muted" style={{ fontSize: 11.5 }}>
                      {job.error || job.stage}
                    </span>
                    {(job.status === 'queued' || job.status === 'running') && (
                      <div className="progress-track">
                        <div className="progress-fill" style={{ width: `${job.progress}%` }} />
                      </div>
                    )}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span className="muted mono" style={{ fontSize: 10 }}>
                        {job.engine ?? 'pending'}
                      </span>
                      {job.status === 'completed' && job.diff && allowEdit && (
                        <button
                          className="btn"
                          style={{ padding: '3px 8px', fontSize: 11 }}
                          disabled={busy}
                          onClick={() => safeRun(() => onUndoAi(job.id))}
                        >
                          <Undo2 size={12} /> Undo AI Edit
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {/* ─── COMMENTS & MENTIONS ─── */}
        {tab === 'comments' && (
          <>
            {allowComment ? (
              <div className="panel-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 12 }}>
                    {replyTo
                      ? 'Replying to thread'
                      : firstSelectedId
                        ? `Commenting on ${firstSelectedId.slice(0, 10)}`
                        : 'New board comment'}
                  </strong>
                  {replyTo && (
                    <button className="btn btn-ghost" style={{ fontSize: 11, padding: '2px 6px' }} onClick={() => setReplyTo(null)}>
                      Cancel
                    </button>
                  )}
                </div>
                <textarea
                  className="textarea"
                  rows={2}
                  placeholder="Write a note... use @name to mention teammates"
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                />
                {members.length > 0 && (
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {members.slice(0, 4).map((m) => (
                      <button
                        key={m.userId}
                        type="button"
                        className="btn"
                        style={{ padding: '2px 6px', fontSize: 10.5 }}
                        onClick={() => setCommentBody((v) => `${v}${v ? ' ' : ''}@${m.name.split(' ')[0]} `)}
                      >
                        @{m.name.split(' ')[0]}
                      </button>
                    ))}
                  </div>
                )}
                <button
                  className="btn btn-primary"
                  disabled={busy || !commentBody.trim()}
                  onClick={() =>
                    safeRun(async () => {
                      await onAddComment(commentBody.trim(), replyTo ? null : firstSelectedId, replyTo);
                      setCommentBody('');
                      setReplyTo(null);
                    })
                  }
                >
                  <Send size={13} /> Post Comment
                </button>
              </div>
            ) : (
              <div className="badge badge-warning">View-only role: comments disabled</div>
            )}

            {rootComments.length === 0 ? (
              <div className="muted" style={{ fontSize: 12 }}>
                No comments yet. Select any object to anchor a thread or run AI Critique.
              </div>
            ) : (
              rootComments.map((c) => {
                const replies = repliesByParent.get(c.id) ?? [];
                return (
                  <div key={c.id} className="panel-card" style={{ opacity: c.resolved ? 0.65 : 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <div className="avatar" style={{ width: 22, height: 22, fontSize: 10, background: c.authorColor }}>
                          {c.authorName.slice(0, 1).toUpperCase()}
                        </div>
                        <strong style={{ fontSize: 12 }}>{c.authorName}</strong>
                      </div>
                      {allowComment && (
                        <button
                          className="btn btn-ghost"
                          style={{ padding: '2px 6px', fontSize: 10.5 }}
                          onClick={() => safeRun(() => onResolveComment(c.id, !c.resolved))}
                        >
                          <Check size={12} /> {c.resolved ? 'Reopen' : 'Resolve'}
                        </button>
                      )}
                    </div>
                    <p style={{ margin: 0, fontSize: 12.5, whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
                      {c.body}
                    </p>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span className="muted" style={{ fontSize: 10.5 }}>
                        {new Date(c.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {c.objectId && (
                          <button
                            className="btn btn-ghost"
                            style={{ padding: '2px 6px', fontSize: 10.5 }}
                            onClick={() => onJumpToObject(c.objectId!)}
                          >
                            Focus node
                          </button>
                        )}
                        {allowComment && (
                          <button
                            className="btn btn-ghost"
                            style={{ padding: '2px 6px', fontSize: 10.5 }}
                            onClick={() => setReplyTo(c.id)}
                          >
                            Reply
                          </button>
                        )}
                      </div>
                    </div>
                    {replies.length > 0 && (
                      <div style={{ borderLeft: '2px solid var(--border)', paddingLeft: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {replies.map((r) => (
                          <div key={r.id} style={{ fontSize: 12 }}>
                            <strong>{r.authorName}: </strong>
                            <span>{r.body}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </>
        )}

        {/* ─── VERSION HISTORY ─── */}
        {tab === 'history' && (
          <>
            {allowEdit && (
              <div className="panel-card">
                <strong style={{ fontSize: 13 }}>Save Snapshot Checkpoint</strong>
                <input
                  className="input"
                  placeholder="Optional label (e.g. Before clustering)"
                  value={snapLabel}
                  onChange={(e) => setSnapLabel(e.target.value)}
                />
                <button
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() =>
                    safeRun(async () => {
                      await onCreateSnapshot(snapLabel.trim() || undefined);
                      setSnapLabel('');
                    })
                  }
                >
                  Save Version &amp; Compact
                </button>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <strong style={{ fontSize: 12 }} className="muted">
                SNAPSHOTS ({snapshots.length})
              </strong>
              {snapshots.map((s) => (
                <div key={s.id} className="panel-card" style={{ padding: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 12.5 }}>{s.label || `Version ${s.seq}`}</strong>
                    <span className={`badge ${s.isManual ? 'badge-primary' : 'badge-muted'}`}>
                      {s.isManual ? 'Manual' : 'Auto'}
                    </span>
                  </div>
                  <span className="muted" style={{ fontSize: 11 }}>
                    Seq #{s.seq} · {s.objectCount} objects · {new Date(s.createdAt).toLocaleString()}
                  </span>
                  {allowEdit && (
                    <button
                      className="btn"
                      style={{ alignSelf: 'flex-start', padding: '4px 9px', fontSize: 11.5 }}
                      disabled={busy}
                      onClick={() => safeRun(() => onRestoreSnapshot(s.id))}
                    >
                      <RotateCcw size={12} /> Restore
                    </button>
                  )}
                </div>
              ))}
            </div>
          </>
        )}

        {/* ─── SHARE & PERMISSIONS ─── */}
        {tab === 'share' && (
          <>
            <div className="panel-card">
              <strong style={{ fontSize: 13 }}>Public Share Link</strong>
              <p className="muted" style={{ margin: 0, fontSize: 11.5 }}>
                Your role on this board: <span className="badge badge-primary">{role}</span>
              </p>

              {allowManage ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 500 }}>
                      <input
                        type="checkbox"
                        checked={board.shareEnabled}
                        onChange={(e) => safeRun(() => onUpdateShare(e.target.checked, board.shareRole))}
                      />
                      Enable share link
                    </label>
                    <select
                      className="select"
                      style={{ width: 120 }}
                      value={board.shareRole}
                      onChange={(e) =>
                        safeRun(() =>
                          onUpdateShare(board.shareEnabled, e.target.value as Exclude<Role, 'owner'>)
                        )
                      }
                    >
                      <option value="viewer">Viewer</option>
                      <option value="commenter">Commenter</option>
                      <option value="editor">Editor</option>
                    </select>
                  </div>

                  {board.shareEnabled && shareUrl && (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input className="input mono" style={{ fontSize: 11 }} readOnly value={shareUrl} />
                      <button
                        className="btn"
                        onClick={() => {
                          navigator.clipboard.writeText(shareUrl).catch(() => {});
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1500);
                        }}
                      >
                        {copied ? <Check size={14} /> : <Copy size={14} />}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <span className="muted" style={{ fontSize: 12 }}>
                  Only the board owner can change sharing settings.
                </span>
              )}
            </div>

            {allowManage && (
              <div className="panel-card">
                <strong style={{ fontSize: 13 }}>Invite Member</strong>
                <input
                  className="input"
                  type="email"
                  placeholder="teammate@company.com"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6 }}>
                  <select
                    className="select"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as Exclude<Role, 'owner'>)}
                  >
                    <option value="editor">Editor</option>
                    <option value="commenter">Commenter</option>
                    <option value="viewer">Viewer</option>
                  </select>
                  <button
                    className="btn btn-primary"
                    disabled={busy || !inviteEmail.trim()}
                    onClick={() =>
                      safeRun(async () => {
                        await onInviteMember(inviteEmail.trim(), inviteRole);
                        setInviteEmail('');
                      })
                    }
                  >
                    <UserPlus size={14} /> Invite
                  </button>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <strong style={{ fontSize: 12 }} className="muted">
                MEMBERS ({members.length})
              </strong>
              {members.map((m) => (
                <div key={m.userId} className="panel-card" style={{ padding: 9, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <div className="avatar" style={{ background: m.color }}>
                      {m.name.slice(0, 1).toUpperCase()}
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {m.name}
                      </div>
                      <div className="muted" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {m.email}
                      </div>
                    </div>
                  </div>
                  <span className={`badge ${m.role === 'owner' ? 'badge-primary' : 'badge-muted'}`}>
                    {m.role}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
