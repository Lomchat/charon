'use client';
import PickerControl from './PickerControl';

import { useState } from 'react';
import Modal, { ModalError } from './Modal';
import { IconSearch } from './icons';

type Kind = 'uncommittedChanges' | 'baseBranch' | 'commit' | 'custom';

export default function ReviewModal({ provider, busy, error, onConfirm, onClose }: {
  /** Provider DISPLAY name, from `agentKindLabel` — never a hard-coded pair,
   *  or every new backend has to be added to a literal union that only ever
   *  feeds a sentence. */
  provider: string;
  busy: boolean;
  error: string | null;
  onConfirm: (target: Record<string, unknown>, delivery: 'inline' | 'detached') => void;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<Kind>('uncommittedChanges');
  const [value, setValue] = useState('');
  const [delivery, setDelivery] = useState<'inline' | 'detached'>('inline');
  const target = kind === 'baseBranch' ? { type: kind, branch: value.trim() }
    : kind === 'commit' ? { type: kind, sha: value.trim() }
      : kind === 'custom' ? { type: kind, instructions: value.trim() }
        : { type: kind };
  const needsValue = kind !== 'uncommittedChanges';
  return (
    <Modal title={`Start ${provider} review`} icon={<IconSearch />} locked={busy} onClose={onClose}
      foot={<>
        <button type="button" className="st-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="st-btn primary" onClick={() => onConfirm(target, delivery)} disabled={busy || (needsValue && !value.trim())}>
          {busy ? 'Starting…' : 'Start review'}
        </button>
      </>}>
      <label className="st-field"><span>Target</span>
        <PickerControl value={kind} onValueChange={(nextValue) => { setKind(nextValue as Kind); setValue(''); }}>
          <option value="uncommittedChanges">Uncommitted changes</option>
          <option value="baseBranch">Compare with base branch</option>
          <option value="commit">Specific commit</option>
          <option value="custom">Custom instructions</option>
        </PickerControl>
      </label>
      {needsValue && <label className="st-field"><span>{kind === 'baseBranch' ? 'Branch' : kind === 'commit' ? 'Commit SHA' : 'Instructions'}</span>
        {kind === 'custom'
          ? <textarea className="st-input" value={value} onChange={(e) => setValue(e.target.value)} rows={4} />
          : <input className="st-input st-mono" value={value} onChange={(e) => setValue(e.target.value)} />}
      </label>}
      <div className="st-picks" role="radiogroup" aria-label="Review destination">
        {([['inline', 'This session', 'In the current conversation'], ['detached', 'New session', `In a separate ${provider} session`]] as const).map(([id, name, hint]) => (
          <button key={id} type="button" role="radio" aria-checked={delivery === id}
            className={`st-pick${delivery === id ? ' on' : ''}`} onClick={() => setDelivery(id)}>
            <span className="st-radio" aria-hidden="true" />
            <span className="st-pick-tx"><b>{name}</b><small>{hint}</small></span>
          </button>
        ))}
      </div>
      {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}
