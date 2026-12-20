'use client';
import { askConfirm } from './dialogs';
import { useEffect, useRef, useState } from 'react';
import { reloadOnceForChunkError } from './chunkReload';
import { OSC52_GESTURE_WINDOW_MS, copyText, osc52Text } from './terminalClipboard';
import { useTheme } from './themeClient';

type Props = {
  shellId: string;
  vpsName: string;
  cwd: string | null;
  onKilled: () => void;
  // When false, this terminal is mounted but hidden (its slot has
  // display:none in HubPanel — see §14 gotcha 37). xterm gets 0
  // dimensions while hidden so the FitAddon can't measure; we skip
  // fitting and re-fit + focus on the rAF after `active` flips back
  // to true. Defaults to true (mobile + standalone callers).
  active?: boolean;
};

/**
 * Full-screen xterm.js terminal connected to a holder-hosted PTY over a
 * WebSocket (`/api/shells/[id]/ws`). The PTY itself lives in a detached
 * holder process on the VPS (cf. agent/charon_agent/holder.py, agent >=
 * 0.10.0 — it survives agent restarts); the server.js bridge subscribes to
 * the agent's durable shell event log and pipes bytes both ways.
 *
 * Wire protocol on the WS:
 *   Server → Browser:
 *     · binary frame  = raw shell output bytes (utf-8) → term.write
 *     · text frame    = JSON control: {type:'status'|'exit'|'gone'|'idle'
 *                       |'replay_begin'|'replay_end', ...}
 *   Browser → Server:
 *     · binary frame  = raw input bytes (keystrokes)
 *     · text frame    = JSON: {type:'resize', cols, rows}
 *
 * Reconnect: on close (non-1000), reconnect with exponential backoff. Every
 * (re)connect replays the durable-log TAIL (after_seq:0 + tail_bytes) and
 * the terminal resets on `replay_begin`, so the user sees the latest screen
 * with no duplication. 1000 = terminal (shell ended / 'gone') → no reconnect.
 */
const OPEN_URL_MAX = 4096;

/** `open;<url>` from OSC 7707 → a safe http(s) URL, else null. */
function parseBrowserOsc(data: string): string | null {
  if (!data.startsWith('open;')) return null;
  const raw = data.slice(5);
  if (!raw || raw.length > OPEN_URL_MAX || /[\x00-\x1f\x7f]/.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

function shortUrl(url: string): { host: string; rest: string } {
  const u = new URL(url);
  const rest = u.pathname + u.search;
  return { host: u.host, rest: rest.length > 48 ? `${rest.slice(0, 47)}…` : rest };
}

export default function ShellTerminal({ shellId, vpsName, cwd, onKilled, active = true }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<any>(null);
  const fitRef = useRef<any>(null);
  // xterm takes a colour OBJECT, not a class, so the theme cannot reach it
  // through CSS. Read through a ref: the setup effect is keyed on `shellId`
  // and must NOT re-run here — recreating the Terminal would throw away the
  // local scrollback, which is the only copy there is (§14.37).
  const theme = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const wsRef = useRef<WebSocket | null>(null);
  const [openUrl, setOpenUrl] = useState<string | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const closedByUserRef = useRef(false);
  // Mirror of the `active` prop readable from inside the (shellId-scoped)
  // effect closure, plus a ref to the effect's re-fit routine so the
  // separate `active` effect can trigger a fit+focus without re-running
  // the whole connect/setup effect.
  const activeRef = useRef(active);
  const refitRef = useRef<(() => void) | null>(null);
  // D1: while the agent is replaying the durable shell log on (re)connect we
  // show a "restoring…" overlay so the user doesn't watch the tail scroll up
  // from the top. Cleared on `replay_end` (or a safety watchdog if that
  // marker never arrives — e.g. an old agent or a mid-replay drop).
  const restoreWatchdogRef = useRef<number | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [exited, setExited] = useState(false);
  const [connection, setConnection] = useState<'connecting' | 'open' | 'closed'>('connecting');

  useEffect(() => {
    let cancelled = false;
    let term: any = null;
    let fit: any = null;
    const encoder = new TextEncoder();

    (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-web-links'),
      ]);
      // @ts-ignore - CSS import
      await import('@xterm/xterm/css/xterm.css');

      if (cancelled || !containerRef.current) return;

      term = new Terminal({
        fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
        fontSize: 13,
        lineHeight: 1.2,
        theme: themeRef.current.xterm,
        cursorBlink: true,
        scrollback: 10_000,  // generous local scrollback: with agent-hosted
        convertEol: false,   // PTYs we get the full raw stream → real history.
        // A program that owns the mouse (Claude Code, tmux) gets plain drags;
        // Shift+drag (Option+drag on a Mac) still selects in xterm itself.
        macOptionClickForcesSelection: true,
      });
      fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new WebLinksAddon());
      term.open(containerRef.current);
      // Only fit when visible: a hidden slot (display:none) reports 0×0,
      // and FitAddon would either throw or snap the PTY to a 1-col size.
      if (activeRef.current) { try { fit.fit(); } catch {} }
      termRef.current = term;
      fitRef.current = fit;
      if (activeRef.current) term.focus();

      let lastSize = '';
      const pushResize = () => {
        const cols = term.cols, rows = term.rows;
        const key = `${cols}x${rows}`;
        if (key === lastSize || !cols || !rows) return;
        lastSize = key;
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: 'resize', cols, rows })); } catch {}
        }
      };
      term.onResize(() => pushResize());

      // Re-fit + RE-ASSERT our window size to the agent (force-resend even
      // if our own grid didn't change). Stored in a ref so the `active`
      // effect can trigger it without re-running this whole setup effect.
      //
      // The force-resend (lastSize='') is the fix for the cross-device
      // shrink bug: there is ONE shared PTY per shell, and a SECOND client
      // (e.g. the same shell opened on a phone) resizes it to ITS own, often
      // much smaller, dimensions. Our xterm grid is unchanged, so
      // term.onResize never fires and the normal dedup in pushResize would
      // swallow a re-send — leaving this terminal rendering at the other
      // device's narrow width ("writings tiny on the left") until a full
      // reconnect. Clearing lastSize lets us reclaim the PTY size whenever we
      // regain focus/visibility (last-active-wins). The agent's resize() does
      // NOT emit a shell_status event, so this can never ping-pong with the
      // other client — each side only re-asserts on its OWN user-focus
      // transition. See §14 gotcha 37 (shared single-size PTY).
      const reassertSize = () => {
        try { fit.fit(); } catch {}
        lastSize = '';
        pushResize();
      };
      refitRef.current = () => {
        reassertSize();
        try { term.focus(); } catch {}
      };

      // Ctrl+V must paste: by default xterm maps it to a literal ^V (C0
      // SYN) sent to the PTY and preventDefaults the keydown, so the
      // browser's native paste never fires. Returning false makes xterm
      // ignore the combo entirely → the native `paste` event fires on
      // xterm's hidden textarea, which xterm handles (bracketed paste).
      // Trade-off: the shell never receives a raw ^V (vim visual-block
      // users: use Ctrl+Q). Cmd+V (mac) already worked natively.
      term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        if (ev.ctrlKey && !ev.altKey && !ev.metaKey && (ev.key === 'v' || ev.key === 'V')) return false;
        // Ctrl+C copies xterm's selection instead of sending ^C — but ONLY
        // when something is selected, otherwise it must stay the SIGINT
        // interrupt (else a running process can never be killed). Keydown
        // only, so keypress/keyup don't double-fire. Returning false leaves
        // the browser's native copy running too: xterm answers it from the
        // selection, so the selection is cleared only AFTER it.
        if (ev.ctrlKey && !ev.altKey && !ev.metaKey && (ev.key === 'c' || ev.key === 'C')
            && ev.type === 'keydown' && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void copyText(sel);
            setTimeout(() => { try { term.clearSelection(); } catch {} }, 0);
            return false;
          }
        }
        return true;
      });

      // A program that owns the mouse (Claude Code's copy-on-select and its
      // Ctrl+C, tmux, vim) copies with OSC 52: writes only, never from a
      // replayed log, and only right after the user's own key or click in
      // this visible terminal (app/terminalClipboard.ts).
      let gestureAt = 0;
      let pressing = false;
      // xterm parses writes asynchronously: the replay ends once everything
      // queued before `replay_end` is parsed (the write callback), not when
      // that frame arrives.
      let replaying = false;
      const endReplay = () => { try { term.write('', () => { replaying = false; }); } catch { replaying = false; } };
      const noteKey = () => { gestureAt = Date.now(); };
      const notePress = () => { gestureAt = Date.now(); pressing = true; };
      const noteRelease = () => { if (pressing) { pressing = false; gestureAt = Date.now(); } };
      const host = containerRef.current;
      host.addEventListener('keydown', noteKey, true);
      host.addEventListener('pointerdown', notePress, true);
      window.addEventListener('pointerup', noteRelease, true);
      term.parser.registerOscHandler(52, (data: string) => {
        const text = osc52Text(data);
        if (text != null && !replaying && activeRef.current
          && Date.now() - gestureAt <= OSC52_GESTURE_WINDOW_MS) void copyText(text);
        return true;
      });
      // OSC 7707 ; open ; <url> — the agent's $BROWSER shim. Offered, never
      // auto-opened (any `cat` can emit it); ignored during log replay.
      term.parser.registerOscHandler(7707, (data: string) => {
        if (replaying) return true;
        const url = parseBrowserOsc(data);
        if (url) setOpenUrl(url);
        return true;
      });

      // Keystrokes → binary frame (no JSON parse on the hot path).
      term.onData((data: string) => {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(encoder.encode(data)); } catch {}
        }
      });

      const writeMeta = (text: string) => {
        try { term.write(`\x1b[2m\x1b[33m${text}\x1b[0m`); } catch {}
      };

      const connect = () => {
        if (closedByUserRef.current) return;
        setConnection('connecting');
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const url = `${proto}//${window.location.host}/api/shells/${shellId}/ws`;
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        wsRef.current = ws;

        ws.onopen = () => {
          reconnectAttemptsRef.current = 0;
          setConnection('open');
          // Force a resize push on (re)open so the agent's window size
          // matches the current browser fit (cursor moves, agent state
          // are otherwise replayed by the durable log).
          lastSize = '';
          pushResize();
        };

        ws.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            // JSON control frame.
            let m: any;
            try { m = JSON.parse(ev.data); } catch { return; }
            if (m?.type === 'replay_begin') {
              // The server is about to replay the durable log (tail_bytes on
              // agent >= 0.9.0, else the full log). Wipe the xterm first so an
              // in-place reconnect rebuilds the scrollback from scratch
              // instead of doubling it. See CLAUDE.md §14 gotcha 37. Raise the
              // "restoring…" overlay so the user doesn't watch the tail paint.
              try { term.reset(); } catch {}
              replaying = true;
              setRestoring(true);
              if (restoreWatchdogRef.current) clearTimeout(restoreWatchdogRef.current);
              // Safety net: if `replay_end` never arrives (old agent, dropped
              // mid-replay), reveal anyway after 4s so the overlay can't stick.
              restoreWatchdogRef.current = window.setTimeout(() => {
                restoreWatchdogRef.current = null;
                endReplay();
                setRestoring(false);
                try { term.scrollToBottom(); } catch {}
              }, 4000) as unknown as number;
              return;
            }
            if (m?.type === 'replay_end') {
              // Replay done. Drop the overlay and jump straight to the bottom
              // (the live prompt) — the whole point of D1: a reopened shell
              // shows the bottom instantly instead of scrolling up from the
              // top of the replayed tail.
              if (restoreWatchdogRef.current) {
                clearTimeout(restoreWatchdogRef.current);
                restoreWatchdogRef.current = null;
              }
              endReplay();
              setRestoring(false);
              try { term.scrollToBottom(); } catch {}
              return;
            }
            if (m?.type === 'exit') {
              setExited(true);
              writeMeta(`\r\n[charon] shell exited (code=${m.code ?? '?'})\r\n`);
            } else if (m?.type === 'gone') {
              // The shell no longer exists anywhere (agent doesn't know it,
              // DB row pruned server-side). Terminal state — the server
              // closes with 1000 right after, so no reconnect loop.
              setExited(true);
              setRestoring(false);
              writeMeta(`\r\n[charon] this shell no longer exists (it ended while disconnected) — close the tab\r\n`);
            } else if (m?.type === 'status' && m.status === 'exited') {
              setExited(true);
            }
            // status (active) → silent, nothing to render
          } else {
            // Binary frame = raw shell output bytes.
            try {
              const u8 = new Uint8Array(ev.data as ArrayBuffer);
              term.write(u8);
            } catch {}
          }
        };

        ws.onerror = () => { /* close handler does the cleanup */ };

        ws.onclose = (ev) => {
          wsRef.current = null;
          if (closedByUserRef.current) return;
          if (ev.code === 1000) {
            // Clean close (shell exited). No reconnect — the shell is gone.
            setConnection('closed');
            setExited(true);
            return;
          }
          // Anything else: backoff + reconnect. The agent replays the
          // durable-log tail on the next subscribe (after_seq:0 + tail_bytes).
          setConnection('closed');
          reconnectAttemptsRef.current++;
          const delay = Math.min(500 * 2 ** (reconnectAttemptsRef.current - 1), 8000);
          writeMeta(`\r\n[charon] reconnecting in ${Math.round(delay / 1000) || 1}s…\r\n`);
          reconnectTimerRef.current = window.setTimeout(connect, delay) as unknown as number;
        };
      };

      connect();

      const onWinResize = () => { if (activeRef.current) { try { fit.fit(); } catch {} } };
      // Reclaim the shared PTY's size when this terminal regains focus or
      // visibility (the user came back to this device / window / tab after
      // another client shrank it). Gated on `active` so a hidden background
      // slot never fights for the PTY, and on the document being visible. No
      // term.focus() here on purpose: a bare visibility change must not steal
      // focus or pop the mobile soft keyboard — only an explicit session
      // switch (the `active` effect, via refitRef) refocuses.
      const onReclaim = () => {
        if (activeRef.current && document.visibilityState === 'visible') reassertSize();
      };
      window.addEventListener('resize', onWinResize);
      window.addEventListener('focus', onReclaim);
      document.addEventListener('visibilitychange', onReclaim);
      (term as any)._charonCleanup = () => {
        host.removeEventListener('keydown', noteKey, true);
        host.removeEventListener('pointerdown', notePress, true);
        window.removeEventListener('pointerup', noteRelease, true);
        window.removeEventListener('resize', onWinResize);
        window.removeEventListener('focus', onReclaim);
        document.removeEventListener('visibilitychange', onReclaim);
      };
    })().catch((err) => {
      // A stale-chunk failure loading xterm after a deploy (§14.57): reload onto
      // the fresh build instead of leaving a blank terminal / silent rejection.
      if (!cancelled) reloadOnceForChunkError('shell-terminal-import');
    });

    return () => {
      cancelled = true;
      closedByUserRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (restoreWatchdogRef.current) {
        clearTimeout(restoreWatchdogRef.current);
        restoreWatchdogRef.current = null;
      }
      const ws = wsRef.current;
      if (ws) {
        try { ws.close(1000, 'unmount'); } catch {}
      }
      wsRef.current = null;
      const t = termRef.current;
      if (t) {
        try { (t as any)._charonCleanup?.(); } catch {}
        try { t.dispose(); } catch {}
      }
      termRef.current = null;
      fitRef.current = null;
    };
  }, [shellId]);

  // React to visibility changes WITHOUT tearing down the WS/xterm. When the
  // slot becomes visible again (session switch back to this shell), the
  // container regains real dimensions only after the browser applies the
  // style change, so we re-fit on the next animation frame. The WebSocket
  // and xterm scrollback stayed alive the whole time — switching tabs never
  // disconnects the shell (see §14 gotcha 37).
  useEffect(() => {
    activeRef.current = active;
    if (!active) return;
    const id = requestAnimationFrame(() => { refitRef.current?.(); });
    return () => cancelAnimationFrame(id);
  }, [active]);

  // Repaint the live terminal on a theme change — xterm re-renders the whole
  // buffer from the new palette, so the scrollback follows the theme too.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = theme.xterm;
  }, [theme]);

  const killShell = async () => {
    closedByUserRef.current = true;
    if (wsRef.current) { try { wsRef.current.close(1000, 'user closed'); } catch {} }
    // Stop-vs-forget (P0.6): only treat the shell as gone once the server
    // confirmed the kill; on 502 offer to force-forget (VPS unreachable).
    try {
      const r = await fetch(`/api/shells/${shellId}`, { method: 'DELETE' });
      if (!r.ok && r.status !== 404) {
        if (await askConfirm({ title: 'Forget this shell?', body: 'It could not be closed (machine unreachable?). Its bash may keep running there.', confirmLabel: 'Forget' })) {
          await fetch(`/api/shells/${shellId}?force=1`, { method: 'DELETE' });
        } else {
          closedByUserRef.current = false;
          return; // keep the shell — user declined
        }
      }
    } catch {}
    onKilled();
  };

  return (
    <div className="shell-terminal-pane">
      <header className="shell-term-head">
        <span className="title">⌨ shell · {vpsName}</span>
        {cwd && <span className="cwd">{cwd}</span>}
        {connection === 'connecting' && !exited && <span className="exit-badge" style={{ background: '#7a6a3a', color: '#fff' }}>reconnecting…</span>}
        {exited && <span className="exit-badge">ended</span>}
        <button className="kill-btn" onClick={killShell} title="close the shell">
          {exited ? 'close' : 'kill'}
        </button>
      </header>
      <div className="shell-xterm-wrap">
        {openUrl && (() => {
          const { host, rest } = shortUrl(openUrl);
          return (
            <div className="shell-open-url" role="status">
              <span className="url" title={openUrl}><b>{host}</b>{rest !== '/' && rest}</span>
              <button type="button" className="st-btn primary"
                onClick={() => { window.open(openUrl, '_blank', 'noopener,noreferrer'); setOpenUrl(null); }}>Open</button>
              <button type="button" className="st-btn" aria-label="Dismiss" title="Dismiss"
                onClick={() => setOpenUrl(null)}>×</button>
            </div>
          );
        })()}
        <div ref={containerRef} className="shell-xterm" />
        {restoring && (
          <div className="shell-restoring" aria-hidden>
            <span className="spin" /> restoring…
          </div>
        )}
      </div>
    </div>
  );
}
