import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as hostRuntime from '../src/adapters/host-runtime.js';
import * as piRuntime from '../src/adapters/pi-runtime.js';
import { verifyHostRuntime } from '../src/commands/host-runtime-check.js';
import { NativeWorkerProcessRunner } from '../src/reply-suggestions/native-process.js';

const workerFiles = [
  'reply-suggestions/native-worker.js', 'reply-suggestions/native-policy.js', 'reply-suggestions/native-scope.js',
  'transports/codex-audit.js', 'transports/codex-capability-neutral.js',
  'reply-suggestions/prompt.js', 'reply-suggestions/validation.js', 'adapters/codex-processes.js',
  'adapters/omx-processes.js', 'adapters/program-names.js', 'adapters/response-urls.js', 'adapters/stock-omx-bootstrap-hook.js'
];
// mirror the full executed host closure including prepared-pointer recovery dependencies
const hostFiles = ['transports/holder.js', ...hostRuntime.stockOmxContainedHolderModules, 'transports/stock-omx-owner.js',
  'transports/stock-omx-prepared-pointer.js', 'transports/stock-omx-conversation-store.js', ...workerFiles];
const serverFiles = ['transports/structured-agents.js', 'reply-suggestions/native-process.js', 'reply-suggestions/diagnostics.js'];
const roots: string[] = [];

// release only isolated filesystem fixtures and package metadata observations
afterEach(async () => {
  vi.restoreAllMocks();
  // remove every temporary module tree
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// compare actual helper bytes without launching host processes or reading account state
async function fixture(application: object = { adapters: { omx: {} } }) {
  const root = await mkdtemp(join(tmpdir(), 'rac-host-check-'));
  roots.push(root);
  const local = join(root, 'candidate');
  const host = join(root, 'apps/server/dist');
  // mirror every executed helper and the deliberately unused server copies
  for (const name of new Set([...hostFiles, ...serverFiles])) {
    // keep the two module trees byte-identical initially
    for (const base of [local, host]) {
      await mkdir(dirname(join(base, name)), { recursive: true });
      await writeFile(join(base, name), `// ${name}\n`);
    }
  }
  const config = join(root, 'app.json');
  await writeFile(config, JSON.stringify(application));
  const environment = { RAC_HOST_TMUX_DIR: '/host-tmux', RAC_HOST_NODE_BIN: '/host/node', RAC_HOST_REPOSITORY: root, RAC_CONFIG: config };
  const compare = hostRuntime.hostHolderRuntime;
  // redirect only the module paths while retaining the real parity and fingerprint checks
  vi.spyOn(hostRuntime, 'hostHolderRuntime').mockImplementation((env, _sources, files) => compare(env, { modules: local }, files));
  const pi = vi.spyOn(piRuntime, 'hostPiRuntime').mockReturnValue(undefined);
  return { host, environment, pi };
}

describe('candidate host runtime preflight', () => {
  // container-only deployments never inspect a host helper
  it('skips container-only deployments', () => {
    const compare = vi.spyOn(hostRuntime, 'hostHolderRuntime');
    verifyHostRuntime({});
    expect(compare).not.toHaveBeenCalled();
  });

  // an omx-only deployment does not acquire a pi package requirement
  it('accepts matching host helpers without configuring pi', async () => {
    const current = await fixture();
    expect(() => verifyHostRuntime(current.environment)).not.toThrow();
    expect(current.pi).not.toHaveBeenCalled();
  });

  // every runtime dependency must be proved before the candidate can replace the console
  it.each(hostFiles)('refuses changed host helper %s', async name => {
    const current = await fixture();
    await writeFile(join(current.host, name), '// changed host helper\n');
    expect(() => verifyHostRuntime(current.environment)).toThrow(hostRuntime.HostBridgeBuildMismatchError);
  });

  // unused host copies must not disable preflight or the reply worker route
  it('accepts server-only host drift without changing reply worker authority', async () => {
    const current = await fixture();
    const worker = new NativeWorkerProcessRunner({ environment: current.environment });
    const generation = worker.routeGeneration();
    expect(generation).toMatch(/^[a-f0-9]{64}$/u);
    // only the host executable closure is relevant to this generation
    for (const name of serverFiles) await writeFile(join(current.host, name), '// unused server build\n');
    expect(() => verifyHostRuntime(current.environment)).not.toThrow();
    expect(worker.routeGeneration()).toBe(generation);
    await writeFile(join(current.host, 'adapters/response-urls.js'), '// changed runtime dependency\n');
    expect(worker.routeGeneration()).toBeUndefined();
  });

  // an extracted worker dependency must remain part of the runtime fingerprint
  it('withholds the Reply route when its host Codex audit drifts', async () => {
    const current = await fixture();
    const worker = new NativeWorkerProcessRunner({ environment: current.environment });
    expect(worker.routeGeneration()).toMatch(/^[a-f0-9]{64}$/u);
    await writeFile(join(current.host, 'transports/codex-audit.js'), '// changed audit dependency\n');
    expect(worker.routeGeneration()).toBeUndefined();
  });

  // package metadata remains an independent requirement for configured pi deployments
  it('checks configured pi packages and propagates their refusal', async () => {
    const current = await fixture({ adapters: { pi: {} } });
    verifyHostRuntime(current.environment);
    expect(current.pi).toHaveBeenCalledWith(current.environment);
    // a package failure must stop the read-only candidate proof
    current.pi.mockImplementationOnce(() => { throw new Error('pi dependency unavailable'); });
    expect(() => verifyHostRuntime(current.environment)).toThrow('pi dependency unavailable');
  });
});
