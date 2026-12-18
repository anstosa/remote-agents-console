import { useEffect, useState } from 'react';
import { agentKindLabel, agentKinds, type AgentKind } from '../launch-profile.js';
import { useSettingsRuntime } from './runtime.js';

const stateLabels = {
  current: 'Up to date',
  waiting: 'Waiting',
  installing: 'Installing',
  restarting: 'Restarting',
  complete: 'Update complete',
  activation_pending: 'Installed; restart pending',
  deferred: 'Deferred',
  failed: 'Failed',
  uncertain: 'Outcome uncertain'
} as const;

const reasonLabels = {
  scope_unproven: 'The shared installation could not be identified',
  working: 'An agent sharing this installation is working',
  pending_question: 'Waiting to preserve an unanswered question',
  unsupported_agent: 'A participating agent cannot be updated safely',
  inventory_unavailable: 'Agent activity could not be confirmed',
  reservation_busy: 'An agent mutation or installer is already active',
  version_check_failed: 'The version check failed',
  installer_failed: 'The installer failed',
  installer_unconfirmed: 'Installer completion could not be confirmed',
  restart_deferred: 'The agent cannot safely restart yet',
  scope_changed: 'The installation or its agents changed',
  storage_unavailable: 'The durable update record is unavailable'
} as const;

type AutomationRow = { kind: AgentKind; state: keyof typeof stateLabels; reason?: keyof typeof reasonLabels };
type AutomationStatus = { enabled: boolean; statuses: AutomationRow[] };

// render only supported labels from the status endpoint
function parseStatus(value: unknown): AutomationStatus | undefined {
  // reject unexpected response shape before reading its rows
  if (value === null || typeof value !== 'object') return undefined;
  const { enabled, statuses } = value as Record<string, unknown>;
  // limit rendering to bounded registered adapters
  if (typeof enabled !== 'boolean' || !Array.isArray(statuses) || statuses.length > agentKinds.length) return undefined;
  const rows: AutomationRow[] = [];
  const seen = new Set<AgentKind>();
  // discard unknown reasons without displaying arbitrary response content
  for (const entry of statuses) {
    // require one supported state per known non-pinned kind
    if (entry === null || typeof entry !== 'object') return undefined;
    const { kind, state, reason } = entry as Record<string, unknown>;
    // pinned pi never belongs to automatic updates
    if (typeof kind !== 'string' || kind === 'pi' || !agentKinds.includes(kind as AgentKind) || seen.has(kind as AgentKind)
      || typeof state !== 'string' || !Object.hasOwn(stateLabels, state)) return undefined;
    seen.add(kind as AgentKind);
    rows.push({
      kind: kind as AgentKind,
      state: state as keyof typeof stateLabels,
      ...(typeof reason === 'string' && Object.hasOwn(reasonLabels, reason) ? { reason: reason as keyof typeof reasonLabels } : {})
    });
  }
  return { enabled, statuses: rows };
}

// monitor effective automation only while the agents settings page is open
export function AgentAutomationStatus({ saved, staged }: { saved: boolean; staged: boolean }) {
  const { request, securityEpoch } = useSettingsRuntime();
  const [status, setStatus] = useState<AutomationStatus | 'unavailable'>();

  // poll one bounded authenticated read at a time
  useEffect(() => {
    const lifetime = new AbortController();
    let timer: number | undefined;
    setStatus(undefined);
    // keep a slow endpoint from accumulating reads
    const refresh = async (): Promise<void> => {
      let next: AutomationStatus | undefined;
      try {
        const response = await request('/api/agents/automation', {
          cache: 'no-store',
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)])
        });
        // only interpret successful bounded status payloads
        if (response.ok) next = parseStatus(await response.json());
      } catch {
        next = undefined;
      }
      // discard reads after close or a session change
      if (lifetime.signal.aborted) return;
      setStatus(next ?? 'unavailable');
      // back off when the version endpoint is unavailable
      timer = window.setTimeout(() => { /* refresh the open view */ void refresh(); }, next === undefined ? 15_000 : 4_000);
    };
    void refresh();
    return () => {
      lifetime.abort();
      // stop polling on navigation or disconnect
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [request, securityEpoch]);

  // keep saved and staged values distinct from the loaded server policy
  return <section className="settings-schema-section" aria-label="Automatic update status">
    <header><h3>Automatic update status</h3></header>
    {status === undefined ? <p>Checking effective update policy…</p>
      : status === 'unavailable' ? <p>Automatic update status is unavailable.</p>
        : <>
          <p>Effective: {status.enabled ? 'On' : 'Off'}. Saved: {saved ? 'On' : 'Off'}.{staged !== saved ? ` Unsaved: ${staged ? 'On' : 'Off'}.` : ''}{status.enabled !== saved ? ' Restart RAC to apply the saved setting.' : ''}</p>
          {status.statuses.length === 0
            ? status.enabled && <p>No eligible configured agent updates.</p>
            : status.statuses.map(row => (
              <p key={row.kind}><strong>{agentKindLabel[row.kind]}:</strong> {stateLabels[row.state]}{row.reason === undefined ? '.' : ` — ${reasonLabels[row.reason]}.`}</p>
            ))}
        </>}
  </section>;
}
