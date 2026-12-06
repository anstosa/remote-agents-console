import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { LaunchSelectionTarget, ManualLaunchChoice } from '../../server/src/launch/options-types.js';
import { NativeQuestionForm, type NativeQuestionField } from './native-question.js';

type Request = (url: string, init?: RequestInit, observeReachability?: boolean) => Promise<Response>;
type Job = { id: string; kind: 'codex' | 'omx'; phase: 'checking' | 'waiting' | 'answering' | 'ready' | 'failed' | 'cancelled'; fields?: NativeQuestionField[]; reason?: string };
type Readiness = { state: 'ready' | 'deferred' | 'needs-validation' | 'incompatible' | 'unavailable'; reason?: string };

const nativeCompatibilityChangedEvent = 'rac-native-compatibility-changed';

// keep the validation action bound to the exact selected launch context
export function NativeCompatibilityControls({ request, target, choice, onReady }: { request: Request; target: LaunchSelectionTarget; choice: ManualLaunchChoice; onReady: (readyContext: string | undefined) => void }) {
  const body = JSON.stringify({ target, choice });
  const [readiness, setReadiness] = useState<Readiness>();
  const [refresh, setRefresh] = useState(0);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  // probe metadata only; any real test turn requires the validation button
  useEffect(() => {
    let live = true;
    onReady(undefined);
    setReadiness(undefined);
    // a future worktree may stage a choice but cannot validate or launch it yet
    if (target.type === 'new-worktree') { setReadiness({ state: 'deferred', reason: 'Create the worktree before validating native questions.' }); onReady(body); return; }
    void request('/api/launch/native-compatibility/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).then(async response => {
      // a failed private compatibility probe never enables launch
      if (!response.ok) throw new Error();
      const result = await response.json() as Readiness;
      // ignore a response for a superseded card choice
      if (live) { setReadiness(result); onReady(result.state === 'ready' ? body : undefined); }
    }).catch(() => { /* preserve a fail-closed card */ if (live) setReadiness({ state: 'unavailable', reason: 'Native question compatibility could not be checked.' }); });
    return () => { live = false; };
  }, [body, refresh, request]);
  // every terminal canary result makes each mounted card recheck only its own exact context
  useEffect(() => {
    const changed = () => setRefresh(current => current + 1);
    window.addEventListener(nativeCompatibilityChangedEvent, changed);
    return () => window.removeEventListener(nativeCompatibilityChangedEvent, changed);
  }, []);
  // start one explicit canary, leaving its questions to the dashboard-level owner
  const validate = async () => {
    setError(undefined);
    setStarting(true);
    try {
      const response = await request('/api/launch/native-compatibility/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      // another active or unavailable validation does not loosen this card
      if (!response.ok) throw new Error();
    } catch { setError('Unable to start the native question validation.'); }
    finally { setStarting(false); }
  };
  return <div className="native-compatibility">
    <small>{readiness?.state === 'ready' ? 'Native questions verified' : readiness?.state === 'deferred' ? 'Native questions will be validated in the created worktree.' : readiness === undefined ? 'Checking native question compatibility…' : 'Native questions require validation before launch.'}</small>
    {readiness?.state !== 'ready' && readiness?.reason && <small>{readiness.reason.replaceAll('_', ' ')}</small>}
    {readiness?.state !== 'ready' && target.type !== 'new-worktree' && <button type="button" disabled={starting} aria-busy={starting || undefined} onClick={() => void validate()}>{starting ? 'Starting validation…' : 'Validate native questions'}</button>}
    {error && <small role="alert">{error}</small>}
  </div>;
}

// keep one native compatibility question visible independently of launch flyouts and reloads
export function NativeCompatibilityQuestionHost({ request }: { request: Request }) {
  const [job, setJob] = useState<Job>();
  const [operationError, setOperationError] = useState<string>();
  const announced = useRef<string | undefined>(undefined);
  const dialog = useRef<HTMLDivElement>(null);
  // a new server-owned canary starts without an earlier operation error
  useEffect(() => { setOperationError(undefined); }, [job?.id]);
  // reconnect to the one server-owned validation job without starting or answering it
  useEffect(() => {
    let live = true;
    // passive validation status must not override the console's reachability evidence
    const poll = () => void request('/api/launch/native-compatibility/status', { cache: 'no-store' }, false).then(async response => {
      // unavailable status leaves the last known active question visible
      if (!response.ok || !live) return;
      const next = await response.json() as Job | null;
      // a stale poll cannot replace current state after unmount
      if (!live) return;
      setJob(next ?? undefined);
      const terminal = next !== null && ['ready', 'failed', 'cancelled'].includes(next.phase) ? `${next.id}:${next.phase}` : undefined;
      // notify exact-context cards once per observed terminal result
      if (terminal !== undefined && announced.current !== terminal) {
        announced.current = terminal;
        window.dispatchEvent(new Event(nativeCompatibilityChangedEvent));
      }
    }).catch(() => {});
    poll();
    const interval = window.setInterval(poll, 750);
    return () => { live = false; window.clearInterval(interval); };
  }, [request]);
  const active = job !== undefined && ['checking', 'waiting', 'answering'].includes(job.phase);
  // move focus into each restored phase of the non-dismissible question surface
  useEffect(() => {
    // focus the first explicit action without selecting an answer
    if (active) {
      const target = dialog.current?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled)') ?? dialog.current;
      target?.focus();
    }
  }, [active, job?.id, job?.phase]);
  // submit the complete exact field set to the active server-owned canary
  const answer = async (answers: Record<string, string>): Promise<boolean> => {
    // no stale or non-waiting job may accept a browser answer
    if (job?.phase !== 'waiting') return false;
    setOperationError(undefined);
    try {
      const response = await request('/api/launch/native-compatibility/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: job.id, answers }) });
      // keep the form available after a refused write
      if (!response.ok) throw new Error();
      setJob(current => current?.id === job.id ? { ...current, phase: 'answering' } : current);
      return true;
    } catch { setOperationError('The native answer was not accepted. Nothing was submitted automatically.'); return false; }
  };
  // cancellation is the only action that can close a live validation before native settlement
  const cancel = async () => {
    // no absent job can be cancelled
    if (job === undefined) return;
    setOperationError(undefined);
    try {
      const response = await request('/api/launch/native-compatibility/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: job.id }) });
      // retain the question when cancellation was not accepted
      if (!response.ok) throw new Error();
    } catch { setOperationError('Unable to cancel validation. The question remains pending.'); }
  };
  // escape must never dismiss or answer a native question
  const keyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // contain escape so no underlying launch surface closes the question
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); return; }
    // keep keyboard navigation inside the modal while the question remains unresolved
    if (event.key === 'Tab') {
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])')).filter(control => control.offsetParent !== null);
      // the dialog itself is the fallback when no interactive field is available
      if (controls.length === 0) { event.preventDefault(); dialog.current?.focus(); return; }
      const first = controls[0]!;
      const last = controls.at(-1)!;
      // wrap only the modal edges and retain native field navigation inside them
      if ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last) || !event.currentTarget.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  };
  // terminal and absent jobs leave no interactive browser surface
  if (!active || job === undefined) return null;
  return createPortal(<div className="native-compatibility-backdrop"><div ref={dialog} className="dialog native-compatibility-dialog" role="dialog" aria-modal="true" aria-labelledby="native-compatibility-title" tabIndex={-1} onKeyDown={keyDown}>
    <div>
      <header><div><small>{job.kind === 'omx' ? 'OMX' : 'CODEX'} NATIVE QUESTIONS</small><h2 id="native-compatibility-title">Compatibility validation</h2></div></header>
      {job.phase === 'checking' && <p role="status">Starting a native question validation…</p>}
      {job.phase === 'waiting' && job.fields !== undefined && <><p>Answer the structured test question to verify this launch path.</p><NativeQuestionForm key={job.id} fields={job.fields} pending={false} onAnswer={answer} /></>}
      {job.phase === 'answering' && <p role="status">Answer accepted. Waiting for agent confirmation.</p>}
      {operationError && <p role="alert">{operationError}</p>}
      <footer><span>No answer is selected or submitted automatically.</span><button type="button" onClick={() => void cancel()}>Cancel validation</button></footer>
    </div>
  </div></div>, document.body);
}
