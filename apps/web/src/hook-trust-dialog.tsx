import { useEffect, useRef, useState } from 'react';
import type { LaunchSelectionTarget } from '../../server/src/launch/options-types.js';
import { publishHookTrustCommit, publishHookTrustStatus } from './hook-trust-status.js';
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
  onTrusted?: () => void;
  continueIfTrusted?: boolean;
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

// review exact hooks and resume a waiting action only after verified trust
export function HookTrustDialog({ kind, target, request, onClose, onTrusted, continueIfTrusted = false }: HookTrustDialogProps) {
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [review, setReview] = useState<HookReview>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const awaitingReadback = useRef(false);
  const onTrustedRef = useRef(onTrusted);
  onTrustedRef.current = onTrusted;
  const lifecycle = useRef(0);
  const targetKey = JSON.stringify(target);

  // never carry a trust continuation across target or profile-kind changes
  useEffect(() => { awaitingReadback.current = false; }, [kind, targetKey]);

  // load a fresh target-bound review and preselect only eligible hooks
  useEffect(() => {
    lifecycle.current += 1;
    const abort = new AbortController();
    setReview(undefined);
    setSelected(new Set());
    setLoading(true);
    setError(undefined);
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
        else {
          setReview(parsed);
          setSelected(new Set(parsed.hooks.filter(row => row.selectable).map(row => row.id)));
          const untrusted = parsed.hooks.filter(row => row.trustStatus === 'untrusted' || row.trustStatus === 'modified').length;
          publishHookTrustStatus(target, kind, untrusted);
          // resume after explicit trust and readback; the server still fences nonselectable hooks
          if ((awaitingReadback.current && !parsed.hooks.some(row => row.selectable)) || (continueIfTrusted && untrusted === 0)) {
            awaitingReadback.current = false;
            onTrustedRef.current?.();
          }
        }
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
  }, [kind, request, targetKey, refreshRevision, continueIfTrusted]);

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

  // commit only the explicitly confirmed selections from this review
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
        awaitingReadback.current = true;
        publishHookTrustCommit();
        setRefreshRevision(value => value + 1);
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

  // sort a copy without changing the opaque review selection
  const rows = [...(review?.hooks ?? [])].sort((left, right) => {
    // keep untrusted hooks above trusted and managed handlers
    const trusted = (row: HookReviewRow) => row.trustStatus === 'trusted' || row.trustStatus === 'managed';
    return Number(trusted(left)) - Number(trusted(right));
  });
  return (
    <SplitConfirmation
      target={document.body}
      title={`Review ${kind === 'omx' ? 'OMX' : 'Codex'} hooks`}
      description={null}
      cancelLabel="Close"
      confirmLabel={selected.size === 0 ? 'Trust' : `Trust ${selected.size}`}
      confirmDisabled={review === undefined || selected.size === 0 || loading}
      pending={submitting}
      tone="normal"
      onCancel={onClose}
      onConfirm={commit}
    >
      <div className="hook-trust-dialog">
        {loading && <p className="hook-trust-status" role="status">Loading current hooks…</p>}
        {error !== undefined && <div className="hook-trust-status hook-trust-error" role="alert"><p>{error}</p><button type="button" onClick={() => { /* request a new opaque review */ setRefreshRevision(value => value + 1); }}>Refresh review</button></div>}
        {review !== undefined && <>
          <div className="hook-trust-list">
            {/* render every exact reviewed row */}
            {rows.map(row => {
              const trusted = row.trustStatus === 'trusted' || row.trustStatus === 'managed';
              return <label key={row.id} className={`hook-trust-row hook-trust-row-${trusted ? 'trusted' : 'untrusted'}${row.selectable ? '' : ' hook-trust-row-disabled'}`}>
                <input type="checkbox" checked={trusted || selected.has(row.id)} disabled={trusted || !row.selectable || submitting || loading} onChange={event => { /* apply the explicit selection */ toggle(row.id, event.target.checked); }} />
                <span className="hook-trust-row-copy">
                  <span className="hook-trust-row-heading"><strong>{row.event}</strong><span>{row.trustStatus}</span></span>
                  <small>{row.source}{row.pluginId === undefined ? '' : ` · ${row.pluginId}`} · {row.handler}{row.matcher === undefined ? '' : ` · ${row.matcher}`}</small>
                  <code>{row.sourcePath}</code>
                </span>
              </label>;
            })}
          </div>
        </>}
      </div>
    </SplitConfirmation>
  );
}
