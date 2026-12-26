import { useEffect, useState } from 'react';
import { pickUserColor, randomId } from '@mirro/shared';
import type { UserSummary } from '@mirro/shared';
import { api, getStoredToken, setStoredToken } from './api';
import { AuthView } from './components/AuthView';
import { DashboardView } from './components/DashboardView';
import { BoardView } from './components/BoardView';

type RouteState =
  | { kind: 'dashboard' }
  | { kind: 'board'; boardId: string; token?: string | null }
  | { kind: 'share'; shareToken: string; boardId?: string };

function parseLocation(): RouteState {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const queryToken = params.get('token');

  const boardMatch = path.match(/^\/boards\/([^/]+)/);
  if (boardMatch) {
    return { kind: 'board', boardId: decodeURIComponent(boardMatch[1]), token: queryToken };
  }
  const shareMatch = path.match(/^\/share\/([^/]+)/);
  if (shareMatch) {
    return { kind: 'share', shareToken: decodeURIComponent(shareMatch[1]) };
  }
  return { kind: 'dashboard' };
}

export function App() {
  const [route, setRoute] = useState<RouteState>(parseLocation);
  const [user, setUser] = useState<UserSummary | null>(null);
  const [token, setToken] = useState<string | null>(() => {
    const r = parseLocation();
    return (r.kind === 'board' && r.token) || getStoredToken();
  });
  const [loading, setLoading] = useState(true);
  const [shareError, setShareError] = useState<string | null>(null);

  useEffect(() => {
    const onPop = () => setRoute(parseLocation());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (route.kind === 'share' && !route.boardId) {
          const info = await api.getShareInfo(route.shareToken);
          if (!cancelled) {
            setRoute({ kind: 'share', shareToken: route.shareToken, boardId: info.boardId });
          }
        }
        const activeToken = (route.kind === 'board' && route.token) || getStoredToken();
        if (activeToken) {
          const { user: u } = await api.me(activeToken);
          if (!cancelled) {
            setUser(u);
            setToken(activeToken);
          }
        } else if (route.kind === 'share') {
          const guestId = randomId('guest');
          if (!cancelled) {
            setUser({
              id: guestId,
              email: '',
              name: 'Guest Viewer',
              color: pickUserColor(guestId),
            });
          }
        }
      } catch (err) {
        if (route.kind === 'share') {
          setShareError(err instanceof Error ? err.message : 'Invalid share link');
        } else {
          setStoredToken(null);
          setToken(null);
          setUser(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [route.kind]);

  function navigate(path: string, next: RouteState) {
    window.history.pushState({}, '', path);
    setRoute(next);
  }

  if (loading) {
    return (
      <div className="auth-page">
        <div className="muted" style={{ fontSize: 14 }}>
          Loading Mirro...
        </div>
      </div>
    );
  }

  if (shareError) {
    return (
      <div className="auth-page">
        <div className="auth-card" style={{ textAlign: 'center' }}>
          <h2 style={{ marginTop: 0 }}>Share link unavailable</h2>
          <p className="muted">{shareError}</p>
          <button
            className="btn btn-primary"
            onClick={() => {
              setShareError(null);
              navigate('/', { kind: 'dashboard' });
            }}
          >
            Go home
          </button>
        </div>
      </div>
    );
  }

  if (route.kind === 'share' && route.boardId && user) {
    return (
      <BoardView
        boardId={route.boardId}
        user={user}
        token={token}
        shareToken={route.shareToken}
        onBack={() => navigate('/', { kind: 'dashboard' })}
      />
    );
  }

  if (!user) {
    return (
      <AuthView
        onAuthed={(u, t) => {
          setUser(u);
          setToken(t);
        }}
      />
    );
  }

  if (route.kind === 'board') {
    return (
      <BoardView
        boardId={route.boardId}
        user={user}
        token={route.token ?? token}
        onBack={() => navigate('/', { kind: 'dashboard' })}
      />
    );
  }

  return (
    <DashboardView
      user={user}
      onOpenBoard={(boardId) => navigate(`/boards/${boardId}`, { kind: 'board', boardId })}
      onLogout={() => {
        setStoredToken(null);
        setToken(null);
        setUser(null);
        navigate('/', { kind: 'dashboard' });
      }}
    />
  );
}
