import { afterEach, describe, expect, it, vi } from 'vitest';
import rac from '../../src/adapters/pi-extension.js';

// the RAC extension loaded into a stand-in for Pi that records what it registers and ignores the rest
function load(env: Record<string, string>) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
  const servers: Array<[string, { url: string; headers: Record<string, string> }]> = [];
  const starts: Array<(event: { systemPromptOptions: { sections: Record<string, string> } }) => void> = [];
  const pi = new Proxy({}, {
    get: (_target, key) => {
      if (key === 'registerCommand') return (name: string, command: never) => commands.set(name, command);
      if (key === 'registerMcpServer') return (name: string, config: never) => servers.push([name, config]);
      if (key === 'on') return (event: string, handler: never) => { if (event === 'before_agent_start') starts.push(handler); };
      return () => undefined;
    }
  });
  rac(pi as never);
  const notices: string[] = [];
  const statuses: string[] = [];
  const ctx = { ui: { notify: (message: string) => notices.push(message), setStatus: (key: string, value: string) => statuses.push(`${key}=${value}`) } };
  const give = async (access: object) => await commands.get('rac-console')!.handler(JSON.stringify(access), ctx);
  const sections = () => {
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    for (const start of starts) start(event);
    return event.systemPromptOptions.sections;
  };
  return { give, servers, notices, statuses, sections };
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('the RAC extension\'s console access', () => {
  it('is refused by an ordinary Agent the console did not let use its tools', async () => {
    const pi = load({ RAC_SANDBOX_POLICY: '' });
    await pi.give({ url: 'https://agents.example.com/mcp', token: 'rac-conductor.t' });
    expect(pi.servers).toEqual([]);
    expect(pi.statuses).toEqual([]);
    expect(pi.notices).toHaveLength(1);
  });

  it('is taken once by an Agent that may use the console\'s tools, which is told its identifiers', async () => {
    const pi = load({ RAC_SANDBOX_POLICY: '', RAC_CONSOLE_TOOLS: '1' });
    await pi.give({ url: 'https://agents.example.com/mcp', token: 'rac-conductor.t', instructions: 'Pass worktree_id "w".' });
    expect(pi.servers).toEqual([['rac', expect.objectContaining({ url: 'https://agents.example.com/mcp', headers: { Authorization: 'Bearer rac-conductor.t' } })]]);
    expect(pi.statuses).toEqual(['rac-console=ready']);
    expect(pi.sections()).toMatchObject({ rac_console: 'Pass worktree_id "w".' });
    await pi.give({ url: 'https://elsewhere.example.com/mcp', token: 'rac-conductor.u' });
    expect(pi.servers).toHaveLength(1);
  });
});
