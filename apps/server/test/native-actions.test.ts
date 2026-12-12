import { describe, expect, it } from 'vitest';
import { nativeActionMatches, nativeBaselineCommandCatalog, nativeBrowserCommands, nativeCommandCatalog, nativeOperatorCommand, nativeReadCommand, nativeServiceTierCatalog, nativeSkillCatalog } from '../src/commands/native-actions.js';
import type { NativeAgentCapabilities } from '../src/transports/structured.js';

const capabilities: NativeAgentCapabilities = {
  modelList: true, skillsList: true, skillsTypedInput: true, threadSetName: true, threadFork: true,
  threadCompactStart: true, threadGoalGet: true, threadGoalSet: true, threadGoalClear: true,
  turnStartModel: true, turnStartServiceTier: true, turnSteer: true, nativeWarningsRead: true, nativeDebugConfigRead: true, nativeMcpRead: true, nativePluginsRead: true, nativeUsageRead: true, nativeHooksRead: true, nativeAppsRead: false, nativeChildrenRead: true, nativeFeatureRead: true
};

describe('native operator command catalog', () => {
  // an ambiguous skill stays visible without acquiring invocation authority
  it('keeps skill conflicts disabled beside usable OMX commands', () => {
    const rows = nativeSkillCatalog([
      { name: '$commit', unavailable: 'Multiple enabled skills share this name.' },
      { name: '$oh-my-codex:ralplan', description: 'Consensus planning' }
    ], true);
    expect(rows[0]).toMatchObject({ unavailable: 'Multiple enabled skills share this name.', descriptor: { actionKind: 'unavailable', authority: 'none', precondition: 'unavailable' } });
    expect(rows[1]).toMatchObject({ value: '$oh-my-codex:ralplan', descriptor: { actionKind: 'prompt', authority: 'operator', precondition: 'idle' } });
    expect(rows[1]?.unavailable).toBeUndefined();
    expect(nativeSkillCatalog([{ name: '$oh-my-codex:ralplan' }], false)[0]).toMatchObject({ unavailable: 'Native typed skill input is not proved.', descriptor: { actionKind: 'unavailable', authority: 'none' } });
  });

  // inventory every advertised legacy control, even when unavailable
  it('assigns explicit availability to all 63 baseline commands', () => {
    const rows = nativeBaselineCommandCatalog();
    expect(rows).toHaveLength(63);
    expect(new Set(rows.map(row => row.value)).size).toBe(63);
    expect(rows.find(row => row.value === '/rename')?.unavailable).toMatch(/not proved/i);
    expect(rows.find(row => row.value === '/help')?.unavailable).toBeUndefined();
    expect(rows.find(row => row.value === '/diff')?.unavailable).toBeUndefined();
    expect(rows.find(row => row.value === '/debug-config')?.unavailable).toMatch(/not proved/i);
  });

  // separately inventory every reviewed extension without rewriting the historical parity baseline
  it('adds only verified aliases, reserved names and supported exact command forms', () => {
    const baseline = nativeBaselineCommandCatalog(capabilities, 'selection-a');
    const full = nativeCommandCatalog(capabilities, 'selection-a');
    expect(full.slice(0, baseline.length)).toEqual(baseline);
    // the current catalog adds a finite set rather than arbitrary parameter completions
    expect(full.slice(baseline.length).map(row => row.value)).toEqual([
      '/cwd', '/pet', '/clean', '/rc', '/remote', '/dot', '/hooks trust',
      '/config status', '/config summary auto', '/config summary concise', '/config summary detailed', '/config summary none',
      '/plan on', '/plan off', '/plan status', '/goal status', '/goal pause', '/goal resume', '/goal clear',
      '/memories status', '/memories enabled', '/memories disabled', '/ide status', '/ps status',
    ]);
  });

  // every row has stable domain, authority and selection metadata
  it('binds executable actions to exact selections and inventories only the requested exclusion', () => {
    const rows = nativeCommandCatalog(capabilities, 'selection-a');
    expect(rows).toHaveLength(87);
    expect(new Set(rows.map(row => row.value)).size).toBe(rows.length);
    expect(new Set(rows.map(row => row.descriptor.rowId)).size).toBe(rows.length);
    expect(new Set(rows.map(row => row.descriptor.actionId)).size).toBe(rows.length);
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

  // aliases preserve their existing owners but get their own revision-bound action ids
  it('publishes verified aliases without weakening terminal stop confirmation', () => {
    const rows = nativeCommandCatalog({ ...capabilities, backgroundTerminalStopPreview: true }, 'selection-a');
    const cwd = rows.find(row => row.value === '/cwd')!;
    const pwd = rows.find(row => row.value === '/pwd')!;
    expect(cwd).toMatchObject({ canonicalValue: '/pwd', descriptor: { actionKind: 'read', effectScope: 'workspace' } });
    expect(nativeActionMatches(pwd, { actionId: cwd.descriptor.actionId, actionRevision: cwd.actionRevision })).toBe(false);
    expect(rows.find(row => row.value === '/pet')).toMatchObject({ canonicalValue: '/pets', descriptor: { actionKind: 'browser', precondition: 'browser' } });
    expect(rows.find(row => row.value === '/clean')).toMatchObject({ canonicalValue: '/stop', descriptor: { actionKind: 'mutation', precondition: 'idle', authority: 'operator-confirmation', confirmation: 'explicit' } });
    expect(nativeCommandCatalog(capabilities).find(row => row.value === '/clean')?.unavailable).toMatch(/not proved/i);
    expect(nativeOperatorCommand('/cwd')).toEqual({ name: '/cwd', args: '' });
    expect(nativeOperatorCommand('/pet args')).toEqual({ name: '/pet', args: 'args' });
    expect(nativeOperatorCommand('/clean')).toEqual({ name: '/clean', args: '' });
  });

  // independent read and write capabilities affect only their own exact forms
  it('catalogs supported multiword forms with precise availability and authority', () => {
    const readOnly = nativeCommandCatalog({ ...capabilities, threadGoalSet: false, threadGoalClear: false, threadMemoryStateRead: true, collaborationModeList: true, backgroundTerminalList: true }, 'selection-a');
    const status = readOnly.find(row => row.value === '/goal status')!;
    expect(status).toMatchObject({ actionRevision: expect.any(String), descriptor: { actionKind: 'read', precondition: 'connected' } });
    expect(readOnly.find(row => row.value === '/goal pause')?.unavailable).toBeDefined();
    expect(readOnly.find(row => row.value === '/goal clear')?.unavailable).toBeDefined();
    expect(readOnly.find(row => row.value === '/plan status')?.unavailable).toBeUndefined();
    expect(readOnly.find(row => row.value === '/plan on')?.unavailable).toBeDefined();
    expect(readOnly.find(row => row.value === '/memories status')?.unavailable).toBeUndefined();
    expect(readOnly.find(row => row.value === '/memories enabled')?.unavailable).toBeDefined();
    expect(readOnly.find(row => row.value === '/config status')?.unavailable).toBeUndefined();
    expect(readOnly.find(row => row.value === '/config summary auto')?.unavailable).toBeDefined();
    expect(readOnly.find(row => row.value === '/hooks trust')).toMatchObject({ descriptor: { actionKind: 'browser', precondition: 'browser' } });
    expect(readOnly.find(row => row.value === '/ps status')).toMatchObject({ descriptor: { actionKind: 'read', effectScope: 'runtime' } });
    expect(readOnly.find(row => row.value === '/ide status')?.unavailable).toBeDefined();
    const write = nativeCommandCatalog({ ...capabilities, stockConfigSummaryStage: true, collaborationModeList: true, turnStartCollaborationMode: true, threadMemoryStateRead: true, threadMemoryModeSet: true, threadIdeContextRead: true }, 'selection-a');
    const summary = write.find(row => row.value === '/config summary concise')!;
    const auto = write.find(row => row.value === '/config summary auto')!;
    expect(summary).toMatchObject({ actionRevision: expect.any(String), descriptor: { actionKind: 'mutation', precondition: 'idle', effectScope: 'conversation' } });
    expect(nativeActionMatches(auto, { actionId: summary.descriptor.actionId, actionRevision: summary.actionRevision })).toBe(false);
    expect(write.find(row => row.value === '/plan off')?.unavailable).toBeUndefined();
    expect(write.find(row => row.value === '/memories disabled')?.unavailable).toBeUndefined();
    expect(write.find(row => row.value === '/ide status')?.unavailable).toBeUndefined();
    expect(nativeCommandCatalog().find(row => row.value === '/hooks trust')?.unavailable).toMatch(/not proved/i);
  });

  // known deferred effects are recognized but cannot be advertised as executable
  it('reserves remote pairing and Dot without a model or tier fallback', () => {
    const rows = nativeCommandCatalog(capabilities, 'selection-a');
    // every new reserved name needs an explicit unavailable explanation
    for (const name of ['/rc', '/remote', '/dot']) {
      expect(nativeOperatorCommand(name)).toEqual({ name, args: '' });
      const row = rows.find(row => row.value === name)!;
      expect(row.unavailable).toBeTruthy();
      expect(row.actionRevision).toBeUndefined();
      expect(row.descriptor).toMatchObject({ actionKind: 'unavailable', authority: 'none' });
    }
    expect(rows.find(row => row.value === '/personality')?.unavailable).toMatch(/removed/i);
    expect(nativeServiceTierCatalog([{ id: 'gpt-a', name: 'A', provider: 'openai', efforts: [], serviceTiers: [{ id: 'weird', name: 'rc', description: 'Not a pairing action' }] }], 'gpt-a', capabilities)).toEqual([]);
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
