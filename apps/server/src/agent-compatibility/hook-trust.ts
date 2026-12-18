import { createHash, randomUUID } from 'node:crypto';
import type { NativeQuestionKind, NativeQuestionLaunchContext } from './contracts.js';
import { compatibilityDigest, parseNativeQuestionLaunchContext } from './manifest.js';

const maximumOutstandingReviews = 32;
const maximumSelectedHooks = 256;
const supportedHandlers = new Set(['command', 'mcpTool']);
const knownSources = new Set(['system', 'user', 'project', 'mdm', 'sessionFlags', 'plugin', 'cloudRequirements', 'cloudManagedConfig', 'legacyManagedConfigFile', 'legacyManagedConfigMdm', 'unknown']);
const knownTrustStatuses = new Set(['managed', 'untrusted', 'trusted', 'modified']);

export type NativeHookTrustCandidate = Readonly<{
  key: string;
  currentHash: string;
  event: string;
  source: string;
  sourcePath: string;
  handler: string;
  trustStatus: string;
  enabled: boolean;
  isManaged: boolean;
  matcher?: string;
  pluginId?: string;
  async?: boolean;
  timeoutSec?: number;
  additionalContextLimit?: number;
  statusMessage?: string;
  toolingEnvelopeUnsupported?: true;
  command?: string;
  server?: string;
  tool?: string;
}>;

export type NativeHookTrustSnapshot = Readonly<{
  profile: string;
  binding: string;
  hooks: readonly NativeHookTrustCandidate[];
}>;

export type NativeHookTrustReviewHook = Readonly<{
  id: string;
  event: string;
  source: string;
  sourcePath: string;
  handler: string;
  trustStatus: string;
  selectable: boolean;
  matcher?: string;
  pluginId?: string;
  command?: string;
  server?: string;
  tool?: string;
}>;

export type NativeHookTrustPreview = Readonly<{
  reviewId: string;
  profile: string;
  hooks: readonly NativeHookTrustReviewHook[];
}>;

export interface NativeHookTrustEvidence {
  // observe hooks through one verified disposable same-profile app-server
  hookTrustSnapshot(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeHookTrustSnapshot>;
  // re-observe and apply only an exact reviewed selection
  trustReviewedHooks(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, reviewed: NativeHookTrustSnapshot, selectedKeys: readonly string[], authorize: () => boolean): Promise<NativeHookTrustSnapshot>;
  // apply only independently identified tooling hooks
  trustToolingHooks?(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, enabled: () => boolean): Promise<number>;
}

type ReviewRecord = Readonly<{
  scope: string;
  kind: NativeQuestionKind;
  context: NativeQuestionLaunchContext;
  contextIdentity: string;
  snapshot: NativeHookTrustSnapshot;
  ids: ReadonlyMap<string, string>;
}>;

export class NativeHookTrustError extends Error {
  // expose only a stable content-free refusal across the HTTP boundary
  constructor(readonly code: `hook_trust_${string}`, readonly statusCode: number) {
    super(code);
    this.name = 'NativeHookTrustError';
  }
}

// bind one preview to the exact normalized launch selection
function contextIdentity(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): string {
  return compatibilityDigest({ kind, context: parseNativeQuestionLaunchContext(context) });
}

// decide whether this exact handler may be selected for an explicit trust write
function selectable(hook: NativeHookTrustCandidate): boolean {
  return hook.enabled && !hook.isManaged && hook.source !== 'unknown' && (hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified') && supportedHandlers.has(hook.handler);
}

// issue an opaque per-review id without exposing the config-state key as mutation authority
function reviewHookId(reviewId: string, key: string): string {
  return `hook_${createHash('sha256').update(reviewId).update('\0').update(key).digest('hex').slice(0, 24)}`;
}

// allow literal multiline command text but not invisible direction changes or terminal controls
function displayText(value: unknown, multiline = false): boolean {
  return typeof value === 'string' && value.length <= 65_536
    && !(multiline ? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u : /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u).test(value);
}

/** One-use exact hook review authority, intentionally independent of launch admissions. */
export class NativeHookTrustService {
  private readonly reviews = new Map<string, ReviewRecord>();

  // retain only one current review for each authenticated controller/target scope
  constructor(private readonly evidence: NativeHookTrustEvidence, private readonly automatic = false) {}

  // apply the startup config before fresh launch admission without impersonating a controller
  async autoTrust(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<void> {
    // manual-only mode must not open a metadata process
    if (!this.automatic || this.evidence.trustToolingHooks === undefined) return;
    try {
      await this.evidence.trustToolingHooks(kind, context, () => this.automatic);
    } catch (error) {
      // normal native admission still runs, including the existing manual trust refusal
      console.warn(`[native automatic hook trust] ${error instanceof NativeHookTrustError ? error.code : 'metadata_unavailable'}`);
    }
  }

  // count hooks requiring attention without issuing or invalidating review authority
  async status(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<{ untrusted: number }> {
    const snapshot = await this.readSnapshot(kind, context);
    return { untrusted: snapshot.hooks.filter(hook => hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified').length };
  }

  // share the validated native observation between status and review
  private async readSnapshot(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeHookTrustSnapshot> {
    let snapshot: NativeHookTrustSnapshot;
    try {
      snapshot = await this.evidence.hookTrustSnapshot(kind, context);
    } catch (error) {
      // preserve already reviewed content-free failures and collapse private transport details
      if (error instanceof NativeHookTrustError) throw error;
      throw new NativeHookTrustError('hook_trust_unavailable', 503);
    }
    // reject malformed evidence before reporting status or issuing a review
    if (!this.validSnapshot(snapshot)) {
      // report shape failures without emitting native metadata
      console.warn('[native hook inventory] invalid_snapshot');
      throw new NativeHookTrustError('hook_trust_unavailable', 503);
    }
    return Object.freeze({ profile: snapshot.profile, binding: snapshot.binding, hooks: Object.freeze(snapshot.hooks.map(hook => Object.freeze({ ...hook }))) });
  }

  // render a review from current same-profile native metadata without executing a hook or turn
  async preview(scope: string, kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeHookTrustPreview> {
    this.validScope(scope);
    const snapshot = await this.readSnapshot(kind, context);
    // invalidate an older review for this exact browser/controller scope
    for (const [id, record] of this.reviews) {
      // superseded confirmations cannot authorize a later write
      if (record.scope === scope) this.reviews.delete(id);
    }
    // evict only the oldest bounded review; its later commit receives an explicit stale response
    if (this.reviews.size >= maximumOutstandingReviews) {
      const oldest = this.reviews.keys().next().value as string | undefined;
      // a nonempty full map always has an oldest review
      if (oldest !== undefined) this.reviews.delete(oldest);
    }
    const reviewId = `review_${randomUUID()}`;
    const ids = new Map<string, string>();
    const hooks = snapshot.hooks.map(hook => {
      const id = reviewHookId(reviewId, hook.key);
      ids.set(id, hook.key);
      return Object.freeze({
        id,
        event: hook.event,
        source: hook.source,
        sourcePath: hook.sourcePath,
        handler: hook.handler,
        trustStatus: hook.trustStatus,
        selectable: selectable(hook),
        ...(hook.matcher === undefined ? {} : { matcher: hook.matcher }),
        ...(hook.pluginId === undefined ? {} : { pluginId: hook.pluginId }),
        ...(hook.command === undefined ? {} : { command: hook.command }),
        ...(hook.server === undefined ? {} : { server: hook.server }),
        ...(hook.tool === undefined ? {} : { tool: hook.tool })
      });
    });
    const normalized = parseNativeQuestionLaunchContext(context);
    this.reviews.set(reviewId, Object.freeze({ scope, kind, context: normalized, contextIdentity: contextIdentity(kind, normalized), snapshot, ids }));
    return Object.freeze({ reviewId, profile: snapshot.profile, hooks });
  }

  // consume one exact confirmation before re-reading native state and dispatching the write
  async commit(scope: string, kind: NativeQuestionKind, context: NativeQuestionLaunchContext, reviewId: string, selectedIds: readonly string[], authorize: () => boolean): Promise<{ trusted: number }> {
    this.validScope(scope);
    // reject malformed callers before looking up or consuming review authority
    if (!/^review_[0-9a-f-]{36}$/u.test(reviewId) || !Array.isArray(selectedIds) || selectedIds.length < 1 || selectedIds.length > maximumSelectedHooks || !selectedIds.every(id => typeof id === 'string' && /^hook_[a-f0-9]{24}$/u.test(id)) || new Set(selectedIds).size !== selectedIds.length || typeof authorize !== 'function') throw new NativeHookTrustError('hook_trust_invalid_request', 400);
    const review = this.reviews.get(reviewId);
    // a foreign controller cannot consume another scope's pending confirmation
    if (review === undefined || review.scope !== scope) {
      console.warn(`[native hook trust commit] ${review === undefined ? 'review_missing' : 'review_scope'}`);
      throw new NativeHookTrustError('hook_trust_stale_review', 409);
    }
    // every same-scope commit attempt burns the one-use review before touching native state
    this.reviews.delete(reviewId);
    if (review.kind !== kind || review.contextIdentity !== contextIdentity(kind, context)) {
      console.warn(`[native hook trust commit] ${review.kind !== kind ? 'review_kind' : 'review_context'}`);
      throw new NativeHookTrustError('hook_trust_stale_review', 409);
    }
    const selectedKeys = selectedIds.map(id => review.ids.get(id));
    // only hooks explicitly marked selectable in the reviewed snapshot may be written
    if (selectedKeys.some(key => key === undefined) || selectedKeys.some(key => !selectable(review.snapshot.hooks.find(hook => hook.key === key)!))) throw new NativeHookTrustError('hook_trust_invalid_selection', 400);
    try {
      await this.evidence.trustReviewedHooks(kind, review.context, review.snapshot, selectedKeys as string[], authorize);
      return { trusted: selectedKeys.length };
    } catch (error) {
      // retain stable authorization, drift and write failures from the native evidence boundary
      if (error instanceof NativeHookTrustError) throw error;
      throw new NativeHookTrustError('hook_trust_unavailable', 503);
    }
  }

  // constrain untrusted scope strings used only as in-memory authority partitions
  private validScope(scope: string): void {
    if (typeof scope !== 'string' || scope.length < 1 || scope.length > 512 || /[\u0000-\u001f\u007f]/u.test(scope)) throw new NativeHookTrustError('hook_trust_invalid_request', 400);
  }

  // require bounded exact native evidence before it can become a review record
  private validSnapshot(snapshot: NativeHookTrustSnapshot): boolean {
    if (!displayText(snapshot.profile) || !snapshot.profile.startsWith('/') || snapshot.profile.length > 4096 || !/^[a-f0-9]{64}$/u.test(snapshot.binding) || !Array.isArray(snapshot.hooks) || snapshot.hooks.length > maximumSelectedHooks) return false;
    const keys = new Set<string>();
    // validate every field that may later be echoed into a trust write
    for (const hook of snapshot.hooks) {
      const strings = [hook.key, hook.currentHash, hook.event, hook.source, hook.sourcePath, hook.handler, hook.matcher, hook.pluginId, hook.server, hook.tool];
      // preserve complete multiline commands in the browser's preformatted review
      if (typeof hook.key !== 'string' || hook.key.length < 1 || hook.key.length > 4096 || keys.has(hook.key) || typeof hook.currentHash !== 'string' || !/^sha256:[a-f0-9]{64}(?:\/sha256:[a-f0-9]{64})?$/u.test(hook.currentHash) || !knownSources.has(hook.source) || !knownTrustStatuses.has(hook.trustStatus) || typeof hook.sourcePath !== 'string' || !hook.sourcePath.startsWith('/') || strings.some(value => value !== undefined && !displayText(value)) || hook.command !== undefined && !displayText(hook.command, true) || hook.handler === 'command' && hook.command === undefined || hook.handler === 'mcpTool' && (hook.server === undefined || hook.tool === undefined) || typeof hook.enabled !== 'boolean' || typeof hook.isManaged !== 'boolean') return false;
      keys.add(hook.key);
    }
    return true;
  }
}
