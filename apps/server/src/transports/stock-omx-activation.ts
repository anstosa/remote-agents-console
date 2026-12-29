import type { CodexRpcNotification } from './codex.js';
import { isObject, type StockOmxForkBoundary } from './structured.js';
import { createHash } from 'node:crypto';
import { stockOmxHistoryBaseline, verifyStockOmxOwnerEvidence, type StockOmxOwnerHostBaseline, type StockOmxOwnerHostObservation, type StockOmxOwnerReceipt } from './stock-omx-owner.js';

// identify native hook runs by their reviewed source and display position
export type StockOmxActivationHook = Readonly<{
  eventName: 'sessionStart' | 'preCompact' | 'postCompact';
  role: 'initializer' | 'stopper' | 'observer' | 'preCompact' | 'postCompact';
  source: string;
  sourcePath: string;
  displayOrder: number;
}>;

export type StockOmxActivationReceipt = Readonly<{
  schema: 'rac-stock-omx-activation/v1';
  threadId: string;
  turnId: string;
  restored: boolean;
  sessionStartCompleted: true;
  stopperStopped: true;
  terminalTurn: 'completed-empty' | 'completed-native-compaction-only';
  compactionItemIds: readonly string[];
  ordinaryPromptAdmissions: 0;
  operatorCallbacks: 0;
}>;

export const stockOmxActivationInput = 'RAC visible no-model initialization; this startup input must be stopped before inference.';
const stopText = 'RAC visible no-model initialization complete';
const maxActivationEvents = 256;

// the host proof callback owns exact reviewed inventory/birth/lineage and durable persistence
export type StockOmxActivation = Readonly<{
  prepare(threadId: string, restored: boolean, request: (method: string, params?: unknown) => Promise<unknown>): Promise<readonly StockOmxActivationHook[]>;
  prove(receipt: StockOmxActivationReceipt, request: (method: string, params?: unknown) => Promise<unknown>, beforePersist?: () => Promise<void>): Promise<boolean>;
  reattach(threadId: string): Promise<boolean>;
}>;

export type StockOmxReviewedInventory = Readonly<{
  fingerprint: string;
  contentFingerprint: string;
  dimensions: Readonly<Record<string, string>>;
  hashRows: readonly Readonly<{ key: string; eventName: string; currentHash: string }>[];
  authorityRows: readonly Readonly<Record<string, unknown>>[];
  hooks: readonly StockOmxActivationHook[];
}>;

const reviewedInventoryFields = [
  'key', 'eventName', 'matcher', 'command', 'currentHash', 'trustStatus', 'source', 'sourcePath',
  'handlerType', 'async', 'displayOrder', 'timeoutSec', 'enabled', 'isManaged', 'pluginId',
] as const;
const reviewedInventoryFieldLabels = {
  key: 'key', eventName: 'event_name', matcher: 'matcher', command: 'command', currentHash: 'current_hash',
  trustStatus: 'trust_status', source: 'source', sourcePath: 'source_path', handlerType: 'handler_type',
  async: 'async', displayOrder: 'display_order', timeoutSec: 'timeout_sec', enabled: 'enabled',
  isManaged: 'is_managed', pluginId: 'plugin_id',
} as const satisfies Record<typeof reviewedInventoryFields[number], string>;

// hash one fixed native row field without retaining its private value in diagnostics
function inventoryDimensions(rows: readonly Record<string, unknown>[]): Readonly<Record<string, string>> {
  return Object.fromEntries(reviewedInventoryFields.map(field => {
    const values = rows.map(row => [row.key, row[field]]).sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    return [field, createHash('sha256').update(canonical(values)).digest('hex')];
  }));
}

// reduce an authority-hash mismatch to its fixed event and component relationship
function inventoryHashDrift(reviewed: StockOmxReviewedInventory, current: StockOmxReviewedInventory): readonly Readonly<{ label: string; code: string }>[] {
  const eventLabels = new Map([
    ['sessionStart', 'session_start'], ['userPromptSubmit', 'user_prompt_submit'], ['preCompact', 'pre_compact'],
    ['postCompact', 'post_compact'], ['stop', 'stop'], ['sessionEnd', 'session_end'],
  ]);
  const eventCodes = new Map([
    ['sessionStart', 'ss'], ['userPromptSubmit', 'up'], ['preCompact', 'pc'], ['postCompact', 'oc'],
    ['stop', 'st'], ['sessionEnd', 'se'],
  ]);
  const componentCodes = new Map([
    ['all', 'aa'], ['content_omitted', 'co'], ['declaration_omitted', 'do'], ['content_added', 'ca'],
    ['declaration_added', 'da'], ['content', 'cc'], ['declaration', 'dd'],
  ]);
  const expected = new Map(reviewed.hashRows.map(row => [row.key, row]));
  const results = new Map<string, string>();
  // keys are already an independently matched dimension before this comparison
  for (const row of current.hashRows) {
    const earlier = expected.get(row.key);
    if (earlier === undefined || earlier.currentHash === row.currentHash) continue;
    const before = earlier.currentHash.split('/');
    const after = row.currentHash.split('/');
    let component = 'all';
    // name exact representation/component relationships without revealing either digest
    if (before.length === 2 && after.length === 1 && after[0] === before[0]) component = 'content_omitted';
    else if (before.length === 2 && after.length === 1 && after[0] === before[1]) component = 'declaration_omitted';
    else if (before.length === 1 && after.length === 2 && before[0] === after[0]) component = 'content_added';
    else if (before.length === 1 && after.length === 2 && before[0] === after[1]) component = 'declaration_added';
    else if (before.length === 2 && after.length === 2 && before[0] === after[0]) component = 'content';
    else if (before.length === 2 && after.length === 2 && before[1] === after[1]) component = 'declaration';
    const label = `${eventLabels.get(row.eventName) ?? 'other'}_${component}`;
    results.set(label, `${eventCodes.get(row.eventName) ?? 'xx'}${componentCodes.get(component)!}`);
  }
  return [...results].sort(([left], [right]) => left.localeCompare(right)).map(([label, code]) => ({ label, code }));
}

// accept only Codex's source-defined runtime omission of an already reviewed plugin content hash
function sameRuntimeInventoryAuthority(reviewed: StockOmxReviewedInventory, current: StockOmxReviewedInventory): boolean {
  if (reviewed.authorityRows.length !== current.authorityRows.length) return false;
  // native execution order and every non-hash byte remain exact
  for (let index = 0; index < reviewed.authorityRows.length; index += 1) {
    const expected = reviewed.authorityRows[index]!;
    const observed = current.authorityRows[index]!;
    if (expected.key !== observed.key) return false;
    const expectedHash = expected.currentHash;
    const observedHash = observed.currentHash;
    const expectedWithoutHash = { ...expected, currentHash: undefined };
    const observedWithoutHash = { ...observed, currentHash: undefined };
    if (canonical(expectedWithoutHash) !== canonical(observedWithoutHash)) return false;
    if (expectedHash === observedHash) continue;
    // runtime plugin discovery retains the approved declaration and verifies content at execution
    if (expected.source !== 'plugin' || observed.source !== 'plugin' || expected.trustStatus !== 'trusted' || observed.trustStatus !== 'trusted'
        || expected.isManaged !== false || observed.isManaged !== false
        || typeof expected.pluginId !== 'string' || expected.pluginId.length === 0 || expected.pluginId !== observed.pluginId
        || typeof expectedHash !== 'string' || typeof observedHash !== 'string') return false;
    const components = expectedHash.split('/');
    if (components.length !== 2 || observedHash !== components[0]
        || !/^sha256:[a-f0-9]{64}$/u.test(components[0]!) || !/^sha256:[a-f0-9]{64}$/u.test(components[1]!)) return false;
  }
  return true;
}

// canonicalize every bounded native inventory field, not just command text or display order
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

// bind a live hook inventory to an independently reviewed exact native configuration
export function stockOmxTrustedInventory(value: unknown, cwd: string, commands: Readonly<{ initializer: string; stopper: string }>): StockOmxReviewedInventory | undefined {
  const entries = isObject(value) && Array.isArray(value.data) ? value.data : [];
  const entry = entries.length === 1 && isObject(entries[0]) ? entries[0] : undefined;
  // incomplete discovery, hook-load warnings and extra workspace entries fail closed
  if (entry?.cwd !== cwd || !Array.isArray(entry.errors) || entry.errors.length !== 0 || !Array.isArray(entry.warnings) || entry.warnings.length !== 0 || !Array.isArray(entry.hooks) || entry.hooks.length > 256) return undefined;
  const keys = new Set<string>();
  const hooks: StockOmxActivationHook[] = [];
  const rows: Record<string, unknown>[] = [];
  // retain the exact declaration identity of every lifecycle handler that could run here
  for (const row of entry.hooks) {
    if (!isObject(row) || typeof row.key !== 'string' || keys.has(row.key) || typeof row.currentHash !== 'string' || !/^sha256:[a-f0-9]{64}(?:\/sha256:[a-f0-9]{64})?$/u.test(row.currentHash) || typeof row.eventName !== 'string' || typeof row.enabled !== 'boolean') return undefined;
    keys.add(row.key);
    rows.push(row);
    if (!row.enabled) continue;
    // a native managed row is only accepted when the full reviewed inventory also binds it
    if (row.trustStatus !== 'trusted' && !(row.isManaged === true && row.trustStatus === 'managed')) return undefined;
    if (row.eventName !== 'sessionStart' && row.eventName !== 'preCompact' && row.eventName !== 'postCompact') continue;
    if (row.handlerType !== 'command' || row.async !== false || typeof row.command !== 'string' || typeof row.source !== 'string' || typeof row.sourcePath !== 'string' || !row.sourcePath.startsWith('/') || typeof row.displayOrder !== 'number' || !Number.isSafeInteger(row.displayOrder)) return undefined;
    let role: StockOmxActivationHook['role'];
    if (row.eventName === 'sessionStart') {
      role = row.command === commands.initializer ? 'initializer' : row.command === commands.stopper ? 'stopper' : 'observer';
      // the fixed stopper must apply to every native root startup and fail closed
      if (role === 'stopper' && (row.matcher !== 'startup|resume|clear' || row.timeoutSec !== 10)) return undefined;
    } else role = row.eventName;
    hooks.push({ eventName: row.eventName, role, source: row.source, sourcePath: row.sourcePath, displayOrder: row.displayOrder });
  }
  // no fingerprint of a partial or unrecognized startup set can qualify an owner
  if (hooks.filter(hook => hook.role === 'initializer').length !== 1 || hooks.filter(hook => hook.role === 'stopper').length !== 1) return undefined;
  const bytes = canonical(entry.hooks);
  if (Buffer.byteLength(bytes) > 512 * 1024) return undefined;
  // thread-scoped inventory may reorder rows but cannot change any reviewed row bytes
  const contentBytes = canonical([...rows].sort((left, right) => (left.key as string).localeCompare(right.key as string)));
  return {
    fingerprint: createHash('sha256').update(bytes).digest('hex'),
    contentFingerprint: createHash('sha256').update(contentBytes).digest('hex'),
    dimensions: inventoryDimensions(rows),
    hashRows: rows.map(row => ({ key: row.key as string, eventName: row.eventName as string, currentHash: row.currentHash as string })), hooks,
    authorityRows: rows.map(row => ({ ...row })),
  };
}

// combine the reviewed live wire effect with independent host owner evidence
export function bindStockOmxOwnerActivation(options: Readonly<{
  cwd: string;
  stateRoot: string;
  commands: Readonly<{ initializer: string; stopper: string }>;
  reviewed: StockOmxReviewedInventory;
  baseline(): Promise<StockOmxOwnerHostBaseline>;
  observation(baseline: StockOmxOwnerHostBaseline, threadId: string): Promise<StockOmxOwnerHostObservation>;
  persist(receipt: StockOmxOwnerReceipt): Promise<boolean>;
  reattach(threadId: string): Promise<boolean>;
}>): StockOmxActivation {
  let baseline: StockOmxOwnerHostBaseline | undefined;
  let selectedThread: string | undefined;
  let restored = false;
  let attempted = false;
  let proofAttempted = false;
  // inspect the exact loaded thread rather than accepting a profile-wide approximation
  const readInventory = async (threadId: string, request: (method: string, params?: unknown) => Promise<unknown>, diagnose?: (stage: string) => void): Promise<StockOmxReviewedInventory> => {
    const current = stockOmxTrustedInventory(await request('hooks/list', { threadId }), options.cwd, options.commands);
    // malformed or incomplete thread inventory cannot be compared with the reviewed profile
    if (current === undefined) {
      diagnose?.('inventory_shape');
      throw new Error('Stock OMX reviewed hook inventory changed');
    }
    // only the source-defined trusted-plugin runtime representation may differ from reviewed wire bytes
    if (current.fingerprint !== options.reviewed.fingerprint && !sameRuntimeInventoryAuthority(options.reviewed, current)) {
      if (current.contentFingerprint === options.reviewed.contentFingerprint) diagnose?.('inventory_order');
      else {
        const changed = reviewedInventoryFields.filter(field => current.dimensions[field] !== options.reviewed.dimensions[field]);
        // emit every fixed differing field name in one run without any field value
        for (const field of changed) console.warn(`[native stock OMX owner field] ${reviewedInventoryFieldLabels[field]}`);
        // currentHash remains authoritative; report only component relationships for source diagnosis
        if (changed.length === 1 && changed[0] === 'currentHash') {
          const hashDrift = inventoryHashDrift(options.reviewed, current);
          // repeat each fixed class on the retained owner channel for disposable diagnosis
          for (const drift of hashDrift) {
            console.warn(`[native stock OMX owner hash] ${drift.label}`);
          }
          diagnose?.(hashDrift.length === 0 ? 'inventory_hash_unresolved' : `inventory_hash_codes_${hashDrift.map(drift => drift.code).join('')}`);
        } else {
          diagnose?.(changed.length === 0 ? 'inventory_metadata_other' : 'inventory_fields');
        }
      }
      throw new Error('Stock OMX reviewed hook inventory changed');
    }
    // projected execution identity remains an independent exact check
    if (canonical(current.hooks) !== canonical(options.reviewed.hooks)) {
      diagnose?.('inventory_execution');
      throw new Error('Stock OMX reviewed hook inventory changed');
    }
    return current;
  };
  return {
    // a given wrapper has exactly one activation attempt and selected conversation
    async prepare(threadId, isRestored, request) {
      let stage = 'guard';
      try {
        // one wrapper cannot prepare more than one owner
        if (attempted || selectedThread !== undefined) throw new Error('Stock OMX owner activation already attempted');
        attempted = true;
        selectedThread = threadId;
        restored = isRestored;
        stage = 'inventory_request';
        const inventory = await readInventory(threadId, request, current => { stage = current; });
        stage = 'baseline';
        baseline = await options.baseline();
        stage = 'scope';
        // host capture must return the same generated root and workspace
        if (baseline.workspace !== options.cwd || baseline.stateRoot !== options.stateRoot) throw new Error('Stock OMX host baseline scope changed');
        return inventory.hooks;
      } catch (error) {
        // qualification receives only one fixed content-free preparation dimension
        console.warn(`[native stock OMX owner] prepare_${stage}`);
        throw error;
      }
    },
    // prove the stopped activation before publishing its owner
    async prove(activation, request, beforePersist) {
      let stage = 'guard';
      try {
        // never replace or synthesize the pre-turn observation after the native effect
        if (proofAttempted || baseline === undefined || activation.threadId !== selectedThread || activation.restored !== restored) return false;
        proofAttempted = true;
        stage = 'inventory';
        await readInventory(activation.threadId, request);
        stage = 'observation';
        const host = await options.observation(baseline, activation.threadId);
        stage = 'verify';
        const expected = {
          ownerId: baseline.before.value.session_id, threadId: activation.threadId, turnId: activation.turnId,
          workspace: options.cwd, stateRoot: options.stateRoot, uid: baseline.uid, wrapper: baseline.wrapper,
          child: baseline.child, ...(baseline.containment === undefined ? {} : { containment: baseline.containment }),
          historyBaseline: stockOmxHistoryBaseline(baseline)
        };
        const verified = verifyStockOmxOwnerEvidence(expected, { ...host, activation });
        // an incomplete owner cannot authorize teardown
        if (!verified.ok) {
          console.warn('[native stock OMX owner] prove_verify');
          return false;
        }
        // discard temporary session settings before committing the owner
        if (beforePersist !== undefined) {
          stage = 'before_persist';
          await beforePersist();
          const current = await options.observation(baseline, activation.threadId);
          const retained = verifyStockOmxOwnerEvidence(expected, { ...current, activation });
          // recheck exact owner evidence after the native unload
          if (!retained.ok || canonical(retained.receipt) !== canonical(verified.receipt)) return false;
        }
        stage = 'persist';
        // persist exact native evidence before publishing the normal ready report
        const persisted = await options.persist(verified.receipt);
        if (!persisted) console.warn('[native stock OMX owner] prove_persist');
        return persisted;
      } catch (error) {
        // qualification receives only one fixed content-free proof dimension
        console.warn(`[native stock OMX owner] prove_${stage}`);
        throw error;
      }
    },
    reattach: options.reattach,
  };
}

export type StockOmxForkReceipt = Readonly<StockOmxForkBoundary & { childThreadId: string }>;
export type StockOmxForkCreatorIdentity = Readonly<{
  stateRoot: string;
  ownerId: string;
  wrapper: StockOmxOwnerReceipt['wrapper'];
  child: StockOmxOwnerReceipt['child'];
}>;
export type StockOmxForkCreatorRetirement = Readonly<StockOmxForkCreatorIdentity & {
  schema: 'rac-stock-omx-fork-creator-retirement/v1';
  shutdown: 'stdin-eof';
  returnCode: 0;
  sessionEndObserved: true;
  wrapperExited: true;
  childExited: true;
  remainingDescendants: 0;
}>;

const nativeThreadId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const maxForkCatalogPages = 8;
const maxForkCandidates = 64;

// reduce one native response to the exact root-fork lineage selected by the source boundary
function forkReceipt(value: unknown, boundary: StockOmxForkBoundary, workspace: string): StockOmxForkReceipt | undefined {
  const child = isObject(value) && isObject(value.thread) ? value.thread : isObject(value) ? value : undefined;
  // forkedFromId is the native root-fork lineage, not a subagent parent marker
  if (child === undefined || typeof child.id !== 'string' || !nativeThreadId.test(child.id) || child.id === boundary.sourceThreadId
      || child.sessionId !== child.id || child.forkedFromId !== boundary.sourceThreadId || child.parentThreadId !== null
      || child.ephemeral !== false || child.cwd !== workspace || !Array.isArray(child.turns)
      || child.turns.length === 0 || child.turns.length > 2_048) return undefined;
  const last = child.turns.at(-1);
  // no later or in-progress item can be included in the selected child frontier
  if (!isObject(last) || last.id !== boundary.lastTurnId
      || !['completed', 'interrupted', 'failed'].includes(typeof last.status === 'string' ? last.status : '')) return undefined;
  return { ...boundary, childThreadId: child.id };
}

// enumerate every exact child at the boundary through complete bounded native catalog pages
export async function catalogStockOmxForks(
  boundary: StockOmxForkBoundary,
  workspace: string,
  request: (method: string, params?: unknown) => Promise<unknown>,
): Promise<readonly StockOmxForkReceipt[] | undefined> {
  const candidateIds = new Set<string>();
  // archived and active scopes are disjoint and both are required for complete recovery
  for (const archived of [false, true]) {
    let cursor: string | undefined;
    const cursors = new Set<string>();
    let complete = false;
    // pagination is finite so an incomplete native catalog cannot become recovery authority
    for (let page = 0; page < maxForkCatalogPages; page += 1) {
      const value = await request('thread/list', {
        archived, currentAccountOnly: true, cwd: workspace, limit: 100, useStateDbOnly: true,
        sortKey: 'created_at', sortDirection: 'asc', ...(cursor === undefined ? {} : { cursor }),
      });
      const response = isObject(value) ? value : undefined;
      // malformed, oversized or cyclic pages fail without returning a partial baseline
      if (!Array.isArray(response?.data) || response.data.length > 100
          || response.nextCursor !== undefined && response.nextCursor !== null
            && (typeof response.nextCursor !== 'string' || response.nextCursor.length === 0 || response.nextCursor.length > 4_096)) return undefined;
      // list metadata narrows reads to root children of this exact source
      for (const row of response.data) {
        if (!isObject(row) || row.forkedFromId !== boundary.sourceThreadId) continue;
        // duplicate catalog rows or excessive sibling forks make recovery ambiguous
        if (typeof row.id !== 'string' || !nativeThreadId.test(row.id) || candidateIds.has(row.id)
            || candidateIds.size >= maxForkCandidates) return undefined;
        candidateIds.add(row.id);
      }
      // an absent cursor proves this archive scope complete
      if (response.nextCursor === undefined || response.nextCursor === null) { complete = true; break; }
      // repeated cursors never prove completion
      if (cursors.has(response.nextCursor)) return undefined;
      cursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
    // exhausting the fixed page bound refuses recovery
    if (!complete) return undefined;
  }
  const receipts: StockOmxForkReceipt[] = [];
  // exact reads bind each summary to the requested settled source frontier
  for (const threadId of [...candidateIds].sort()) {
    const value = await request('thread/read', { threadId, includeTurns: true });
    const child = isObject(value) && isObject(value.thread) ? value.thread : undefined;
    // a malformed summary-selected child makes the supposedly complete baseline unusable
    if (child === undefined || child.id !== threadId || child.sessionId !== threadId
        || child.forkedFromId !== boundary.sourceThreadId || child.parentThreadId !== null
        || child.ephemeral !== false || child.cwd !== workspace || !Array.isArray(child.turns)
        || child.turns.length === 0 || child.turns.length > 2_048) return undefined;
    const receipt = forkReceipt(value, boundary, workspace);
    // unrelated source children at another boundary are excluded from this baseline
    if (receipt !== undefined) receipts.push(receipt);
  }
  return receipts;
}

// create the child in a separate short-lived wrapper and retire its writer before admission
export async function createStockOmxFork(
  boundary: StockOmxForkBoundary, workspace: string,
  creator: Readonly<{
    identity: StockOmxForkCreatorIdentity;
    request(method: string, params?: unknown): Promise<unknown>;
    stage(): Promise<boolean>;
    arm(baselineThreadIds: readonly string[]): Promise<boolean>;
    persist(receipt: StockOmxForkReceipt): Promise<boolean>;
    close(): Promise<StockOmxForkCreatorRetirement | undefined>;
  }>,
): Promise<StockOmxForkReceipt | undefined> {
  let result: StockOmxForkReceipt | undefined;
  try {
    // the source holder supplies the exact settled boundary; never accept caller paths or flags
    if (!nativeThreadId.test(boundary.sourceThreadId) || !boundary.lastTurnId || boundary.lastTurnId.length > 160 || !workspace.startsWith('/')) return undefined;
    // creator cleanup identity is durable before even read-only native catalog work begins
    if (!await creator.stage()) return undefined;
    const catalog = await catalogStockOmxForks(boundary, workspace, creator.request);
    // incomplete catalog evidence cannot arm an effect
    if (catalog === undefined) return undefined;
    const baseline = catalog.map(receipt => receipt.childThreadId);
    // the native effect is forbidden until its complete pre-effect catalog is durable
    if (!await creator.arm(baseline)) return undefined;
    result = forkReceipt(await creator.request('thread/fork', {
      threadId: boundary.sourceThreadId, lastTurnId: boundary.lastTurnId,
    }), boundary, workspace);
    // creator retirement cannot erase the exact server-returned child
    if (result !== undefined && !await creator.persist(result)) result = undefined;
  } finally {
    // an unknown close never permits a second native writer to resume the child
    const retired = await creator.close();
    if (retired === undefined || retired.schema !== 'rac-stock-omx-fork-creator-retirement/v1' || retired.stateRoot !== creator.identity.stateRoot || retired.ownerId !== creator.identity.ownerId || canonical(retired.wrapper) !== canonical(creator.identity.wrapper) || canonical(retired.child) !== canonical(creator.identity.child) || retired.shutdown !== 'stdin-eof' || retired.returnCode !== 0 || retired.sessionEndObserved !== true || retired.wrapperExited !== true || retired.childExited !== true || retired.remainingDescendants !== 0) throw new Error('Stock OMX fork creator retirement is unproved');
  }
  return result;
}

// accept only an exact completed startup turn and reviewed synchronous hook runs
export function verifyStockOmxActivation(
  threadId: string, turnId: string, restored: boolean, hooks: readonly StockOmxActivationHook[],
  notices: readonly CodexRpcNotification[], diagnose?: (stage: string) => void,
): StockOmxActivationReceipt | undefined {
  // retain only a fixed verifier stage while returning the same fail-closed result
  const fail = (stage: string): undefined => { diagnose?.(stage); return undefined; };
  const identities = new Map<string, StockOmxActivationHook>();
  const key = (event: string, source: string, path: string, order: number): string => JSON.stringify([event, source, path, order]);
  // reject ambiguous or incomplete reviewed inventory before looking at observed runs
  for (const hook of hooks) {
    const roleMatches = hook.eventName === 'sessionStart' ? hook.role === 'initializer' || hook.role === 'stopper' || hook.role === 'observer' : hook.role === hook.eventName;
    const id = key(hook.eventName, hook.source, hook.sourcePath, hook.displayOrder);
    if (!roleMatches || !hook.source || !hook.sourcePath.startsWith('/') || !Number.isSafeInteger(hook.displayOrder) || hook.displayOrder < 0 || identities.has(id)) return fail('reviewed_identity');
    identities.set(id, hook);
  }
  if (hooks.length > 32 || hooks.filter(hook => hook.role === 'initializer').length !== 1 || hooks.filter(hook => hook.role === 'stopper').length !== 1 || notices.length > maxActivationEvents) return fail('reviewed_count');
  const running = new Map<string, { hook: StockOmxActivationHook; id: string }>();
  const settledSession = new Set<string>();
  const finishedCompactions = new Set<string>();
  const preHooks = hooks.filter(hook => hook.role === 'preCompact').length;
  const postHooks = hooks.filter(hook => hook.role === 'postCompact').length;
  const settledPre = new Set<string>();
  const settledPost = new Set<string>();
  let compactionPhase: 'pre' | 'item' | 'post' = 'pre';
  let compactionItem: string | undefined;
  let started = false;
  let completed = false;
  let sessionPhase = false;
  // one compaction cycle must settle its own item and hooks before another can start
  const finishCompaction = (): void => {
    compactionPhase = 'pre';
    compactionItem = undefined;
    settledPre.clear();
    settledPost.clear();
  };
  // validate in native order, never count a later diagnostic as ownership evidence
  for (const notice of notices) {
    const params = isObject(notice.params) ? notice.params : undefined;
    // retain only a bounded public method name when a notice is outside the selected thread
    if (params === undefined || params.threadId !== threadId) {
      const method = /^[A-Za-z0-9_/.-]{1,40}$/u.test(notice.method) ? notice.method.replace(/[^A-Za-z0-9]+/gu, '_').toLowerCase() : 'unknown';
      const scope = params === undefined ? 'params' : params.threadId === undefined ? 'global' : 'foreign';
      return fail(`notice_scope_${scope}_${method}`);
    }
    if (notice.method === 'thread/status/changed') {
      const status = isObject(params.status) ? params.status : undefined;
      if (status?.type !== 'idle' && (status?.type !== 'active' || !Array.isArray(status.activeFlags) || status.activeFlags.length !== 0)) return fail('status_shape');
      continue;
    }
    // nothing other than the passive status may follow the exact terminal turn
    if (completed) return fail('after_complete');
    if (notice.method === 'turn/started' || notice.method === 'turn/completed') {
      const turn = isObject(params.turn) ? params.turn : undefined;
      if (turn?.id !== turnId || !Array.isArray(turn.items)) return fail('turn_shape');
      if (notice.method === 'turn/started') {
        if (started || turn.status !== 'inProgress' || turn.items.length !== 0) return fail('turn_start');
        started = true;
      } else {
        // no ordinary input or model output can be hidden in the returned turn items
        if (!started || running.size !== 0 || compactionPhase !== 'pre' || settledPre.size !== 0 || settledSession.size !== hooks.filter(hook => hook.eventName === 'sessionStart').length || turn.status !== 'completed' || turn.error != null) return fail('turn_complete');
        const terminalItems = new Set<string>();
        for (const item of turn.items) {
          if (!isObject(item) || item.type !== 'contextCompaction' || typeof item.id !== 'string' || !finishedCompactions.has(item.id) || terminalItems.has(item.id)) return fail('terminal_item');
          terminalItems.add(item.id);
        }
        completed = true;
      }
      continue;
    }
    if (!started || params.turnId !== turnId) return fail('before_start');
    if (notice.method === 'thread/tokenUsage/updated') {
      const usage = isObject(params.tokenUsage) ? params.tokenUsage : undefined;
      const last = isObject(usage?.last) ? usage.last : undefined;
      // stock compaction recomputes usage before completing its native context item
      if (!restored || sessionPhase || compactionPhase !== 'item' || typeof last?.totalTokens !== 'number' || !Number.isSafeInteger(last.totalTokens) || last.totalTokens < 0) return fail('token_usage');
      continue;
    }
    if (notice.method === 'hook/started' || notice.method === 'hook/completed') {
      const run = isObject(params.run) ? params.run : undefined;
      if (run === undefined || typeof run.eventName !== 'string' || typeof run.source !== 'string' || typeof run.sourcePath !== 'string' || typeof run.displayOrder !== 'number' || typeof run.id !== 'string' || !run.id || run.handlerType !== 'command' || run.executionMode !== 'sync' || run.scope !== 'thread') return fail('hook_shape');
      const identity = key(run.eventName, run.source, run.sourcePath, run.displayOrder);
      const hook = identities.get(identity);
      if (hook === undefined) return fail('hook_identity');
      if (hook.eventName === 'sessionStart') {
        // any compaction must be settled before native SessionStart begins
        if (compactionPhase !== 'pre' || settledPre.size !== 0 || [...running.values()].some(entry => entry.hook.eventName !== 'sessionStart') || settledSession.has(identity)) return fail('hook_phase_session');
        sessionPhase = true;
      } else {
        // counters alone cannot prove which compaction produced the hook effect
        if (!restored || sessionPhase || hook.role === 'preCompact' && (compactionPhase !== 'pre' || settledPre.has(identity)) || hook.role === 'postCompact' && (compactionPhase !== 'post' || settledPost.has(identity))) return fail('hook_phase_compact');
      }
      if (notice.method === 'hook/started') {
        if (running.has(identity) || [...running.values()].some(entry => entry.id === run.id) || run.status !== 'running') return fail('hook_start');
        running.set(identity, { hook, id: run.id });
      } else {
        const active = running.get(identity);
        if (active?.id !== run.id || run.status !== (hook.role === 'stopper' ? 'stopped' : 'completed')) return fail('hook_complete');
        if (hook.role === 'stopper' && (!Array.isArray(run.entries) || !run.entries.some(entry => isObject(entry) && entry.kind === 'stop' && entry.text === stopText))) return fail('hook_stop');
        running.delete(identity);
        if (hook.eventName === 'sessionStart') settledSession.add(identity);
        else if (hook.role === 'preCompact') settledPre.add(identity);
        else {
          settledPost.add(identity);
          if (settledPost.size === postHooks && running.size === 0) finishCompaction();
        }
      }
      continue;
    }
    if (notice.method === 'item/started' || notice.method === 'item/completed') {
      const item = isObject(params.item) ? params.item : undefined;
      // the narrow exception is only an actual native compaction of restored history
      if (!restored || sessionPhase || item?.type !== 'contextCompaction' || typeof item.id !== 'string' || !item.id) return fail('item_shape');
      if (notice.method === 'item/started') {
        if (compactionPhase !== 'pre' || settledPre.size !== preHooks || running.size !== 0 || finishedCompactions.has(item.id)) return fail('item_start');
        compactionItem = item.id;
        compactionPhase = 'item';
      } else {
        if (compactionPhase !== 'item' || compactionItem !== item.id || running.size !== 0) return fail('item_complete');
        finishedCompactions.add(item.id);
        compactionPhase = 'post';
        if (postHooks === 0) finishCompaction();
      }
      continue;
    }
    return fail('notice_method');
  }
  // a restored compaction must have the exact reviewed pre/post hook observations if configured
  const count = finishedCompactions.size;
  if (!completed || compactionPhase !== 'pre' || settledPre.size !== 0 || settledPost.size !== 0) return fail('terminal_state');
  return { schema: 'rac-stock-omx-activation/v1', threadId, turnId, restored, sessionStartCompleted: true,
    stopperStopped: true, terminalTurn: count === 0 ? 'completed-empty' : 'completed-native-compaction-only',
    compactionItemIds: [...finishedCompactions], ordinaryPromptAdmissions: 0, operatorCallbacks: 0 };
}
