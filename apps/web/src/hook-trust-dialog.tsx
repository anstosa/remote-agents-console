import { useEffect, useRef, useState } from 'react';
import type { LaunchSelectionTarget } from '../../server/src/launch/options-types.js';
import { SplitConfirmation } from './split-confirmation.js';
import './hook-trust-dialog.css';

export type HookTrustKind = 'codex' | 'omx';

type HookReviewRow = {
  id: string;
  event: string;
  source: string;
  sourcePath: string;
  handler: string;
  trustStatus: string;
  selectable: boolean;
  matcher?: string;
  command?: string;
  server?: string;
  tool?: string;
  pluginId?: string;
};

type HookReview = {
  reviewId: string;
  profile: string;
  hooks: HookReviewRow[];
};

type HookTrustDialogProps = {
  kind: HookTrustKind;
  target: LaunchSelectionTarget;
  request: (url: string, init?: RequestInit) => Promise<Response>;
  onClose: () => void;
};

const reviewErrorCopy: Record<string, string> = {
  hook_trust_stale_review: 'The hook configuration changed. Refresh the review before trusting anything.',
  hook_trust_invalid_selection: 'The selected hooks no longer match this review. Refresh it before trusting anything.',
  hook_trust_invalid_request: 'This hook review does not match the current launch target.',
  hook_trust_write_unverified: 'The trust write could not be verified and may have succeeded. Refresh the review before deciding whether to try again.',
  hook_trust_profile_changed: 'The selected Codex profile changed. Open a fresh review for the current profile.',
  hook_trust_authorization_lost: 'Authorization for this review was lost. Open a fresh review before trusting anything.',
  hook_trust_inventory_unavailable: 'The current hook inventory could not be verified. Refresh the review before trusting anything.',
  hook_trust_unavailable: 'The selected hooks could not be trusted.',
};

// convert a bounded API failure into operator copy
function responseError(payload: unknown, fallback: string): string {
  // use only a stable server code
  if (payload !== null && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string') return reviewErrorCopy[payload.error] ?? fallback;
  return fallback;
}

// validate one hook review row before rendering native metadata
function reviewRow(value: unknown): HookReviewRow | undefined {
  // require the complete trusted display shape
  if (value === null || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  const required = ['id', 'event', 'source', 'sourcePath', 'handler', 'trustStatus'] as const;
  // reject partial or oversized strings
  if (required.some(key => typeof row[key] !== 'string' || (row[key] as string).length > 65_536) || typeof row.selectable !== 'boolean') return undefined;
  const optional = ['matcher', 'command', 'server', 'tool', 'pluginId'] as const;
  // reject malformed optional metadata
  if (optional.some(key => row[key] !== undefined && (typeof row[key] !== 'string' || (row[key] as string).length > 65_536))) return undefined;
  return row as HookReviewRow;
}

// validate a bounded hook review response
function hookReview(value: unknown): HookReview | undefined {
  // require one opaque review and its exact profile
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.reviewId !== 'string' || record.reviewId.length === 0 || record.reviewId.length > 1024 || typeof record.profile !== 'string' || record.profile.length > 4096 || !Array.isArray(record.hooks) || record.hooks.length > 256) return undefined;
  const hooks = record.hooks.map(reviewRow);
  // reject the entire review if any row is malformed
  if (hooks.some(row => row === undefined)) return undefined;
  // require unique nonempty opaque ids for exact selection
  if (hooks.some(row => row!.id.length === 0) || new Set(hooks.map(row => row!.id)).size !== hooks.length) return undefined;
  return { reviewId: record.reviewId, profile: record.profile, hooks: hooks as HookReviewRow[] };
}

// display one exact handler detail when present
function handlerDetail(row: HookReviewRow): string | undefined {
  return row.command ?? (row.server === undefined ? row.tool : row.tool === undefined ? row.server : `${row.server} · ${row.tool}`);
}

// review and explicitly trust selected hooks without launching an agent
export function HookTrustDialog({ kind, target, request, onClose }: HookTrustDialogProps) {
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [review, setReview] = useState<HookReview>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [trusted, setTrusted] = useState<number>();
  const lifecycle = useRef(0);
  const targetKey = JSON.stringify(target);

  // load a fresh target-bound review and leave every hook unchecked
  useEffect(() => {
    lifecycle.current += 1;
    const abort = new AbortController();
    setReview(undefined);
    setSelected(new Set());
    setLoading(true);
    setError(undefined);
    setTrusted(undefined);
    void (async () => {
      try {
        const response = await request('/api/launch/hooks/review', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target, kind }),
          signal: abort.signal,
        });
        const payload: unknown = await response.json().catch(() => undefined);
        // ignore a review retired by a target change or close
        if (abort.signal.aborted) return;
        const parsed = response.ok ? hookReview(payload) : undefined;
        // require a complete native review before enabling trust
        if (parsed === undefined) setError(responseError(payload, 'The current hooks could not be reviewed.'));
        else setReview(parsed);
      } catch {
        // report transport loss without retaining partial review state
        if (!abort.signal.aborted) setError('The current hooks could not be reviewed.');
      } finally {
        // finish only the current target-bound request
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      lifecycle.current += 1;
      abort.abort();
    };
  }, [kind, request, targetKey, refreshRevision]);

  // toggle only one server-provided selectable review id
  const toggle = (id: string, checked: boolean) => {
    setSelected(current => {
      const next = new Set(current);
      // apply the explicit checkbox state
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  // commit only the exact unchecked-by-default selections from this review
  const commit = async () => {
    // require a current review and an explicit selection
    if (review === undefined || selected.size === 0 || submitting) return;
    const selectedIds = [...selected];
    const activeLifecycle = lifecycle.current;
    setSubmitting(true);
    setError(undefined);
    try {
      const response = await request('/api/launch/hooks/trust', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target, kind, reviewId: review.reviewId, selectedIds, confirmed: true }),
      });
      const payload: unknown = await response.json().catch(() => undefined);
      // discard a receipt for a closed or changed target
      if (activeLifecycle !== lifecycle.current) return;
      const exactReceipt = response.ok && payload !== null && typeof payload === 'object' && 'trusted' in payload && Number.isSafeInteger(payload.trusted) && Number(payload.trusted) === selectedIds.length && selectedIds.length > 0;
      // publish success only for an exact positive receipt
      if (exactReceipt) {
        setTrusted(selectedIds.length);
        setSelected(new Set());
      } else {
        // retire stale review ids before the operator can retry
        setReview(undefined);
        setSelected(new Set());
        setError(responseError(payload, response.ok ? 'The trust receipt could not be verified and the write may have succeeded. Refresh the review before deciding whether to try again.' : 'The selected hooks could not be trusted. Refresh the review and try again.'));
      }
    } catch {
      // require a fresh review after an indeterminate mutation request
      if (activeLifecycle === lifecycle.current) {
        setReview(undefined);
        setSelected(new Set());
        setError('The trust request outcome could not be verified and may have succeeded. Refresh the review before deciding whether to try again.');
      }
    } finally {
      // settle only the dialog that initiated the request
      if (activeLifecycle === lifecycle.current) setSubmitting(false);
    }
  };

  const selectableCount = review?.hooks.filter(row => row.selectable).length ?? 0;
  const complete = trusted !== undefined;
  return (
    <SplitConfirmation
      target={document.body}
      title={`Review ${kind === 'omx' ? 'OMX' : 'Codex'} hooks`}
      description={complete
        ? <p>{trusted} {trusted === 1 ? 'hook was' : 'hooks were'} trusted. Close this review and retry the launch manually.</p>
        : <><p>Review the current native handlers and select only the hooks you trust. Nothing is selected automatically.</p><p>Trusted lifecycle handlers may execute with the selected Codex profile&apos;s permissions. This updates trust for that profile; it does not restart existing agents, automatically start a launch, or make unsupported OMX launches available.</p>{review !== undefined && <p>Profile: <code>{review.profile}</code></p>}</>}
      confirmLabel={complete ? 'Done' : `Trust ${selected.size} selected`}
      confirmDisabled={!complete && (review === undefined || selected.size === 0)}
      pending={submitting}
      tone="normal"
      onCancel={onClose}
      onConfirm={complete ? onClose : commit}
    >
      <div className="hook-trust-dialog">
        {loading && <p className="hook-trust-status" role="status">Loading current hooks…</p>}
        {error !== undefined && <div className="hook-trust-status hook-trust-error" role="alert"><p>{error}</p><button type="button" onClick={() => { /* request a new opaque review */ setRefreshRevision(value => value + 1); }}>Refresh review</button></div>}
        {review !== undefined && !complete && <>
          <p className="hook-trust-summary">{selectableCount === 0 ? 'No untrusted or modified hooks are available to select.' : `${selectableCount} ${selectableCount === 1 ? 'hook requires' : 'hooks require'} an explicit trust decision.`}</p>
          <div className="hook-trust-list">
            {/* render every exact reviewed row */}
            {review.hooks.map(row => {
              const detail = handlerDetail(row);
              return <label key={row.id} className={`hook-trust-row${row.selectable ? '' : ' hook-trust-row-disabled'}`}>
                {row.selectable ? <input type="checkbox" checked={selected.has(row.id)} disabled={submitting} onChange={event => toggle(row.id, event.target.checked)} /> : <span className="hook-trust-row-spacer" aria-hidden="true" />}
                <span className="hook-trust-row-copy">
                  <span className="hook-trust-row-heading"><strong>{row.event}</strong><span>{row.trustStatus}{row.selectable ? '' : ' · not selectable'}</span></span>
                  <small>{row.source}{row.pluginId === undefined ? '' : ` · ${row.pluginId}`} · {row.handler}{row.matcher === undefined ? '' : ` · ${row.matcher}`}</small>
                  <code>{row.sourcePath}</code>
                  {detail !== undefined && <pre>{detail}</pre>}
                </span>
              </label>;
            })}
          </div>
        </>}
      </div>
    </SplitConfirmation>
  );
}
