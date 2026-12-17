'use client';
import { askText } from './dialogs';
import PickerControl, { PickerOption } from './PickerControl';
import { useEffect, useState } from 'react';
import type { CodexModelPick } from '@/lib/types/api';
import { getCodexModels, peekCodexModels } from './codexModelsCache';

type Props = {
  presentation?: 'select' | 'list';
  disabled?: boolean;
  /** VPS whose Codex account drives the catalog. */
  vpsId: string;
  accountProfile?: string;
  /** Currently selected id. Empty string = inherit the global default. */
  value: string;
  onChange: (id: string) => void;
  /** Displayed in the "(inherit …)" option. Falsy → "inherit (Codex default)". */
  inheritPlaceholder?: string;
  noInherit?: boolean;
  className?: string;
  id?: string;
  catalogVersion?: string;
};

/**
 * <CodexModelPicker> — drop-in <select> for OpenAI Codex model IDs. Mirror of
 * <ModelPicker> but sourced PER-VPS from the agent's list_codex_models RPC
 * (openai-codex .models()) instead of the hub-wide Claude catalog. Keeps the
 * "✎ enter a model id…" escape hatch so a model the catalog doesn't yet report
 * is still reachable. cf. CLAUDE.md §14.59 / §14.58.
 */
export default function CodexModelPicker({
  vpsId, accountProfile = "default", value, onChange, inheritPlaceholder, noInherit, className, id, catalogVersion,
  presentation, disabled,
}: Props) {
  const [models, setModels] = useState<CodexModelPick[]>(
    () => peekCodexModels(vpsId, accountProfile)?.models ?? [],
  );
  const [loaded, setLoaded] = useState(() => peekCodexModels(vpsId, accountProfile) != null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoaded(peekCodexModels(vpsId, accountProfile) != null);
    setModels(peekCodexModels(vpsId, accountProfile)?.models ?? []);
    getCodexModels(vpsId, accountProfile)
      .then((r) => {
        if (cancelled) return;
        setModels(r.models ?? []);
        setError(r.ok ? null : (r.error ?? 'catalog unavailable'));
        setLoaded(true);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(String(e?.message ?? e));
        setLoaded(true);
      });
    return () => { cancelled = true; };
  }, [vpsId, accountProfile, catalogVersion]);

  // Faithfully surface a current value the catalog doesn't (yet) list.
  const knownIds = new Set(models.map((m) => m.id));
  const customEntry = value && !knownIds.has(value)
    ? { id: value, label: `${value} (custom)`, hint: 'not in the catalog' } as CodexModelPick
    : null;
  const all = customEntry ? [...models, customEntry] : models;

  return (
    <PickerControl
      presentation={presentation}
      disabled={disabled}
      id={id}
      className={className}
      value={value}
      onValueChange={(nextValue) => {
        if (nextValue === '__custom__') {
          // A dismissed question leaves the current value untouched.
          void askText({ title: 'Model ID', initial: value, placeholder: 'gpt-5-codex', confirmLabel: 'Use' }).then((v) => { if (v) onChange(v); });
          return;
        }
        onChange(nextValue);
      }}
    >
      {!noInherit && (
        <option value="" data-inherit>
          {inheritPlaceholder ? `inherit (${inheritPlaceholder})` : 'inherit (Codex default)'}
        </option>
      )}
      {!loaded && all.length === 0 && <option value="" disabled>loading catalog…</option>}
      {loaded && error && all.length === 0 && (
        <option value="" disabled>— catalog unavailable ({error.slice(0, 40)}) —</option>
      )}
      {all.map((m) => (
        <option key={m.id} value={m.id} title={m.hint ?? ''}>
          <PickerOption title={`${m.label}${m.isDefault ? ' (default)' : ''}`} sub={m.hint} />
        </option>
      ))}
      <option value="__custom__">✎ enter a model id…</option>
    </PickerControl>
  );
}
