import { useState } from 'react';
import { FlyoutPortal } from './flyout-portal.js';
import { useViewportFlyout } from './viewport-flyout.js';

/** The model and Effort a structured Agent runs on, as the dashboard reports it. */
export type AgentModel = { id: string; name?: string; effort?: string };
type ModelRow = { id: string; name: string; provider: string; inputPrice?: number; outputPrice?: number; contextWindow?: number; efforts: string[] };
type Request = (url: string, init?: RequestInit) => Promise<Response>;

// a row's known prices and context window; an unknown part is left out rather than shown as '?'
const details = ({ inputPrice, outputPrice, contextWindow }: ModelRow): string => {
  const prices = [inputPrice === undefined ? '' : `$${inputPrice} in`, outputPrice === undefined ? '' : `$${outputPrice} out`].filter(Boolean).join(' · ');
  const context = contextWindow === undefined ? '' : `${contextWindow >= 1_000_000 ? `${contextWindow / 1_000_000}M` : `${Math.round(contextWindow / 1_000)}k`} context`;
  return [prices === '' ? '' : `${prices} per 1M`, context].filter(Boolean).join(' · ');
};
const failure = async (response: Response): Promise<string> => ((await response.json().catch(() => undefined)) as { error?: string } | undefined)?.error ?? 'The model could not be switched.';

// keep effort visible while any model name truncates
function ModelLabel({ name, effort, marker = false }: { name: string; effort?: string; marker?: boolean }) {
  return <>
    <span className="model-chip-name">{name}</span>
    {/* only a switchable current model advertises a flyout */}
    {effort === undefined ? marker && <span className="flyout-caret" aria-hidden="true" /> : <><span className="model-chip-separator">{' · '}{marker && <span className="flyout-caret" aria-hidden="true" />}</span><span className="model-chip-effort">{effort}</span></>}
  </>;
}

/**
 * The model chip in a structured Agent's status bar: the model and Effort it runs on. With Allowed
 * models configured it opens a picker of them, in the operator's order, with the Efforts the
 * current model supports beside it. A switch applies from the next prompt; while the Agent works
 * the picker only says to cancel the turn first.
 */
export function ModelChip({ agentId, model, pendingModel, switchable, working, request, onError }: { agentId: string; model: AgentModel; pendingModel?: { model: string; effort?: string }; switchable: boolean; working: boolean; request: Request; onError: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ModelRow[]>();
  const [pending, setPending] = useState(false);
  const { anchorRef, flyoutRef, style } = useViewportFlyout<HTMLDivElement>(open);
  const label = `${model.name ?? model.id}${model.effort === undefined ? '' : ` · ${model.effort}`}`;
  const contents = <ModelLabel name={model.name ?? model.id} effort={model.effort} marker={switchable} />;
  // distinguish next-turn selection from the observed current model
  const next = pendingModel === undefined ? undefined : <ModelLabel name={`Next: ${pendingModel.model}`} effort={pendingModel.effort} />;
  // retain the passive label without exposing model selection
  if (!switchable) return <span className="model-chip" title={model.id}>{contents}</span>;
  const base = `/api/agents/${encodeURIComponent(agentId)}`;
  const toggle = async () => {
    if (open) return setOpen(false);
    setOpen(true);
    const response = await request(`${base}/models`).catch(() => undefined);
    if (response?.ok === true) setModels(((await response.json()) as { models: ModelRow[] }).models);
    else onError('The Allowed models could not be loaded.');
  };
  const choose = async (setting: { model: string; effort?: string }) => {
    setPending(true);
    try {
      const response = await request(`${base}/model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(setting) });
      if (response.ok) setOpen(false); else onError(await failure(response));
    } catch {
      onError('The console could not be reached. The model was not switched.');
    } finally {
      setPending(false);
    }
  };
  const current = models?.find(row => row.id === model.id);
  const disabled = working || pending;
  return <div className="model-chip-control" ref={anchorRef}>
    {/* anchor the upward marker to the model and effort separator */}
    <button type="button" className={`model-chip${open ? ' active' : ''}`} aria-label={label} aria-haspopup="dialog" aria-expanded={open} title={working ? 'Cancel the turn to switch' : 'Model and Effort'} onClick={() => void toggle()}>
      {contents}
    </button>
    {next !== undefined && <span className="model-chip" title="Applies to the next native turn">{next}</span>}
    {open && <FlyoutPortal onDismiss={() => setOpen(false)}><div ref={flyoutRef} className="model-picker" style={style} role="dialog" aria-label="Model and Effort">
      <p className="model-picker-heading">Model · Allowed models</p>
      {working && <p className="model-picker-warning" role="status">Cancel the turn to switch</p>}
      {models === undefined ? <p className="model-picker-note">Loading…</p> : models.map(row => <button key={row.id} type="button" className={`model-row${row.id === model.id ? ' current' : ''}`} aria-current={row.id === model.id || undefined} disabled={disabled} onClick={() => { if (row.id !== model.id) void choose({ model: row.id }); }}>
        <strong>{row.name}</strong><small>{row.provider}</small>
        {details(row) !== '' && <span>{details(row)}</span>}
      </button>)}
      {current !== undefined && current.efforts.length > 0 && <>
        <p className="model-picker-heading">Effort · {current.name}</p>
        <div className="model-efforts" role="group" aria-label="Effort">{current.efforts.map(effort => <button key={effort} type="button" aria-pressed={effort === model.effort} disabled={disabled} onClick={() => { if (effort !== model.effort) void choose({ model: model.id, effort }); }}>{effort}</button>)}</div>
      </>}
      <p className="model-picker-note">Applies from the next prompt, queued prompts included.</p>
    </div></FlyoutPortal>}
  </div>;
}
