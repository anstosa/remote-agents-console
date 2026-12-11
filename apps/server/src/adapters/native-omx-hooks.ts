import { NativeQuestionDiscoveryProblem, type NativeQuestionDiscoverySource } from '../agent-compatibility/contracts.js';

// these two maintained events establish native workflow identity and activate workflow routing
export const nativeOmxRequiredHookEvents = ['sessionStart', 'userPromptSubmit'] as const;

// require the minimum workflow hook floor while allowing every additional installed event
export function hasNativeOmxWorkflowHookFloor(hooks: readonly Record<string, unknown>[]): boolean {
  const events = new Set(hooks.map(hook => hook.eventName).filter((event): event is string => typeof event === 'string'));
  return nativeOmxRequiredHookEvents.every(event => events.has(event));
}

// the current direct app-server transport proves native questions, not an OMX-owned launch
export function directNativeWorkflowDiscovery(source: NativeQuestionDiscoverySource): NativeQuestionDiscoverySource {
  return {
    async discover(kind, context) {
      const observation = await source.discover(kind, context);
      // preserve the real trust diagnosis, then refuse to promote plain Codex as genuine OMX
      if (kind === 'omx') throw new NativeQuestionDiscoveryProblem('omx_workflow_launch_unproved');
      return observation;
    }
  };
}
