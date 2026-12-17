'use client';
import { useState, type FormEvent } from 'react';
import { BrandLogo } from '../icons';
import { ModalError, ModalPage } from '../Modal';

// The login form (web/login.tsx). `next` is the sanitized post-login target
// (server/http/pages.ts § loginPage), sent back as a hidden field; POST /login
// (server/http/login.ts) answers `{ ok, next }` with the session cookie, or
// `{ error }`.
export default function LoginForm({ next }: { next: string }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const res = await fetch('/login', {
        method: 'POST',
        body: new FormData(e.currentTarget),
        headers: { accept: 'application/json' },
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; next?: string; error?: string } | null;
      if (body?.ok) {
        window.location.assign(body.next || '/');
        return;
      }
      setError(body?.error || `Sign-in failed (${res.status})`);
    } catch {
      setError('Network error');
    }
    setPending(false);
  }

  return (
    <ModalPage title="Charon" sub={window.location.host} icon={<BrandLogo />} onSubmit={onSubmit}
      foot={<button type="submit" className="st-btn primary" disabled={pending}>{pending ? 'Signing in…' : 'Sign in'}</button>}>
      <input type="hidden" name="next" value={next} />
      <label className="st-field">
        <span>Password</span>
        <input className="st-input" type="password" name="password" autoComplete="current-password" required autoFocus />
      </label>
      {error && <ModalError>{error}</ModalError>}
    </ModalPage>
  );
}
