'use client';

import { useEffect, useRef, useState } from 'react';
import Modal, { ModalError } from './Modal';
import { SetRow } from './SettingsKit';
import Switch from './Switch';
import { api } from '@/lib/api';
import { ENDPOINT_ENGINES, endpointModelCheck, endpointModels, normalizeEndpointUrl, type CustomEndpoint, type EndpointAuth, type EndpointEngine, type EndpointInput } from '@/lib/customEndpoints';
import { sameEndpointAddress } from '@/lib/opencodeModels';
import { providerName } from '@/lib/providerText';
import type { Vps } from '@/lib/types/api';
import type { EndpointProbeResponse } from '@/lib/types/api';
import PickerControl, { PickerOption } from './PickerControl';
import EndpointModelPicker, { EndpointModelCompatibility } from './EndpointModelPicker';
import AgentLogo from './AgentLogo';
import { IconPlug } from './icons';
import { endpointCatalog, NO_ENDPOINT_CATALOG } from '@/lib/endpointDiscovery';

export default function CustomEndpointModal({ sessionId, engine: initialEngine, vpsId: initialVpsId, vpsList = [], initial, editingId, focusTest, onClose, onApplied }: {
  sessionId?: string; engine: EndpointEngine; vpsId?: string; vpsList?: Vps[];
  initial?: CustomEndpoint | null; editingId?: string; focusTest?: boolean;
  onClose: () => void; onApplied: () => void;
}) {
  const [engine, setEngine] = useState(initialEngine);
  const [vpsId, setVpsId] = useState(initialVpsId || vpsList.find((v) => v.id === initial?.checks?.[initialEngine]?.vpsId)?.id || vpsList[0]?.id || '');
  const [saved, setSaved] = useState<CustomEndpoint[]>([]);
  const [savedId, setSavedId] = useState(editingId || '');
  const [useSessionCredential, setUseSessionCredential] = useState(!!sessionId && !!initial);
  const [name, setName] = useState(initial?.name || '');
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl || '');
  const [usageUrl, setUsageUrl] = useState(initial?.usageUrl || '');
  const [auth, setAuth] = useState<EndpointAuth>(initial?.auth || 'none');
  const [token, setToken] = useState('');
  const [hasToken, setHasToken] = useState(!!initial?.hasToken);
  const [model, setModel] = useState(initial?.model || '');
  const [models, setModels] = useState(initial?.models || []);
  const [modelInputMode, setModelInputMode] = useState<'list' | 'manual'>(initial?.models?.length ? 'list' : 'manual');
  const [saveForReuse, setSaveForReuse] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(!initial);
  const [authOpen, setAuthOpen] = useState(!initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<EndpointProbeResponse | null>(null);
  const testButton = useRef<HTMLButtonElement>(null);
  const source = savedId ? saved.find((e) => e.id === savedId) || (savedId === editingId ? initial : undefined)
    : useSessionCredential ? initial : undefined;
  let normalizedUrl = baseUrl.trim();
  try { normalizedUrl = normalizeEndpointUrl(baseUrl); } catch { /* The form still shows an incomplete URL. */ }
  const sameConnection = !!source && normalizedUrl === source.baseUrl && auth === source.auth
    && !token && (auth === 'none' || hasToken);
  const showSave = !!sessionId && (!sameConnection || name.trim() !== source?.name || usageUrl.trim() !== (source?.usageUrl || ''));
  const showAuth = authOpen || !source || (auth !== 'none' && !hasToken);
  const catalog = endpointCatalog(baseUrl);
  useEffect(() => {
    api.listCustomEndpoints().then((r) => setSaved(r.endpoints)).catch((e) => setError(e.message));
    if (focusTest) testButton.current?.focus();
  }, []);

  function changed() { setResult(null); setError(null); }
  function chooseSaved(id: string) {
    const endpoint = saved.find((v) => v.id === id);
    setSavedId(id); setUseSessionCredential(false); setToken(''); setHasToken(!!endpoint?.hasToken);
    setBaseUrl(endpoint?.baseUrl || ''); setAuth(endpoint?.auth || 'none'); setName(endpoint?.name || '');
    setUsageUrl(endpoint?.usageUrl || '');
    const choices = endpoint ? endpointModels(endpoint, engine, true) : [];
    setModel(choices.find((m) => m.id === endpoint?.model)?.id || choices[0]?.id || endpoint?.model || '');
    setModelInputMode(choices.length ? 'list' : 'manual');
    setDetailsOpen(!endpoint); setAuthOpen(!endpoint); setSaveForReuse(false);
    setModels(endpoint?.models || []); changed();
  }
  function changeUrl(value: string) {
    let matchesSource = false; let keepsToken = false;
    try {
      const url = normalizeEndpointUrl(value);
      matchesSource = url === source?.baseUrl && auth === source.auth;
      keepsToken = !!source && sameEndpointAddress(url, source.baseUrl) && auth === source.auth;
    } catch { /* Typing. */ }
    setBaseUrl(value); setHasToken(keepsToken && !!source?.hasToken); setToken('');
    setModels(matchesSource ? source?.models || [] : []);
    setModelInputMode(matchesSource && source?.models?.length ? 'list' : 'manual'); changed();
  }
  function payload(): EndpointInput {
    return { name, baseUrl, usageUrl, auth, model, ...(savedId ? { savedId } : {}),
      useSessionCredential, ...(token || !hasToken ? { token } : {}) };
  }
  async function probe(action: 'models' | 'test') {
    setBusy(action); setError(null); setResult(null);
    try {
      const r = await api.probeCustomEndpoint({ endpoint: payload(), engine, vpsId, sessionId, action });
      setModels((previous) => {
        const catalog = r.models?.length ? r.models : previous;
        const merged = catalog.map((m) => ({ ...m, checks: { ...m.checks, ...previous.find((old) => old.id === m.id)?.checks } }));
        const check = r.check;
        if (check) {
          let tested = merged.find((m) => m.id === check.model);
          if (!tested) { tested = { id: check.model, checks: {} }; merged.push(tested); }
          tested.checks[check.engine] = check;
        }
        return merged;
      });
      if (action === 'models' && r.models?.length) setModelInputMode('list');
      setResult(r);
      if (!model && r.models?.length) setModel(r.models[0].id);
    } catch (e) { setError(e instanceof Error ? e.message : 'Connection test failed.'); }
    finally { setBusy(null); }
  }
  async function apply() {
    setBusy('save'); setError(null);
    try {
      if (sessionId) await api.setSessionEndpoint(sessionId, { endpoint: payload(), saveForReuse: showSave && saveForReuse });
      else await api.saveCustomEndpoint({ endpoint: payload(), id: editingId, vpsId });
      onApplied(); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save endpoint.'); }
    finally { setBusy(null); }
  }
  const valid = !!baseUrl.trim() && !!model.trim() && (auth === 'none' || !!token || hasToken);
  const previewEndpoint: CustomEndpoint = { name, baseUrl, auth, model, models, checks: sameConnection ? source?.checks : undefined };
  const savedCheck = endpointModelCheck(previewEndpoint, engine, model);
  const check = result?.check || (!error && savedCheck?.vpsId === vpsId ? savedCheck : undefined);
  const parameters = models.find((m) => m.id === model)?.parameters?.[engine];
  const parameterInfo = check?.ok && parameters
    ? parameters.length ? parameters.map((p) => p.label).join(' · ') : 'No adjustable parameters'
    : check?.ok && check.effortLevels?.length ? check.effortLevels.join(' · ') : 'Model default · support unknown';
  const modelChoices = endpointModels(previewEndpoint, engine, true);
  const showModelList = modelInputMode === 'list' && modelChoices.length > 0;
  const title = sessionId ? 'Custom endpoint' : editingId ? 'Edit endpoint' : 'New endpoint';
  const testState = busy === 'test' ? 'Testing…' : check?.ok ? 'API verified' : check ? 'Test failed' : 'Not tested';
  return (
    <Modal title={title} icon={<IconPlug />} locked={!!busy} onClose={onClose}
      sub={sessionId ? `Your own model in this ${providerName(engine)} session` : editingId ? 'A saved model connection' : 'A self-hosted model or another provider'}
      note={sessionId ? 'Applies once the current work finishes.' : 'Existing sessions keep their connection.'}
      foot={<>
        <button type="button" className="st-btn" onClick={onClose} disabled={!!busy}>Cancel</button>
        <button type="button" className="st-btn primary" onClick={apply} disabled={!!busy || !valid || (!!sessionId && !!result?.check && !result.ok)}>
          {busy === 'save' ? 'Saving…' : sessionId ? 'Apply' : editingId ? 'Save' : 'Add endpoint'}
        </button>
      </>}>
        {sessionId && <div className="endpoint-source"><label className="st-field"><span>Connection</span><PickerControl aria-label="Connection" value={savedId} disabled={!!busy} onValueChange={chooseSaved}>
          <option value="">{useSessionCredential ? 'Current session connection' : 'New endpoint'}</option>
          {saved.map((e) => <option key={e.id} value={e.id}><PickerOption title={e.name} sub={e.baseUrl} /></option>)}
        </PickerControl></label>{useSessionCredential && <button type="button" className="st-btn" onClick={() => chooseSaved('')} disabled={!!busy}>New endpoint</button>}</div>}
        <section className="endpoint-form-section" aria-label="Connection details">
          <div className="st-card endpoint-connection-card">
            {source && <div className="endpoint-connection-summary"><div><strong>{name || 'Endpoint connection'}</strong><span title={baseUrl}>{baseUrl}</span></div>
              <button type="button" className="st-link" aria-expanded={detailsOpen} aria-controls="endpoint-connection-details" disabled={!!busy} onClick={() => setDetailsOpen(!detailsOpen)}>{detailsOpen ? 'Done' : 'Edit details'}</button></div>}
            {(detailsOpen || !source) && <div className="endpoint-connection-fields" id="endpoint-connection-details">
              <label className="st-field"><span>Name <small>optional</small></span><input className="st-input" value={name} maxLength={100} placeholder="My inference server" disabled={!!busy} onChange={(e) => setName(e.target.value)} /></label>
              <label className="st-field"><span>Base URL</span><input className="st-input st-mono" value={baseUrl} placeholder="https://models.example.com" autoComplete="off" spellCheck={false} disabled={!!busy} onChange={(e) => changeUrl(e.target.value)} /></label>
              <label className="st-field"><span>Usage URL <small>optional</small></span><input className="st-input st-mono" type="url" value={usageUrl} maxLength={2048} placeholder="https://provider.example.com/usage" autoComplete="off" spellCheck={false} disabled={!!busy} onChange={(e) => { setUsageUrl(e.target.value); setError(null); }} /></label>
            </div>}
            {source && <button type="button" className="st-link endpoint-auth-toggle" aria-expanded={showAuth} aria-controls="endpoint-auth-fields" disabled={!!busy} onClick={() => setAuthOpen(!showAuth)}>{showAuth ? 'Authentication' : 'Change authentication'}<span aria-hidden="true">{showAuth ? '−' : '+'}</span></button>}
            {showAuth && <div className="endpoint-auth-fields" id="endpoint-auth-fields"><label className="st-field"><span>Authentication</span><PickerControl aria-label="Authentication" value={auth} disabled={!!busy} onValueChange={(v) => {
              setAuth(v as EndpointAuth); setHasToken(v === source?.auth && normalizedUrl === source?.baseUrl && !!source?.hasToken); setToken(''); changed();
            }}>
              <option value="none">None</option><option value="api-key">API key (x-api-key)</option><option value="bearer">Bearer token (Authorization)</option>
            </PickerControl></label>
              {auth !== 'none' && <label className="st-field"><span>Token</span><input className="st-input st-mono endpoint-token" type="text" value={token} autoComplete="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true"
                placeholder={hasToken ? 'Keep saved token' : 'API key or token'} disabled={!!busy} onChange={(e) => { setToken(e.target.value); changed(); }} /></label>}
            </div>}
          </div>
          <div className="endpoint-model-heading"><label htmlFor="endpoint-model-id">Model</label>
            <div className="st-seg" role="group" aria-label="Model input mode">
              <button type="button" className={showModelList ? 'on' : ''} aria-pressed={showModelList} disabled={!!busy || !modelChoices.length} title={modelChoices.length ? 'Choose a model from the list' : catalog ? 'Load models to enable the list' : 'No saved model list'} onClick={() => setModelInputMode('list')}>List</button>
              <button type="button" className={showModelList ? '' : 'on'} aria-pressed={!showModelList} disabled={!!busy} onClick={() => setModelInputMode('manual')}>Custom ID</button>
            </div>
          </div>
          <div className="endpoint-model-field">{showModelList
            ? <EndpointModelPicker id="endpoint-model-id" aria-label="Model ID" endpoint={previewEndpoint} kind={engine} value={model} includeUnverified disabled={!!busy} onChange={(v) => { setModel(v); changed(); }} />
            : <input className="st-input st-mono" id="endpoint-model-id" value={model} placeholder="Exact model ID" maxLength={256} autoComplete="off" spellCheck={false} disabled={!!busy} onChange={(e) => { setModel(e.target.value); changed(); }} />}
            {catalog && <button type="button" className="st-btn" title={`Load the ${catalog.name} model catalog`} disabled={!!busy || !vpsId || (auth !== 'none' && !token && !hasToken)} onClick={() => probe('models')}>{busy === 'models' ? 'Loading…' : 'Load models'}</button>}</div>
          {baseUrl.trim() && !catalog && <p className="am-hint">{NO_ENDPOINT_CATALOG}</p>}
          {result && !result.check && <p className="am-hint" role="status">{result.models.length ? `${result.models.length} models found. Choose a model above.` : result.catalogError}</p>}
          {!!models.length && <p className="am-hint">✓ Available · × Last test failed · ? Not tested. The coloured edge follows the selected engine. Failed tests may be temporary.</p>}
          {model && <EndpointModelCompatibility endpoint={previewEndpoint} model={model} />}
        </section>
        <section className="st-card endpoint-compatibility" aria-label="Compatibility">
          <div className="endpoint-compatibility-head"><div><div className="st-card-title">Compatibility <span className={`st-chip ${check ? check.ok ? 'tone-ok' : 'tone-err' : 'tone-off'}`} role="status">{testState}</span></div>
            <p className="am-hint endpoint-protocol"><AgentLogo kind={engine} size={14} />{providerName(engine)} · {engine === 'claude' ? 'Messages' : 'Responses'} API</p></div>
            <button ref={testButton} type="button" className="st-btn" disabled={!!busy || !valid || !vpsId} onClick={() => probe('test')}>{busy === 'test' ? 'Testing…' : check ? 'Test again' : 'Test connection'}</button></div>
          {!sessionId && <div className="endpoint-test-target"><label className="st-field"><span>Test with</span><PickerControl aria-label="Test with" value={engine} disabled={!!busy} onValueChange={(v) => { setEngine(v as EndpointEngine); changed(); }}>{ENDPOINT_ENGINES.map((v) => <option key={v} value={v}>{providerName(v)}</option>)}</PickerControl></label>
            <label className="st-field"><span>Machine</span><PickerControl aria-label="machine" value={vpsId} disabled={!!busy} onValueChange={(v) => { setVpsId(v); changed(); }}>{vpsList.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</PickerControl></label></div>}
          <div className="st-bar" aria-label="Test results">{[
            { label: 'Streaming', ok: check?.streaming }, { label: 'Tool calls + results', ok: check?.tools },
          ].map((fact) => <span key={fact.label} className={`st-chip ${fact.ok ? 'tone-ok' : check ? 'tone-err' : 'tone-off'}`} title={check ? fact.ok ? 'Verified' : 'Not verified' : 'Not tested'} aria-label={`${fact.label}: ${check ? fact.ok ? 'verified' : 'not verified' : 'not tested'}`}>
            <span aria-hidden="true">{check ? fact.ok ? '✓' : '×' : '○'}</span>{fact.label}</span>)}</div>
          <p className="endpoint-parameter-info"><span>Parameters</span>{parameterInfo}</p>
          {check?.error && <ModalError>{check.error}</ModalError>}
          <p className="am-hint">API check from your machine. Full sessions and every tool are not tested.</p>
        </section>
        {showSave && <div className="st-card"><SetRow label={source ? 'Save as a new endpoint' : 'Save for reuse'} hint="For other sessions">
          <Switch size="sm" label="Save for reuse" checked={saveForReuse} disabled={!!busy} onChange={setSaveForReuse} />
        </SetRow></div>}
        {error && <ModalError>{error}</ModalError>}
    </Modal>
  );
}
