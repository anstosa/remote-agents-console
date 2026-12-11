import { createHash } from 'node:crypto';
import { nativeCodexApproval, type CodexRpcNotification, type CodexServerRequest, type CodexRpcId } from './codex.js';
import { isObject } from './structured.js';

// bounded qualification evidence is independent of native raw request and answer payloads
export type StockOmxLifecycleObservation = Readonly<{
  kind: 'hook'; threadId: string; turnId: string; event: 'userPromptSubmit' | 'stop';
  phase: 'started' | 'completed'; runId: string; sourcePathDigest: string; displayOrder: number;
  status: 'running' | 'completed' | 'stopped' | 'failed';
}> | Readonly<{
  kind: 'turn'; threadId: string; turnId: string; status: 'completed' | 'failed' | 'interrupted'; errorAbsent: boolean;
}> | Readonly<{
  kind: 'approval'; threadId: string; turnId: string; itemId: string; requestId: CodexRpcId;
  questionId: string; method: 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval';
  preview: Readonly<{ kind: 'command'; commandDigest: string; cwdDigest: string }>
    | Readonly<{ kind: 'file'; changeKind: 'add' | 'delete' | 'update'; pathDigest: string; patchDigest: string }>;
}>;

export type StockOmxApprovalFilePreview = Readonly<{
  threadId: string; turnId: string; itemId: string; changeKind: 'add' | 'delete' | 'update'; pathDigest: string; patchDigest: string;
}>;

// preserve only bounded native identifiers, never executable or prompt text
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
}

// project actual stock plugin hook notices and terminal turns for the explicit qualification observer
export function stockOmxLifecycleObservation(notice: CodexRpcNotification, selectedThread: string | undefined): StockOmxLifecycleObservation | undefined {
  const params = isObject(notice.params) ? notice.params : undefined;
  // only the currently selected native thread can contribute evidence
  if (params === undefined || selectedThread === undefined || params.threadId !== selectedThread) return undefined;
  // terminal evidence contains no error details or native items
  if (notice.method === 'turn/completed') {
    const turn = isObject(params.turn) ? params.turn : undefined;
    if (!identifier(turn?.id) || turn.status !== 'completed' && turn.status !== 'failed' && turn.status !== 'interrupted') return undefined;
    return { kind: 'turn', threadId: selectedThread, turnId: turn.id, status: turn.status, errorAbsent: turn.error === null };
  }
  // no other native notification is eligible for this report
  if (notice.method !== 'hook/started' && notice.method !== 'hook/completed') return undefined;
  const run = isObject(params.run) ? params.run : undefined;
  const phase = notice.method === 'hook/started' ? 'started' : 'completed';
  // exact synchronous plugin commands only; hash private source coordinates
  if (!identifier(params.turnId) || run === undefined || !identifier(run.id)
      || run.eventName !== 'userPromptSubmit' && run.eventName !== 'stop'
      || run.source !== 'plugin' || run.handlerType !== 'command' || run.executionMode !== 'sync'
      || typeof run.sourcePath !== 'string' || !run.sourcePath.startsWith('/') || run.sourcePath.length > 4096
      || !Number.isSafeInteger(run.displayOrder) || (run.displayOrder as number) < 0
      || (phase === 'started' ? run.status !== 'running' : run.status !== 'completed' && run.status !== 'stopped' && run.status !== 'failed')) return undefined;
  return { kind: 'hook', threadId: selectedThread, turnId: params.turnId, event: run.eventName,
    phase, runId: run.id, sourcePathDigest: createHash('sha256').update(run.sourcePath).digest('hex'), displayOrder: run.displayOrder as number,
    status: run.status as Extract<StockOmxLifecycleObservation, { kind: 'hook' }>['status'] };
}


// hash an exact bounded native effect without retaining its command or file contents
function effectDigest(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit
    ? createHash('sha256').update(value).digest('hex') : undefined;
}

// capture the native item that precedes a file approval, not a transcript reconstruction
export function stockOmxApprovalFilePreview(notice: CodexRpcNotification, selectedThread: string | undefined): StockOmxApprovalFilePreview | undefined {
  const params = isObject(notice.params) ? notice.params : undefined;
  const item = isObject(params?.item) ? params.item : undefined;
  // only one exact pending file item in the selected turn can qualify
  if (notice.method !== 'item/started' || selectedThread === undefined || params?.threadId !== selectedThread
      || !identifier(params.turnId) || item?.type !== 'fileChange' || item.status !== 'inProgress'
      || !identifier(item.id) || !Array.isArray(item.changes) || item.changes.length !== 1) return undefined;
  const change = isObject(item.changes[0]) ? item.changes[0] : undefined;
  const changeKind = isObject(change?.kind) ? change.kind.type : undefined;
  const pathDigest = effectDigest(change?.path, 4096);
  const patchDigest = effectDigest(change?.diff, 4096);
  // hash only exact, nonempty path and patch values
  if (pathDigest === undefined || patchDigest === undefined || changeKind !== 'add' && changeKind !== 'delete' && changeKind !== 'update') return undefined;
  return { threadId: selectedThread, turnId: params.turnId, itemId: item.id, changeKind, pathDigest, patchDigest };
}

// correlate the real upstream request with its exact proposed effect before any operator response
export function stockOmxApprovalObservation(request: CodexServerRequest, selectedThread: string | undefined,
    questionId: string | undefined, filePreview?: StockOmxApprovalFilePreview): StockOmxLifecycleObservation | undefined {
  const native = nativeCodexApproval(request);
  const params = isObject(request.params) ? request.params : undefined;
  // only the reviewed one-shot native methods and selected thread can contribute evidence
  if (native === undefined || params === undefined || selectedThread === undefined || native.threadId !== selectedThread
      || !identifier(native.turnId) || !identifier(native.itemId) || questionId === undefined
      || !/^codex-question-[a-f0-9]{32}$/u.test(questionId)
      || !(identifier(request.id) || Number.isSafeInteger(request.id))) return undefined;
  const base = { kind: 'approval' as const, threadId: selectedThread, turnId: native.turnId,
    itemId: native.itemId, requestId: request.id, questionId };
  // one-shot command evidence never admits wider network or policy approval proposals
  if (request.method === 'item/commandExecution/requestApproval') {
    const commandDigest = effectDigest(params.command, 4096);
    const cwdDigest = effectDigest(params.cwd, 4096);
    if (commandDigest === undefined || cwdDigest === undefined || params.networkApprovalContext != null
        || params.proposedExecpolicyAmendment != null || params.proposedNetworkPolicyAmendments != null) return undefined;
    return { ...base, method: request.method, preview: { kind: 'command', commandDigest, cwdDigest } };
  }
  // file approval must have a matching actual native item, never a reason-only preview
  if (request.method !== 'item/fileChange/requestApproval' || filePreview?.threadId !== native.threadId
      || filePreview.turnId !== native.turnId || filePreview.itemId !== native.itemId) return undefined;
  return { ...base, method: request.method, preview: { kind: 'file', changeKind: filePreview.changeKind, pathDigest: filePreview.pathDigest, patchDigest: filePreview.patchDigest } };
}
