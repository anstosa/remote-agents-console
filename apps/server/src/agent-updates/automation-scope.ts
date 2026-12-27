import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { agentKinds, type AdapterConfigs, type AgentKind } from '../adapters/types.js';
import { run, tmuxFormatLiteral } from '../tmux/command.js';

export type AutomationGroup = Readonly<{
  key: string;
  kind: AgentKind;
  kinds: readonly AgentKind[];
  // old intents without root evidence retain their conservative kind fence
  installationRoots?: readonly string[];
  // the codex updater does not mutate the wrapper executable it serves
  affectedRoots?: readonly string[];
  // canonical mutation paths are ephemeral and never enter the durable journal
  packageRoots?: readonly string[];
  // an installer with this proof may leave a waiting old holder running
  preservesRunning: boolean;
}>;

export type AutomationFootprint = Readonly<{ roots: readonly string[]; packageRoots: readonly string[] }>;

// require an exact hash binding before private scope can exclude a mutation footprint
export function validAutomationFootprint(footprint: AutomationFootprint): boolean {
  const packages = footprint.packageRoots;
  // only the supported bounded npm package scope can be supplied to protected inspection
  if (packages.length === 0 || packages.length > 2 || footprint.roots.length !== packages.length
      || new Set(packages).size !== packages.length
      || packages.some(path => !pathToken.test(path) || !/\/lib\/node_modules\/(?:@openai\/codex|oh-my-codex)$/u.test(path))) return false;
  return sameInstallationRoots(packages.map(packageKey).sort(), [...footprint.roots].sort());
}

const entrypoints: Partial<Record<AgentKind, string>> = {
  codex: '/lib/node_modules/@openai/codex/bin/codex.js',
  omx: '/lib/node_modules/oh-my-codex/dist/cli/omx.js'
};
const updateArguments: Partial<Record<AgentKind, string>> = { codex: ' update', omx: ' update --stable' };
const pathToken = /^\/[a-zA-Z0-9_./@+-]+$/u;
const rootKey = /^[a-f0-9]{64}$/u;
const codexNativePackage = /^(.*\/lib\/node_modules\/@openai\/codex)\/(?:node_modules\/@openai\/codex-[a-z0-9-]+\/)?vendor\/[^/]+\/bin\/codex$/u;

// keep canonical host package paths out of durable automation records
function packageKey(root: string): string {
  return createHash('sha256').update(root).digest('hex');
}

// extract the supported install root from a canonical launcher entrypoint
function packageRoot(kind: AgentKind, observed: string): string | undefined {
  const suffix = entrypoints[kind];
  // reject ambiguous or unsupported packaging
  if (suffix === undefined || !pathToken.test(observed) || !observed.endsWith(suffix) || observed.length === suffix.length) return undefined;
  return observed.slice(0, observed.lastIndexOf('/lib/node_modules/')) + (kind === 'codex' ? '/lib/node_modules/@openai/codex' : '/lib/node_modules/oh-my-codex');
}

// bind an observed physical native binary and launcher to supported npm package roots
export function observedInstallationRoots(kind: 'codex' | 'omx', entrypoint: string, nativeExecutable: string): readonly string[] | undefined {
  const entry = packageRoot(kind, entrypoint);
  const native = pathToken.test(nativeExecutable) ? codexNativePackage.exec(nativeExecutable)?.[1] : undefined;
  // hoisted, opaque or differently resolved binaries cannot prove this relationship
  if (entry === undefined || native === undefined || kind === 'codex' && entry !== native) return undefined;
  return [...new Set([packageKey(entry), packageKey(native)])].sort();
}

// validate the bounded canonical proof stored on a holder
export function validInstallationRoots(roots: unknown): roots is readonly string[] {
  return Array.isArray(roots) && roots.length > 0 && roots.length <= 2
    && roots.every(root => typeof root === 'string' && rootKey.test(root)) && new Set(roots).size === roots.length;
}

// distinguish a disproved intersection from no evidence about one side
export function sameInstallationRoots(left?: readonly string[], right?: readonly string[]): boolean {
  return left === undefined || right === undefined ? left === right
    : left.length === right.length && left.every(root => right.includes(root));
}

// use native footprint intersection when both controller records have that evidence
export function overlappingInstallations(left: AutomationGroup, right: AutomationGroup): boolean {
  const leftRoots = left.affectedRoots ?? left.installationRoots;
  const rightRoots = right.affectedRoots ?? right.installationRoots;
  return leftRoots === undefined || rightRoots === undefined
    ? left.kinds.some(kind => right.kinds.includes(kind))
    : leftRoots.some(root => rightRoots.includes(root));
}

// resolve in the same namespace that runs configured installers
async function resolveHostProgram(path: string): Promise<string | undefined> {
  // accept only safe absolute tokens in the fixed host inspection
  if (!pathToken.test(path)) return undefined;
  const bridge = process.env.RAC_HOST_TMUX_DIR;
  // native installs share the local filesystem
  if (bridge === undefined) return await realpath(path).catch(() => undefined);
  const result = await run(process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux', [
    '-S', join(bridge, 'default'), 'run-shell', tmuxFormatLiteral(`/usr/bin/readlink -e -- '${path}'`)
  ], undefined, 3_000);
  const resolved = result.stdout.trim();
  return result.code === 0 && pathToken.test(resolved) ? resolved : undefined;
}

// match canonical npm entrypoints without assigning scope to opaque wrapper scripts
export async function resolveAutomationGroups(adapters: AdapterConfigs, resolve = resolveHostProgram): Promise<ReadonlyMap<AgentKind, AutomationGroup>> {
  const entries = new Map<AgentKind, string>();
  // inspect configured executables rather than guessing from adapter labels
  for (const kind of agentKinds) {
    const program = adapters[kind]?.program;
    // non-npm and unsupported update integrations remain manual
    if (program === undefined || !pathToken.test(program) || entrypoints[kind] === undefined) continue;
    const observed = await resolve(program).catch(() => undefined);
    // bind the actual installed package entrypoint and global prefix
    const root = observed === undefined ? undefined : packageRoot(kind, observed);
    // do not infer a group for an opaque entrypoint
    if (root === undefined) continue;
    entries.set(kind, root);
  }
  const result = new Map<AgentKind, AutomationGroup>();
  // admit only recognized updater grammars for proved entrypoints
  for (const [kind, entry] of entries) {
    const adapter = adapters[kind]!;
    // do not infer the mutation footprint of an arbitrary shell script
    if (adapter.updates?.run.trim() !== `${adapter.program}${updateArguments[kind]}`) continue;
    const sibling = kind === 'codex' ? 'omx' : 'codex';
    // an unresolved configured sibling may share a binary or profile with this updater
    if (adapters[sibling] !== undefined && !entries.has(sibling)) continue;
    // include discovered codex and omx consumers even if an alias is not launchable here
    const kinds = agentKinds.filter(candidate => candidate === kind || candidate === sibling);
    // stock omx uses the configured codex runtime even when their npm prefixes differ
    const key = createHash('sha256').update(JSON.stringify(kinds.map(candidate => [candidate, entries.get(candidate)]))).digest('hex');
    const installationRoots = [...new Set(kinds.flatMap(candidate => {
      const root = entries.get(candidate);
      return root === undefined ? [] : [packageKey(root)];
    }))].sort();
    const affectedRoots = kind === 'codex' ? [packageKey(entry)] : installationRoots;
    const packageRoots = kind === 'codex' ? [entry] : [...new Set(entries.values())].sort();
    result.set(kind, { key, kind, kinds, installationRoots, affectedRoots, packageRoots, preservesRunning: false });
  }
  return result;
}
