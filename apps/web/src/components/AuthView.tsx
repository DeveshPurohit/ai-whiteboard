import { useState, type FormEvent } from 'react';
import type { UserSummary } from '@mirro/shared';
import { api, setStoredToken } from '../api';

interface Props {
  onAuthed: (user: UserSummary, token: string) => void;
}

export function AuthView({ onAuthed }: Props) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res =
        mode === 'login'
          ? await api.login(email, password)
          : await api.register(email, name, password);
      setStoredToken(res.token);
      onAuthed(res.user, res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="brand-mark" style={{ marginBottom: 8 }}>
          <div className="brand-icon">M</div>
          <span>Mirro</span>
        </div>
        <p className="muted" style={{ margin: '0 0 24px', fontSize: 14, lineHeight: 1.5 }}>
          Realtime collaborative whiteboard powered by CRDT sync, offline-first persistence, and an undoable AI facilitator.
        </p>

        <div style={{ display: 'flex', gap: 6, marginBottom: 18, background: '#f1f5f9', padding: 4, borderRadius: 8 }}>
          <button
            type="button"
            className={`btn btn-ghost`}
            style={{
              flex: 1,
              background: mode === 'login' ? '#fff' : 'transparent',
              boxShadow: mode === 'login' ? 'var(--shadow-sm)' : 'none',
            }}
            onClick={() => setMode('login')}
          >
            Sign in
          </button>
          <button
            type="button"
            className={`btn btn-ghost`}
            style={{
              flex: 1,
              background: mode === 'register' ? '#fff' : 'transparent',
              boxShadow: mode === 'register' ? 'var(--shadow-sm)' : 'none',
            }}
            onClick={() => setMode('register')}
          >
            Create account
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {mode === 'register' && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, fontWeight: 600 }}>
              Full name
              <input
                className="input"
                type="text"
                required
                placeholder="Alex Rivera"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, fontWeight: 600 }}>
            Email
            <input
              className="input"
              type="email"
              required
              placeholder="alex@team.dev"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, fontWeight: 600 }}>
            Password
            <input
              className="input"
              type="password"
              required
              minLength={6}
              placeholder="At least 6 characters"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>

          {error && (
            <div style={{ padding: '8px 10px', borderRadius: 6, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
              {error}
            </div>
          )}

          <button className="btn btn-primary" type="submit" disabled={busy} style={{ marginTop: 6, padding: '10px 14px' }}>
            {busy ? 'Please wait...' : mode === 'login' ? 'Sign in to Mirro' : 'Create workspace'}
          </button>
        </form>
      </div>
    </div>
  );
}
