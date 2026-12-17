import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';

const roots: string[] = [];

// remove only allocated negative metadata fixtures
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

describe('actual Conductor caller host pid mapping', () => {
  // a native host process has one identity in both actual proc views
  it('binds the current caller to its actual kernel lifetime and executable', () => {
    const actual = snapshotCodexConductorHostSelf('/proc');
    expect(actual.hostPid).toBe(process.pid);
    expect(actual.namespacePid).toBe(process.pid);
    expect(actual.startTime).toMatch(/^\d+$/u);
    expect(actual.namespaces.pid).toMatch(/^pid:\[/u);
    expect(Object.isFrozen(actual)).toBe(true);
  });

  // an ordinary private directory cannot impersonate the proc filesystem
  it('refuses a directory pretending to be a host process view', async () => {
    const root = await mkdtemp('/tmp/rac-host-self-'); roots.push(root);
    expect(() => snapshotCodexConductorHostSelf(root)).toThrow('Conductor host caller identity unavailable');
  });

  // even a link to real proc cannot silently change the configured boundary
  it('refuses an aliased proc root', async () => {
    const root = await mkdtemp('/tmp/rac-host-self-'); roots.push(root);
    const path = join(root, 'proc'); await symlink('/proc', path);
    expect(() => snapshotCodexConductorHostSelf(path)).toThrow();
  });
});
