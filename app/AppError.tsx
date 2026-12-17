'use client';

import { useEffect } from 'react';
import { isChunkLoadError, reloadOnceForChunkError } from './chunkReload';
import { BrandLogo } from './icons';
import { ModalPage } from './Modal';

// What THE page error boundary shows (§14.57, web/mount.tsx): render errors in
// the app shell (HubPanel, Sidebar, TabBar, modals) that fall outside
// SessionErrorBoundary. On a stale-chunk error, reload onto the fresh build;
// otherwise offer reset.
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    if (isChunkLoadError(error)) reloadOnceForChunkError('app-error');
  }, [error]);

  const chunk = isChunkLoadError(error);
  return (
    <ModalPage title={chunk ? 'Updating…' : 'Something went wrong'} icon={<BrandLogo />}
      foot={(
        <button type="button" className="st-btn primary" onClick={() => (chunk ? window.location.reload() : reset())}>
          {chunk ? 'Reload' : 'Try again'}
        </button>
      )}>
      <p className="am-text">
        {chunk ? 'A new version is out. This page reloads by itself.' : 'This page hit an error.'}
      </p>
    </ModalPage>
  );
}
