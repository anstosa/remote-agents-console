import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HostHolderRuntime } from '../src/adapters/host-runtime.js';
import { run, type RunResult } from '../src/tmux/command.js';
import { CodexConductorHostCapture, type CodexConductorVerifiedHostNode } from '../src/transports/codex-conductor-host-capture.js';
import type { CodexConductorSocketSnapshot } from '../src/transports/codex-conductor-peer.js';

const expectedBirth = { pid: 4567, startTime: '100100', bootId: '10000000-0000-0000-0000-000000000001' };
const evidence = {
  schema: 'rac-codex-conductor-peer/v1',
  clientSocketInode: 123,
  peerSocketInode: 124,
  holderFd: 32,
  holderBirth: expectedBirth,
  netNamespace: 'net:[10000]',
};
const unavailable = { code: 'codex_conductor_peer_unavailable' };
const canLaunch = process.platform === 'linux' && spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c',
  'import os;assert os.execve in os.supports_fd and hasattr(os,"memfd_create")']).status === 0;
const canBuildMarker = canLaunch && spawnSync('/usr/bin/cc', ['--version']).status === 0;

// keep the synthetic preimage in the same format as the ordinary verified node receipt
function nodeProof(canonicalPath: string, nodeSha256 = 'b'.repeat(64), nodeVersion = process.versions.node): CodexConductorVerifiedHostNode {
  return { canonicalPath, nodeSha256, nodeVersion,
    fingerprint: createHash('sha256').update(JSON.stringify([canonicalPath, nodeSha256, nodeVersion])).digest('hex') };
}

// return one fixture host receipt without accessing the filesystem or the tmux server
function response(value: unknown = evidence): RunResult {
  return { code: 0, stdout: JSON.stringify(value), stderr: '' };
}

// construct a typed trusted test bridge with independently injectable runtime and node proofs
function fixture(overrides: Partial<HostHolderRuntime> = {}, admitted?: CodexConductorVerifiedHostNode, moduleDigest = 'c'.repeat(64)) {
  const environment = { RAC_HOST_TMUX_DIR: '/verified/host-tmux', RAC_TMUX_BIN: '/verified/bin/tmux' };
  const runtime: HostHolderRuntime = {
    node: "/verified/#(fixture)/it's-node",
    holder: '/verified/repo/dist/transports/holder.js',
    modules: '/verified/repo/dist',
    fingerprint: 'a'.repeat(64),
    ...overrides,
  };
  const snapshot: CodexConductorSocketSnapshot = {
    clientSocketInode: evidence.clientSocketInode,
    netNamespace: evidence.netNamespace,
    stillCurrent: vi.fn(() => true),
  };
  const command = vi.fn<(_program: string, _args: string[], _input?: string, _timeout?: number) => Promise<RunResult>>().mockResolvedValue(response());
  const proof = admitted ?? nodeProof(runtime.node);
  const verifyNode = vi.fn<(_node: string) => Promise<CodexConductorVerifiedHostNode>>().mockResolvedValue(proof);
  const runtimeProvider = vi.fn((_env?: NodeJS.ProcessEnv, _sources?: unknown, _closure?: readonly string[]) => ({ ...runtime }));
  const verifierDigest = vi.fn(() => moduleDigest);
  const bridge = new CodexConductorHostCapture({ environment, command, runtime: runtimeProvider, verifyNode, verifierDigest });
  return { bridge, command, snapshot, verifyNode, runtimeProvider, runtime, proof, verifierDigest, environment };
}

describe('fixed Codex Conductor host peer capture', () => {
  // only the fixed read-only export can run through the compiled host closure
  it('uses clean env and an exact module-bound host command with projected inputs', async () => {
    const f = fixture();
    const birth = { ...expectedBirth, untrusted: 'do not transport this field' };
    await expect(f.bridge.peer(f.snapshot, birth)).resolves.toEqual(evidence);
    expect(f.verifyNode).toHaveBeenCalledExactlyOnceWith(f.runtime.node);
    expect(f.runtimeProvider).toHaveBeenCalledWith(f.environment, undefined, ['transports/codex-conductor-peer.js']);
    expect(f.command).toHaveBeenCalledTimes(1);
    const [program, args, input, timeout] = f.command.mock.calls[0]!;
    expect(program).toBe('/verified/bin/tmux');
    expect(args.slice(0, 3)).toEqual(['-S', '/verified/host-tmux/default', 'run-shell']);
    expect(args[3]).toMatch(/^\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin LANG=C.UTF-8 \/usr\/bin\/python3 -I -S -B -c /u);
    expect(args[3]).toContain("'/verified/##(fixture)/it'\\''s-node'");
    expect(args[3]).toContain(f.proof.fingerprint);
    expect(args[3]).toContain('os.execve(staged');
    expect(args[3]).toContain('captureCodexConductorPeer');
    expect(args[3]).toContain('file:///verified/repo/dist/transports/codex-conductor-peer.js');
    expect(args[3]).toContain('c'.repeat(64));
    expect(args[3]).toContain(JSON.stringify({
      clientSocketInode: 123, expectedNetNamespace: 'net:[10000]', expectedHolderBirth: expectedBirth,
    }));
    expect(args[3]).not.toContain('do not transport');
    expect(input).toBeUndefined();
    expect(timeout).toBe(5_000);
  });

  // ambient config or stale bytes do not nominate a host executable or module
  it('refuses before shell invocation on missing node proof or closure drift', async () => {
    const f = fixture();
    f.verifyNode.mockResolvedValueOnce({ ...f.proof, fingerprint: 'f'.repeat(64) });
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
    expect(f.command).not.toHaveBeenCalled();
    f.runtime.fingerprint = 'd'.repeat(64);
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
    expect(f.verifyNode).toHaveBeenCalledTimes(1);
    expect(f.command).not.toHaveBeenCalled();
  });

  // the closure and live socket stay bound across the separate host-node wait
  it('does not use a socket removed while node verification was pending', async () => {
    const f = fixture();
    let current = true;
    vi.mocked(f.snapshot.stillCurrent).mockImplementation(() => current);
    f.verifyNode.mockImplementationOnce(async () => { current = false; return f.proof; });
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
    expect(f.command).not.toHaveBeenCalled();
  });

  // callback success after disconnection still cannot release evidence
  it('rechecks socket identity and closure after an awaited host result', async () => {
    const f = fixture();
    let current = true;
    vi.mocked(f.snapshot.stillCurrent).mockImplementation(() => current);
    f.command.mockImplementationOnce(async () => { current = false; return response(); });
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);

    const changed = fixture();
    changed.command.mockImplementationOnce(async () => { changed.verifierDigest.mockReturnValue('e'.repeat(64)); return response(); });
    await expect(changed.bridge.peer(changed.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
  });

  // a node proof that changes requires another trusted bridge
  it('refuses an independently changed executable fingerprint on subsequent calls', async () => {
    const f = fixture();
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).resolves.toEqual(evidence);
    f.verifyNode.mockResolvedValue(nodeProof(f.runtime.node, 'd'.repeat(64)));
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
    expect(f.command).toHaveBeenCalledTimes(1);
  });

  // either altered evidence or an operational command failure is unavailable
  it.each([
    { ...evidence, clientSocketInode: 777 },
    { ...evidence, peerSocketInode: 123 },
    { ...evidence, netNamespace: 'net:[10001]' },
    { ...evidence, holderBirth: { ...expectedBirth, startTime: 'different' } },
    { ...evidence, holderBirth: { ...expectedBirth, extra: 'not proof' } },
    { ...evidence, holderFd: -4 },
    { ...evidence, extra: true },
  ])('rejects a host result outside the exact proof schema', async wrong => {
    const f = fixture();
    f.command.mockResolvedValueOnce(response(wrong));
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
  });

  // oversized or missing host stdout can never be treated as a proof
  it.each([
    { ...response(), stdout: 'not a json record' },
    { ...response(), stdout: 'x'.repeat(1_025) },
    { ...response(), stdoutTruncated: true },
    { ...response(), timedOut: true },
    { ...response(), code: 1, stderr: 'hidden host diagnostics' },
  ] as RunResult[])('refuses an unavailable or truncated host response', async wrong => {
    const f = fixture();
    f.command.mockResolvedValueOnce(wrong);
    await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
  });

  // run the real host launcher without touching the live tmux server
  it.skipIf(!canLaunch)('executes a builtin-only peer module inside the exact sealed node image', async () => {
    const scratch = await mkdtemp('/tmp/rac-peer-launch-');
    try {
      const node = await realpath(process.execPath);
      const proof = nodeProof(node, createHash('sha256').update(await readFile(node)).digest('hex'));
      const transports = join(scratch, 'transports');
      await mkdir(transports);
      const module = `import { readlinkSync, readdirSync } from 'node:fs';
export function captureCodexConductorPeer() {
  if (!readlinkSync('/proc/self/exe').startsWith('/memfd:rac-codex-peer-node')
    || process.cwd() !== '/' || process.env.HOME !== undefined) throw new Error();
  for (const fd of readdirSync('/proc/self/fd')) {
    let link;
    try { link = readlinkSync('/proc/self/fd/' + fd); } catch { continue; }
    if (link.includes('rac-codex-peer-node')) throw new Error();
  }
  return ${JSON.stringify(evidence)};
}`;
      await writeFile(join(transports, 'codex-conductor-peer.js'), module, { mode: 0o600 });
      const f = fixture({ node, modules: scratch }, proof, createHash('sha256').update(module).digest('hex'));
      // undo only the fixed tmux literal encoding to execute the exact command in a local shell
      f.command.mockImplementation(async (_tmux, args) => run('/bin/sh', ['-c', args[3]!.replaceAll('##', '#')]));
      await expect(f.bridge.peer(f.snapshot, expectedBirth)).resolves.toEqual(evidence);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  // an elf inserted after verification must not run even the version command
  it.skipIf(!canBuildMarker)('refuses a swapped executable before it can write a marker', async () => {
    const scratch = await mkdtemp('/tmp/rac-peer-swap-');
    try {
      const node = join(scratch, 'node');
      await copyFile(await realpath(process.execPath), node, constants.COPYFILE_FICLONE);
      const proof = nodeProof(node, createHash('sha256').update(await readFile(node)).digest('hex'));
      const swap = join(scratch, 'swapped');
      const marker = join(scratch, 'executed');
      const program = `#include <stdio.h>
int main(void) { FILE *f = fopen(${JSON.stringify(marker)}, "w"); if (!f) return 1; fclose(f);
  puts(${JSON.stringify(proof.nodeVersion)}); return 0; }`;
      expect(spawnSync('/usr/bin/cc', ['-x', 'c', '-', '-o', swap], { input: program, timeout: 4_000 }).status).toBe(0);
      const f = fixture({ node }, proof);
      f.command.mockImplementation(async (_tmux, args) => {
        // substitute another runnable single-link elf at the admitted canonical path
        await rename(swap, node);
        return run('/bin/sh', ['-c', args[3]!.replaceAll('##', '#')]);
      });
      await expect(f.bridge.peer(f.snapshot, expectedBirth)).rejects.toMatchObject(unavailable);
      expect(f.verifyNode).toHaveBeenCalledTimes(1);
      expect(f.command).toHaveBeenCalledTimes(1);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
