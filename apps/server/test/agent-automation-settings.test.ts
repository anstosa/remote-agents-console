import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config/schema.js';
import { applyPatch } from '../src/settings/patches.js';
import { applicationSettingsSchema } from '../src/settings/schema.js';

const source = { publicOrigin: 'https://agents.example.com' };

// keep the automation settings independent of one another and mcp access
describe('global agent automation settings', () => {
  // absent settings do not authorize automatic effects
  it('defaults both automation settings off', async () => {
    await expect(validateConfig(source)).resolves.toMatchObject({
      agentsEnabled: false,
      agentsAutoUpdate: false,
      agentsAutoTrustHooks: false
    });
  });

  // update and trust opt-ins work independently of the mcp caller switch
  it.each([[false, false], [false, true], [true, false], [true, true]])('validates update %s and trust %s independently', async (autoUpdate, autoTrustHooks) => {
    await expect(validateConfig({ ...source, agents: { autoUpdate, autoTrustHooks } })).resolves.toMatchObject({
      agentsEnabled: false,
      agentsAutoUpdate: autoUpdate,
      agentsAutoTrustHooks: autoTrustHooks
    });
  });

  // malformed values cannot authorize unattended host changes
  it.each(['autoUpdate', 'autoTrustHooks'])('rejects a nonboolean %s', async key => {
    await expect(validateConfig({ ...source, agents: { [key]: 'true' } })).rejects.toThrow();
  });

  // save one nested field without changing the existing mcp permission
  it('preserves adjacent settings and applies automation changes on restart', async () => {
    const staged = applyPatch({ ...source, agents: { enabled: true } }, { op: 'set', path: ['agents', 'autoUpdate'], value: true });
    await expect(validateConfig(staged)).resolves.toMatchObject({ agentsEnabled: true, agentsAutoUpdate: true, agentsAutoTrustHooks: false });
    const sparse = applyPatch(source, { op: 'set', path: ['agents', 'autoTrustHooks'], value: true });
    expect(sparse).toEqual({ ...source, agents: { autoTrustHooks: true } });
    const fields = applicationSettingsSchema().properties?.agents?.properties;
    expect(fields?.autoUpdate).toMatchObject({ type: 'boolean', default: false, apply: 'rac-restart' });
    expect(fields?.autoTrustHooks).toMatchObject({ type: 'boolean', default: false, apply: 'rac-restart' });
  });
});

// preserve the global default and an installation's explicit fresh-launch preference
describe('first worktree conversation setting', () => {
  // default installs resume and explicit opt-outs start fresh
  it.each([undefined, true, false])('validates resume preference %s', async resumeFirstConversation => {
    const agents = resumeFirstConversation === undefined ? {} : { resumeFirstConversation };
    await expect(validateConfig({ ...source, agents })).resolves.toMatchObject({ agentsResumeFirstConversation: resumeFirstConversation ?? true });
  });

  // reject malformed launch policies rather than guessing
  it('rejects nonboolean preferences', async () => {
    await expect(validateConfig({ ...source, agents: { resumeFirstConversation: 'false' } })).rejects.toThrow();
  });

  // expose the same default and persistence boundary to the settings editor
  it('publishes a restart-applied enabled switch', () => {
    expect(applicationSettingsSchema().properties?.agents?.properties?.resumeFirstConversation).toMatchObject({ type: 'boolean', default: true, apply: 'rac-restart' });
    const staged = applyPatch({ ...source, agents: { enabled: true, autoUpdate: true } }, { op: 'set', path: ['agents', 'resumeFirstConversation'], value: false });
    expect(staged.agents).toEqual({ enabled: true, autoUpdate: true, resumeFirstConversation: false });
  });
});
