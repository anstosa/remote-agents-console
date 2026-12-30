import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createStockOmxHolderEndpoint,
  createStockOmxRetirementProof,
  normalizeStockOmxContainedEnvironment,
  readStockOmxContainedHolderLaunchDescriptor,
  retireStockOmxForkCreator,
  stockOmxContainedHolderArguments,
  stockOmxHolderArguments,
  stockOmxHolderArgv,
  writeStockOmxContainedHolderLaunchDescriptor,
  type StockOmxHolderEndpoint,
} from '../src/transports/stock-omx-holder-control.js';
import type { StockOmxOwnerReceipt } from '../src/transports/stock-omx-owner.js';
import { connectHolder, type LineChannel } from '../src/transports/structured.js';
import { inspectStockOmxLaunchAttempt, persistStockOmxContainedHolderRoute, reserveStockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';

const roots: string[] = [];
const processes: ChildProcess[] = [];
const channels: LineChannel[] = [];

// remove every bounded test fixture and process after each case
afterEach(async () => {
  // close connected holder clients before removing their sockets
  for (const channel of channels.splice(0)) channel.close();
  // terminate only test-owned holders that failed to settle naturally
  for (const child of processes.splice(0)) {
    // an already exited process needs no signal
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }
  // remove only roots created by this test file
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// wait for one deterministic local condition without hiding an unbounded test hang
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // poll only until the fixed deadline
  while (Date.now() < deadline) {
    // the first successful observation settles the wait
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('condition did not settle');
}

// read the public boot-qualified identity used by the real holder protocol
function processIdentity(pid: number): StockOmxOwnerReceipt['wrapper'] {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  const fields = stat.slice(close + 2).trim().split(/\s+/u);
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const uid = Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]);
  return {
    pid, startTime: fields[19]!,
    bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), uid,
  };
}

// resolve when one child exits and retain its exact code and signal
async function exited(child: ChildProcess): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  // an already settled child can be returned without another listener
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return await new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
}

// use stock omx's utc daily filename in executable holder fixtures
const fixtureTime = Date.UTC(2026, 11, 30, 23, 59, 59, 900);

// keep fixture dates independent of the host clock and actual midnight
function dailyLog(logs: string, dayOffset = 0): string {
  return join(logs, `omx-${new Date(fixtureTime + dayOffset * 86_400_000).toISOString().slice(0, 10)}.jsonl`);
}

// control only the fixture process clock and optional filesystem fault boundaries
async function holderBootstrap(root: string, today: string, tomorrow: string, hook = ''): Promise<{ bootstrap: string; clockFile: string; marker: string; reads: string }> {
  const bootstrap = join(root, 'bootstrap.mjs');
  const clockFile = join(root, 'clock');
  const marker = join(root, 'mutation-ready');
  const reads = join(root, 'prefix-reads');
  await writeFile(clockFile, String(fixtureTime));
  await writeFile(bootstrap, `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const today = ${JSON.stringify(today)};
const tomorrow = ${JSON.stringify(tomorrow)};
const clockFile = ${JSON.stringify(clockFile)};
const marker = ${JSON.stringify(marker)};
const reads = ${JSON.stringify(reads)};
// intercept only fixture file reads while retaining real file handles and bytes
const interceptReads = action => {
  const nativeOpen = fsp.open.bind(fsp);
  fsp.open = async (...args) => {
    const handle = await nativeOpen(...args);
    const nativeRead = handle.read.bind(handle);
    handle.read = async (...input) => {
      await action(handle.fd);
      return await nativeRead(...input);
    };
    return handle;
  };
};
const NativeDate = Date;
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length === 0 ? [Number(fs.readFileSync(clockFile, 'utf8'))] : args)); }
  static now() { return Number(fs.readFileSync(clockFile, 'utf8')); }
};
${hook}
syncBuiltinESMExports();
`);
  return { bootstrap, clockFile, marker, reads };
}

// launch a real holder with a wrapper that writes controllable evidence after eof
async function directHolder(eof: string, setup: (logs: string, ownerId: string) => Promise<void>, hook = '') {
  const root = await mkdtemp(join(tmpdir(), 'rac-stock-holder-'));
  roots.push(root);
  const dataSocket = join(root, 'data.sock');
  const controlSocket = join(root, 'control.sock');
  const stateRoot = join(root, 'conversation', '.omx', 'state');
  const logs = join(root, 'conversation', '.omx', 'logs');
  const info = join(root, 'processes.json');
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await mkdir(logs, { recursive: true, mode: 0o700 });
  const ownerId = 'owner-session-1';
  await setup(logs, ownerId);
  const { bootstrap, clockFile, marker, reads } = await holderBootstrap(root, dailyLog(logs), dailyLog(logs, 1), hook);
  const wrapperScript = [
    "const { spawn } = require('node:child_process')",
    "const { appendFileSync, renameSync, rmSync, truncateSync, writeFileSync } = require('node:fs')",
    'const [info, stateRoot, ownerId, today, tomorrow, clockFile, marker] = process.argv.slice(1)',
    "const native = spawn(process.execPath, ['-e', `process.stdin.resume(); process.stdin.once('end', () => process.exit(0))`], { stdio: ['pipe', 'ignore', 'ignore'] })",
    "writeFileSync(stateRoot + '/session.json', JSON.stringify({ session_id: ownerId, pid: process.pid }))",
    'writeFileSync(info, JSON.stringify({ wrapper: process.pid, child: native.pid }))',
    "const end = JSON.stringify({ event: 'session_end', session_id: ownerId }) + '\\n'",
    'process.stdin.resume()',
    `process.stdin.once('end', () => { native.stdin.end(); native.once('close', () => { ${eof}; rmSync(stateRoot + '/session.json'); process.exit(0) }) })`
  ].join(';');
  const control: StockOmxHolderEndpoint = {
    schema: 'rac-stock-omx-holder-control/v1', socket: controlSocket,
    stateRoot, generation: 'generation-test-1'
  };
  const command = stockOmxHolderArgv(dataSocket, control, [process.execPath, '-e', wrapperScript, info, stateRoot, ownerId, dailyLog(logs), dailyLog(logs, 1), clockFile, marker]);
  const holder = spawn(command[0]!, ['--import', bootstrap, ...command.slice(1)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let holderError = '';
  holder.stderr?.setEncoding('utf8');
  holder.stderr?.on('data', (chunk: string) => { holderError = `${holderError}${chunk}`.slice(-8_192); });
  processes.push(holder);
  // the child identity can appear before the holder binds its two listening endpoints
  await waitFor(() => {
    try { return JSON.parse(readFileSync(info, 'utf8')).child > 1 && lstatSync(controlSocket).isSocket() && lstatSync(dataSocket).isSocket(); } catch { return false; }
  }).catch(() => { throw new Error(`Holder did not start: ${holderError}`); });
  const pids = JSON.parse(await readFile(info, 'utf8')) as { wrapper: number; child: number };
  const identity = { stateRoot, ownerId, wrapper: processIdentity(pids.wrapper), child: processIdentity(pids.child) };
  return { control, stateRoot, logs, holder, identity, pids, controlSocket, dataSocket, reads, marker };
}

describe('stock OMX holder control', () => {
  it('keeps the generic holder argv separate from the typed stock lifecycle arguments', () => {
    const control: StockOmxHolderEndpoint = {
      schema: 'rac-stock-omx-holder-control/v1', socket: '/tmp/control.sock',
      stateRoot: '/tmp/root/.omx/state', generation: 'generation-1',
    };
    expect(stockOmxHolderArguments('/tmp/data.sock', control, ['omx', 'exec'])).toEqual([
      '/tmp/data.sock', '--stock-omx-holder', '/tmp/control.sock', '/tmp/root/.omx/state',
      'generation-1', '--', 'omx', 'exec',
    ]);
    expect(() => stockOmxHolderArguments('/tmp/data.sock', { ...control, socket: '/tmp/data.sock' }, ['omx'])).toThrow('launch is invalid');
    const generated = createStockOmxHolderEndpoint('/tmp/private-holders', '/tmp/root/.omx/state');
    expect(generated).toMatchObject({
      schema: 'rac-stock-omx-holder-control/v1', stateRoot: '/tmp/root/.omx/state',
      socket: expect.stringMatching(/^\/tmp\/private-holders\/c-[0-9a-f-]{36}\.sock$/u),
      generation: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    });
  });

  it('persists only one bounded contained launch descriptor and passes its exact path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-stock-holder-descriptor-'));
    roots.push(root);
    const attemptDirectory = join(root, 'attempt');
    const workingDirectory = join(root, 'work');
    const home = join(root, 'home');
    const codexHome = join(home, '.codex');
    const omxRoot = join(root, 'omx');
    // all explicit fixture coordinates remain private and canonical
    for (const path of [attemptDirectory, workingDirectory, home, codexHome, omxRoot]) await mkdir(path, { recursive: true, mode: 0o700 });
    const spec = {
      program: '/usr/bin/env',
      args: ['/usr/bin/omx', '--direct', 'app-server', '--listen', 'stdio://'],
      env: { PATH: '/fixture/bin:/usr/bin', HOME: home, CODEX_HOME: codexHome },
      stockOmx: {
        omxRoot, stateRoot: join(omxRoot, '.omx/state'), wrapperProgram: '/usr/bin/omx', codexProgram: '/usr/bin/codex',
        bootstrapStopper: {
          eventName: 'sessionStart' as const, source: 'sessionFlags' as const, sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear' as const, command: '/usr/bin/false', async: false as const,
          onFailure: 'block' as const, timeoutSec: 10 as const,
        },
      },
    };
    const descriptor = await writeStockOmxContainedHolderLaunchDescriptor(attemptDirectory, workingDirectory, spec);
    expect(descriptor).toBe(join(attemptDirectory, 'holder-launch.json'));
    expect((await stat(descriptor)).mode & 0o777).toBe(0o600);
    await expect(readStockOmxContainedHolderLaunchDescriptor(descriptor)).resolves.toEqual({
      schema: 'rac-stock-omx-contained-holder-launch/v1', attemptDirectory, workingDirectory, spec,
    });
    expect(stockOmxContainedHolderArguments(join(root, 'holder.sock'), descriptor)).toEqual([
      join(root, 'holder.sock'), '--stock-omx-contained-holder', descriptor,
    ]);
    // an identical retry reuses the frozen descriptor, while changed bytes cannot replace it
    await expect(writeStockOmxContainedHolderLaunchDescriptor(attemptDirectory, workingDirectory, spec)).resolves.toBe(descriptor);
    await expect(writeStockOmxContainedHolderLaunchDescriptor(attemptDirectory, workingDirectory, {
      ...spec, env: { ...spec.env, HOME: join(root, 'other-home') },
    })).rejects.toThrow();
    expect((await readStockOmxContainedHolderLaunchDescriptor(descriptor)).spec.env).toEqual(spec.env);
    const refusedDirectory = join(root, 'refused-attempt');
    await mkdir(refusedDirectory, { mode: 0o700 });
    await expect(writeStockOmxContainedHolderLaunchDescriptor(refusedDirectory, workingDirectory, {
      ...spec, env: { ...spec.env, OPENAI_API_KEY: 'must-not-persist' },
    })).rejects.toThrow('environment is invalid');
    await expect(writeStockOmxContainedHolderLaunchDescriptor(refusedDirectory, workingDirectory, {
      ...spec, setup: 'echo must-not-persist',
    })).rejects.toThrow('setup is unsupported');
    expect(await readdir(refusedDirectory)).toEqual([]);
    const relay = 'http://127.0.0.1:43123';
    expect(normalizeStockOmxContainedEnvironment({
      ...spec.env, HTTP_PROXY: relay, HTTPS_PROXY: relay, ALL_PROXY: relay, NO_PROXY: '127.0.0.1,localhost',
    })).toMatchObject({ HTTP_PROXY: relay, HTTPS_PROXY: relay, ALL_PROXY: relay, NO_PROXY: '127.0.0.1,localhost' });
    expect(() => normalizeStockOmxContainedEnvironment({
      ...spec.env, HTTP_PROXY: 'http://example.com:80', HTTPS_PROXY: relay, ALL_PROXY: relay, NO_PROXY: '127.0.0.1,localhost',
    })).toThrow('relay environment is invalid');
    expect(() => normalizeStockOmxContainedEnvironment({ ...spec.env, HTTP_PROXY: relay })).toThrow('relay environment is invalid');
  });

  // reproduce damaged history while driving the real shutdown handshake
  it('retires the exact owner despite damaged and oversized historical logs', async () => {
    const damaged = `${'\0'.repeat(235)}{"event":"session_start"}\n`;
    const fixture = await directHolder('appendFileSync(today, end)', async logs => {
      await writeFile(dailyLog(logs), damaged);
      await writeFile(join(logs, 'session-history.jsonl'), '\0broken wrapper history\n');
      const old = dailyLog(logs, -1);
      await writeFile(old, damaged);
      await truncate(old, 65 * 1024 * 1024);
    });
    const { control, stateRoot, logs, holder, pids, controlSocket, dataSocket, identity } = fixture;
    const { ownerId } = identity;
    const owner: StockOmxOwnerReceipt = {
      schema: 'rac-stock-omx-owner-evidence/v1', ownerId,
      threadId: '0190abcd-1234-7abc-8abc-1234567890ab', turnId: 'turn-1',
      wrapper: identity.wrapper, child: identity.child,
      lineageToken: 'lineage-1', history: { startIndex: 0, reconciledIndex: 1 }
    };

    const untrustedClosed = await new Promise<boolean>(resolve => {
      const untrusted = connect(controlSocket);
      untrusted.once('connect', () => untrusted.write('{"schema":"rac-stock-omx-holder-retire/v1","action":"exec"}\n'));
      untrusted.once('close', () => resolve(true));
      untrusted.once('error', () => resolve(false));
    });
    expect(untrustedClosed).toBe(true);
    expect(processIdentity(pids.wrapper)).toEqual(owner.wrapper);
    expect(processIdentity(pids.child)).toEqual(owner.child);

    // typed identity refusals leave both original births and the historical log untouched
    for (const [endpoint, selected] of [
      [{ ...control, generation: 'generation-stale' }, identity],
      [control, { ...identity, wrapper: { ...identity.wrapper, startTime: '0' } }],
      [control, { ...identity, child: { ...identity.child, startTime: '0' } }]
    ] as const) {
      await expect(retireStockOmxForkCreator(endpoint, selected, 2_000)).rejects.toMatchObject({ reason: 'process_identity_changed' });
      expect(processIdentity(pids.wrapper)).toEqual(owner.wrapper);
      expect(processIdentity(pids.child)).toEqual(owner.child);
      expect(await readFile(dailyLog(logs), 'utf8')).toBe(damaged);
    }

    const first = await connectHolder(dataSocket, { attempts: 100, intervalMs: 10 });
    expect(first).toBeDefined();
    channels.push(first!.channel);
    let firstClosed = false;
    first!.channel.onClose(() => { firstClosed = true; });
    const competitorClosed = await new Promise<boolean>(resolve => {
      const competitor = connect(dataSocket);
      competitor.once('connect', () => competitor.write('{"from":0}\n'));
      competitor.once('close', () => resolve(true));
      competitor.once('error', () => resolve(false));
    });
    expect(competitorClosed).toBe(true);
    expect(firstClosed).toBe(false);

    const retirement = await retireStockOmxForkCreator(control, identity, 10_000);
    expect(retirement).toEqual({
      schema: 'rac-stock-omx-fork-creator-retirement/v1', stateRoot, ownerId,
      wrapper: owner.wrapper, child: owner.child, shutdown: 'stdin-eof', returnCode: 0,
      sessionEndObserved: true, wrapperExited: true, childExited: true, remainingDescendants: 0
    });
    await expect(exited(holder)).resolves.toEqual({ code: 0, signal: null });
    expect(() => readFileSync(`/proc/${pids.wrapper}/stat`)).toThrow();
    expect(() => readFileSync(`/proc/${pids.child}/stat`)).toThrow();
    expect(await readFile(dailyLog(logs), 'utf8')).toBe(`${damaged}${JSON.stringify({ event: 'session_end', session_id: ownerId })}\n`);

    const proof = createStockOmxRetirementProof(retirement!, owner, {
      rootId: 'root-12345678-1234-4abc-8abc-1234567890ab', generation: 2,
    }, new Date('2026-12-08T12:00:00.000Z'));
    expect(proof).toMatchObject({
      schema: 'rac-stock-omx-retirement-proof/v1', threadId: owner.threadId,
      rootId: 'root-12345678-1234-4abc-8abc-1234567890ab', recordGeneration: 2,
      ownerId, wrapper: owner.wrapper, child: owner.child,
      basis: 'graceful-stop-receipt', retiredAt: '2026-12-08T12:00:00.000Z',
    });
    expect(proof.proofId).toMatch(/^retirement-[0-9a-f-]{36}$/u);
  }, 20_000);

  // prove that an absent rollover path and a previous partial line both allow a fresh record
  it('accepts a new owner end in the rollover file', async () => {
    const fixtures = await Promise.all([
      directHolder(`writeFileSync(clockFile, '${fixtureTime + 200}'); appendFileSync(tomorrow, end)`, async () => {}),
      directHolder(`writeFileSync(clockFile, '${fixtureTime + 200}'); appendFileSync(tomorrow, '\\n' + end)`, async (logs, ownerId) => {
        await writeFile(dailyLog(logs, 1), JSON.stringify({ event: 'session_end', session_id: ownerId }));
      })
    ]);
    // both wrapper lifetimes must prove their own retirement
    for (const fixture of fixtures) {
      await expect(retireStockOmxForkCreator(fixture.control, fixture.identity, 5_000)).resolves.toMatchObject({ sessionEndObserved: true });
      await expect(exited(fixture.holder)).resolves.toEqual({ code: 0, signal: null });
    }
  }, 10_000);

  // reject a change to the first file while the second file is being sampled
  it.each(['baseline', 'terminal'] as const)('rejects a cross-file replacement during %s capture', async phase => {
    const hook = `
let replaced = false;
interceptReads(async fd => {
  if (!replaced && fs.readlinkSync('/proc/self/fd/' + fd) === tomorrow
      && ${phase === 'baseline' ? '!fs.existsSync(marker)' : 'fs.existsSync(marker)'}) {
    replaced = true;
    fs.renameSync(today, today + '.replaced');
    fs.writeFileSync(today, '{}\\n');
  }
});`;
    const f = await directHolder("appendFileSync(today, end); appendFileSync(tomorrow, '{}\\n'); writeFileSync(marker, '1')", async logs => {
      await writeFile(dailyLog(logs), '{}\n');
      await writeFile(dailyLog(logs, 1), '{}\n');
    }, hook);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'lifecycle_log_changed' });
    // refused admission leaves the original births available for an exact retry
    if (phase === 'baseline') {
      expect(processIdentity(f.pids.wrapper)).toEqual(f.identity.wrapper);
      await expect(retireStockOmxForkCreator(f.control, f.identity)).resolves.toMatchObject({ sessionEndObserved: true });
    }
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  });

  // a changed descriptor cannot be silently selected by a baseline retry
  it('refuses replacement between pathname inspection and descriptor open', async () => {
    const hook = `
const nativeOpen = fsp.open.bind(fsp);
let replaced = false;
fsp.open = async (path, ...args) => {
  if (!replaced && String(path).endsWith('/' + today.split('/').at(-1)) && (args[0] & fs.constants.O_NONBLOCK)) {
    replaced = true;
    fs.renameSync(today, today + '.old-inode');
    fs.writeFileSync(today, '{}\\n');
  }
  return await nativeOpen(path, ...args);
};`;
    const f = await directHolder('appendFileSync(today, end)', async logs => {
      await writeFile(dailyLog(logs), '{}\n');
    }, hook);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'lifecycle_log_changed' });
    expect(processIdentity(f.pids.wrapper)).toEqual(f.identity.wrapper);
    expect(processIdentity(f.pids.child)).toEqual(f.identity.child);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).resolves.toMatchObject({ sessionEndObserved: true });
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  });

  // growth cannot hide a replacement of the other selected file
  it('rejects replacement alongside concurrent baseline growth', async () => {
    const hook = `
const nativeStat = fsp.lstat.bind(fsp);
let todayStats = 0;
fsp.lstat = async (path, ...args) => {
  if (String(path).endsWith('/' + today.split('/').at(-1)) && ++todayStats === 3) {
    fs.appendFileSync(today, '{}\\n');
    fs.renameSync(tomorrow, tomorrow + '.replaced');
    fs.writeFileSync(tomorrow, '{}\\n');
  }
  return await nativeStat(path, ...args);
};`;
    const f = await directHolder('appendFileSync(today, end)', async logs => {
      await writeFile(dailyLog(logs), '{}\n');
      await writeFile(dailyLog(logs, 1), '{}\n');
    }, hook);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'lifecycle_log_changed' });
    expect(processIdentity(f.pids.wrapper)).toEqual(f.identity.wrapper);
    expect(processIdentity(f.pids.child)).toEqual(f.identity.child);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).resolves.toMatchObject({ sessionEndObserved: true });
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  });

  // terminal pointer reads cannot outlive the log observation used by their receipt
  it('revalidates both logs after awaiting the terminal pointer', async () => {
    const hook = `
const nativeStat = fsp.lstat.bind(fsp);
let replaced = false;
fsp.lstat = async (path, ...args) => {
  if (!replaced && String(path).endsWith('/session.json') && fs.existsSync(marker)) {
    replaced = true;
    fs.renameSync(today, today + '.replaced');
    fs.writeFileSync(today, '{}\\n');
  }
  return await nativeStat(path, ...args);
};`;
    const f = await directHolder("appendFileSync(today, end); writeFileSync(marker, '1')", async logs => {
      await writeFile(dailyLog(logs), '{}\n');
    }, hook);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'lifecycle_log_changed' });
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  });

  // pointer creation during final log validation invalidates the shared snapshot
  it('refuses a pointer published during final log validation', async () => {
    const hook = `
const nativeStat = fsp.lstat.bind(fsp);
let published = false;
let terminalStats = 0;
fsp.lstat = async (path, ...args) => {
  // target the cached rollover file during the final terminal recheck
  if (!published && fs.existsSync(marker) && String(path).endsWith('/' + tomorrow.split('/').at(-1)) && ++terminalStats === 2) {
    published = true;
    fs.writeFileSync(today.replace(/logs\\/[^/]+$/, 'state/session.json'), JSON.stringify({ session_id: 'foreign-owner', pid: process.pid }));
  }
  return await nativeStat(path, ...args);
};`;
    const f = await directHolder("appendFileSync(today, end); writeFileSync(marker, '1')", async logs => {
      await writeFile(dailyLog(logs), '{}\n');
    }, hook);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'lifecycle_log_changed' });
    expect(JSON.parse(await readFile(join(f.stateRoot, 'session.json'), 'utf8')).session_id).toBe('foreign-owner');
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  });

  // a missing ancestor binding cannot hide a pointer inside the pinned state directory
  it('preserves a present pointer across temporary ancestor rebinding', async () => {
    const hook = `
const nativeStat = fsp.lstat.bind(fsp);
let moved = false;
fsp.lstat = async (path, ...args) => {
  // rebind only during the first terminal pointer lookup
  if (!moved && fs.existsSync(marker) && String(path).endsWith('/session.json')) {
    moved = true;
    const parent = today.slice(0, today.lastIndexOf('/logs/'));
    fs.renameSync(parent, parent + '.temporarily-moved');
    try { return await nativeStat(path, ...args); }
    finally { fs.renameSync(parent + '.temporarily-moved', parent); }
  }
  return await nativeStat(path, ...args);
};`;
    const f = await directHolder("appendFileSync(today, end); writeFileSync(marker, '1'); process.once('exit', () => writeFileSync(stateRoot + '/session.json', JSON.stringify({ session_id: ownerId, pid: process.pid })))", async logs => {
      await writeFile(dailyLog(logs), '{}\n');
    }, hook);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'shutdown_incomplete' });
    expect(JSON.parse(await readFile(join(f.stateRoot, 'session.json'), 'utf8')).session_id).toBe(f.identity.ownerId);
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  }, 20_000);

  // disconnected admission stays exclusive until its outstanding read unwinds
  it('refuses overlapping admission after disconnect and permits an exact retry', async () => {
    const hook = `
const nativeOpen = fsp.open.bind(fsp);
let delayed = false;
fsp.open = async (...args) => {
  const handle = await nativeOpen(...args);
  if (String(args[0]).endsWith('/' + today.split('/').at(-1))) {
    const nativeRead = handle.read.bind(handle);
    const nativeClose = handle.close.bind(handle);
    let abandoned = false;
    handle.read = async (...input) => {
      if (!delayed) {
        delayed = abandoned = true;
        fs.writeFileSync(reads, 'pending');
        while (!fs.existsSync(marker)) await new Promise(resolve => setTimeout(resolve, 10));
      }
      return await nativeRead(...input);
    };
    handle.close = async () => {
      await nativeClose();
      if (abandoned) fs.writeFileSync(reads, 'unwound');
    };
  }
  return handle;
};`;
    const f = await directHolder('appendFileSync(today, end)', async logs => {
      await writeFile(dailyLog(logs), '{}\n');
    }, hook);
    const socket = connect(f.controlSocket);
    socket.on('error', () => {});
    await new Promise<void>(resolve => socket.once('connect', resolve));
    socket.write(`${JSON.stringify({
      schema: 'rac-stock-omx-holder-retire/v1', action: 'retire', generation: f.control.generation,
      ...f.identity
    })}\n`);
    await waitFor(() => { try { return readFileSync(f.reads, 'utf8') === 'pending'; } catch { return false; } });
    socket.destroy();
    await expect(retireStockOmxForkCreator(f.control, f.identity, 2_000)).rejects.toMatchObject({ reason: 'shutdown_incomplete' });
    expect(processIdentity(f.pids.wrapper)).toEqual(f.identity.wrapper);
    expect(processIdentity(f.pids.child)).toEqual(f.identity.child);
    await writeFile(f.marker, 'release');
    await waitFor(() => { try { return readFileSync(f.reads, 'utf8') === 'unwound'; } catch { return false; } });
    await expect(retireStockOmxForkCreator(f.control, f.identity)).resolves.toMatchObject({ sessionEndObserved: true });
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  });

  // abandoned optional history reads must not multiply across admission retries
  it('keeps stalled wrapper history single-flight after controller disconnect', async () => {
    const hook = `
const nativeOpen = fsp.open.bind(fsp);
fsp.open = async (...args) => {
  const handle = await nativeOpen(...args);
  // only optional history reads stall in this fixture
  if (String(args[0]).endsWith('/session-history.jsonl')) {
    const nativeRead = handle.read.bind(handle);
    handle.read = async (...input) => {
      fs.appendFileSync(reads, 'read\\n');
      // eof from the fresh controller releases the abandoned diagnostic
      while (!fs.existsSync(marker)) await new Promise(resolve => setTimeout(resolve, 10));
      return await nativeRead(...input);
    };
  }
  return handle;
};`;
    const f = await directHolder("appendFileSync(today, end); writeFileSync(marker, 'release')", async logs => {
      await writeFile(dailyLog(logs), '{}\n');
      await writeFile(join(logs, 'session-history.jsonl'), '{}\n');
    }, hook);
    const socket = connect(f.controlSocket);
    socket.on('error', () => {});
    await new Promise<void>(resolve => socket.once('connect', resolve));
    socket.write(`${JSON.stringify({
      schema: 'rac-stock-omx-holder-retire/v1', action: 'retire', generation: f.control.generation,
      ...f.identity
    })}\n`);
    await waitFor(() => { try { return readFileSync(f.reads, 'utf8') === 'read\n'; } catch { return false; } });
    socket.destroy();
    // allow the bounded diagnostic wait to expire while its underlying read remains pending
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(processIdentity(f.pids.wrapper)).toEqual(f.identity.wrapper);
    expect(processIdentity(f.pids.child)).toEqual(f.identity.child);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).resolves.toMatchObject({ sessionEndObserved: true });
    expect(await readFile(f.reads, 'utf8')).toBe('read\n');
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  });

  // stalled evidence operations cannot block the response loop or authorize late eof
  it('bounds slow admission and terminal reads without a late success', async () => {
    await Promise.all(['baseline', 'terminal'].map(async phase => {
      const hook = `
let delayed = false;
const nativeOpen = fsp.open.bind(fsp);
fsp.open = async (...args) => {
  const handle = await nativeOpen(...args);
  const nativeClose = handle.close.bind(handle);
  handle.close = async () => {
    await nativeClose();
    // publish the barrier after admission cleanup and its promise continuations unwind
    if (delayed && String(args[0]) === today.slice(0, today.lastIndexOf('/logs/'))) {
      setImmediate(() => fs.writeFileSync(reads, 'released'));
    }
  };
  return handle;
};
interceptReads(async fd => {
  if (!delayed && fs.readlinkSync('/proc/self/fd/' + fd) === today
      && ${phase === 'baseline' ? '!fs.existsSync(marker)' : 'fs.existsSync(marker)'}) {
    delayed = true;
    await new Promise(resolve => setTimeout(resolve, 16000));
  }
});`;
      const f = await directHolder("appendFileSync(today, end); writeFileSync(marker, '1')", async logs => {
        await writeFile(dailyLog(logs), '{}\n');
      }, hook);
      const began = performance.now();
      await expect(retireStockOmxForkCreator(f.control, f.identity), phase).rejects.toMatchObject({ reason: 'shutdown_incomplete' });
      expect(performance.now() - began).toBeLessThan(19_000);
      // expired admission leaves both processes available until a fresh request authorizes eof
      if (phase === 'baseline') {
        expect(processIdentity(f.pids.wrapper)).toEqual(f.identity.wrapper);
        expect(processIdentity(f.pids.child)).toEqual(f.identity.child);
        await waitFor(() => { try { return readFileSync(f.reads, 'utf8') === 'released'; } catch { return false; } });
        await expect(retireStockOmxForkCreator(f.control, f.identity)).resolves.toMatchObject({ sessionEndObserved: true });
      }
      await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
    }));
  }, 23_000);

  // unsafe admission must preserve both process births until a corrected exact retry
  it('rejects symlinks, foreign ownership and an oversized active prefix', async () => {
    await Promise.all(['file-link', 'directory-link', 'foreign-owner', 'prefix-limit'].map(async fault => {
      const hook = fault !== 'foreign-owner' ? '' : `
const stat = fsp.lstat.bind(fsp);
fsp.lstat = async (path, ...args) => {
  const value = await stat(path, ...args);
  if (String(path).endsWith('/' + today.split('/').at(-1)) && !fs.existsSync(marker) && value !== undefined) {
    value.uid += typeof value.uid === 'bigint' ? 1n : 1;
  }
  return value;
};`;
      const f = await directHolder('appendFileSync(today, end)', async logs => {
        // each fixture changes only its own private filesystem coordinate
        if (fault === 'file-link') {
          await writeFile(join(logs, 'linked-target'), '{}\n');
          await symlink('linked-target', dailyLog(logs));
        } else if (fault === 'directory-link') {
          await rename(logs, `${logs}.previous`);
          await symlink('logs.previous', logs);
        } else if (fault === 'prefix-limit') {
          await writeFile(dailyLog(logs), '');
          await truncate(dailyLog(logs), 64 * 1024 * 1024 + 1);
        } else {
          await writeFile(dailyLog(logs), '');
        }
      }, hook);
      const reason = fault === 'prefix-limit' ? 'lifecycle_log_limit' : 'lifecycle_log_unavailable';
      await expect(retireStockOmxForkCreator(f.control, f.identity), fault).rejects.toMatchObject({ reason });
      expect(processIdentity(f.pids.wrapper)).toEqual(f.identity.wrapper);
      expect(processIdentity(f.pids.child)).toEqual(f.identity.child);
      // remove only the injected obstacle before retrying the same process selection
      if (fault === 'file-link') {
        await rm(dailyLog(f.logs));
      } else if (fault === 'directory-link') {
        await rm(f.logs);
        await rename(`${f.logs}.previous`, f.logs);
      } else if (fault === 'prefix-limit') {
        await truncate(dailyLog(f.logs), 0);
      } else {
        await writeFile(f.marker, '1');
      }
      await expect(retireStockOmxForkCreator(f.control, f.identity)).resolves.toMatchObject({ sessionEndObserved: true });
      await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
    }));
  });

  // keep late process exit and terminal polling inside the default control-client budget
  it('delivers one incomplete response before the default client deadline', async () => {
    const f = await directHolder("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000)", async () => {});
    const began = performance.now();
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'shutdown_incomplete' });
    expect(performance.now() - began).toBeLessThan(19_000);
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
  }, 23_000);

  // stable suffix polling must reuse verified history until file metadata changes
  it('avoids repeated prefix reads during unchanged terminal polling', async () => {
    const hook = `
let count = 0;
interceptReads(async fd => {
  if (fs.readlinkSync('/proc/self/fd/' + fd) === today) {
    count += 1;
  }
});
process.on('exit', () => fs.writeFileSync(reads, String(count)));`;
    const f = await directHolder("appendFileSync(today, '\\n' + JSON.stringify({ event: 'session_end', session_id: 'other-owner' }) + '\\n')", async logs => {
      await writeFile(dailyLog(logs), '');
      await truncate(dailyLog(logs), 64 * 1024 * 1024);
    }, hook);
    await expect(retireStockOmxForkCreator(f.control, f.identity)).rejects.toMatchObject({ reason: 'shutdown_incomplete' });
    await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
    expect(Number(await readFile(f.reads, 'utf8'))).toBeLessThan(2_100);
  }, 24_000);

  // concrete filesystem failures take precedence over incidental wrapper text
  it('reports bounded failures without trusting incidental stderr', async () => {
    const cases = [
      { hook: '', eof: "process.stderr.write('the application mentioned ENOSPC: without an error header\\n')", reason: 'shutdown_incomplete' },
      { hook: '', eof: "process.stderr.write('Error: ENO'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); process.stderr.write('SPC: no space left on device\\n')", reason: 'storage_failure' },
      { hook: '', eof: "process.stderr.write('Error: ENOSPC: no space left on device\\n'); appendFileSync(today, '\\0' + end)", reason: 'lifecycle_log_corrupt' },
      { hook: `const stat = fsp.lstat.bind(fsp); fsp.lstat = async (path, ...args) => {
        // inject the fault only at the pinned terminal pointer lookup
        if (String(path).startsWith('/proc/self/fd/') && String(path).endsWith('/session.json') && fs.existsSync(marker)) throw Object.assign(new Error('EACCES: /private/pointer'), { code: 'EACCES' });
        return await stat(path, ...args);
      };`, eof: "appendFileSync(today, end); writeFileSync(marker, '1')", reason: 'storage_failure' }
    ];
    // independent fixture roots keep slow timeout cases bounded in parallel
    await Promise.all(cases.map(async ({ hook, eof, reason }) => {
      const f = await directHolder(eof, async () => {}, hook);
      await expect(retireStockOmxForkCreator(f.control, f.identity), eof).rejects.toMatchObject({ reason });
      await expect(exited(f.holder)).resolves.toEqual({ code: 0, signal: null });
    }));
  }, 23_000);

  // exercise missing, foreign, and corrupted shutdown evidence through the real control socket
  it('refuses stale, foreign, malformed, or replaced shutdown evidence', async () => {
    const fixtures = [
      { eof: "appendFileSync(today, '\\n')", partial: true, reason: 'shutdown_incomplete' },
      { eof: "appendFileSync(today, JSON.stringify({ event: 'session_end', session_id: 'another-owner' }) + '\\n')", reason: 'shutdown_incomplete' },
      { eof: "appendFileSync(today, '\\0' + end)", reason: 'lifecycle_log_corrupt' },
      { eof: 'appendFileSync(today, end.trimEnd())', reason: 'lifecycle_log_corrupt' },
      { eof: "renameSync(today, today + '.previous'); writeFileSync(today, end)", reason: 'lifecycle_log_changed' },
      { eof: "renameSync(today + '.old', tomorrow)", reason: 'lifecycle_log_changed' },
      { eof: 'truncateSync(today, 0)', reason: 'lifecycle_log_changed' },
      { eof: "writeFileSync(today, '{}\\n' + end + end)", reason: 'lifecycle_log_changed' },
      { eof: "appendFileSync(today, 'x'.repeat(1024 * 1024) + end)", reason: 'lifecycle_log_limit' }
    ];
    // run the slow missing evidence cases beside the immediate refusals
    await Promise.all(fixtures.map(async ({ eof, partial, reason }) => {
      const fixture = await directHolder(eof, async (logs, ownerId) => {
        const oldEnd = JSON.stringify({ event: 'session_end', session_id: ownerId });
        await writeFile(dailyLog(logs), partial ? oldEnd : `${oldEnd}\n`);
        await writeFile(`${dailyLog(logs)}.old`, `${oldEnd}\n`);
      });
      await expect(retireStockOmxForkCreator(fixture.control, fixture.identity, 20_000), eof).rejects.toMatchObject({ reason });
      const result = await exited(fixture.holder);
      expect(result.signal).toBeNull();
      expect(() => processIdentity(fixture.pids.wrapper)).toThrow();
      expect(() => processIdentity(fixture.pids.child)).toThrow();
    }));
  }, 24_000);

  it.each([false, true])('requires contained terminal proof with storage fault %s', async storageFault => {
    const root = await mkdtemp(join(tmpdir(), 'rac-stock-contained-holder-'));
    roots.push(root);
    const dataSocket = join(root, 'holders', 'contained-holder-agent.sock');
    const holders = join(root, 'holders');
    const attempts = join(root, 'attempts');
    const work = join(root, 'work');
    const home = join(root, 'home');
    const codexHome = join(home, '.codex');
    const omxRoot = join(root, 'omx');
    const stateRoot = join(omxRoot, '.omx', 'state');
    const logs = join(omxRoot, '.omx', 'logs');
    const wrapper = join(root, 'fixture-omx.py');
    const receivedInput = join(work, 'received-input.jsonl');
    const sourceThreadId = '019b076d-8465-7d12-a941-88b706c9205f';
    const childThreadId = '019b076d-8465-7d12-b260-eec7a2c15fc5';
    const lastTurnId = 'turn-source';
    const forkRequest = {
      id: 'holder-fork-1', method: 'thread/fork',
      params: { threadId: sourceThreadId, lastTurnId },
    };
    // all containment-writable coordinates are explicit owner-private fixture paths
    for (const path of [holders, attempts, work, home, codexHome, omxRoot, stateRoot, logs]) await mkdir(path, { recursive: true, mode: 0o700 });
    const ownerId = 'contained-owner-1';
    const wrapperScript = `#!/usr/bin/python3
import json,os,subprocess,sys
native=subprocess.Popen(['/usr/bin/sleep','60'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
state_root=os.environ['OMX_STATE_ROOT']
open(state_root + '/session.json', 'x').write(json.dumps({'session_id':${JSON.stringify(ownerId)}}))
payload=b''
for line in sys.stdin.buffer:
 payload += line
 request=json.loads(line)
 if request.get('method') == 'thread/fork':
  child={'id':${JSON.stringify(childThreadId)},'sessionId':${JSON.stringify(childThreadId)},'forkedFromId':${JSON.stringify(sourceThreadId)},'parentThreadId':None,'ephemeral':False,'cwd':${JSON.stringify(work)},'turns':[{'id':${JSON.stringify(lastTurnId)},'status':'completed'}]}
  print(json.dumps({'id':request['id'],'result':{'thread':child}},separators=(',',':')),flush=True)
open(${JSON.stringify(receivedInput)}, 'xb').write(payload)
native.terminate()
native.wait()
logs=state_root.removesuffix('/state') + '/logs'
open(${JSON.stringify(dailyLog(logs))}, 'a').write(json.dumps({'event':'session_end','session_id':${JSON.stringify(ownerId)}}) + '\\n')
os.unlink(state_root + '/session.json')
`;
    await writeFile(wrapper, wrapperScript, { mode: 0o700, flag: 'wx' });
    await chmod(wrapper, 0o700);
    const attempt = await reserveStockOmxLaunchAttempt(attempts, { agentId: 'contained-holder-agent', holderDirectory: holders, stateRoot });
    await persistStockOmxContainedHolderRoute(attempt, {
      schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: attempt.attemptId,
      claimId: attempt.claimId, agentId: attempt.agentId, dataSocket,
      controlSocket: attempt.endpoint.socket, pane: '%1', tmuxSocket: join(root, 'tmux.sock'),
      generationTag: attempt.gateGeneration,
    });
    const spec = {
      program: '/usr/bin/env', args: [wrapper, '--direct', 'app-server', '--listen', 'stdio://'],
      env: { PATH: '/fixture/bin:/usr/bin', HOME: home, CODEX_HOME: codexHome, OMX_STATE_ROOT: stateRoot },
      stockOmx: {
        omxRoot, stateRoot, wrapperProgram: wrapper, codexProgram: '/usr/bin/false',
        bootstrapStopper: {
          eventName: 'sessionStart' as const, source: 'sessionFlags' as const, sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear' as const, command: '/usr/bin/false', async: false as const,
          onFailure: 'block' as const, timeoutSec: 10 as const,
        },
      },
    };
    const descriptor = await writeStockOmxContainedHolderLaunchDescriptor(attempt.attemptDirectory, work, spec);
    const { bootstrap } = await holderBootstrap(root, dailyLog(logs), dailyLog(logs, 1), storageFault ? `
const open = fsp.open.bind(fsp);
fsp.open = async (path, ...args) => {
  if (String(path).endsWith('/terminal.json') && (args[0] & fs.constants.O_CREAT)) throw Object.assign(new Error('ENOSPC: /private/proof'), { code: 'ENOSPC' });
  return await open(path, ...args);
};` : '');
    const holderEntry = new URL('../src/transports/holder.ts', import.meta.url).pathname;
    const tsxLoader = new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).pathname;
    const holder = spawn(process.execPath, ['--import', tsxLoader, '--import', bootstrap, holderEntry, ...stockOmxContainedHolderArguments(dataSocket, descriptor)], {
      cwd: work, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let holderError = '';
    holder.stderr?.setEncoding('utf8');
    holder.stderr?.on('data', (chunk: string) => { holderError += chunk; });
    processes.push(holder);
    const connected = await connectHolder(dataSocket, { attempts: 500, intervalMs: 10 });
    const observedAttempt = await inspectStockOmxLaunchAttempt(attempt).catch(error => ({ error: String(error) }));
    expect(connected, `${holderError}\n${JSON.stringify(observedAttempt)}`).toBeDefined();
    channels.push(connected!.channel);
    const active = (await inspectStockOmxLaunchAttempt(attempt)).active;
    expect(active).toBeDefined();
    expect(connected!.hello).toMatchObject({ pid: active!.wrapper.pid, startTime: active!.wrapper.startTime });
    expect(connected!.hello.pid).not.toBe(holder.pid);
    await waitFor(() => {
      try { return readFileSync(`/proc/${active!.wrapper.pid}/task/${active!.wrapper.pid}/children`, 'utf8').trim() !== ''; } catch { return false; }
    });
    const nativePid = Number(readFileSync(`/proc/${active!.wrapper.pid}/task/${active!.wrapper.pid}/children`, 'utf8').trim());
    const delivered = new Promise<string>(resolve => connected!.channel.onLine(resolve));
    connected!.channel.send(JSON.stringify(forkRequest));
    const response = JSON.parse(await delivered) as { id: string; result: { thread: { id: string } } };
    expect(response).toMatchObject({ id: forkRequest.id, result: { thread: { id: childThreadId } } });
    const beforeRetirement = await inspectStockOmxLaunchAttempt(attempt);
    expect(beforeRetirement).toMatchObject({
      forkRequest: {
        attemptId: attempt.attemptId, claimId: attempt.claimId, requestId: forkRequest.id,
        sourceThreadId: forkRequest.params.threadId, lastTurnId: forkRequest.params.lastTurnId,
      },
      forkResult: { request: { requestId: forkRequest.id }, childThreadId },
    });
    const retiring = retireStockOmxForkCreator(attempt.endpoint, {
      stateRoot, ownerId, wrapper: processIdentity(active!.wrapper.pid), child: processIdentity(nativePid),
    }, 25_000);
    // namespace exit without durable terminal proof cannot authorize graceful retirement
    if (storageFault) {
      await expect(retiring).rejects.toMatchObject({ reason: 'storage_failure' });
      await expect(exited(holder)).resolves.toEqual({ code: 0, signal: null });
      expect((await inspectStockOmxLaunchAttempt(attempt)).terminal).toBeUndefined();
      return;
    }
    const retirement = await retiring;
    const afterRetirement = await inspectStockOmxLaunchAttempt(attempt).catch(error => ({ error: String(error) }));
    const lifecycleLog = await readFile(dailyLog(logs), 'utf8').catch(() => 'absent');
    expect(retirement, `${holderError}\nlog=${lifecycleLog}\n${JSON.stringify(afterRetirement)}`).toMatchObject({
      schema: 'rac-stock-omx-fork-creator-retirement/v1', ownerId, shutdown: 'stdin-eof', returnCode: 0,
      sessionEndObserved: true, wrapperExited: true, childExited: true, remainingDescendants: 0,
    });
    await expect(exited(holder)).resolves.toEqual({ code: 0, signal: null });
    const terminal = await inspectStockOmxLaunchAttempt(attempt);
    expect(terminal).toMatchObject({
      gate: 'started', active: { wrapper: { pid: connected!.hello.pid } },
      forkRequest: { requestId: forkRequest.id }, forkResult: { childThreadId },
      terminal: { monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0 },
    });
    expect(await readFile(receivedInput, 'utf8')).toBe(`${JSON.stringify(forkRequest)}\n`);
  }, 30_000);
});
