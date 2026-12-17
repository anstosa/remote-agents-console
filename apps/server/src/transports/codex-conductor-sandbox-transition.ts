import { z } from 'zod';
import { codexConductorLaunchPolicyDigest, isCompiledCodexConductorLaunch, type CodexConductorLaunch } from '../adapters/codex-conductor-launch.js';

const uuid = z.string().uuid().refine(value => value === value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const codexConductorSandboxTransitionRequestSchema = z.object({ previousPolicySha256: digest,
  nextPolicySha256: digest, holderId: uuid, restoreGeneration: uuid }).strict();
export type CodexConductorSandboxTransitionRequest = Readonly<z.infer<typeof codexConductorSandboxTransitionRequestSchema>>;

// serialize the native managed profile in its canonical sorted rule order
function permissionProfile(launch: CodexConductorLaunch) {
  return { type: 'managed', file_system: { type: 'restricted',
    // native btree ordering compares utf-8 bytes rather than javascript utf-16 units
    entries: Object.keys(launch.native.profile.filesystem).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(selector => ({
      path: selector === ':root' ? { type: 'special', value: { kind: 'root' } } : { type: 'path', path: selector },
      access: launch.native.profile.filesystem[selector]
    })) }, network: launch.native.profile.network.enabled ? 'enabled' : 'restricted' };
}

// only independently compiled old and new modes may author the sealed cold transition
export function codexConductorSandboxTransition(options: Readonly<{ previous: CodexConductorLaunch; next: CodexConductorLaunch;
  threadId: string; holderId: string; restoreGeneration: string }>) {
  const { previous, next, threadId, holderId, restoreGeneration } = options;
  // ordinary resumes and serialized compiler lookalikes cannot request an exception
  if (!isCompiledCodexConductorLaunch(previous) || !isCompiledCodexConductorLaunch(next)
      || previous.source === undefined || next.source === undefined
      || (previous.source.policy.scope.sandboxed !== false) === (next.source.policy.scope.sandboxed !== false)
      || previous.native.cwd !== next.native.cwd || previous.native.model !== next.native.model
      || previous.native.effort !== next.native.effort) throw new Error('Conductor sandbox transition unavailable');
  const request = codexConductorSandboxTransitionRequestSchema.parse({
    previousPolicySha256: codexConductorLaunchPolicyDigest(previous), nextPolicySha256: codexConductorLaunchPolicyDigest(next),
    holderId, restoreGeneration
  });
  const payload = JSON.stringify({ schema: 'rac-codex-sandbox-transition/v1', threadId: uuid.parse(threadId), ...request,
    previousPermissionProfile: permissionProfile(previous), nextPermissionProfile: permissionProfile(next),
    previousNetworkProxy: previous.native.features.network_proxy === true, nextNetworkProxy: next.native.features.network_proxy === true });
  // the inherited native capability has an independent fixed byte ceiling
  if (Buffer.byteLength(payload) > 128 * 1024) throw new Error('Conductor sandbox transition unavailable');
  return { request, payload };
}
