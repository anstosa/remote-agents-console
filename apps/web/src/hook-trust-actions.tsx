import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { LaunchSelectionTarget } from '../../server/src/launch/options-types.js';
import { HookTrustDialog } from './hook-trust-dialog.js';

type Request = (url: string, init?: RequestInit) => Promise<Response>;
type Review = { id: number; target: LaunchSelectionTarget; continueIfTrusted: boolean; settle: (trusted: boolean) => void };
const HookTrustApprovalContext = createContext<((target: LaunchSelectionTarget, continueIfTrusted: boolean) => Promise<boolean>) | undefined>(undefined);
const bodyConfirmationSelector = ':scope > [data-split-confirmation-overlay]';

// keep blocked actions within the authenticated dashboard lifecycle
export function HookTrustActionProvider({ request, children }: { request: Request; children: ReactNode }) {
  const queue = useRef<Review[]>([]);
  const active = useRef<Review | undefined>(undefined);
  const nextId = useRef(0);
  const mounted = useRef(false);
  const [review, setReview] = useState<Review>();

  // wait until no body-level confirmation can make this modal inert
  const promote = useCallback(() => {
    const pending = queue.current[0];
    // prevent concurrent review owners and wait for other confirmations to detach
    if (!mounted.current || pending === undefined || active.current !== undefined || document.body.querySelector(bodyConfirmationSelector) !== null) return;
    active.current = pending;
    setReview(pending);
  }, []);

  // cancel pending actions if the dashboard loses its session
  useEffect(() => {
    mounted.current = true;
    // advance the queue when the active or manual confirmation detaches
    const observer = new MutationObserver(promote);
    observer.observe(document.body, { childList: true });
    return () => {
      observer.disconnect();
      mounted.current = false;
      active.current = undefined;
      // unwind callers without replaying mutations
      for (const pending of queue.current.splice(0)) pending.settle(false);
    };
  }, [promote]);

  // show one exact review at a time even if requests finish concurrently
  const approve = useCallback((target: LaunchSelectionTarget, continueIfTrusted: boolean) => new Promise<boolean>(settle => {
    // ignore late refusals from a retired dashboard
    if (!mounted.current) return settle(false);
    const pending = { id: ++nextId.current, target, continueIfTrusted, settle };
    queue.current.push(pending);
    promote();
  }), [promote]);

  // settle only the request that owns this dialog
  const finish = (pending: Review, trusted: boolean) => {
    // ignore callbacks from a retired review
    if (active.current !== pending) return;
    active.current = undefined;
    queue.current.shift();
    // detach this overlay before another queued confirmation may appear
    setReview(undefined);
    pending.settle(trusted);
  };

  return <HookTrustApprovalContext.Provider value={approve}>{children}{review !== undefined && <HookTrustDialog key={review.id} kind="omx" target={review.target} continueIfTrusted={review.continueIfTrusted} request={request} onClose={() => finish(review, false)} onTrusted={() => finish(review, true)} />}</HookTrustApprovalContext.Provider>;
}

// only the exact pre-effect trust refusal permits replay
async function hookTrustRequired(response: Response): Promise<boolean> {
  // leave all other failures and any replacement handoff to the original caller
  if (response.status !== 409) return false;
  const body = await response.clone().json().catch(() => undefined) as { error?: unknown; agentId?: unknown } | undefined;
  return body?.error === 'omx_hook_trust_required' && body.agentId === undefined;
}

// pause only explicitly replayable actions and preserve their original request
export function useHookTrustRequest(request: Request) {
  const approve = useContext(HookTrustApprovalContext);
  return useCallback(async (target: LaunchSelectionTarget, url: string, init: RequestInit, reviewFirst = false): Promise<Response | undefined> => {
    // a committed multi-step operation can defer only its unfinished launch
    if (reviewFirst && (approve === undefined || !await approve(target, true))) return undefined;
    let response = await request(url, init);
    let reviewed = reviewFirst;
    // a changed inventory needs a new explicit confirmation before another attempt
    while (approve !== undefined && await hookTrustRequired(response)) {
      // closing the modal is cancellation rather than an action failure
      if (!await approve(target, !reviewed)) return undefined;
      reviewed = true;
      response = await request(url, init);
    }
    return response;
  }, [approve, request]);
}
