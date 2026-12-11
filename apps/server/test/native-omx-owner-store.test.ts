import { chmod, lstat, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { NativeOmxOwnerStore } from '../src/transports/native-omx-owner-store.js';

// preserve a rotated private receipt without adopting a replacement record
test('native OMX owner store atomically retains private exact capability receipts', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-store-')));
  await chmod(root, 0o700);
  const directory = join(root, 'holder');
  try {
    const store = await NativeOmxOwnerStore.create(directory);
    const initial = { bindingId: 'binding', reconnectCapability: 'initial-inert-capability' };
    await store.persist(initial);
    expect(await store.read()).toEqual(initial);
    expect((await lstat(join(directory, 'owner.json'))).mode & 0o777).toBe(0o600);
    const rotated = { ...initial, reconnectCapability: 'rotated-inert-capability' };
    await store.persist(rotated);
    expect(await store.read()).toEqual(rotated);
    await expect(NativeOmxOwnerStore.create(directory)).rejects.toThrow();
    await expect(NativeOmxOwnerStore.recover(store.identity(), async () => false)).rejects.toThrow('unproved');
    const recovered = await NativeOmxOwnerStore.recover(store.identity(), async record => JSON.stringify(record) === JSON.stringify(rotated));
    expect(await recovered.read()).toEqual(rotated);
    await rename(join(directory, 'owner.json'), join(directory, 'original.json'));
    await writeFile(join(directory, 'owner.json'), 'unrelated', { mode: 0o600 });
    await expect(store.persist(initial)).rejects.toThrow('record changed');
    await expect(store.read()).rejects.toThrow('record changed');
  } finally {
    // remove only the exact disposable test root
    await rm(root, { recursive: true, force: true });
  }
});
