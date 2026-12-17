import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readlinkSync, realpathSync, rmdirSync, unlinkSync,
  writeFileSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { codexConductorProbeResources } from './codex-conductor-probe-resources-generated.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';

const unavailable = 'Conductor target synthetic proof unavailable';
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const directoryFlags = flags | constants.O_DIRECTORY;
const maxOutput = 16 * 1024;
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const counter = z.string().regex(/^(?:0|[1-9]\d{0,23})$/u);
const reportSchema = z.object({ schema: z.literal('rac-codex-conductor-target-synthetic/v1'),
  canEnableConductor: z.literal(false), runnerPid: z.number().int().min(2).max(0x7fff_ffff), runnerStartTime: counter,
  outerNetworkNamespace: z.string().regex(/^net:\[[1-9]\d{0,19}\]$/u),
  nativeSha256: hash, helperSha256: hash, stageSha256: z.object({ versionSchemaAuthContext: hash,
    credentialFdContention: hash, directSandbox: hash, codeModeSandbox: hash, questions: hash, watches: hash }).strict() }).strict();
type File = Readonly<{ path: string; device: string; inode: string; sha256: string }>;
export type CodexConductorTargetProbeEvidence = Readonly<{ sha256: string; resourceSha256: string;
  runnerPid: number; runnerStartTime: string; outerNetworkNamespace: string }>;
type Options = Readonly<{ bootstrap: CodexConductorPermitDirectory; program: File; helper: File; signal: AbortSignal; current(): boolean }>;

const resources = Object.freeze(codexConductorProbeResources.map(row => [row.name, row.sha256] as const));

// identify the exact trusted fixture source and its compact observations without retaining raw stderr
function sha(bytes: string | Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

// preserve every relevant source mutation across the no-credential probe
function stamp(entry: BigIntStats): string {
  return [entry.dev, entry.ino, entry.uid, entry.mode, entry.nlink, entry.size, entry.ctimeNs, entry.mtimeNs].map(String).join(':');
}

// bind the stored target ELF and helper independently of Python's report
function installed(source: File): string {
  const fd = openSync(source.path, flags);
  try {
    const entry = fstatSync(fd, { bigint: true });
    // unknown or mutable source identities cannot run even synthetic fixtures
    if (!entry.isFile() || entry.nlink !== 1n || (entry.mode & 0o022n) !== 0n || String(entry.dev) !== source.device
        || String(entry.ino) !== source.inode || entry.size < 1n || entry.size > 512n * 1024n ** 2n
        || realpathSync(source.path) !== source.path || stamp(entry) !== stamp(lstatSync(source.path, { bigint: true }))) throw new Error(unavailable);
    return stamp(entry);
  } finally { closeSync(fd); }
}

// observe a named pinned directory inside the actual sealed receiver rather than a configurable scratch path
function checkDirectory(fd: number, path: string, expected?: CodexConductorPermitDirectory): BigIntStats {
  const opened = fstatSync(fd, { bigint: true });
  const named = lstatSync(path, { bigint: true });
  // do not require a constant mtime when publishing our own deliberately bounded children
  if (!opened.isDirectory() || !named.isDirectory() || opened.uid !== BigInt(process.getuid?.() ?? -1)
      || opened.uid !== named.uid || opened.mode !== named.mode || (opened.mode & 0o7777n) !== 0o700n
      || opened.dev !== named.dev || opened.ino !== named.ino || realpathSync(path) !== path
      || expected !== undefined && (String(opened.dev) !== expected.device || String(opened.ino) !== expected.inode
        || Number(opened.uid) !== expected.uid || expected.path !== path)) throw new Error(unavailable);
  return opened;
}

// a real child selected by spawn must match the physical host proc birth published by the fixed script
function birth(pid: number): string {
  const fd = openSync(`/proc/${pid}/stat`, flags);
  try {
    const bytes = Buffer.allocUnsafe(4097);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const value = bytes.subarray(0, count).toString('utf8');
    const parsed = counter.safeParse(value.slice(value.lastIndexOf(')') + 2).split(' ')[19]);
    // cap the whole read and reject a foreign process identity
    if (count <= 0 || count >= bytes.length || !value.startsWith(`${pid} (`) || !parsed.success) throw new Error(unavailable);
    return parsed.data;
  } finally { closeSync(fd); }
}

// launch only the fixed trusted Python entry point with no credential, inherited control fd or global home
async function execute(shell: string, options: Options): Promise<ReturnType<typeof reportSchema.parse> & { outputSha256: string }> {
  const namespace = readlinkSync('/proc/self/ns/net');
  const result = await new Promise<{ raw: Buffer; pid: number; start: string }>((resolve, reject) => {
    const child = spawn('/usr/bin/python3', ['-I', '-B', join(shell, 'codex-conductor-target-synthetic.py'),
      options.program.path, options.helper.path, options.program.sha256, options.helper.sha256], {
      stdio: ['ignore', 'pipe', 'pipe'], cwd: shell, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: shell, TMPDIR: shell },
    });
    let stdout = Buffer.alloc(0);
    let total = 0;
    let start: string | undefined;
    let failed = false;
    // stop only this owned Python child; isolated fixtures have kernel die-with-parent ownership
    const abort = (): void => {
      if (failed) return;
      failed = true;
      child.kill('SIGKILL');
    };
    // require actual host proc observation independently of the script's output
    child.once('spawn', () => {
      try { start = birth(child.pid!); if (!options.current() || options.signal.aborted) abort(); }
      catch { abort(); }
    });
    child.once('error', abort);
    child.stdout.on('data', (bytes: Buffer) => {
      total += bytes.length;
      if (total > maxOutput || !options.current()) abort();
      else stdout = Buffer.concat([stdout, bytes], stdout.length + bytes.length);
    });
    child.stderr.on('data', (bytes: Buffer) => {
      // diagnostics are never accepted as proof and cannot exhaust parent memory
      if ((total += bytes.length) > maxOutput) abort();
    });
    options.signal.addEventListener('abort', abort, { once: true });
    child.once('close', (code, signal) => {
      options.signal.removeEventListener('abort', abort);
      // only the physical child exit with supported owned identity can produce the bounded output
      if (failed || code !== 0 || signal !== null || start === undefined || child.pid === undefined
          || !options.current() || options.signal.aborted) reject(new Error(unavailable));
      else resolve({ raw: stdout, pid: child.pid, start });
    });
  });
  const report = reportSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.raw)));
  // never promote a supplied headline; validate exact source, same host process and fixed stage observations
  if (report.runnerPid !== result.pid || report.runnerStartTime !== result.start || report.outerNetworkNamespace !== namespace
      || report.nativeSha256 !== options.program.sha256 || report.helperSha256 !== options.helper.sha256
      || readlinkSync('/proc/self/ns/net') !== namespace) throw new Error(unavailable);
  return { ...report, outputSha256: sha(result.raw) };
}

/** run only compiled-package native fixture sources before a real credential descriptor is ever opened */
export async function runCodexConductorTargetProbe(options: Options): Promise<CodexConductorTargetProbeEvidence> {
  const name = 'target-probes';
  const root = openSync(options.bootstrap.path, directoryFlags);
  let child: number | undefined;
  let physical: { path: string; dev: bigint; ino: bigint } | undefined;
  const created: { name: string; stamp: string }[] = [];
  const current = () => {
    try { return !options.signal.aborted && options.current() && checkDirectory(root, options.bootstrap.path, options.bootstrap) !== undefined; }
    catch { return false; }
  };
  try {
    const initial = [installed(options.program), installed(options.helper)];
    if (!current()) throw new Error(unavailable);
    const directory = join(options.bootstrap.path, name);
    mkdirSync(`/proc/self/fd/${root}/${name}`, { mode: 0o700 });
    child = openSync(directory, directoryFlags);
    const identity = checkDirectory(child, directory);
    physical = { path: directory, dev: identity.dev, ino: identity.ino };
    // recreate only the fixed readonly compiled source list from hashed bytes
    for (const resource of codexConductorProbeResources) {
      const bytes = Buffer.from(resource.source, 'base64');
      if (sha(bytes) !== resource.sha256) throw new Error(unavailable);
      const fd = openSync(`/proc/self/fd/${child}/${resource.name}`, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o400);
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
        created.push({ name: resource.name, stamp: stamp(fstatSync(fd, { bigint: true })) });
      } finally { closeSync(fd); }
    }
    fsyncSync(child);
    const report = await execute(directory, { ...options, current });
    // the awaited Python diagnostics cannot prove a changed ELF, helper or script source
    if (initial[0] !== installed(options.program) || initial[1] !== installed(options.helper)
        || !current() || created.some(file => file.stamp !== stamp(lstatSync(`/proc/self/fd/${child}/${file.name}`, { bigint: true })))) throw new Error(unavailable);
    return Object.freeze({ sha256: report.outputSha256, resourceSha256: sha(JSON.stringify(resources)), runnerPid: report.runnerPid,
      runnerStartTime: report.runnerStartTime, outerNetworkNamespace: report.outerNetworkNamespace });
  } finally {
    try {
      // remove only still-pinned generated sources and this attempt's fresh exact directory
      if (child !== undefined && physical !== undefined) {
        const named = checkDirectory(child, physical.path);
        if (named.dev !== physical.dev || named.ino !== physical.ino) throw new Error(unavailable);
        for (const file of created) {
          const path = `/proc/self/fd/${child}/${file.name}`;
          if (stamp(lstatSync(path, { bigint: true })) !== file.stamp) throw new Error(unavailable);
          unlinkSync(path);
        }
        checkDirectory(root, options.bootstrap.path, options.bootstrap);
        rmdirSync(`/proc/self/fd/${root}/${name}`);
        fsyncSync(root);
      }
    } finally {
      if (child !== undefined) closeSync(child);
      closeSync(root);
    }
  }
}
