'use client';
import { useMemo } from 'react';
import { FileIcon } from './fileIcons';
import Modal from './Modal';
import SplitDiffView from './SplitDiffView';
import { countChanges, rowsFromContents } from './diffRows';

type Props = {
  filePath: string;
  before: string | null;
  after: string | null;
  onClose: () => void;
};

/**
 * The session-edit reader: what an agent changed in one file, old | new.
 *
 * The rows and the renderer are shared with the git reader (`diffRows.ts` +
 * `SplitDiffView`, §14.86) — one split view, two sources.
 */
export default function SplitDiffModal({ filePath, before, after, onClose }: Props) {
  const rows = useMemo(() => rowsFromContents(before ?? '', after ?? ''), [before, after]);
  const stats = useMemo(() => countChanges(rows), [rows]);

  const name = filePath.slice(filePath.lastIndexOf('/') + 1);
  return (
    <Modal title={name} sub={<span className="st-mono">{filePath}</span>} icon={<FileIcon name={name} />} size="full" fill bare onClose={onClose}
      actions={<DiffStats added={stats.add} deleted={stats.del} />}>
      <div className="sdm-body">
        <SplitDiffView
          rows={rows}
          resetKey={filePath}
          leftLabel={`before${before == null ? ' (new file)' : ''}`}
          rightLabel={`after${after == null ? ' (deleted)' : ''}`}
        />
      </div>
    </Modal>
  );
}

/** +added −deleted, in the title bar of every diff reader. */
export function DiffStats({ added, deleted }: { added: number; deleted: number }) {
  return <span className="sdm-stats"><span className="add">+{added}</span><span className="del">−{deleted}</span></span>;
}
