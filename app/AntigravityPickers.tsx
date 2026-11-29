'use client';
// Antigravity's model + thinking-level pickers. The catalog is the Google
// account's (hub-wide, `/api/antigravity/models`), fetched once per tab.
import PickerControl, { PickerOption } from './PickerControl';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { CodexModelPick, CodexModelsResponse } from '@/lib/types/api';
import { ANTIGRAVITY_EFFORTS } from '@/lib/sessionCapabilities';
import type { ProviderEffortPickerProps, ProviderModelPickerProps } from './modelPickers';

let cached: CodexModelsResponse | null = null;
let inflight: Promise<CodexModelsResponse> | null = null;

function getCatalog(vpsId: string): Promise<CodexModelsResponse> {
  if (cached?.ok) return Promise.resolve(cached);
  inflight ??= api.getAntigravityModels(vpsId)
    .then((r) => { cached = r; return r; })
    .finally(() => { inflight = null; });
  return inflight;
}

export function invalidateAntigravityModels(): void {
  cached = null;
}

function useCatalog(vpsId: string, catalogVersion?: string): { models: CodexModelPick[]; loaded: boolean; error: string | null } {
  const [state, setState] = useState(() => ({
    models: cached?.models ?? [], loaded: cached != null, error: null as string | null,
  }));
  useEffect(() => {
    let live = true;
    getCatalog(vpsId).then((r) => {
      if (live) setState({ models: r.models ?? [], loaded: true, error: r.ok ? null : (r.error ?? 'catalog unavailable') });
    }).catch((e) => { if (live) setState((s) => ({ ...s, loaded: true, error: String(e?.message ?? e) })); });
    return () => { live = false; };
  }, [vpsId, catalogVersion]);
  return state;
}

export function AntigravityModelPicker({
  vpsId, value, onChange, inheritPlaceholder, noInherit, className, id, catalogVersion, presentation, disabled,
}: ProviderModelPickerProps) {
  const { models, loaded, error } = useCatalog(vpsId, catalogVersion);
  const all = value && !models.some((m) => m.id === value)
    ? [...models, { id: value, label: `${value} (custom)` } as CodexModelPick]
    : models;
  return (
    <PickerControl presentation={presentation} disabled={disabled} id={id} className={className}
      value={value} onValueChange={onChange}>
      {!noInherit && (
        <option value="" data-inherit>
          {inheritPlaceholder ? `inherit (${inheritPlaceholder})` : 'inherit (account default)'}
        </option>
      )}
      {!loaded && all.length === 0 && <option value="" disabled>loading catalog…</option>}
      {loaded && error && all.length === 0 && (
        <option value="" disabled>— catalog unavailable ({error.slice(0, 40)}) —</option>
      )}
      {all.map((m) => (
        <option key={m.id} value={m.id}>
          <PickerOption title={`${m.label}${m.isDefault ? ' (default)' : ''}`} />
        </option>
      ))}
    </PickerControl>
  );
}

export function AntigravityEffortPicker({
  vpsId, value, onChange, modelId, inheritPlaceholder, noInherit, className, id, presentation, disabled,
}: ProviderEffortPickerProps) {
  const { models } = useCatalog(vpsId);
  const model = modelId ? models.find((m) => m.id === modelId) : models.find((m) => m.isDefault);
  const base: string[] = model?.efforts?.length ? model.efforts : [...ANTIGRAVITY_EFFORTS];
  const options = value && !base.includes(value) ? [...base, value] : base;
  return (
    <PickerControl presentation={presentation} disabled={disabled} id={id} className={className}
      value={value} onValueChange={onChange}>
      {!noInherit && (
        <option value="" data-inherit>
          {inheritPlaceholder ? `inherit (${inheritPlaceholder})` : 'inherit (model default)'}
        </option>
      )}
      {options.map((lvl) => <option key={lvl} value={lvl}>{lvl}</option>)}
    </PickerControl>
  );
}
