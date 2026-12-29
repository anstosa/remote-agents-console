import { open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { omxEntryIndex } from '../adapters/omx-processes.js';
import { parseProcStat, sameLiveProcStat } from '../domain/proc-stat.js';

export const terminalGenerationOption = '@rac_terminal_generation';
export const terminalPolicyOption = '@rac_terminal_input';
export const restartReleaseOption = '@rac_restart_release';
export const terminalLaunchVariable = 'RAC_TERMINAL_LAUNCH_GENERATION';

const generationPattern = /^[A-Za-z0-9_-]{24}$/u;

// assign a fresh managed terminal queue and lifecycle identity without changing older ids
export function terminalAgentId(socket: string, pane: string, generation?: string): string {
  return generation === undefined || !generationPattern.test(generation) ? `${socket}:${pane}` : `${socket}:${pane}:${generation}`;
}

const pid = z.number().int().min(2).max(0x7fffffff);
const birth = z.object({ pid, startTime: z.string().regex(/^\d{1,32}$/u) }).strict();
const receiptSchema = z.object({
  generation: z.string().regex(generationPattern),
  kind: z.enum(['codex', 'omx']),
  socket: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  pane: z.string().regex(/^%\d{1,12}$/u),
  panePid: pid, server: birth, leader: birth, recipient: birth
}).strict();
export type TerminalInputReceipt = z.infer<typeof receiptSchema>;
export type TerminalBirth = z.infer<typeof birth>;

// keep the queue scope opaque and unique to the admitted pane lifetime
export function restartTerminalAgentId(socket: string, pane: string, generation: string, process: TerminalBirth): string {
  const suffix = createHash('sha256').update(`${generation}:${process.pid}:${process.startTime}`).digest('base64url').slice(0, 24);
  return terminalAgentId(socket, pane, suffix);
}

// publish the exact pane birth alongside the released startup nonce
export function terminalRestartRelease(generation: string, pane: TerminalBirth): string {
  return `${generation}:${pane.pid}:${pane.startTime}`;
}

// retain one private record in the dedicated tmux pane option
export function encodeTerminalReceipt(receipt: TerminalInputReceipt): string {
  return Buffer.from(JSON.stringify(receipt)).toString('base64url');
}

// a bare launch token or malformed pane field never enables managed input
export function parseTerminalReceipt(value?: string): TerminalInputReceipt | undefined {
  // bound the option before decoding
  if (value === undefined || !/^[A-Za-z0-9_-]{100,768}$/u.test(value)) return undefined;
  try {
    const parsed = receiptSchema.safeParse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

// compare the generation and both observed process lifetimes
export function terminalReceiptMatches(a: TerminalInputReceipt, b: TerminalInputReceipt): boolean {
  return isDeepStrictEqual(a, b);
}

// both bridge and local panes resolve birth in their own proc view
export async function terminalProcessBirth(pid: number, proc = process.env.RAC_HOST_PROC ?? '/proc'): Promise<TerminalBirth | undefined> {
  // limit the proc selector to one numeric pid
  if (!Number.isSafeInteger(pid) || pid < 2 || pid > 0x7fffffff) return undefined;
  const raw = await readFile(join(proc, String(pid), 'stat'), 'utf8').catch(() => undefined);
  const stat = raw === undefined ? undefined : parseProcStat(raw, pid);
  return stat?.live === true ? { pid, startTime: stat.startTime } : undefined;
}

// inspect only membership of the exact server-issued marker without exposing env contents
export async function terminalProcessWasLaunched(expected: TerminalBirth, generation: string, proc = process.env.RAC_HOST_PROC ?? '/proc'): Promise<boolean> {
  return await terminalProcessEnvironmentHas(expected, terminalLaunchVariable + '=' + generation, proc);
}

// inspect a specific exported marker without copying environment values outside this check
async function terminalProcessEnvironmentHas(expected: TerminalBirth, assignment: string, proc: string): Promise<boolean> {
  const handle = await open(join(proc, String(expected.pid), 'environ'), 'r').catch(() => undefined);
  // inaccessible process evidence keeps the terminal manual-only
  if (handle === undefined) return false;
  const token = Buffer.from(`${assignment}\0`);
  const all = Buffer.alloc(256 * 1024);
  try {
    let used = 0;
    // procfs may return a partial read even when additional bytes remain
    while (used < all.length) {
      const { bytesRead } = await handle.read(all, used, all.length - used, null);
      // a complete NUL-delimited record can be found across chunk boundaries
      const found = all.subarray(0, used + bytesRead).indexOf(token);
      if (found >= 0 && (found === 0 || all[found - 1] === 0)) {
        const current = await terminalProcessBirth(expected.pid, proc);
        return current?.startTime === expected.startTime;
      }
      // no exact marker before eof
      if (bytesRead === 0) return false;
      used += bytesRead;
    }
    return false;
  } catch { return false; }
  finally { await handle.close(); }
}

// prove the dedicated omx question renderer, never an arbitrary process at its claimed pane
export async function omxQuestionRendererBirth(pid: number, path: string, returnPane: string, proc = process.env.RAC_HOST_PROC ?? '/proc'): Promise<TerminalBirth | undefined> {
  // stay within numeric proc selectors and literal pane ids
  if (!Number.isSafeInteger(pid) || pid < 2 || pid > 0x7fffffff || !/^%\d+$/u.test(returnPane)) return undefined;
  const procPath = join(proc, String(pid));
  try {
    const before = parseProcStat(await readFile(join(procPath, 'stat'), 'utf8'), pid);
    // the direct renderer must currently own its terminal
    if (before?.live !== true || before.foreground !== true) return undefined;
    const argv = (await readFile(join(procPath, 'cmdline'), 'utf8')).split('\0').filter(Boolean);
    const entry = omxEntryIndex(before.comm, argv);
    const args = argv.slice(entry + 1);
    // bind the executable role and the exact pending record, not the pane name
    if (entry < 0 || args.length !== 4 || args[0] !== 'question' || args[1] !== '--ui' || args[2] !== '--state-path' || args[3] !== path) return undefined;
    const birth = { pid, startTime: before.startTime };
    // the renderer must explicitly send its answer back to this agent's pane
    if (!await terminalProcessEnvironmentHas(birth, 'OMX_QUESTION_RETURN_TARGET=' + returnPane, proc)) return undefined;
    const after = parseProcStat(await readFile(join(procPath, 'stat'), 'utf8'), pid);
    return after?.foreground === true && after.tty === before.tty && sameLiveProcStat(before, after) ? birth : undefined;
  } catch { return undefined; }
}
