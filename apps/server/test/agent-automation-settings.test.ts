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
