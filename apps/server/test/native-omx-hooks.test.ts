import { describe, expect, it } from 'vitest';
import { hasNativeOmxWorkflowHookFloor, nativeOmxRequiredHookEvents } from '../src/adapters/native-omx-hooks.js';

describe('native OMX workflow hook floor', () => {
  it('requires SessionStart identity and UserPromptSubmit activation', () => {
    expect(nativeOmxRequiredHookEvents).toEqual(['sessionStart', 'userPromptSubmit']);
    expect(hasNativeOmxWorkflowHookFloor([{ eventName: 'sessionStart' }, { eventName: 'userPromptSubmit' }])).toBe(true);
    expect(hasNativeOmxWorkflowHookFloor([{ eventName: 'userPromptSubmit' }])).toBe(false);
    expect(hasNativeOmxWorkflowHookFloor([{ eventName: 'sessionStart' }])).toBe(false);
  });

  it('accepts additional and future hook events without an allowlist ceiling', () => {
    expect(hasNativeOmxWorkflowHookFloor([
      { eventName: 'futureLifecycleEvent' },
      { eventName: 'userPromptSubmit' },
      { eventName: 'sessionStart' },
      { eventName: 'stop' }
    ])).toBe(true);
  });

  it('does not infer a required event from malformed metadata', () => {
    expect(hasNativeOmxWorkflowHookFloor([
      { eventName: 'sessionStart' },
      { eventName: 7 },
      {}
    ])).toBe(false);
  });
});
