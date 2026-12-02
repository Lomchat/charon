'use client';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { FsEntry, FsUsageNode } from '@/lib/types/api';
import { FileIcon, IconCopy, fileKind } from './fileIcons';
import { IconClipboard } from './icons';
import { fmtBytes, fmtCount, loadUsage, useDiskUsage } from './diskUsageStore';
import { squarify, type TmRect } from './treemap';
import { tipAttrs } from './tooltipText';
import { absUnderRoot } from './fileViews';
import { positionContextMenu } from './contextMenuPosition';
import PromptModal from './PromptModal';

type Props = {
  vpsId: string;
  /** The tree's root (absolute): what every path here is relative to. */
  root: string;
  /** The folder measured first ('' = the root). */
  path: string;
  onClose: () => void;
  /** Open a file of the tree (path relative to `root`). */
  onOpenFile?: (rel: string) => void;
};

type Tab = 'map' | 'files' | 'types';

/** Colour family of a file on the map: the explorer's kinds, with the
 *  catch-all split where the bytes usually are (data, binaries). */
export type DuKind = 'code' | 'text' | 'pdf' | 'image' | 'audio' | 'video' | 'archive' | 'data' | 'bin' | 'file';
const CODE_MORE = new Set(['mts', 'cts', 'pyi', 'proto', 'graphql', 'gql']);
const DATA = new Set([
  'db', 'sqlite', 'sqlite3', 'wal', 'shm', 'db-wal', 'db-shm', 'sqlite-wal', 'sqlite-shm', 'db-journal', 'parquet', 'arrow', 'feather', 'h5', 'hdf5', 'npy', 'npz',
  'pt', 'pth', 'ckpt', 'safetensors', 'onnx', 'gguf', 'pkl', 'pickle', 'bin', 'dat', 'log', 'jsonl',
  'ndjson', 'csv', 'tsv', 'idx', 'pack', 'rdb', 'aof', 'mdb', 'ldb', 'sst', 'jfr', 'hprof', 'dump',
]);
const BIN = new Set([
  'so', 'dll', 'dylib', 'a', 'o', 'node', 'exe', 'wasm', 'pyc', 'class', 'jar', 'lib', 'ko', 'deb',
  'rpm', 'apk', 'appimage', 'iso', 'img', 'qcow2', 'vmdk', 'vdi',
]);
export function duKind(name: string): DuKind {
  const k = fileKind(name, false);
  if (k !== 'file' && k !== 'dir' && !(k === 'archive' && /\.(jar|deb|rpm|apk|iso|img)$/i.test(name))) return k;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (CODE_MORE.has(ext)) return 'code';
  if (DATA.has(ext)) return 'data';
  if (BIN.has(ext)) return 'bin';
  return 'file';
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/** One rectangle of the map, flattened (parents before their children). */
type Cell = {
  key: string;
  /** Relative to the root; a remainder takes its folder's. */
  path: string;
  /** The child of the folder shown that holds it. */
  top: string;
  node: FsUsageNode;
  depth: number;
  kind: DuKind | 'dir' | 'rest';
  head: boolean;
} & TmRect;

const HEAD = 15;
const PAD = 2;
const MAX_DEPTH = 5;
const MAX_CELLS = 3000;

function buildCells(node: FsUsageNode, at: string, w: number, h: number): Cell[] {
  const out: Cell[] = [];
  const walk = (parent: FsUsageNode, parentPath: string, rect: TmRect, depth: number, top: string | null) => {
    for (const { item, rect: r } of squarify(parent.c ?? [], (c) => c.s, rect)) {
      if (out.length >= MAX_CELLS) return;
      if (r.w < 1 || r.h < 1) continue;
      const rest = item.n === undefined;
      const path = rest ? parentPath : join(parentPath, item.n!);
      const head = !!item.d && r.w > 44 && r.h > 32;
      out.push({
        key: rest ? `${parentPath}\u0000…` : path, path, top: top ?? path, node: item, depth,
        kind: rest ? 'rest' : item.d ? 'dir' : duKind(item.n!), head, ...r,
      });
      if (item.d && item.c && depth < MAX_DEPTH) {
        const inner = { x: r.x + PAD, y: r.y + (head ? HEAD : PAD), w: r.w - 2 * PAD, h: r.h - (head ? HEAD : PAD) - PAD };
        if (inner.w > 6 && inner.h > 6) walk(item, path, inner, depth + 1, top ?? path);
      }
    }
  };
  walk(node, at, { x: 0, y: 0, w, h }, 1, null);
  return out;
}

function nodeFacts(n: FsUsageNode, of: number): string[] {
  const pct = of > 0 ? `${((n.s / of) * 100).toFixed(1)} %` : null;
  return [
    `${fmtBytes(n.s)}${pct ? ` · ${pct}` : ''}`,
    n.a !== n.s ? `on disk ${fmtBytes(n.a)}` : null,
    n.d || n.r ? `${fmtCount(n.f ?? 0)} files` : null,
    n.x ? 'another filesystem' : null,
    n.l ? 'symlink (not followed)' : null,
  ].filter((x): x is string => !!x);
}

/**
 * Where the bytes of a folder go (§14.136): a squarified map of its subtree,
 * its children largest first, its largest files, its extensions.
 *
 * Navigation stays inside the tree's root: a folder the answer kept is drawn
 * at once from it while its own walk runs (diskUsageStore § derivedUsage).
 * Portaled to <body> (§14.80).
 */
export default function DiskUsageModal({ vpsId, root, path, onClose, onOpenFile }: Props) {
  const [cur, setCur] = useState(path);
  const [tab, setTab] = useState<Tab>('map');
  const [hoverCell, setHoverCell] = useState<number | null>(null);
  const [hoverRow, setHoverRow] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [mapEl, setMapEl] = useState<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  // Right-click on a block of the map or a row of the list.
  const [ctx, setCtx] = useState<UsageCtx | null>(null);
  // The clipboard refused: the path shown to copy by hand.
  const [copyText, setCopyText] = useState<string | null>(null);

  const view = useDiskUsage(vpsId, root, cur);
  const answer = view.answer?.ok ? view.answer : null;
  const node = answer?.tree ?? view.derived;
  const failure = view.answer && !view.answer.ok ? (view.answer.error ?? 'could not measure') : null;
  const total = node?.s ?? 0;

  const go = (next: string) => {
    setCur(next);
    setPicked(null);
    setHoverCell(null);
    setHoverRow(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (copyText !== null) return;  // its own dialog closes first
        e.preventDefault();
        e.stopPropagation();
        if (ctx) setCtx(null);
        else onClose();
      } else if (e.key === 'Backspace' && cur && !(e.target instanceof HTMLInputElement)) {
        e.preventDefault();
        go(parentOf(cur));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  useLayoutEffect(() => {
    if (!mapEl) return;
    const measure = () => {
      const r = mapEl.getBoundingClientRect();
      const w = Math.floor(r.width);
      const h = Math.floor(r.height);
      setBox((b) => (b.w === w && b.h === h ? b : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(mapEl);
    return () => ro.disconnect();
  }, [mapEl]);

  const cells = useMemo(
    () => (node && box.w > 0 && box.h > 0 ? buildCells(node, cur, box.w, box.h) : []),
    [node, cur, box.w, box.h],
  );
  // The map itself re-renders only with its layout; hover and pick are
  // overlays, so moving the pointer over thousands of cells stays cheap.
  const drawn = useMemo(() => cells.map((c, i) => (
    <div
      key={c.key}
      data-i={i}
      className={`du-cell du-k-${c.kind}${c.head ? ' head' : ''}`}
      style={{ left: c.x, top: c.y, width: c.w, height: c.h }}
      title={c.kind === 'rest' ? `${fmtCount(c.node.r ?? 0)} more` : c.path}
      {...tipAttrs({ detail: nodeFacts(c.node, total) })}
    >
      {(c.head || (c.kind !== 'dir' && c.w > 52 && c.h > 16)) && (
        <span className="du-cell-name">{c.kind === 'rest' ? `+${fmtCount(c.node.r ?? 0)}` : c.node.n}</span>
      )}
    </div>
  )), [cells, total]);

  const hotPath = hoverRow ?? (hoverCell != null ? cells[hoverCell]?.top ?? null : null);
  const hot = hotPath != null ? cells.find((c) => c.depth === 1 && c.path === hotPath) : undefined;
  const pickedCell = picked != null ? cells.find((c) => c.path === picked && c.kind !== 'rest') : undefined;
  const under = hoverCell != null ? cells[hoverCell] : undefined;

  const openCtx = (e: ReactMouseEvent, path: string, n: FsUsageNode) => {
    e.preventDefault();
    e.stopPropagation();
    setCtx({ x: e.clientX, y: e.clientY, path, node: n });
  };
  const copyPath = async (rel: string) => {
    const text = rel ? absUnderRoot(root, rel) : root;
    setCtx(null);
    try { await navigator.clipboard.writeText(text); } catch { setCopyText(text); }
  };

  const cellAt = (target: EventTarget | null): number | null => {
    const el = (target as HTMLElement | null)?.closest?.('[data-i]') as HTMLElement | null;
    return el ? Number(el.dataset.i) : null;
  };
  const onMapClick = (i: number | null) => {
    const c = i != null ? cells[i] : undefined;
    if (!c || c.kind === 'rest') return;
    if (c.kind === 'dir') go(c.path);
    else setPicked(c.path);
  };
  const onMapDouble = (i: number | null) => {
    const c = i != null ? cells[i] : undefined;
    if (!c || c.kind === 'rest' || c.kind === 'dir') return;
    onOpenFile?.(c.path);
  };

  const rootName = root.split('/').filter(Boolean).pop() ?? root;
  const crumbs = [{ label: rootName, path: '' }, ...cur.split('/').filter(Boolean).map((seg, i, all) => ({
    label: seg, path: all.slice(0, i + 1).join('/'),
  }))];
  const children = node?.c ?? [];

  return createPortal(
    <div className="app-modal-bg" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="app-modal disk-usage" role="dialog" aria-modal="true" aria-label="Disk usage">
        <button className="modal-close" onClick={onClose}>✕</button>
        <div className="du-head">
          <span className="du-title">Disk Usage</span>
          <nav className="du-crumbs">
            {crumbs.map((c, i) => (
              <span key={c.path || '/'}>
                {i > 0 && <span className="du-sep">/</span>}
                <button type="button" disabled={c.path === cur} onClick={() => go(c.path)}>{c.label}</button>
              </span>
            ))}
          </nav>
        </div>

        <div className="du-facts">
          {node ? <b className="du-total">{fmtBytes(node.s)}</b> : <b className="du-total muted">…</b>}
          {node && node.a !== node.s && <span title="Allocated">on disk {fmtBytes(node.a)}</span>}
          {node && <span>{fmtCount(node.f ?? 0)} files</span>}
          {answer && <span>{fmtCount(answer.dirs ?? 0)} folders</span>}
          {answer?.partial && (
            <span className="du-chip warn" title="Partial"
              {...tipAttrs({ detail: [
                answer.partialReason === 'time' ? 'walk stopped at its time limit'
                  : answer.partialReason === 'error' ? 'a worker failed' : 'walk stopped at its entry limit',
                'sizes are lower bounds',
              ] })}>
              partial
            </span>
          )}
          {answer?.capped && (
            <span className="du-chip" title="Listed" {...tipAttrs({ detail: ['every file and folder above this size'] })}>
              all &gt; {fmtBytes(answer.completeAbove ?? 0)}
            </span>
          )}
          {!!answer?.errors && <span className="du-chip" title="Unreadable">{fmtCount(answer.errors)} unreadable</span>}
          {!!answer?.skippedMounts && (
            <span className="du-chip" title="Mounts skipped" {...tipAttrs({ detail: ['pseudo, network or repeated'] })}>
              {answer.skippedMounts} mounts skipped
            </span>
          )}
          <span className="gt-spacer" />
          {view.loading && (
            <span className="du-spin">measuring…{view.since != null && <> <Elapsed since={view.since} /></>}</span>
          )}
          {answer && !view.loading && answer.elapsedMs != null && (
            <span className="du-time">{(answer.elapsedMs / 1000).toFixed(1)} s</span>
          )}
          <button type="button" className="gt-mini" disabled={view.loading}
            onClick={() => void loadUsage(vpsId, root, cur, true)} title="Measure again">↻</button>
        </div>

        <div className="du-tabs" role="tablist">
          {(['map', 'files', 'types'] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t}
              className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t === 'map' ? 'Map' : t === 'files' ? 'Largest Files' : 'Types'}
            </button>
          ))}
        </div>

        {failure && <div className="gt-warn err">{failure}</div>}
        {!node && !failure && <div className="du-empty">measuring…</div>}
        {node && tab === 'map' && (
          <div className="du-body">
            <div className="du-map-wrap">
              <div
                ref={setMapEl}
                className="du-map"
                onMouseMove={(e) => { const i = cellAt(e.target); setHoverCell((p) => (p === i ? p : i)); }}
                onMouseLeave={() => setHoverCell(null)}
                onClick={(e) => onMapClick(cellAt(e.target))}
                onDoubleClick={(e) => onMapDouble(cellAt(e.target))}
                onContextMenu={(e) => {
                  const i = cellAt(e.target);
                  const c = i != null ? cells[i] : undefined;
                  if (c && c.kind !== 'rest') openCtx(e, c.path, c.node);
                  else e.preventDefault();
                }}
              >
                {drawn}
                {hot && <div className="du-hot" style={{ left: hot.x, top: hot.y, width: hot.w, height: hot.h }} />}
                {pickedCell && (
                  <div className="du-picked" style={{ left: pickedCell.x, top: pickedCell.y, width: pickedCell.w, height: pickedCell.h }} />
                )}
                {!children.length && <div className="du-empty">{node.m ? 'measuring…' : 'empty'}</div>}
              </div>
              <div className="du-status">
                {under
                  ? <><span className="du-status-path">{under.kind === 'rest' ? `${under.path || rootName} · ${fmtCount(under.node.r ?? 0)} more` : under.path}</span><span>{fmtBytes(under.node.s)}</span></>
                  : <span className="du-status-path muted">{cur || rootName}</span>}
              </div>
            </div>
            <div className="du-list" onMouseLeave={() => setHoverRow(null)}>
              {children.map((c) => {
                const p = c.n === undefined ? null : join(cur, c.n);
                const pct = total > 0 ? (c.s / total) * 100 : 0;
                const dot = c.n === undefined ? 'rest' : c.d ? 'dir' : duKind(c.n);
                return (
                  <button
                    type="button"
                    key={p ?? '\u0000…'}
                    className={`du-row${p && (p === hotPath || p === picked) ? ' hot' : ''}${p ? '' : ' rest'}`}
                    disabled={!p}
                    onMouseEnter={() => setHoverRow(p)}
                    onContextMenu={(e) => { if (p) openCtx(e, p, c); else e.preventDefault(); }}
                    onClick={() => { if (!p) return; if (c.d) go(p); else setPicked(p); }}
                    onDoubleClick={() => { if (p && !c.d) onOpenFile?.(p); }}
                    title={p ?? `${fmtCount(c.r ?? 0)} more`}
                    {...tipAttrs({ detail: nodeFacts(c, total) })}
                  >
                    <span className={`du-dot du-k-${dot}`} />
                    {p ? <FileIcon name={c.n!} dir={!!c.d} /> : <span className="du-icon-gap" />}
                    <span className="du-name">
                      {p ? c.n : `${fmtCount(c.r ?? 0)} more`}
                      {c.x ? <span className="du-tag">mount</span> : null}
                      {c.l ? <span className="du-tag">link</span> : null}
                    </span>
                    <span className="du-bar"><i style={{ width: `${Math.max(pct, 0.5)}%` }} /></span>
                    <span className="du-size">{fmtBytes(c.s)}</span>
                    <span className="du-pct">{pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {node && tab === 'files' && (
          <div className="du-flat">
            {!answer ? <div className="du-empty">measuring…</div>
              : !(answer.topFiles?.length) ? <div className="du-empty">no files</div>
                : answer.topFiles.map((f) => {
                  const rel = join(cur, f.p);
                  const name = f.p.slice(f.p.lastIndexOf('/') + 1);
                  const dir = f.p.slice(0, Math.max(0, f.p.lastIndexOf('/')));
                  const top = answer.topFiles![0].s || 1;
                  return (
                    <button type="button" key={f.p} className="du-row f" title={rel}
                      {...tipAttrs({ detail: nodeFacts({ s: f.s, a: f.s }, total) })}
                      onClick={() => onOpenFile?.(rel)}>
                      <span className={`du-dot du-k-${duKind(name)}`} />
                      <FileIcon name={name} />
                      <span className="du-name">{dir && <span className="du-dir">{dir}/</span>}{name}</span>
                      <span className="du-bar"><i style={{ width: `${Math.max((f.s / top) * 100, 0.5)}%` }} /></span>
                      <span className="du-size">{fmtBytes(f.s)}</span>
                    </button>
                  );
                })}
          </div>
        )}
        {node && tab === 'types' && (
          <div className="du-flat">
            {!answer ? <div className="du-empty">measuring…</div>
              : (answer.exts ?? []).map((x) => {
                const pct = total > 0 ? (x.s / total) * 100 : 0;
                return (
                  <div key={x.e ?? '\u0000'} className="du-row t static" title={x.e === null ? 'Other extensions' : x.e ? `.${x.e}` : 'No extension'}
                    {...tipAttrs({ detail: [`${fmtCount(x.n)} files`, x.r ? `${x.r} extensions` : null] })}>
                    <span className={`du-dot du-k-${x.e ? duKind(`f.${x.e}`) : 'file'}`} />
                    <span className="du-name">
                      {x.e === null ? `${x.r ?? 0} more` : x.e ? `.${x.e}` : <span className="du-dir">no extension</span>}
                      <span className="du-count">{fmtCount(x.n)}</span>
                    </span>
                    <span className="du-bar"><i style={{ width: `${Math.max(pct, 0.5)}%` }} /></span>
                    <span className="du-size">{fmtBytes(x.s)}</span>
                    <span className="du-pct">{pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%</span>
                  </div>
                );
              })}
          </div>
        )}
      </div>
      {ctx && <UsageMenu ctx={ctx} root={root} onCopy={copyPath} onClose={() => setCtx(null)} />}
      {copyText !== null && (
        <PromptModal
          title="copy path"
          icon={<IconClipboard />}
          hint="the clipboard is not available here — copy it by hand"
          initial={copyText}
          readOnly
          confirmLabel="done"
          onSubmit={() => setCopyText(null)}
          onClose={() => setCopyText(null)}
        />
      )}
    </div>,
    document.body,
  );
}

type UsageCtx = { x: number; y: number; path: string; node: FsUsageNode };

/** The map's right-click menu: the explorer's own look (`.tt-menu`), its
 *  name and size on top. Portaled: the modal must not clip or offset it. */
function UsageMenu({ ctx, root, onCopy, onClose }: {
  ctx: UsageCtx;
  root: string;
  onCopy: (rel: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ ctx: UsageCtx; left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ ctx, ...positionContextMenu(ctx.x, ctx.y, r.width, r.height, window.innerWidth, window.innerHeight) });
  }, [ctx]);
  const placed = pos?.ctx === ctx ? pos : null;
  const name = ctx.node.n ?? (root.split('/').filter(Boolean).pop() ?? root);
  return createPortal(
    <>
      <div className="tt-menu-scrim" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div
        ref={ref}
        className="tt-menu"
        role="menu"
        style={{ left: placed?.left ?? ctx.x, top: placed?.top ?? ctx.y, visibility: placed ? 'visible' : 'hidden' }}
      >
        <div className="tt-menu-head" title={ctx.path ? absUnderRoot(root, ctx.path) : root}>
          <FileIcon name={name} dir={!!ctx.node.d} />
          <span>{name}</span>
        </div>
        <div className="tt-menu-size">
          <b>{fmtBytes(ctx.node.s)}</b>
          {ctx.node.d ? <span>{fmtCount(ctx.node.f ?? 0)} files</span> : null}
        </div>
        <button type="button" role="menuitem" onClick={() => onCopy(ctx.path)}>
          <IconCopy />Copy Path
        </button>
      </div>
    </>,
    document.body,
  );
}

/** Seconds since `since`, ticking on its own: the map around it never re-renders. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{Math.max(0, Math.floor((now - since) / 1000))} s</>;
}

/** A tiny treemap: the size line's "open the map" mark. */
function IconDiskMap() {
  return (
    <svg className="du-mark" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path fill="currentColor" d="M1 1h8v9H1zM10 1h5v5h-5zM10 7h5v8h-5zM1 11h8v4H1z" />
    </svg>
  );
}

/**
 * The explorer menu's size line, under the name: a file's size from its
 * listing, a folder's from a walk the right-click starts (or from an ancestor
 * already measured). A folder's line opens the map.
 */
export function DiskUsageLine({ vpsId, root, path, file, onOpen }: {
  vpsId: string;
  root: string;
  path: string;
  /** The listing entry of a FILE row; null for a folder or the root. */
  file: FsEntry | null;
  onOpen: () => void;
}) {
  const view = useDiskUsage(vpsId, file ? null : root, file ? null : path);
  if (file) return <div className="tt-menu-size"><b>{fmtBytes(file.size)}</b></div>;
  const answer = view.answer;
  const node = answer?.ok ? answer.tree : view.derived;
  return (
    <button type="button" className="tt-menu-size" onClick={onOpen} disabled={!!answer?.unsupported}
      title="Disk usage" {...tipAttrs({ detail: answer && !answer.ok ? [answer.error] : [] })}>
      {node ? (
        <>
          <b>{answer?.ok && answer.partial ? '≥ ' : ''}{fmtBytes(node.s)}</b>
          <span>{fmtCount(node.f ?? 0)} files</span>
        </>
      ) : answer && !answer.ok ? <span>{answer.unsupported ? 'agent too old' : 'size unavailable'}</span>
        : <span className="du-spin">measuring…{view.since != null && <> <Elapsed since={view.since} /></>}</span>}
      {view.loading && node && <span className="du-spin">…</span>}
      <span className="gt-spacer" />
      {!answer?.unsupported && <IconDiskMap />}
    </button>
  );
}
