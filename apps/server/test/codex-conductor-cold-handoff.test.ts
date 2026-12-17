import { createHash } from 'node:crypto';
import { appendFile, link, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { stageCodexConductorColdHandoff, verifyCodexConductorColdHandoff } from '../src/transports/codex-conductor-cold-handoff.js';

import { checkpoint, coldFixture, relative, threadId } from './helpers/codex-conductor-cold-fixture.js';
import { codexConductorAppCatalogFixture } from './helpers/codex-conductor-app-catalog.js';

const fixtures: string[] = [];
// digest only exact fixture bytes
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
// clean only the independently allocated fixture paths
afterEach(async () => {
  for (const path of fixtures.splice(0)) await rm(path, { recursive: true, force: true });
});

it('copies exact private history to fresh inodes and does not adopt a retry', async () => {
  const f = await coldFixture(fixtures);
  const copied = await stageCodexConductorColdHandoff(f.input);
  expect(copied).toMatchObject({ threadId, restoreGeneration: f.input.restoreGeneration, checkpointSha256: sha(checkpoint), rollout: { sha256: sha(f.rollout) } });
  const rollout = join(f.target.home.path, relative);
  expect(await readFile(rollout, 'utf8')).toBe(f.rollout);
  expect((await lstat(rollout)).ino).not.toBe((await lstat(f.name)).ino);
  expect(await readFile(join(f.target.compaction.path, 'compaction.json'), 'utf8')).toBe(f.journal);
  expect(await readdir(f.target.home.path)).toEqual(['sessions']);
  expect((await lstat(join(f.target.compaction.path, 'compaction.lock'))).size).toBe(0);
  const verified = await verifyCodexConductorColdHandoff({ ...f.expected, roots: f.target, handoff: copied! });
  expect(verified?.document).toEqual(f.document);
  expect(verified?.current()).toBe(true);
  expect(await stageCodexConductorColdHandoff(f.input)).toBeUndefined();
  expect(await readFile(rollout, 'utf8')).toBe(f.rollout);
  f.revoke();
  expect(verified?.current()).toBe(false);
});

// native persists the complete console catalogue in the first session record
it('copies and independently verifies a rollout with the finalized wide console catalog', async () => {
  const f = await coldFixture(fixtures);
  await mkdir(f.input.cwd, { mode: 0o700 });
  const catalog = await codexConductorAppCatalogFixture(dirname(f.input.cwd), f.input.cwd);
  const header = JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: f.input.cwd,
    model_provider: 'openai', dynamic_tools: catalog } });
  const retained = header + f.rollout.slice(f.rollout.indexOf('\n'));
  expect(Buffer.byteLength(header)).toBeGreaterThan(256 * 1024);
  await writeFile(f.name, retained);
  const copied = await stageCodexConductorColdHandoff(f.input);
  expect(copied?.rollout.sha256).toBe(sha(retained));
  expect(await readFile(join(f.target.home.path, relative), 'utf8')).toBe(retained);
  expect((await verifyCodexConductorColdHandoff({ ...f.expected, roots: f.target, handoff: copied! }))?.current()).toBe(true);
});

// unrelated metadata may not borrow unused capacity from the tool declarations
it.each(['metadata', 'catalog', 'fork'] as const)('refuses an unsupported wide %s without copying', async mode => {
  const f = await coldFixture(fixtures);
  const payload = { id: threadId, cwd: f.input.cwd, model_provider: 'openai',
    ...(mode === 'metadata' ? { base_instructions: 'x'.repeat(256 * 1024) }
      : { dynamic_tools: [{ description: 'x'.repeat(mode === 'catalog' ? 1024 * 1024 : 270 * 1024) }] }),
    ...(mode === 'fork' ? { forked_from_id: '019ff1a2-b3c4-7d5e-8f60-112233445567' } : {}) };
  await writeFile(f.name, JSON.stringify({ type: 'session_meta', payload }) + f.rollout.slice(f.rollout.indexOf('\n')));
  expect(await stageCodexConductorColdHandoff(f.input)).toBeUndefined();
  expect(await readdir(f.target.home.path)).toEqual([]);
});

it.each(['symlink', 'hardlink', 'wrong-thread', 'second-rollout', 'bad-journal', 'revoked'] as const)(
  'will not stage a %s predecessor', async mode => {
    const f = await coldFixture(fixtures);
    // mutate only the exact synthetic predecessor
    if (mode === 'symlink' || mode === 'hardlink') {
      const preserved = join(f.source.home.path, 'separate');
      await rename(f.name, preserved);
      await (mode === 'symlink' ? symlink : link)(preserved, f.name);
    } else if (mode === 'wrong-thread') {
      await writeFile(f.name, f.rollout.replace(threadId, '019ff1a2-b3c4-7d5e-8f60-112233445567'));
    } else if (mode === 'second-rollout') {
      await writeFile(f.name.replace('18-42-07', '18-42-08'), f.rollout, { mode: 0o600 });
    } else if (mode === 'bad-journal') {
      await appendFile(join(f.source.compaction.path, 'compaction.json'), ' ');
    } else f.revoke();
    expect(await stageCodexConductorColdHandoff(f.input)).toBeUndefined();
    expect(await readdir(f.target.home.path)).toEqual([]);
  });

it('refuses a different inode even when the staged bytes and manifest match', async () => {
  const f = await coldFixture(fixtures);
  const handoff = (await stageCodexConductorColdHandoff(f.input))!;
  const verify = () => verifyCodexConductorColdHandoff({ ...f.expected, roots: f.target, handoff });
  const now = await verify();
  expect(now?.current()).toBe(true);
  const replaced = join(f.target.home.path, relative);
  await rename(replaced, join(f.target.home.path, 'owned-old-copy'));
  await writeFile(replaced, f.rollout, { mode: 0o600 });
  expect(now?.current()).toBe(false);
  expect(await verify()).toBeUndefined();
});

// verify only the backing stub for the actual guest-only helper tmpfs
it('accepts only the exact owned empty helper backing stub during paused containment', async () => {
  const f = await coldFixture(fixtures);
  const handoff = (await stageCodexConductorColdHandoff(f.input))!;
  const home = f.target.home.path;
  const stub = join(home, 'tmp', 'arg0-linux');
  await mkdir(stub, { recursive: true, mode: 0o700 });
  await writeFile(join(home, 'config.toml'), '', { mode: 0o600, flag: 'wx' });
  const verify = () => verifyCodexConductorColdHandoff({ ...f.expected, roots: f.target, handoff, preparedMount: true });
  const staged = await verify();
  expect(staged?.current()).toBe(true);
  // neither extra contents nor a later alias may reuse the existing stage witness
  await writeFile(join(stub, 'unexpected-alias'), '', { mode: 0o600, flag: 'wx' });
  expect(staged?.current()).toBe(false);
  expect(await verify()).toBeUndefined();
});
