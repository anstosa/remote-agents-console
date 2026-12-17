import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/tmux/command.js';
import { provisionCodexConductorNodeSnapshot, type CodexConductorNodeSnapshotAllocation } from '../src/transports/codex-conductor-node-snapshot.js';

const temporary: string[] = [];
const environment = { RAC_HOST_TMUX_DIR: '/tmp/rac-snapshot-test-bridge', RAC_TMUX_BIN: '/usr/bin/tmux' };
const unavailable = 'Conductor temporary host node snapshot unavailable';
let digest: Promise<string> | undefined;

// dispose only these explicit temporary test allocations
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});

// inspect only this running node binary to form an independent expected byte proof
function executingNodeHash(): Promise<string> {
  return digest ??= (async () => {
    const hash = createHash('sha256');
    for await (const value of createReadStream('/proc/self/exe')) hash.update(value);
    return hash.digest('hex');
  })();
}

// observe the actual selected temporary fixture directory
async function identity(path: string) {
  const entry = await lstat(path, { bigint: true });
  return { path, device: String(entry.dev), inode: String(entry.ino) };
}

// execute the exact fixed host job locally without reaching an existing tmux server
const local: typeof run = async (program, args, input, timeout) => {
  expect(program).toBe('/usr/bin/tmux');
  expect(args.slice(0, 3)).toEqual(['-S', '/tmp/rac-snapshot-test-bridge/default', 'run-shell']);
  expect(args[3]).toMatch(/^\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin LANG=C.UTF-8 \/usr\/bin\/python3 -I -S -B -c /u);
  expect(input).toBeUndefined();
  return run('/bin/sh', ['-c', args[3]!.replaceAll('##', '#')], undefined, timeout);
};

// create only a private protected test cache and a synthetic shared checkout
async function fixture() {
  const checkout = await mkdtemp('/tmp/rac-snapshot-shared-');
  temporary.push(checkout);
  const cache = await mkdtemp(join(homedir(), '.cache', 'rac-snapshot-cache-test-'));
  temporary.push(cache);
  const staging = join(checkout, '.data', 'snapshot-fixture');
  const project = join(checkout, 'project');
  for (const path of [join(checkout, '.data'), staging, project]) await mkdir(path, { mode: 0o700 });
  const allocation: CodexConductorNodeSnapshotAllocation = {
    kind: 'temporary', checkout: await identity(checkout), staging: await identity(staging), cache: await identity(cache), writeRoots: [project]
  };
  return { staging, cache, project, allocation, environment, admitAllocation: vi.fn(() => true), command: vi.fn(local) };
}

describe('temporary sealed host node snapshot', () => {
  // the source cannot be selected by a caller and the target has a digest-only name
  it('provisions only the executing node image and retires its exact copy', async () => {
    const f = await fixture();
    const ignoredCallerPath = join(f.project, 'different-program');
    await writeFile(ignoredCallerPath, 'synthetic alternate bytes', { flag: 'wx' });
    const options = { ...f, program: ignoredCallerPath };
    const result = await provisionCodexConductorNodeSnapshot(options);
    try {
      const expected = await executingNodeHash();
      const info = await lstat(result.path, { bigint: true });
      expect(result.path).toBe(join(f.cache, expected));
      expect(result.proof).toEqual({ canonicalPath: result.path, nodeSha256: expected, nodeVersion: process.versions.node,
        fingerprint: createHash('sha256').update(JSON.stringify([result.path, expected, process.versions.node])).digest('hex') });
      expect([result.device, result.inode]).toEqual([String(info.dev), String(info.ino)]);
      expect(info.isFile() && info.nlink === 1n && (info.mode & 0o7777n) === 0o500n).toBe(true);
      expect(await readdir(f.staging)).toEqual([]);
      expect(await readdir(f.cache)).toEqual([expected]);
      expect(f.command).toHaveBeenCalledTimes(3);
    } finally {
      await result.retire();
    }
    await result.retire();
    expect(f.command).toHaveBeenCalledTimes(4);
    expect(await readdir(f.cache)).toEqual([]);
  });

  // no host job or local staging may consume an otherwise valid directory without approval
  it('refuses storage without the independently supplied admission', async () => {
    const f = await fixture();
    f.admitAllocation.mockReturnValue(false);
    await expect(provisionCodexConductorNodeSnapshot(f)).rejects.toThrow(unavailable);
    expect(f.command).not.toHaveBeenCalled();
    expect(await readdir(f.staging)).toEqual([]);
    expect(await readdir(f.cache)).toEqual([]);
  });

  // no same-named file is borrowed from an earlier or foreign generation
  it('keeps a preexisting hash-named cache entry untouched', async () => {
    const f = await fixture();
    const foreign = join(f.cache, await executingNodeHash());
    await writeFile(foreign, 'foreign snapshot marker', { flag: 'wx', mode: 0o500 });
    await expect(provisionCodexConductorNodeSnapshot(f)).rejects.toThrow(unavailable);
    expect(await readFile(foreign, 'utf8')).toBe('foreign snapshot marker');
    expect(await readdir(f.staging)).toEqual([]);
    expect(await readdir(f.cache)).toEqual([await executingNodeHash()]);
    expect(f.command).toHaveBeenCalledTimes(1);
  });

  // a source name swapped after staging does not select a different candidate
  it('refuses a staged source replacement and preserves the foreign marker', async () => {
    const f = await fixture();
    let replacement: string | undefined;
    f.command.mockImplementationOnce(async (...args) => {
      const files = await readdir(f.staging);
      expect(files).toHaveLength(1);
      replacement = join(f.staging, files[0]!);
      const info = await lstat(replacement);
      expect(info.isFile() && info.nlink === 1 && (info.mode & 0o7777) === 0o400).toBe(true);
      const incoming = join(f.staging, 'foreign');
      await writeFile(incoming, 'foreign replacement', { flag: 'wx', mode: 0o400 });
      await rename(incoming, replacement);
      return local(...args);
    });
    await expect(provisionCodexConductorNodeSnapshot(f)).rejects.toThrow(unavailable);
    expect(await readFile(replacement!, 'utf8')).toBe('foreign replacement');
    expect(await readdir(f.cache)).toEqual([]);
    expect(f.command).toHaveBeenCalledTimes(1);
  });

  // the protected cache itself cannot be an effect scope
  it('rejects an actual role write root covering the private cache', async () => {
    const f = await fixture();
    await expect(provisionCodexConductorNodeSnapshot({ ...f, allocation: { ...f.allocation, writeRoots: [f.cache] } })).rejects.toThrow(unavailable);
    expect(await readdir(f.staging)).toEqual([]);
    expect(await readdir(f.cache)).toEqual([]);
    expect(f.command).toHaveBeenCalledTimes(1);
  });

  // a replacement after publication must not survive the sealed initial image check
  it('refuses and preserves a post-publication executable replacement', async () => {
    const f = await fixture();
    const path = join(f.cache, await executingNodeHash());
    const substitute = join(f.cache, 'foreign-executable');
    await copyFile('/usr/bin/true', substitute);
    await chmod(substitute, 0o500);
    let runs = 0;
    const body = await readFile(substitute);
    f.command.mockImplementation(async (...args) => {
      // replace only the exact test publication just before the initial verifier opens it
      if (++runs === 2) await rename(substitute, path);
      return local(...args);
    });
    await expect(provisionCodexConductorNodeSnapshot(f)).rejects.toThrow(unavailable);
    expect(await readFile(path)).toEqual(body);
    expect(await readdir(f.staging)).toEqual([]);
    expect(f.command).toHaveBeenCalledTimes(3);
  });

  // loss after a successful copy permits exact cleanup but stops all version execution
  it('retires its published entry when allocation admission is lost', async () => {
    const f = await fixture();
    f.command.mockImplementationOnce(async (...args) => {
      const result = await local(...args);
      expect(result.code).toBe(0);
      f.admitAllocation.mockReturnValue(false);
      return result;
    });
    await expect(provisionCodexConductorNodeSnapshot(f)).rejects.toThrow(unavailable);
    expect(f.command).toHaveBeenCalledTimes(2);
    expect(await readdir(f.staging)).toEqual([]);
    expect(await readdir(f.cache)).toEqual([]);
  });
});
