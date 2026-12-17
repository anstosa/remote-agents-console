import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/tmux/command.js';
import { verifyCodexConductorHostNode } from '../src/transports/codex-conductor-host-node.js';

const roots: string[] = [];
const environment = { RAC_HOST_TMUX_DIR: '/tmp/rac-node-test-bridge', RAC_TMUX_BIN: '/usr/bin/tmux' };
const execute = promisify(execFile);

// dispose only these bounded test allocations
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });

// execute the fixed host job locally while retaining the exact argument-vector assertions
const local: typeof run = async (program, args, _input, timeout) => {
  expect(program).toBe('/usr/bin/tmux');
  expect(args.slice(0, 3)).toEqual(['-S', '/tmp/rac-node-test-bridge/default', 'run-shell']);
  return await run('/bin/sh', ['-c', args[3]!.replaceAll('##', '#')], undefined, timeout);
};

// create an isolated writable scope unrelated to the configured host interpreter
async function scope(): Promise<string> {
  const root = await mkdtemp('/tmp/rac-node-proof-');
  roots.push(root);
  return root;
}

// copy only this executing test image into a private protected fixture, never chmod operator paths
async function protectedNode(): Promise<string> {
  const root = await mkdtemp(join(homedir(), '.cache', 'rac-node-protected-'));
  roots.push(root);
  const node = join(root, 'node');
  await copyFile('/proc/self/exe', node);
  await chmod(node, 0o555);
  return node;
}

describe('sealed initial Conductor host node admission', () => {
  // source admission and version readback use one immutable image, not separate path executions
  it('returns the exact configured node preimage from a sealed version probe', async () => {
    const root = await scope();
    const canonicalPath = await realpath(await protectedNode());
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(canonicalPath)) hash.update(bytes);
    const nodeSha256 = hash.digest('hex');
    const result = await verifyCodexConductorHostNode(canonicalPath, [root], { environment, command: local });
    expect(result).toEqual({ canonicalPath, nodeSha256, nodeVersion: process.versions.node,
      fingerprint: createHash('sha256').update(JSON.stringify([canonicalPath, nodeSha256, process.versions.node])).digest('hex') });
    expect(Object.isFrozen(result)).toBe(true);
  });

  // a declared actual role write root cannot cover the interpreter or replace its parent
  it('refuses a node executable under an actual writable source', async () => {
    await expect(verifyCodexConductorHostNode(process.execPath, [dirname(await realpath(process.execPath))], { environment, command: local }))
      .rejects.toThrow('Conductor host node admission unavailable');
  });

  // permissive system scratch ancestry cannot establish an initial trusted executable
  it('never executes a configured candidate from shared temporary ancestry', async () => {
    const root = await scope();
    const marker = join(root, 'executed');
    const program = join(root, 'node');
    await mkdir(join(root, 'project'));
    await writeFile(program, `#!/bin/sh\nprintf bad > '${marker}'\n`, { flag: 'wx', mode: 0o700 });
    await chmod(program, 0o700);
    await expect(verifyCodexConductorHostNode(program, [join(root, 'project')], { environment, command: local })).rejects.toThrow();
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // no protected wrapper can substitute a secondary unadmitted executable
  it('rejects a shebang even from an otherwise protected source', async () => {
    const node = await protectedNode();
    await chmod(node, 0o700);
    await writeFile(node, '#!/bin/sh\nprintf 24.16.0\n');
    await chmod(node, 0o555);
    const root = await scope();
    await expect(verifyCodexConductorHostNode(node, [root], { environment, command: local })).rejects.toThrow();
  });

  // a missing path is not independently observed write-root evidence
  it('rejects a nonexistent source root before candidate execution', async () => {
    const node = await protectedNode();
    await expect(verifyCodexConductorHostNode(node, [join(await scope(), 'absent')], { environment, command: local })).rejects.toThrow();
  });

  // a future workspace pathname remains a placement exclusion without requiring its creation
  it('accepts a canonically absent potential root while leaving it absent', async () => {
    const node = await protectedNode();
    const root = await scope();
    const future = join(root, 'future', 'nested');
    await expect(verifyCodexConductorHostNode(node, [root], { environment, command: local, potentialWriteRoots: [future] }))
      .resolves.toMatchObject({ canonicalPath: node });
    expect(existsSync(join(root, 'future'))).toBe(false);
  });

  // a potential scope is neither an unchecked spelling nor a bypass for an existing alias
  it('refuses a potential suffix below a symlink or a potential root containing the image', async () => {
    const node = await protectedNode();
    const root = await scope();
    const alias = join(root, 'alias');
    await symlink(dirname(node), alias);
    for (const unsafe of [join(alias, 'absent'), dirname(node)]) {
      await expect(verifyCodexConductorHostNode(node, [root], { environment, command: local, potentialWriteRoots: [unsafe] }))
        .rejects.toThrow('Conductor host node admission unavailable');
    }
  });

  // an exact version result still cannot settle changed workspace roots after its image executed
  it.runIf(existsSync('/usr/bin/cc'))('refuses when a potential suffix changes during the exact probe', async () => {
    const node = await protectedNode();
    const root = await scope();
    const added = join(root, 'new');
    const source = join(root, 'scope-change.c');
    await chmod(node, 0o700);
    await writeFile(source, `#include <stdio.h>\n#include <sys/stat.h>\nint main(void){if(mkdir(${JSON.stringify(added)},0700))return 1;puts("24.16.0");return 0;}\n`);
    await execute('/usr/bin/cc', [source, '-o', node], { cwd: root, timeout: 5000 });
    await chmod(node, 0o555);
    await expect(verifyCodexConductorHostNode(node, [root], { environment, command: local,
      potentialWriteRoots: [join(added, 'future')] })).rejects.toThrow('Conductor host node admission unavailable');
    expect(existsSync(added)).toBe(true);
  });

  // the expected publisher digest must be authenticated before even a version probe executes
  it.runIf(existsSync('/usr/bin/cc'))('never executes a protected but substituted runnable elf', async () => {
    const root = await mkdtemp(join(homedir(), '.cache', 'rac-node-substituted-'));
    roots.push(root);
    const program = join(root, 'node');
    const marker = join(root, 'executed');
    const source = join(root, 'probe.c');
    await writeFile(source, `#include <stdio.h>\nint main(void){FILE *f=fopen(${JSON.stringify(marker)},"w");if(f){fputs("executed",f);fclose(f);}puts("24.16.0");return 0;}\n`);
    await execute('/usr/bin/cc', [source, '-o', program], { cwd: root, timeout: 5000 });
    await chmod(program, 0o555);
    await expect(verifyCodexConductorHostNode(program, [await scope()], { environment, command: local,
      expectedImage: { nodeSha256: '0'.repeat(64), nodeVersion: '24.16.0', canonicalPath: program } })).rejects.toThrow();
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // malformed selectors fail before even the fixed host transport is called
  it.each([{ writeRoots: [] }, { writeRoots: ['/'] }, { writeRoots: ['relative'] }, { writeRoots: ['/tmp/project/**'] }])('refuses unproved write scope $writeRoots', async ({ writeRoots }) => {
    const command = vi.fn(local);
    await expect(verifyCodexConductorHostNode(process.execPath, writeRoots, { environment, command })).rejects.toThrow();
    expect(command).not.toHaveBeenCalled();
  });

  // an admission result cannot survive changes to the selected bridge while it was awaited
  it('rejects bridge drift after the exact host job', async () => {
    const current = { ...environment };
    const root = await scope();
    const node = await protectedNode();
    const command: typeof run = async (...args) => {
      const result = await local(...args);
      current.RAC_HOST_TMUX_DIR = '/tmp/another-bridge';
      return result;
    };
    await expect(verifyCodexConductorHostNode(node, [root], { environment: current, command })).rejects.toThrow();
  });
});
