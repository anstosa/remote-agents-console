import { randomBytes } from 'node:crypto';
import { isAbsolute, join, normalize } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gte } from 'semver';
import { AgentUpdateInstaller, managedOmxPreparationReceipt, validManagedOmxVersion, type ManagedOmxPreparationRequest, type ManagedOmxPreparationReceipt } from '../agent-updates/installer.js';
import { resolveLaunchUserHome } from '../places/launch-home.js';
import { serverCheckout, serverCheckoutOnHost } from '../workspaces/server-checkout.js';

type Installer = Pick<AgentUpdateInstaller, 'prepareLock' | 'prepareManagedOmx' | 'observe'>;
type Options = Readonly<{ observe: boolean; job?: string; request?: ManagedOmxPreparationRequest }>;
type Outcome = ManagedOmxPreparationReceipt | Readonly<{ state: 'uncertain'; job: string }>;
const budgetMs = 15 * 60_000;
const jobPattern = /^[a-f0-9]{24}$/u;

// select exact preparation inputs or one existing job without accepting an activation flag
export function parseManagedOmxArguments(args: readonly string[]): Options {
  const values = new Map<string, string>();
  let observe = false;
  // consume only fixed flags and refuse repeated or unknown selections
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    // observation must not silently become another preparation
    if (flag === '--observe' && !observe) { observe = true; continue; }
    if (!['--job', '--root', '--candidate', '--node', '--minimum-version'].includes(flag)
        || values.has(flag) || args[index + 1] === undefined || args[index + 1]!.startsWith('--')) throw new Error('invalid managed preparation arguments');
    values.set(flag, args[++index]!);
  }
  const job = values.get('--job');
  // durable recovery always names the original opaque job
  if (job !== undefined && !jobPattern.test(job)) throw new Error('invalid managed preparation job');
  if (observe) {
    if (job === undefined || values.size !== 1) throw new Error('invalid managed preparation observation');
    return { observe, job };
  }
  // only a freshly generated dispatch id can claim new supervisor artifacts
  if (job !== undefined) throw new Error('managed preparation jobs are observation-only');
  const root = values.get('--root');
  const candidateDirectory = values.get('--candidate');
  const node = values.get('--node');
  const minimumVersion = values.get('--minimum-version');
  // physical ownership and alias checks remain with the fixed host helper
  if ([root, candidateDirectory, node].some(path => path === undefined || !isAbsolute(path) || path === '/' || normalize(path) !== path
        || Buffer.byteLength(path) > 4096 || /[\x00-\x1f\x7f]/u.test(path))
      || minimumVersion === undefined || !validManagedOmxVersion(minimumVersion)) throw new Error('invalid managed preparation request');
  return { observe, ...(job === undefined ? {} : { job }), request: { root: root!, candidateDirectory: candidateDirectory!, node: node!, minimumVersion } };
}

// run one preparation or observe its exact receipt without minting worker activation
export async function runManagedOmxPreparation(installer: Installer, job: string, request?: ManagedOmxPreparationRequest): Promise<Outcome> {
  // imported callers cannot bypass the command's job validation
  if (!jobPattern.test(job)) throw new Error('invalid managed preparation job');
  const deadline = Date.now() + budgetMs;
  let result;
  try {
    // recovery has no dispatch path and never reacquires a mutation lock
    if (request !== undefined) {
      const lock = await installer.prepareLock();
      result = await installer.prepareManagedOmx(job, request, budgetMs, deadline, lock);
    }
    // an absent observation is uncertain rather than grounds for replay
    while (result === undefined && Date.now() < deadline) {
      result = await installer.observe(job);
      if (result !== undefined || request === undefined) break;
      await pause(250);
    }
  } catch { return { state: 'uncertain', job }; }
  const receipt = managedOmxPreparationReceipt(job, result);
  // setup and package publication never stand in for stock native admission
  if (receipt !== undefined && (request === undefined || gte(receipt.version, request.minimumVersion))) return receipt;
  // publication may precede a late fsync or receipt failure even after the supervisor exits
  return { state: 'uncertain', job };
}

// execute only the fixed host-bound preparation path when invoked as an administrative command
async function main(): Promise<void> {
  const options = parseManagedOmxArguments(process.argv.slice(2));
  const job = options.job ?? randomBytes(12).toString('hex');
  const home = await resolveLaunchUserHome();
  // never guess the host account or fall back to the container's home
  if (home === undefined) throw new Error('managed preparation host unavailable');
  const checkout = serverCheckout();
  const bridge = process.env.RAC_HOST_TMUX_DIR;
  const installer = new AgentUpdateInstaller({ checkout, home, tmuxBinary: process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux',
    ...(bridge === undefined ? { path: process.env.PATH } : { socket: join(bridge, 'default'),
      hostCheckout: serverCheckoutOnHost([], process.env.RAC_HOST_REPOSITORY ?? process.env.RAC_HOST_WORKSPACE, checkout),
      path: process.env.RAC_HOST_PATH }) });
  process.stderr.write(JSON.stringify({ state: options.observe ? 'observing' : 'preparing', job }) + '\n');
  const outcome = await runManagedOmxPreparation(installer, job, options.request);
  process.stdout.write(JSON.stringify(outcome) + '\n');
  // even a prepared capsule is incomplete until independently qualified native activation
  process.exitCode = outcome.state === 'activation_pending' ? 2 : 1;
}

// imports used by tests or other commands never start a transaction
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => {
    process.stdout.write(JSON.stringify({ state: 'refused', reason: 'managed_preparation_unavailable' }) + '\n');
    process.exitCode = 1;
  });
}
