import { useEffect, useState } from 'react';
import { Bell, LogOut, Plus, Trash2, Users, Sparkles } from 'lucide-react';
import type { Board, NotificationItem, TemplateId, UserSummary, Workspace } from '@mirro/shared';
import { api } from '../api';

interface Props {
  user: UserSummary;
  onOpenBoard: (boardId: string) => void;
  onLogout: () => void;
}

export function DashboardView({ user, onOpenBoard, onLogout }: Props) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [boards, setBoards] = useState<Board[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [showNotifs, setShowNotifs] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const unreadCount = notifications.filter((n) => !n.read).length;

  async function refresh() {
    setLoading(true);
    try {
      const [wsRes, bRes, nRes] = await Promise.all([
        api.listWorkspaces(),
        api.listBoards(),
        api.listNotifications(),
      ]);
      setWorkspaces(wsRes.workspaces);
      setBoards(bRes.boards);
      setNotifications(nRes.notifications);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed loading boards');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleCreate(templateId?: TemplateId) {
    try {
      const title =
        newTitle.trim() ||
        (templateId === 'retro'
          ? 'Sprint Retro'
          : templateId === 'user-journey'
            ? 'User Journey Map'
            : 'Untitled Board');
      const { board } = await api.createBoard({
        title,
        workspaceId: workspaces[0]?.id,
        templateId,
      });
      setNewTitle('');
      onOpenBoard(board.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed creating board');
    }
  }

  async function handleDelete(e: React.MouseEvent, boardId: string) {
    e.stopPropagation();
    if (!confirm('Delete this board permanently?')) return;
    await api.deleteBoard(boardId);
    setBoards((prev) => prev.filter((b) => b.id !== boardId));
  }

  async function handleReadAll() {
    await api.markAllNotificationsRead();
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
  }

  return (
    <div className="dashboard-page">
      <header className="dashboard-header">
        <div className="brand-mark">
          <div className="brand-icon">M</div>
          <span>Mirro</span>
          <span className="badge badge-primary" style={{ marginLeft: 4 }}>
            <Sparkles size={11} /> CRDT + AI
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div className="dropdown-wrap">
            <button
              className="btn btn-icon"
              aria-label="Notifications"
              onClick={() => setShowNotifs((v) => !v)}
            >
              <Bell size={16} />
              {unreadCount > 0 && (
                <span className="badge badge-danger" style={{ padding: '1px 5px', fontSize: 10 }}>
                  {unreadCount}
                </span>
              )}
            </button>
            {showNotifs && (
              <div className="dropdown-menu" style={{ width: 320, maxHeight: 380, overflowY: 'auto' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 8px 8px' }}>
                  <strong style={{ fontSize: 12 }}>Notifications</strong>
                  {unreadCount > 0 && (
                    <button className="btn btn-ghost" style={{ fontSize: 11, padding: '2px 6px' }} onClick={handleReadAll}>
                      Mark all read
                    </button>
                  )}
                </div>
                {notifications.length === 0 ? (
                  <div className="muted" style={{ padding: '12px 8px', fontSize: 12 }}>
                    No notifications yet.
                  </div>
                ) : (
                  notifications.map((n) => (
                    <button
                      key={n.id}
                      className="dropdown-item"
                      style={{
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: 2,
                        background: n.read ? 'transparent' : 'var(--primary-soft)',
                      }}
                      onClick={async () => {
                        await api.markNotificationRead(n.id);
                        setShowNotifs(false);
                        onOpenBoard(n.boardId);
                      }}
                    >
                      <span style={{ fontSize: 12, fontWeight: n.read ? 400 : 600 }}>{n.message}</span>
                      <span className="muted" style={{ fontSize: 10 }}>
                        {new Date(n.createdAt).toLocaleString()}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="avatar" style={{ background: user.color }}>
              {user.name.slice(0, 1).toUpperCase()}
            </div>
            <span style={{ fontSize: 13, fontWeight: 500 }}>{user.name}</span>
          </div>
          <button className="btn btn-ghost" onClick={onLogout} title="Sign out">
            <LogOut size={15} />
          </button>
        </div>
      </header>

      <main className="dashboard-content">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 22 }}>Your Boards</h1>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              {workspaces[0]?.name ?? 'Personal Workspace'} · Real-time CRDT canvases with version history
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              className="input"
              style={{ width: 210 }}
              placeholder="Board title..."
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
            />
            <button className="btn btn-primary" onClick={() => handleCreate()}>
              <Plus size={15} /> Blank Board
            </button>
            <button className="btn" onClick={() => handleCreate('retro')}>
              Retro Template
            </button>
            <button className="btn" onClick={() => handleCreate('user-journey')}>
              User Journey
            </button>
          </div>
        </div>

        {error && (
          <div style={{ marginTop: 14, padding: 10, borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 13 }}>
            {error}
          </div>
        )}

        {loading ? (
          <div className="muted" style={{ marginTop: 40, textAlign: 'center' }}>
            Loading boards...
          </div>
        ) : boards.length === 0 ? (
          <div className="panel-card" style={{ marginTop: 28, alignItems: 'center', padding: 40, textAlign: 'center' }}>
            <Users size={28} color="#6366f1" />
            <h3 style={{ margin: '4px 0 0' }}>Start your first collaborative session</h3>
            <p className="muted" style={{ margin: 0, maxWidth: 420 }}>
              Create a blank infinite canvas, or launch straight into a Sprint Retro or User Journey template.
            </p>
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button className="btn btn-primary" onClick={() => handleCreate('retro')}>
                Start Sprint Retro
              </button>
              <button className="btn" onClick={() => handleCreate()}>
                Create Blank Board
              </button>
            </div>
          </div>
        ) : (
          <div className="board-grid">
            {boards.map((board) => (
              <div
                key={board.id}
                className="board-card"
                role="button"
                tabIndex={0}
                onClick={() => onOpenBoard(board.id)}
                onKeyDown={(e) => e.key === 'Enter' && onOpenBoard(board.id)}
              >
                <div className="board-preview">
                  <div className="mini-sticky" style={{ background: '#fef08a', transform: 'rotate(-4deg)' }} />
                  <div className="mini-sticky" style={{ background: '#bbf7d0', transform: 'rotate(2deg)' }} />
                  <div className="mini-sticky" style={{ background: '#bfdbfe', transform: 'rotate(-2deg)' }} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {board.title}
                  </strong>
                  <span className={`badge ${board.role === 'owner' ? 'badge-primary' : 'badge-muted'}`}>
                    {board.role ?? 'viewer'}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span className="muted" style={{ fontSize: 11 }}>
                    Updated {new Date(board.updatedAt).toLocaleDateString()}
                  </span>
                  {board.role === 'owner' && (
                    <button
                      className="btn btn-ghost btn-icon"
                      style={{ minWidth: 26, minHeight: 26, padding: 4 }}
                      title="Delete board"
                      onClick={(e) => handleDelete(e, board.id)}
                    >
                      <Trash2 size={13} color="#dc2626" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
