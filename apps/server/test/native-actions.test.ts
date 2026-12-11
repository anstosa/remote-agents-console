import { describe, expect, it } from 'vitest';
import { nativeActionMatches, nativeBrowserCommands, nativeCommandCatalog, nativeOperatorCommand, nativeReadCommand, nativeServiceTierCatalog } from '../src/commands/native-actions.js';
import type { NativeAgentCapabilities } from '../src/transports/structured.js';

const capabilities: NativeAgentCapabilities = {
  modelList: true, skillsList: true, skillsTypedInput: true, threadSetName: true, threadFork: true,
  threadCompactStart: true, threadGoalGet: true, threadGoalSet: true, threadGoalClear: true,
  turnStartModel: true, turnStartServiceTier: true, turnSteer: true, nativeWarningsRead: true, nativeDebugConfigRead: true, nativeMcpRead: true, nativePluginsRead: true, nativeUsageRead: true, nativeHooksRead: true, nativeAppsRead: false, nativeChildrenRead: true, nativeFeatureRead: true
};

describe('native operator command catalog', () => {
  // inventory every advertised legacy control, even when unavailable
  it('assigns explicit availability to all 63 baseline commands', () => {
    const rows = nativeCommandCatalog();
    expect(rows).toHaveLength(63);
    expect(new Set(rows.map(row => row.value)).size).toBe(63);
    expect(rows.find(row => row.value === '/rename')?.unavailable).toMatch(/not proved/i);
    expect(rows.find(row => row.value === '/help')?.unavailable).toBeUndefined();
    expect(rows.find(row => row.value === '/diff')?.unavailable).toBeUndefined();
    expect(rows.find(row => row.value === '/debug-config')?.unavailable).toMatch(/not proved/i);
  });

  // every row has stable domain, authority and selection metadata
  it('binds executable actions to exact selections and inventories only the requested exclusion', () => {
    const rows = nativeCommandCatalog(capabilities, 'selection-a');
    expect(new Set(rows.map(row => row.descriptor.rowId)).size).toBe(63);
    expect(new Set(rows.map(row => row.descriptor.actionId)).size).toBe(63);
    expect(rows.filter(row => row.descriptor.actionKind === 'excluded').map(row => row.value)).toEqual(['/tui']);
    for (const row of rows) {
      expect(row.descriptor).toMatchObject({ rowId: expect.any(String), actionId: expect.any(String), effectScope: expect.any(String), authority: expect.any(String), precondition: expect.any(String), confirmation: expect.any(String) });
      expect(row.actionRevision !== undefined).toBe(row.unavailable === undefined);
    }
    const rename = rows.find(row => row.value === '/rename')!;
    const selection = { actionId: rename.descriptor.actionId, actionRevision: rename.actionRevision };
    expect(nativeActionMatches(rename, selection)).toBe(true);
    expect(nativeActionMatches(rows.find(row => row.value === '/fork')!, selection)).toBe(false);
    expect(nativeActionMatches(nativeCommandCatalog(capabilities, 'selection-b').find(row => row.value === '/rename')!, selection)).toBe(false);
    expect(nativeActionMatches(rename, { ...selection, method: 'thread/delete' })).toBe(false);
    expect(nativeCommandCatalog(capabilities, undefined, false).every(row => row.unavailable !== undefined && row.actionRevision === undefined)).toBe(true);
  });

  // negotiated optional features never advertise security widening
  it('enables exact native rows without enabling unsupported privileged operations', () => {
    const rows = nativeCommandCatalog(capabilities);
    for (const name of ['/rename', '/fork', '/model', '/compact', '/goal', '/skills', '/debug-config', '/mcp', '/plugins', '/usage', '/hooks', '/warnings', '/subagents', '/experimental']) expect(rows.find(row => row.value === name)?.unavailable).toBeUndefined();
    for (const name of ['/delete', '/approve', '/setup-default-sandbox', '/logout']) expect(rows.find(row => row.value === name)?.unavailable).toBeTruthy();
  });

  // keep filesystem references and ordinary prose distinct from a control
  it('parses only an exact operator command token', () => {
    expect(nativeOperatorCommand('/goal resume')).toEqual({ name: '/goal', args: 'resume' });
    expect(nativeOperatorCommand('/rename My conversation')).toEqual({ name: '/rename', args: 'My conversation' });
    expect(nativeOperatorCommand('/tmp/file')).toBeUndefined();
    expect(nativeOperatorCommand('Explain /compact')).toBeUndefined();
    expect(nativeOperatorCommand('/goalish')).toBeUndefined();
    expect(nativeOperatorCommand('!echo hello')).toEqual({name:'!', args:'echo hello'});
    expect(nativeReadCommand('/usage')).toBe('usage');
    expect(nativeReadCommand('/account/reset')).toBeUndefined();
    expect(nativeBrowserCommands.has('/vim')).toBe(true);
  });

  // the available tier is tied to the exact selected model
  it('shows dynamic tier names without guessing a native tier id', () => {
    const models = [{ id: 'gpt-a', name: 'A', provider: 'openai', efforts: [], serviceTiers: [{ id: 'native-fast', name: 'Fast', description: 'Fast tier' }] }];
    expect(nativeServiceTierCatalog(models, 'gpt-a', capabilities)).toMatchObject([{ value: '/fast', description: 'Fast tier', tierId: 'native-fast' }]);
    expect(nativeServiceTierCatalog(models, 'gpt-b', capabilities)[0]?.unavailable).toBeTruthy();
    expect(nativeOperatorCommand('/fast')).toEqual({ name: '/fast', args: '' });
  });
});
