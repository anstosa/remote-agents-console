import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { NativeOmxDurableOwner, readNativeOmxTerminalOwner, retireNativeOmxTerminalOwner } from '../src/transports/native-omx-durable-owner.js';
import { NativeOmxOwnerStore } from '../src/transports/native-omx-owner-store.js';
import type { NativeOmxOwnerProof } from '../src/transports/native-omx-control.js';

const proof: NativeOmxOwnerProof = {
  contract: 'omx.native-app-server/v1', bindingId: 'binding', bindingGeneration: 1, rootId: 'root',
  ownerInstanceId: 'owner', canonicalCwd: '/workspace', canonicalCodexHome: '/profile',
  launcher: { pid: 101, startTime: '1234' }, appServer: { pid: 102, startTime: '1235', executableDigest: 'c'.repeat(64) },
  pluginDistributionDigest: 'sha256:' + 'd'.repeat(64), reconnectCapability: 'a'.repeat(40), rendezvousPath: '/private/control.sock',
};

// use real private disk records without creating any agent authority
test('durable rotation retains both capabilities until the same controllerAttached commit', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-owner-')));
  await chmod(root, 0o700);
  try {
    const store = await NativeOmxOwnerStore.create(join(root, 'owner'));
    const owner = NativeOmxDurableOwner.fresh(store);
    await expect(owner.persist(proof, 'thread', 1)).rejects.toThrow('selection unproved');
    await owner.persist(proof, undefined, 1);
    await expect(NativeOmxDurableOwner.recover(store.identity(), async () => true)).rejects.toThrow();
    await owner.persist(proof, 'thread', 3);
    const rotated = { ...proof, reconnectCapability: 'b'.repeat(40) };
    const stage = { retainedProof: proof, retainedLastSequence: 3, provisionalProof: rotated, provisionalSequence: 8,
      selectedThreadId: 'thread', controllerActivation: 'activation' };
    await expect(owner.stage({ ...stage, provisionalProof: { ...rotated, rootId: 'other' } })).rejects.toThrow('rotation invalid');
    await owner.stage(stage);
    // a crash across the acknowledgement cannot lose the old capability
    const recovered = await NativeOmxDurableOwner.recover(store.identity(), async observed => {
      expect(observed.selectedThreadId).toBe('thread');
      expect(observed.proof).not.toHaveProperty('reconnectCapability');
      return observed.proof.bindingId === proof.bindingId;
    });
    expect(recovered.reconnectOwners().map(candidate => candidate.proof.reconnectCapability)).toEqual([rotated.reconnectCapability, proof.reconnectCapability]);
    await expect(recovered.persist(proof, 'thread', 9)).rejects.toThrow('commit unproved');
    await expect(recovered.persist(rotated, 'foreign', 9)).rejects.toThrow('commit unproved');
    await recovered.persist(rotated, 'thread', 9);
    const committed = await NativeOmxDurableOwner.recover(store.identity(), async () => true);
    expect(committed.reconnectOwners()).toEqual([{ proof: rotated, selectedThreadId: 'thread', lastSequence: 9 }]);
    await expect(NativeOmxDurableOwner.recover(store.identity(), async () => false)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a new provisional receipt can replace only the exact proved ambiguous recovery pair', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-rotate-')));
  await chmod(root, 0o700);
  try {
    const store = await NativeOmxOwnerStore.create(join(root, 'owner'));
    const owner = NativeOmxDurableOwner.fresh(store);
    await owner.persist(proof, undefined, 1);
    await owner.persist(proof, 'thread', 3);
    const rotated = { ...proof, reconnectCapability: 'b'.repeat(40) };
    const next = { ...proof, reconnectCapability: 'c'.repeat(40) };
    await owner.stage({ retainedProof: proof, retainedLastSequence: 3, provisionalProof: rotated, provisionalSequence: 6,
      selectedThreadId: 'thread', controllerActivation: 'old-activation' });
    await expect(owner.stage({ retainedProof: proof, retainedLastSequence: 3, provisionalProof: next, provisionalSequence: 6,
      selectedThreadId: 'thread', controllerActivation: 'stale-activation' })).rejects.toThrow('stage owner changed');
    await owner.stage({ retainedProof: rotated, retainedLastSequence: 6, provisionalProof: next, provisionalSequence: 10,
      selectedThreadId: 'thread', controllerActivation: 'new-activation' });
    expect(owner.reconnectOwners().map(candidate => candidate.proof.reconnectCapability)).toEqual([next.reconnectCapability, rotated.reconnectCapability]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


// an interrupted generic holder close must not lose already finalized authority
test('terminal owner persists a redacted idempotent receipt and retires only the exact directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rac-omx-terminal-'));
  await chmod(root, 0o700);
  try {
    const store = await NativeOmxOwnerStore.create(join(root, 'owner'));
    const owner = NativeOmxDurableOwner.fresh(store);
    await owner.persist(proof, undefined, 1);
    await owner.persist(proof, 'thread', 3);
    const { reconnectCapability: _secret, ...publicProof } = proof;
    const terminal = {
      launchId: 'launch', ownerInstanceId: proof.ownerInstanceId, supervisor: proof.launcher,
      selectedThreadId: 'thread', lastSequence: 5, publicProof,
      close: { bindingId: proof.bindingId, bindingGeneration: proof.bindingGeneration, rootId: proof.rootId,
        mode: 'terminate' as const, appServer: 'exited' as const, binding: 'finalized' as const,
        sessionEndObserved: true, stateFlushed: true, releasedAt: 1 },
    };
    await expect(owner.persistTerminal({ ...terminal, close: { ...terminal.close, stateFlushed: false } })).rejects.toThrow();
    await owner.persistTerminal(terminal);
    expect(await readFile(join(root, 'owner/owner.json'), 'utf8')).not.toContain(proof.reconnectCapability);
    expect(owner.reconnectOwners()).toEqual([]);
    expect(await readNativeOmxTerminalOwner(store.identity(), record => record.launchId === 'launch')).toMatchObject(terminal);
    expect(await readNativeOmxTerminalOwner(store.identity(), () => false)).toBeUndefined();
    await expect(retireNativeOmxTerminalOwner(store.identity(), () => false)).rejects.toThrow();
    // model a killed generic holder leaving its exact old Unix socket pathname behind
    const socketPath = join(root, 'owner/control.sock');
    const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1],()=>process.exit(0))', socketPath], { stdio: 'ignore' });
    await once(child, 'close');
    await chmod(socketPath, 0o600);
    const socket = await lstat(socketPath, { bigint: true });
    await expect(retireNativeOmxTerminalOwner(store.identity(), () => true, { device: socket.dev, inode: socket.ino + 1n })).rejects.toThrow('socket identity unproved');
    expect(await readNativeOmxTerminalOwner(store.identity(), () => true)).toBeDefined();
    await retireNativeOmxTerminalOwner(store.identity(), record => record.launchId === 'launch', { device: socket.dev, inode: socket.ino });
    expect(await readNativeOmxTerminalOwner(store.identity(), () => true)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
