import { useEffect } from 'react';
import { agentKinds } from './launch-profile.js';
import { reconcileSystemUpdateSnapshot } from './notification-coordinator.js';

const updateSlots = new Set(['rac', ...agentKinds.map(kind => `agent:${kind}`)]);
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const reconcileIntervalMs = 60_000;
type SnapshotSlot = { slot: string; revision: number; targetId?: string };
type UpdateSnapshot = { schemaVersion: 1; epoch: string; slots: SnapshotSlot[] };

// decode the server's bounded content free update snapshot
function validatedSnapshot(raw: string): UpdateSnapshot | undefined {
  // keep the worker message within its request budget
  if (raw.length > 8_192) return undefined;
  const value: unknown = JSON.parse(raw);
  // reject malformed snapshots before messaging the worker
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const snapshot = value as Partial<UpdateSnapshot>;
  // accept only known schemas and bounded slot arrays
  if (snapshot.schemaVersion !== 1 || typeof snapshot.epoch !== 'string' || !uuidV4.test(snapshot.epoch) || !Array.isArray(snapshot.slots) || snapshot.slots.length > updateSlots.size) return undefined;
  const slots: SnapshotSlot[] = [];
  const seen = new Set<string>();
  // forward only allowlisted identity fields
  for (const item of snapshot.slots) {
    // reject duplicate and unknown slots
    if (item === null || typeof item !== 'object' || !updateSlots.has(item.slot) || seen.has(item.slot)) return undefined;
    // accept only ordered revisions and UUID targets
    if (!Number.isSafeInteger(item.revision) || item.revision <= 0 || item.targetId !== undefined && (typeof item.targetId !== 'string' || !uuidV4.test(item.targetId))) return undefined;
    seen.add(item.slot);
    slots.push({ slot: item.slot, revision: item.revision, ...(item.targetId === undefined ? {} : { targetId: item.targetId }) });
  }
  return { schemaVersion: 1, epoch: snapshot.epoch, slots };
}

// reconcile displayed updates from the authenticated server without creating alerts
export function useSystemUpdateReconciliation(request: (url: string, init?: RequestInit, observeReachability?: boolean) => Promise<Response>, authenticated: boolean, reconnectAttempt: number, recheckRevision = 0): void {
  // keep one cancellable refresh owner per authenticated console lifetime
  useEffect(() => {
    // wait for a session and a worker surface
    if (!authenticated || !('serviceWorker' in navigator) || typeof navigator.serviceWorker.addEventListener !== 'function') return;
    const workers = navigator.serviceWorker;
    let active = true;
    let running: AbortController | undefined;
    let refreshAgain = false;
    // coalesce polls and worker hints behind the current request
    const refresh = async () => {
      // ignore work after unmount
      if (!active) return;
      // follow current work with at most one recheck
      if (running !== undefined) { refreshAgain = true; return; }
      const operation = new AbortController();
      running = operation;
      // fence replies after authentication or worker ownership changes
      const isCurrent = () => active && running === operation && !operation.signal.aborted;
      try {
        const response = await request('/api/notifications/updates', { cache: 'no-store', signal: AbortSignal.any([operation.signal, AbortSignal.timeout(8_000)]) }, false);
        // ignore failed or obsolete reads
        if (!response.ok || !isCurrent()) return;
        const snapshot = validatedSnapshot(await response.text());
        // recheck authority after parsing the body
        if (snapshot !== undefined && isCurrent()) await reconcileSystemUpdateSnapshot(snapshot, isCurrent);
      } catch {
        // preserve visible notices when no current snapshot is available
      } finally {
        // release only this exact read
        if (running === operation) running = undefined;
        const repeat = refreshAgain;
        refreshAgain = false;
        // consume one pending refresh when the current read finishes
        if (repeat && active) void refresh();
      }
    };
    // retry once on activation if the initial worker lookup ran early
    const onController = () => { void refresh(); };
    // check stale relevance when a new update push reaches the worker
    const onMessage = (event: MessageEvent) => {
      // ignore untrusted and unrelated worker messages
      if (event.source === workers.controller && event.data?.type === 'rac-system-update-displayed') void refresh();
    };
    // avoid polling a background page unless a push asks for reconciliation
    const onVisible = () => {
      // resume against the current server snapshot
      if (document.visibilityState === 'visible') void refresh();
    };
    workers.addEventListener('controllerchange', onController);
    workers.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    const timer = window.setInterval(onVisible, reconcileIntervalMs);
    void refresh();
    // reject stale responses and revoke the previous page owner on reconnect
    return () => {
      active = false;
      running?.abort();
      window.clearInterval(timer);
      workers.removeEventListener('controllerchange', onController);
      workers.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [authenticated, reconnectAttempt, request, recheckRevision]);
}
