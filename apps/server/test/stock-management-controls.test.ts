import { describe, expect, it } from 'vitest';
import {
  stockManagementEffectBlocker,
  stockManagementReadRequest,
  stockManagementReadResult,
} from '../src/commands/stock-management-controls.js';

const context = { cwd: '/repo', threadId: 'thread-a' } as const;

describe('stock management controls', () => {
  // passive requests use fixed methods and parameters with no remote refresh
  it('builds only documented passive stock reads', () => {
    expect(stockManagementReadRequest('mcp', context)).toMatchObject({ method: 'config/read', params: { cwd: '/repo', includeLayers: false }, passive: true });
    expect(stockManagementReadRequest('plugins', context)).toMatchObject({ method: 'plugin/installed', params: { cwds: ['/repo'], installSuggestionPluginNames: [] }, passive: true });
    expect(stockManagementReadRequest('apps', context)).toMatchObject({ method: 'app/installed', params: { threadId: 'thread-a', forceRefresh: false }, passive: true });
    expect(stockManagementReadRequest('usage', context)).toMatchObject({ method: 'account/rateLimits/read', passive: true });
    expect(stockManagementReadRequest('logout', context)).toMatchObject({ method: 'account/read', params: { refreshToken: false }, passive: true });
    expect(stockManagementReadRequest('import', context)).toMatchObject({ method: 'externalAgentConfig/detect', params: { cwds: ['/repo'], includeHome: false, maxSessions: 0 }, passive: true });
    expect(stockManagementReadRequest('feedback', context)).toBeUndefined();
    expect(stockManagementReadRequest('daemon', context)).toBeUndefined();
    expect(stockManagementReadRequest('apps', { cwd: '/repo' })).toBeUndefined();
    expect(stockManagementReadRequest('plugins', { cwd: 'relative' })).toBeUndefined();
  });

  // passive account inspection classifies auth without refreshing or exposing identity
  it('reads logout scope without mutating credentials', () => {
    const request = stockManagementReadRequest('logout', context)!;
    const result = stockManagementReadResult(request, { account: { type: 'chatgpt', email: 'secret@example.com', planType: 'pro', workspaceName: 'Private workspace' }, requiresOpenaiAuth: true, userId: 'private-user' }, context);
    expect(result).toEqual({ kind: 'logout', lines: [
      'Authentication type: ChatGPT.',
      'OpenAI authentication required: yes.',
      'Email, user, workspace, routing, credential and token metadata are redacted.',
      'Logout remains unavailable until the runtime can prove every affected account session.',
    ] });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(stockManagementReadResult(request, { account: { type: 'unknown-auth' }, requiresOpenaiAuth: true }, context)).toBeUndefined();
    expect(stockManagementReadResult(request, { account: null, requiresOpenaiAuth: false }, context)?.lines[0]).toContain('signed out or unavailable');
  });

  // installed app results retain effective state but no discovery metadata
  it('reads one committed installed app snapshot', () => {
    const request = stockManagementReadRequest('apps', context)!;
    expect(stockManagementReadResult(request, { apps: [
      { id: 'app-a', runtimeName: 'Calendar', enabled: true, callable: true, privateMetadata: 'secret' },
      { id: 'app-b', runtimeName: null, enabled: false, callable: false },
    ] }, context)).toEqual({ kind: 'apps', lines: [
      'Installed apps: 2; enabled: 1; callable: 1.',
      'Calendar: enabled yes; callable yes.',
      'app-b: enabled no; callable no.',
    ] });
    expect(stockManagementReadResult(request, { apps: [{ id: 'dup', enabled: true, callable: true }, { id: 'dup', enabled: true, callable: true }] }, context)).toBeUndefined();
    expect(stockManagementReadResult(request, { apps: [] }, { ...context, threadId: 'thread-b' })).toBeUndefined();
  });

  // installed plugin results exclude remote suggestions, paths and load errors
  it('reads installed plugins without exposing marketplace details', () => {
    const request = stockManagementReadRequest('plugins', context)!;
    const result = stockManagementReadResult(request, {
      marketplaces: [{
        name: 'private-marketplace',
        path: '/secret/marketplace.json',
        plugins: [
          { id: 'plugin-a', name: 'Plugin A', installed: true, enabled: true, remotePluginId: 'secret' },
          { id: 'plugin-b', name: 'Plugin B', installed: false, enabled: false },
          { id: 'plugin-c', name: 'Plugin C', installed: true, enabled: false },
        ],
      }],
      marketplaceLoadErrors: [{ marketplacePath: '/secret/broken', message: 'private error' }],
    }, context);
    expect(result).toEqual({ kind: 'plugins', lines: [
      'Installed plugins: 2; enabled: 1; disabled: 1.',
      'Plugin A: enabled.',
      'Plugin C: disabled.',
      'Local marketplace load errors: 1; paths and messages are redacted.',
    ] });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(stockManagementReadResult(request, { marketplaces: [{ name: 'local', plugins: [{ id: 'bad', name: '\u001b[31mBad', installed: true, enabled: true }] }] }, context)).toBeUndefined();
  });

  // MCP and usage summaries discard private registration and account data
  it('summarizes MCP and usage reads with protected fields redacted', () => {
    const mcp = stockManagementReadRequest('mcp', context)!;
    const usage = stockManagementReadRequest('usage', context)!;
    expect(stockManagementReadResult(mcp, { config: { mcp_servers: { private: { command: '/secret/bin', enabled: true }, off: { url: 'https://secret.example', enabled: false } } }, origins: {} }, context)).toEqual({ kind: 'mcp', lines: [
      'Configured MCP servers: 2.',
      'Enabled: 1; disabled: 1.',
      'Names, commands, endpoints, environment values, authentication and live tools are redacted.',
    ] });
    expect(stockManagementReadResult(usage, { accountId: 'private', rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: null }, credits: { balance: 'secret' } }, context)).toEqual({ kind: 'usage', lines: [
      'Primary usage: 12% used; 300 minute window; resets at Unix 1900000000.',
      'Secondary usage: unavailable.',
      'Account identifiers, credits, authentication, and upsell metadata are redacted.',
    ] });
  });

  // import detection returns counts only for exact project-scoped non-session items
  it('previews exact project-only imports without minting a write', () => {
    const detected = {
      items: [
        { itemType: 'CONFIG', cwd: '/repo', description: 'Project config', details: null },
        { itemType: 'SKILLS', cwd: '/repo', description: 'Project skills', details: { skills: [{ name: 'review' }] } },
        { itemType: 'PLUGINS', cwd: '/repo', description: 'Project plugins', details: { plugins: [{ marketplaceName: 'local', pluginNames: ['one'] }] } },
      ],
      connectors: [{ name: 'private-connector', source: 'sessionToolUse', sessionCount: 3 }],
    };
    const request = stockManagementReadRequest('import', context)!;
    expect(stockManagementReadResult(request, detected, context)).toEqual({ kind: 'import', lines: [
      'Project-scoped import candidates: 3.',
      'Candidate types: CONFIG: 1, PLUGINS: 1, SKILLS: 1.',
      'Detected connector candidates: 1; names and session evidence are redacted.',
      'Home-scoped and session-content imports are excluded.',
    ] });
    expect(stockManagementReadResult(request, { items: [{ itemType: 'SESSIONS', cwd: '/repo', description: 'Sessions' }], connectors: [] }, context)).toBeUndefined();
    expect(stockManagementReadResult(request, { items: [{ itemType: 'CONFIG', cwd: null, description: 'Home config' }], connectors: [] }, context)).toBeUndefined();
  });

  // shared profile, account and runtime mutations stay unavailable without affected-set proof
  it('keeps broad effects blocked without exposing a write or command surface', () => {
    expect(stockManagementEffectBlocker('plugins')?.reason).toContain('shared plugin profile');
    expect(stockManagementEffectBlocker('logout')?.reason).toContain('affected-session list');
    expect(stockManagementEffectBlocker('daemon')?.reason).toContain('shared host runtime');
    expect(stockManagementEffectBlocker('feedback')?.reason).toContain('send-or-save consent');
    expect(stockManagementEffectBlocker('apps')).toBeUndefined();
  });
});
