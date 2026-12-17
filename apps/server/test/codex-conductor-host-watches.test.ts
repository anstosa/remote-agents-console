import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { openCodexConductorHostWatches, readCodexConductorRetiredWatch, type CodexConductorHostWatchAdmission,
  type CodexConductorHostWatches } from '../src/transports/codex-conductor-host-watches.js';

const canIsolate = process.platform === 'linux' && spawnSync('/usr/bin/cc', ['--version']).status === 0
  && spawnSync('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true'], { timeout: 5000 }).status === 0;
const disposals: Array<() => Promise<void>> = [];
const userKey = Buffer.alloc(32, 72);

// use actual isolated stdio but never interpret or execute the submitted fixture shell source
const program = String.raw`
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>

int main(void) {
  /* ensure no real credentials or prohibited workspace source reached the executable */
  if (getenv("CODEX_CREDENTIALS_DIRECTORY_FD") || access(".codex/private.txt", F_OK) == 0) return 19;
  FILE *stage = fopen("native-booted", "w");
  if (!stage) return 2;
  fputs("fixture", stage);
  fclose(stage);
  char line[65536];
  while (fgets(line, sizeof(line), stdin)) {
    /* select only actual known fixture methods and preserve the generated request id */
    int initialize = strstr(line, "\"method\":\"initialize\"") != NULL;
    int command = strstr(line, "\"method\":\"command/exec\"") != NULL;
    int silent = strstr(line, "silent-fixture") != NULL;
    char *id = strstr(line, "\"id\":\"");
    if (!id) continue;
    id += 6;
    char *endid = strchr(id, '"');
    if (!endid) return 3;
    *endid = 0;
    if (initialize) {
      printf("{\"id\":\"%s\",\"result\":{\"userAgent\":\"test-native\",\"codexHome\":\"/role/home\",\"platformFamily\":\"unix\",\"platformOs\":\"linux\"}}\n", id);
      fflush(stdout);
      continue;
    }
    /* do not accept another production-like method in the simulator */
    if (!command) return 4;
    const char *selector = "\"processId\":\"";
    char *processId = strstr(endid+1, selector);
    if (!processId) return 5;
    processId += strlen(selector);
    char *end = strchr(processId, '"');
    if (!end) return 6;
    *end = 0;
    FILE *physical = fopen("native-commands", "a");
    if (!physical) return 7;
    fputs("command\n", physical);
    fclose(physical);
    /* output only the exact known fixture frames and a typed terminal result */
    printf("{\"method\":\"command/exec/outputDelta\",\"params\":{\"processId\":\"%s\",\"stream\":\"stdout\",\"capReached\":false,\"deltaBase64\":\"emVybwpvbmUKdHdvCnRocmVlCg==\"}}\n", processId);
    printf("{\"method\":\"command/exec/outputDelta\",\"params\":{\"processId\":\"%s\",\"stream\":\"stderr\",\"capReached\":false,\"deltaBase64\":\"aGlkZGVuIGRpYWdub3N0aWMK\"}}\n", processId);
    fflush(stdout);
    /* only the fixture worktree controls whether the native rpc posts its result */
    while (silent && access("finish-fixture", F_OK) != 0) usleep(10000);
    printf("{\"id\":\"%s\",\"result\":{\"exitCode\":7,\"stdout\":\"\",\"stderr\":\"\"}}\n", id);
    fflush(stdout);
  }
  return 0;
}
`;

// create only exact owned private test directories and a synthetic app-server ELF
async function fixture() {
  const root = await mkdtemp('/tmp/rac-host-watches-');
  let host: CodexConductorHostWatches | undefined;
  disposals.push(async () => {
    // retain unknown test state until the exact contained process has retired
    if (host !== undefined) expect(await host.stop()).toBe(true);
    await rm(root, { recursive: true, force: true });
  });
  const sidecarRoot = join(root, 'sidecars');
  const files = {
    workspace: join(root, 'workspace'), operator: join(root, 'operator'), sidecars: sidecarRoot, watch: join(sidecarRoot, 'watch'),
    watches: join(sidecarRoot, 'watch', 'windows'),
    main: join(root, 'profile'), mainTemp: join(root, 'profile', 'temp'), mainHome: join(root, 'profile', 'home'),
  };
  // all mutable profile sources are disjoint from the actual worktree
  for (const name of Object.values(files)) await mkdir(name, { mode: 0o700 });
  await mkdir(join(files.workspace, '.codex'), { mode: 0o700 });
  await writeFile(join(files.workspace, '.codex', 'private.txt'), 'synthetic masked source');
  const c = join(root, 'native.c');
  const application = join(root, 'native');
  await writeFile(c, program, { mode: 0o600 });
  const compiled = spawnSync('/usr/bin/cc', ['-Werror', '-Wall', '-o', application, c], { timeout: 5000, encoding: 'utf8' });
  expect(compiled.status, compiled.stderr).toBe(0);
  const observed = await lstat(files.watches, { bigint: true });
  const policy = compileCodexConductorPolicy({ allowWrite: [], denyWrite: [], denyRead: [], allowedDomains: [], deniedDomains: ['*'], env: [] }, {
    cwd: files.workspace, operatorHome: files.operator, roleHome: '/role/home', tempDirectory: '/role/tmp',
    namespaceStorage: { roleHomeSource: files.mainHome, tempDirectorySource: files.mainTemp }, privatePaths: [files.main, files.sidecars],
    readOnlyPaths: [], protectedRoots: [], commandEnvironment: {},
  });
  const owner = { ownerAgentId: 'fixture-agent', ownerBirth: 'fixture-holder-birth', placeId: 'fixture:/watch',
    cwd: files.workspace, policyGeneration: 'fixture-policy-generation' };
  const current = { available: true };
  const opts = { directory: { path: files.watches, uid: Number(observed.uid), device: String(observed.dev), inode: String(observed.ino) },
    key: userKey, owner, policy, program: { path: application, sha256: createHash('sha256').update(await readFile(application)).digest('hex') },
    featureInventory: 'shell_tool stable true\ncode_mode_host stable true\nnetwork_proxy stable false\n',
    // only actual fixture source retention survives mock controller withdrawal
    current: () => current.available && statSync(files.watches, { bigint: true }).ino === observed.ino,
    retention: { lines: 2, bytes: 4096 } };
  // install at most one actual immutable storage writer
  const ownerWatches = () => {
    host = openCodexConductorHostWatches(opts);
    expect(host).toBeDefined();
    return host!;
  };
  const launch = { binding: { ...owner, watchId: 'fixture-watch', watchBirth: randomUUID() }, policy, command: 'silent-fixture' };
  const actualSidecar = await lstat(files.sidecars, { bigint: true });
  const sidecars = { path: files.sidecars, device: String(actualSidecar.dev), inode: String(actualSidecar.ino), uid: Number(actualSidecar.uid) };
  return { root, files, opts, sidecars, current, ownerWatches, launch, physical: join(files.workspace, 'native-commands'),
    booted: join(files.workspace, 'native-booted') };
}

// assert actual durable state from the sole owned per-watch directory
async function statePath(files: Awaited<ReturnType<typeof fixture>>['files']): Promise<string> {
  const children = await readdir(files.watches);
  expect(children).toHaveLength(1);
  return join(files.watches, children[0]!, 'state.json');
}

// close every exact isolated stage before deleting only its fixture root
afterEach(async () => {
  for (const finish of disposals.splice(0).reverse()) await finish();
});

it.runIf(canIsolate)('stages without native execution, survives an absent reader, detects replay loss and settles one exact request', async () => {
  const f = await fixture();
  const host = f.ownerWatches();
  expect(openCodexConductorHostWatches(f.opts)).toBeUndefined();
  const staged = await host.stage(f.launch);
  expect(staged).toBeDefined();
  expect(host.status(staged!.opened)).toMatchObject({ kind: 'staged' });
  expect(existsSync(f.booted)).toBe(false);
  expect(existsSync(f.physical)).toBe(false);
  expect(await host.stage(f.launch)).toBe(staged);
  const file = await statePath(f.files);
  let dispatched = 0;
  // reflect a synchronously committed exact Head operation rather than an unqualified boolean admission
  const admit: CodexConductorHostWatchAdmission = (operation, enqueue) => {
    expect(operation.opened).toEqual(staged!.opened);
    expect(operation.prepared).toEqual(staged!.prepared);
    expect(operation.lineSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.parse(readFileSync(file, 'utf8')).row.phase).toBe('start-pending');
    enqueue();
    expect(JSON.parse(readFileSync(file, 'utf8')).row.phase).toBe('dispatch-unknown');
    dispatched++;
    return true;
  };
  // deliberately discard the first acknowledgement; a repeat must not enqueue again
  await host.start(staged!.capability, admit);
  expect(await host.start(staged!.capability, admit)).toBe('unknown');
  expect(await host.stage(f.launch)).toBeUndefined();
  await vi.waitFor(() => expect(existsSync(f.physical)).toBe(true));
  expect(dispatched).toBe(1);
  expect(await readFile(f.physical, 'utf8')).toBe('command\n');
  expect(host.status(staged!.opened)).toMatchObject({ kind: 'enqueued' });
  await vi.waitFor(() => expect(host.read(staged!.opened, 0)).toMatchObject({ gap: true, first: 2, next: 2, end: 4, lines: [] }));
  expect(host.read({ ...staged!.opened, origin: { ...staged!.opened.origin, stdoutOrigin: 'different' } }, 2)).toBeUndefined();
  expect(host.read(staged!.opened, 2, 1)).toMatchObject({ gap: false, next: 3, lines: [{ index: 2, line: 'two' }] });
  // no reader or active caller owns this isolated native lifetime
  await delay(75);
  expect(host.status(staged!.opened)).toMatchObject({ kind: 'enqueued' });
  await writeFile(join(f.files.workspace, 'finish-fixture'), 'done');
  await vi.waitFor(() => expect(host.status(staged!.opened)).toMatchObject({ kind: 'exited', status: 7 }));
  expect(host.read(staged!.opened, 3)).toMatchObject({ terminal: true, lines: [{ index: 3, line: 'three' }] });
  await expect(lstat(`/proc/${staged!.prepared.init.birth.pid}`)).rejects.toMatchObject({ code: 'ENOENT' });
  const retired = await host.retire(staged!.opened);
  expect(retired).toMatchObject({ kind: 'retired', ...staged!.opened });
  expect(await host.retire(staged!.opened)).toEqual(retired);
  expect(await host.stage({ ...f.launch, binding: { ...f.launch.binding, watchBirth: randomUUID() } })).toBeUndefined();
  expect(await host.stop()).toBe(true);
  // natural completion remains terminal even after exact physical cleanup
  expect(readCodexConductorRetiredWatch({ sidecars: f.sidecars, key: userKey, owner: f.opts.owner,
    attempt: staged!.opened, current: () => true })?.status).toMatchObject({ kind: 'exited', status: 7, outputEnd: 4 });
});

it.runIf(canIsolate)('binds final stdout and permits only a fresh current holder after authenticated Watch retirement', async () => {
  const f = await fixture();
  const old = f.ownerWatches();
  const staged = (await old.stage(f.launch))!;
  // this test grants only the contained fixture's exact command enqueue
  const grant: CodexConductorHostWatchAdmission = (_intent, enqueue) => { enqueue(); return true; };
  expect(await old.start(staged.capability, grant)).toBe('enqueued');
  await vi.waitFor(() => expect(old.read(staged.opened, 2)?.end).toBe(4));
  expect(await old.stop()).toBe(true);
  const input = { sidecars: f.sidecars, key: userKey, owner: f.opts.owner, attempt: staged.opened, current: () => true };
  const terminal = readCodexConductorRetiredWatch(input);
  expect(terminal?.status).toMatchObject({ kind: 'retired', outputEnd: 4 });
  expect(terminal?.page(3, 64)).toMatchObject({ from: 3, end: 4, terminal: true, lines: [{ index: 3, line: 'three' }] });
  expect(terminal?.page(5, 64)).toBeUndefined();
  expect(readCodexConductorRetiredWatch({ ...input, command: 'different command' })).toBeUndefined();
  expect(readCodexConductorRetiredWatch({ ...input, current: () => false })).toBeUndefined();
  expect(readCodexConductorRetiredWatch({ ...input, attempt: { binding: staged.opened.binding } })).toBeUndefined();

  const path = join(f.files.sidecars, 'successor');
  await mkdir(path, { mode: 0o700 });
  const pin = await lstat(path, { bigint: true });
  const owner = { ...f.opts.owner, ownerBirth: randomUUID(), policyGeneration: randomUUID() };
  const successor = openCodexConductorHostWatches({ ...f.opts, owner,
    directory: { path, uid: Number(pin.uid), device: String(pin.dev), inode: String(pin.ino) } })!;
  disposals.push(async () => { expect(await successor.stop()).toBe(true); });
  const binding = { ...staged.opened.binding, ...owner, watchBirth: randomUUID() };
  const launch = { ...f.launch, binding, predecessor: terminal?.retirement };
  // a retirement diagnostic alone cannot start a replacement window
  expect(await successor.stage(launch)).toBeUndefined();
  const next = (await successor.stage(launch, terminal?.retirement))!;
  expect(next.opened.origin).not.toEqual(staged.opened.origin);
  expect(await readFile(f.physical, 'utf8')).toBe('command\n');
  expect(await successor.start(next.capability, grant)).toBe('enqueued');
  await vi.waitFor(async () => expect(await readFile(f.physical, 'utf8')).toBe('command\ncommand\n'));
  expect(await successor.stage({ ...launch, binding: { ...binding, watchBirth: randomUUID() } }, terminal?.retirement)).toBeUndefined();
  const state = await statePath(f.files);
  await writeFile(join(state, '..', 'stdout.json'), '{}');
  expect(readCodexConductorRetiredWatch(input)).toBeUndefined();
});

it.runIf(canIsolate)('physically retires the exact blocked or live Watch, preserving the predecessor receipt', async () => {
  const f = await fixture();
  const host = f.ownerWatches();
  expect(await host.stage({ ...f.launch, policy: { ...f.launch.policy } })).toBeUndefined();
  const first = (await host.stage(f.launch))!;
  const retired = await host.retire(first.opened);
  expect(retired).toMatchObject({ kind: 'retired', ...first.opened });
  expect(existsSync(f.booted)).toBe(false);
  const launch = { ...f.launch, binding: { ...f.launch.binding, watchBirth: randomUUID() }, predecessor: retired };
  const second = (await host.stage(launch))!;
  expect(second.opened.origin).not.toEqual(first.opened.origin);
  expect(await host.start(second.capability, (_request, enqueue) => { enqueue(); return true; })).toBe('enqueued');
  await vi.waitFor(() => expect(existsSync(f.physical)).toBe(true));
  expect(await host.retire(first.opened)).toEqual(retired);
  expect(host.status(second.opened)).toMatchObject({ kind: 'enqueued' });
  const exact = await host.retire(second.opened);
  expect(exact).toMatchObject({ kind: 'retired', ...second.opened });
  expect(await readFile(f.physical, 'utf8')).toBe('command\n');
  await expect(lstat(`/proc/${second.prepared.init.birth.pid}`)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.runIf(canIsolate)('refuses late asynchronous command admission and never retries its consumed start', async () => {
  const f = await fixture();
  const host = f.ownerWatches();
  const staged = (await host.stage(f.launch))!;
  let enqueue: (() => undefined) | undefined;
  expect(await host.start(staged.capability, (_intent, write) => { enqueue = write; return true; })).toBe('unknown');
  expect(() => enqueue?.()).toThrow();
  expect(await host.start(staged.capability, (_intent, write) => { write(); return true; })).toBe('unknown');
  expect(existsSync(f.physical)).toBe(false);
  expect(host.status(staged.opened)).toEqual({ kind: 'unknown' });
  expect(await host.retire(staged.opened)).toMatchObject({ kind: 'retired', ...staged.opened });
});

it.runIf(canIsolate)('retains exact dispatch uncertainty when admission is lost after the native write', async () => {
  const f = await fixture();
  const host = f.ownerWatches();
  const stage = (await host.stage(f.launch))!;
  const path = await statePath(f.files);
  let writes = 0;
  const grant: CodexConductorHostWatchAdmission = (_exact, enqueue) => {
    enqueue();
    writes++;
    return false;
  };
  expect(await host.start(stage.capability, grant)).toBe('unknown');
  expect(await host.start(stage.capability, grant)).toBe('unknown');
  expect(writes).toBe(1);
  await vi.waitFor(async () => expect(JSON.parse(await readFile(path, 'utf8')).row).toMatchObject({ phase: 'held', lineCommitment: expect.any(String) }));
  expect(await readFile(path, 'utf8')).not.toContain(f.launch.command);
  expect(host.status(stage.opened)).toEqual({ kind: 'unknown' });
  expect(await host.retire(stage.opened)).toMatchObject({ kind: 'retired', ...stage.opened });
  expect(await Promise.all([host.stop(), host.stop()])).toEqual([true, true]);
  // reaping an actual uncertain dispatch allows cleanup, not a fresh cold launch
  expect(readCodexConductorRetiredWatch({ sidecars: f.sidecars, key: userKey, owner: f.opts.owner,
    attempt: stage.opened, current: () => true })).toMatchObject({ status: { kind: 'unknown' }, retirement: { kind: 'retired' } });
});
