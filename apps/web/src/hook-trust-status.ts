import { useEffect, useState } from 'react';
import type { LaunchSelectionTarget } from '../../server/src/launch/options-types.js';
import type { HookTrustKind } from './hook-trust-dialog.js';

type Request = (url: string, init?: RequestInit) => Promise<Response>;
type Status = Partial<Record<HookTrustKind, number>>;
const statusChanged = 'rac-hook-trust-status';
const trustCommitted = 'rac-hook-trust-committed';
const invalidated = new WeakMap<Request, Event>();
const cached = new WeakMap<Request, Map<string, { expires: number; value: Promise<number | undefined> }>>();

// publish only observed hook counts for the exact reviewed target
export function publishHookTrustStatus(target: LaunchSelectionTarget, kind: HookTrustKind, untrusted: number) {
  window.dispatchEvent(new CustomEvent(statusChanged, { detail: { key: JSON.stringify(target), kind, untrusted } }));
}

// refresh other exact-target observations after an explicit profile trust write
export function publishHookTrustCommit() {
  window.dispatchEvent(new Event(trustCommitted));
}

// share bounded status reads without issuing or invalidating trust reviews
function readStatus(request: Request, target: LaunchSelectionTarget, kind: HookTrustKind): Promise<number | undefined> {
  let entries = cached.get(request);
  // isolate caches by authenticated request function
  if (entries === undefined) {
    entries = new Map();
    cached.set(request, entries);
  }
  const key = JSON.stringify([target, kind]);
  const existing = entries.get(key);
  // deduplicate concurrent launch controls and short-lived flyouts
  if (existing !== undefined && existing.expires > Date.now()) return existing.value;
  const value = request('/api/launch/hooks/status', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target, kind })
  }).then(async response => {
    const payload = await response.json().catch(() => undefined) as { untrusted?: unknown } | undefined;
    return response.ok && Number.isSafeInteger(payload?.untrusted) && Number(payload?.untrusted) >= 0 ? Number(payload?.untrusted) : undefined;
  }).catch(() => undefined);
  // bound cache growth while switching workspace targets
  if (entries.size >= 128) entries.delete(entries.keys().next().value!);
  entries.set(key, { expires: Date.now() + 30_000, value });
  return value;
}

// observe hook attention for configured native agents in one launch target
export function useHookTrustStatus(request: Request | undefined, target: LaunchSelectionTarget | undefined, kinds: readonly string[]): Status {
  const [status, setStatus] = useState<Status>({});
  const key = JSON.stringify(target);
  const nativeKinds = kinds.filter(kind => kind === 'codex' || kind === 'omx') as HookTrustKind[];
  const kindsKey = nativeKinds.join(',');
  // retire old target observations and ignore their late responses
  useEffect(() => {
    let live = true;
    setStatus({});
    // absent targets cannot authorize native inventory reads
    if (request === undefined || target === undefined) return;
    const revisions = new Map<HookTrustKind, number>();
    // refresh only stale cached observations on focus or account changes
    const refresh = () => {
      // query each configured native kind independently
      for (const kind of nativeKinds) {
        const revision = revisions.get(kind) ?? 0;
        void readStatus(request, target, kind).then(untrusted => {
          // never overwrite a newer explicit review observation
          if (live && untrusted !== undefined && revision === (revisions.get(kind) ?? 0)) setStatus(current => ({ ...current, [kind]: untrusted }));
        });
      }
    };
    // apply exact-target review observations immediately
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ key: string; kind: HookTrustKind; untrusted: number }>).detail;
      // leave unrelated workspace controls untouched
      if (detail.key !== key) return;
      revisions.set(detail.kind, (revisions.get(detail.kind) ?? 0) + 1);
      cached.get(request)?.set(JSON.stringify([target, detail.kind]), { expires: Date.now() + 30_000, value: Promise.resolve(detail.untrusted) });
      setStatus(current => ({ ...current, [detail.kind]: detail.untrusted }));
    };
    // account changes require a new native profile observation
    const invalidate = (event: Event) => {
      // reject in-flight observations from the previous profile
      for (const kind of nativeKinds) revisions.set(kind, (revisions.get(kind) ?? 0) + 1);
      // share one invalidation across controls observing the same authenticated client
      if (invalidated.get(request) !== event) {
        invalidated.set(request, event);
        cached.delete(request);
      }
      refresh();
    };
    refresh();
    window.addEventListener(statusChanged, changed);
    window.addEventListener('focus', refresh);
    window.addEventListener('rac-launch-options-refresh', invalidate);
    window.addEventListener(trustCommitted, invalidate);
    return () => {
      live = false;
      window.removeEventListener(statusChanged, changed);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('rac-launch-options-refresh', invalidate);
      window.removeEventListener(trustCommitted, invalidate);
    };
  }, [request, key, kindsKey]);
  return status;
}
