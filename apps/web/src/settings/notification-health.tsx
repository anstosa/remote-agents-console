import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { SettingsRequest } from './contracts.js';
import { useSettingsRuntime } from './runtime.js';

const countKeys = ['scopes', 'legacy', 'join', 'bytes', 'forgotten'] as const;
const recordLabels = { join: 'Join notification', scope: 'Browser acknowledgement history', legacy: 'Older browser entry' } as const;
const eventLabels = { question: 'Agent question', finished: 'Completed turn', disconnected: 'Disconnected agent', schedule: 'Scheduled run' } as const;
const stateLabels = {
  accepted: 'Delivery accepted by Join',
  ambiguous: 'Delivery unconfirmed',
  'dismissal pending': 'Dismissal pending',
  'dismissal retry required': 'Dismissal needs retry',
  'dismissal accepted': 'Dismissal accepted by Join',
  'original route unavailable': 'The original Join connection is unavailable',
  'retired acknowledgement history': 'Retired',
  'retired legacy history': 'Retired',
  'owner retirement unverified': 'Owner retirement unverified',
  'legacy owner retirement unverified': 'Owner retirement unverified'
} as const;

type RecoveryAction = 'retry' | 'retire' | 'forget';
type Recovery = { action: RecoveryAction; id: string };
type RecordEntry = { id: string; kind: keyof typeof recordLabels; state: keyof typeof stateLabels; retired: boolean; reference?: string; issuedAt?: number; eventKind?: keyof typeof eventLabels };
type Health = { available: boolean; capacityReached: boolean; nextCursor?: number; counts: Record<typeof countKeys[number], number>; entries: RecordEntry[] };

// check the bounded health contract before showing selectable records
function parseHealth(value: unknown): Health | undefined {
  // reject absent or malformed responses
  if (value === null || typeof value !== 'object') return undefined;
  const { available, error, counts, entries, nextCursor } = value as Record<string, unknown>;
  // read only known count keys and the first server-provided page
  if (typeof available !== 'boolean' || counts === null || typeof counts !== 'object' || !Array.isArray(entries) || entries.length > 100) return undefined;
  const countValues = counts as Record<string, unknown>;
  // avoid displaying arbitrary response metadata
  if (!countKeys.every(key => typeof countValues[key] === 'number' && Number.isSafeInteger(countValues[key]) && countValues[key] >= 0)) return undefined;
  // pagination remains within the server's bounded record budgets
  if (nextCursor !== undefined && (typeof nextCursor !== 'number' || !Number.isSafeInteger(nextCursor) || nextCursor < 1 || nextCursor > 12_288)) return undefined;
  const rows: RecordEntry[] = [];
  // bind recovery to exact known records and labels
  for (const entry of entries) {
    // reject malformed record identities before presenting any recovery action
    if (entry === null || typeof entry !== 'object') return undefined;
    const { id, kind, state, retired, reference, issuedAt, eventKind } = entry as Record<string, unknown>;
    // do not expose freeform server labels as status text
    if (typeof id !== 'string' || !/^(?:join|scope|legacy):[A-Za-z0-9._:-]{1,248}$/u.test(id)
      || typeof kind !== 'string' || !Object.hasOwn(recordLabels, kind) || !id.startsWith(`${kind}:`)
      || typeof state !== 'string' || !Object.hasOwn(stateLabels, state) || typeof retired !== 'boolean'
      || reference !== undefined && (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,12}$/u.test(reference))
      || issuedAt !== undefined && (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt <= 0 || issuedAt > 8_640_000_000_000_000)
      || eventKind !== undefined && (typeof eventKind !== 'string' || !Object.hasOwn(eventLabels, eventKind))) return undefined;
    rows.push({ id, kind: kind as RecordEntry['kind'], state: state as RecordEntry['state'], retired,
      ...(typeof reference === 'string' ? { reference } : {}),
      ...(typeof issuedAt === 'number' ? { issuedAt } : {}),
      ...(typeof eventKind === 'string' ? { eventKind: eventKind as keyof typeof eventLabels } : {})
    });
  }
  return { available, capacityReached: error === 'notification_lifecycle_capacity', counts: countValues as Health['counts'], entries: rows, ...(typeof nextCursor === 'number' ? { nextCursor } : {}) };
}

const historyTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

// describe the selected delivery using only redacted issuance metadata
const recordContext = (entry: RecordEntry): string => [
  entry.eventKind === undefined ? undefined : eventLabels[entry.eventKind],
  entry.issuedAt === undefined ? undefined : historyTime.format(entry.issuedAt),
  entry.reference === undefined ? undefined : `Reference ${entry.reference}`
].filter(Boolean).join(' · ');

// inspect delivery history and recover one expressly chosen entry
export function NotificationHealth({ request, disabled }: { request: SettingsRequest; disabled: boolean }) {
  const { securityEpoch } = useSettingsRuntime();
  const [health, setHealth] = useState<Health | 'unavailable'>();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string>();
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const [page, setPage] = useState(0);
  const current = useRef<AbortController | undefined>(undefined);

  // share one request slot between reading history and updating a record
  const run = useCallback(async (recovery?: Recovery, offset = 0) => {
    // prevent rapid actions from overlapping
    if (current.current !== undefined) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    setMessage(undefined);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    try {
      const response = recovery === undefined
        ? await request(`/api/notifications/health${offset === 0 ? '' : `?cursor=${offset}`}`, { signal, cache: 'no-store' })
        : await request('/api/notifications/recovery', {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal,
          body: JSON.stringify({ action: recovery.action, ids: [recovery.id], ...(recovery.action === 'forget' ? { confirmation: 'forget-selected-notifications' } : {}) })
        });
      const next = response.ok ? parseHealth(await response.json()) : undefined;
      // discard responses after sign-out, controller revocation or navigation
      if (controller.signal.aborted) return;
      // keep a failed recovery separate from the last successful inventory
      if (next === undefined) {
        // initial reads may be unavailable during an application upgrade
        if (recovery === undefined) setHealth('unavailable');
        else setMessage({ error: true, text: response.status === 409 ? 'This record changed. Refresh notification history and try again.' : 'The recovery request could not be confirmed. Refresh notification history before trying again.' });
        return;
      }
      setHealth(next);
      setPage(recovery === undefined ? offset : 0);
      setConfirming(undefined);
      // report only the operation RAC accepted
      if (recovery !== undefined) setMessage({ error: false, text: recovery.action === 'forget' ? 'Record forgotten.' : 'Dismissal requested.' });
    } catch {
      // a stale request cannot update a new settings session
      if (controller.signal.aborted) return;
      // distinguish a read failure from a possibly committed mutation
      if (recovery === undefined) setHealth('unavailable');
      else setMessage({ error: true, text: 'The recovery request could not be confirmed. Refresh notification history before trying again.' });
    } finally {
      // leave a newer session's requests in place
      if (current.current === controller) {
        current.current = undefined;
        setBusy(false);
      }
    }
  }, [request]);

  // refresh only while this settings page has an active session generation
  useLayoutEffect(() => {
    setHealth(undefined);
    setConfirming(undefined);
    void run();
    return () => {
      // ignore responses once this view or session is gone
      current.current?.abort();
      current.current = undefined;
    };
  }, [run, securityEpoch]);

  const recoveryDisabled = disabled || busy || health === undefined || health === 'unavailable' || !health.available;
  return <section className="settings-schema-section" aria-label="Notification history">
    <header><h3>Notification history</h3><button type="button" disabled={disabled || busy} onClick={() => { /* refresh after a delivery or recovery */ void run(); }}>Refresh notification history</button></header>
    {health === undefined ? <p role="status">Loading notification history…</p> : health === 'unavailable' ? <p role="status">Notification history is unavailable.</p> : <>
      {!health.available && <p role="status">Notification history is unavailable.</p>}
      {health.capacityReached && <p role="status">Notification history is full. Recover retained records to resume affected alerts.</p>}
      <p>Agent histories: {health.counts.scopes}. Older browser entries: {health.counts.legacy}. Join records: {health.counts.join}. Storage: {health.counts.bytes.toLocaleString()} bytes. Forgotten records: {health.counts.forgotten}.</p>
      {(page > 0 || health.nextCursor !== undefined) && <div className="settings-inline-actions"><button type="button" disabled={disabled || busy || page === 0} onClick={() => { /* return to the preceding bounded page */ void run(undefined, Math.max(0, page - 100)); }}>Previous records</button><button type="button" disabled={disabled || busy || health.nextCursor === undefined} onClick={() => { /* fetch the next bounded page without mutating records */ void run(undefined, health.nextCursor); }}>Next records</button></div>}
      {health.entries.map(entry => {
        const context = recordContext(entry);
        return <div key={entry.id} className="settings-field" aria-label={[recordLabels[entry.kind], context].filter(Boolean).join(' · ')} role="group">
        <strong>{recordLabels[entry.kind]}</strong><small>{stateLabels[entry.state]}</small>{context && <small>{context}</small>}
        <div className="settings-inline-actions">
          {entry.kind === 'join' && (entry.state === 'dismissal pending' || entry.state === 'dismissal retry required' || entry.state === 'original route unavailable') && <button type="button" disabled={recoveryDisabled} onClick={() => { /* retry the recorded original id */ void run({ action: 'retry', id: entry.id }); }}>Retry dismissal</button>}
          {entry.kind === 'join' && (entry.state === 'accepted' || entry.state === 'ambiguous') && <button type="button" disabled={recoveryDisabled} onClick={() => { /* dismiss only this recorded notification */ void run({ action: 'retire', id: entry.id }); }}>Request dismissal</button>}
          {(entry.kind === 'join' || entry.retired) && confirming !== entry.id && <button type="button" className="danger" disabled={recoveryDisabled} onClick={() => { /* require an explicit second choice for this record */ setConfirming(entry.id); }}>Forget record</button>}
        </div>
        {confirming === entry.id && <div>
          <p role="alert">{context && <><strong>{context}</strong><br /></>}{entry.kind === 'join' ? 'This alert may remain on your Join devices. RAC cannot retry its dismissal after forgetting the record.' : 'RAC will lose the ability to automatically close old alerts covered by this record.'}</p>
          <div className="settings-inline-actions"><button type="button" disabled={busy} onClick={() => { /* retain the selected record */ setConfirming(undefined); }}>Cancel</button><button type="button" className="danger" disabled={recoveryDisabled} onClick={() => { /* confirm forgetting only this record */ void run({ action: 'forget', id: entry.id }); }}>Forget this record</button></div>
        </div>}
      </div>;
      })}
    </>}
    {message !== undefined && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </section>;
}
