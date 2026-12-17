import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, parse } from 'node:path';
import { isIPv4 } from 'node:net';
import { types } from 'node:util';
import type { SandboxSettings } from './types.js';

export const codexConductorPermissionProfile = 'rac-conductor';

export type CodexConductorPolicyScope = Readonly<{
  cwd: string;
  operatorHome: string;
  roleHome: string;
  tempDirectory: string;
  privatePaths: readonly string[];
  readOnlyPaths: readonly string[];
  protectedRoots: readonly string[];
  commandEnvironment: NodeJS.ProcessEnv;
  /** the optional command sandbox never owns the protected runtime boundary */
  sandboxed?: boolean;
  namespaceStorage?: Readonly<{ roleHomeSource: string; tempDirectorySource: string }>;
  git?: { directory: string; commonDirectory: string };
}>;

export type CodexConductorNativeProfile = Readonly<{
  filesystem: Readonly<Record<string, 'read' | 'write' | 'deny'>>;
  network: Readonly<{
    enabled: boolean;
    allow_local_binding: false;
    allow_upstream_proxy: false;
    dangerously_allow_non_loopback_proxy: false;
    dangerously_allow_all_unix_sockets: false;
    proxy_url: 'http://127.0.0.1:0';
    enable_socks5: true;
    socks_url: 'socks5://127.0.0.1:0';
    enable_socks5_udp: false;
    domains: Readonly<Record<string, 'allow' | 'deny'>>;
  }>;
}>;

export type CodexConductorPolicy = Readonly<{
  name: typeof codexConductorPermissionProfile;
  // controller egress is separate from these command rules
  rootToml: string;
  profileToml: string;
  /** exact named policy rows for native readback; ordinary Watch fixtures need not supply them */
  nativeProfile?: CodexConductorNativeProfile;
  networkProxy: boolean;
  sandboxed?: boolean;
  allowedDomains: readonly string[];
  readOnlyPaths: readonly string[];
  sourceMasks: readonly string[];
  denyReadPaths: readonly string[];
  writeRoots: readonly string[];
  commandEnvironment: Readonly<Record<string, string>>;
}>;
type CompiledCodexConductorPolicy = CodexConductorPolicy & Readonly<{ nativeProfile: CodexConductorNativeProfile }>;
type PolicySettings = Readonly<{ [K in keyof SandboxSettings]: Readonly<SandboxSettings[K]> }>;
type PolicySourceScope = Omit<CodexConductorPolicyScope, 'commandEnvironment' | 'git'> & Readonly<{
  commandEnvironment: Readonly<Record<string, string>>;
  git?: Readonly<NonNullable<CodexConductorPolicyScope['git']>>;
}>;
const policySourceSchema = 'rac-codex-conductor-policy-source/v1';
export type CodexConductorPolicySource = Readonly<{
  schema: typeof policySourceSchema;
  settings: PolicySettings;
  scope: PolicySourceScope;
  sha256: string;
}>;
export type CodexConductorPolicyStorageOverride = Readonly<{
  roleHomeSource: string;
  tempDirectorySource: string;
  privateRoot: string;
}>;
const compiledPolicies = new WeakMap<object, CodexConductorPolicySource | undefined>();

// accept only immutable results minted by this policy compiler
export function isCompiledCodexConductorPolicy(value: unknown): value is CompiledCodexConductorPolicy {
  return value !== null && typeof value === 'object' && compiledPolicies.has(value);
}

const maxRules = 1024;
const maxSourceBytes = 256 * 1024;
const sourceUnavailable = 'Conductor policy source unavailable';
const sha256 = /^[a-f0-9]{64}$/u;
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const gitDirections = ['config', 'config.worktree', 'hooks', 'info', 'modules', 'commondir', 'gitdir', 'worktrees', 'remotes', 'branches'];
const workspaceSources = ['.agents', '.codex', '.claude', '.mcp.json', '.pi', '.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.vscode', '.idea'];
const homeSources = ['.ssh', '.gnupg', '.aws', '.config/gh', '.config/gcloud', '.docker/config.json', '.git-credentials', '.netrc', '.npmrc', '.claude/.credentials.json', '.codex', '.pi'];
const blockedEnvironment = /^(?:PATH|HOME|SHELL|TMPDIR|ENV|BASH_ENV|ZDOTDIR|NODE_OPTIONS|RUSTC_WRAPPER|RAC_.*|OMX_.*|CODEX_.*|OPENAI_.*|ANTHROPIC_.*|AWS_.*|XDG_.*|GIT_.*|LD_.*|DYLD_.*|PYTHON.*|(?:.*_)?(?:TOKEN|KEY|SECRET|PASSWORD)|.*_PROXY)$/iu;

// refuse path spellings interpreted as globs, relative paths, or aliases
function canonicalPolicyPath(path: string, home?: string): string {
  const expanded = home !== undefined && (path === '~' || path.startsWith('~/')) ? `${home}${path.slice(1)}` : path;
  // don't let home expansion normalize an authored parent path
  if (path.split('/').some(part => part === '.' || part === '..') || !isAbsolute(expanded) || normalize(expanded) !== expanded || expanded === '/' || expanded.endsWith('/') || /[\x00-\x1f\x7f-\x9f\\*?\[\]{}\p{Cs}]/u.test(expanded) || Buffer.byteLength(expanded) > 4096) throw new Error('Conductor policy requires exact canonical paths');
  let prefix = parse(expanded).root;
  // inspect existing ancestors without following a denial through a symlink
  for (const part of expanded.slice(prefix.length).split('/')) {
    prefix = join(prefix, part);
    // a missing suffix needs an exact outer mount or absence proof later
    try {
      const entry = lstatSync(prefix);
      // either kind of alias would change the affected inode
      if (entry.isSymbolicLink() || entry.isFile() && entry.nlink !== 1 || realpathSync(prefix) !== prefix) throw new Error('Conductor policy path is aliased');
    } catch (error) {
      // never conflate a permission error with absent content
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
  return expanded;
}

// require real directory roots so the holder can pin their identity
function directory(path: string): string {
  const exact = canonicalPolicyPath(path);
  // write roots cannot be silently created by configuration compilation
  if (!lstatSync(exact).isDirectory()) throw new Error('Conductor policy directory unavailable');
  return exact;
}

// verify only source directories; the host holder must independently pin the actual mounts
function projectedStorage(scope: CodexConductorPolicyScope, operatorHome: string): { roleHome: string; tempDirectory: string; maskedStorageRoot?: string } {
  // the fixture and direct caller retain the existing exact-directory checks
  if (scope.namespaceStorage === undefined) return { roleHome: directory(scope.roleHome), tempDirectory: directory(scope.tempDirectory) };
  // guest destinations are fixed because they need not exist in the host filesystem
  if (scope.roleHome !== '/role/home' || scope.tempDirectory !== '/role/tmp') throw new Error('Conductor projected storage targets unavailable');
  const storage = [directory(scope.namespaceStorage.roleHomeSource), directory(scope.namespaceStorage.tempDirectorySource)];
  const [profile, temp] = storage as [string, string];
  // caller-provided sources must stay disjoint and outside ordinary credential roots
  if (beneath(profile, temp) || beneath(temp, profile)) throw new Error('Conductor projected storage sources overlap');
  // use only host-owned private directories from the trusted holder factory
  for (const source of storage) {
    const metadata = lstatSync(source);
    // a source cannot contain the operator account or one of its private stores
    if (process.getuid === undefined || metadata.uid !== process.getuid() || (metadata.mode & 0o7777) !== 0o700 || beneath(operatorHome, source)
        || homeSources.some(name => { const other = join(operatorHome, name); return beneath(source, other) || beneath(other, source); })) throw new Error('Conductor projected storage source unavailable');
  }
  // the native view must separately hide the original shared path for both sources
  const mask = scope.privatePaths.map(value => canonicalPolicyPath(value, operatorHome))
    .filter(root => storage.every(source => source !== root && beneath(source, root)))
    .sort((left, right) => right.length - left.length)[0];
  // absence of an explicit shared source mask is a refusal, not implicit proof
  if (mask === undefined) throw new Error('Conductor projected storage source mask unavailable');
  return { roleHome: scope.roleHome, tempDirectory: scope.tempDirectory, maskedStorageRoot: mask };
}

// compare exact component boundaries rather than coincident prefixes
function beneath(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

// the native domain matcher drops port selectors that RAC preserves
function domainRule(value: string): string {
  const name = value.toLowerCase();
  const dns = name.startsWith('*.') ? name.slice(2) : name;
  // only host selectors with identical native and RAC matching are translatable
  if (value.length > 253 || !/^[A-Za-z0-9.*-]+$/u.test(value) || !/^[a-z0-9.-]+$/u.test(dns) || dns.endsWith('.') || !(dns === 'localhost' || isIPv4(dns) || dns.includes('.') && !/^[0-9.]+$/u.test(dns) && dns.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) || name.startsWith('*.') && (isIPv4(dns) || dns === 'localhost')) throw new Error('Conductor network rule is not representable');
  return name;
}

// conservative public-route check for ipv4 literals accepted by the native host grammar
function nonPublicAddress(value: string): boolean {
  const [first = 0, second = 0, third = 0] = value.split('.').map(Number);
  return first === 0 || first === 10 || first === 127 || first >= 224
    || first === 100 && second >= 64 && second <= 127
    || first === 169 && second === 254
    || first === 172 && second >= 16 && second <= 31
    || first === 192 && (second === 168 || second === 0 && (third === 0 || third === 2) || second === 88 && third === 99)
    || first === 198 && (second === 18 || second === 19 || second === 51 && third === 100)
    || first === 203 && second === 0 && third === 113;
}

// forbid topology-sensitive grants before launching a real host role
export function assertContainedCodexConductorEgress(settings: Pick<SandboxSettings, 'allowedDomains'>): void {
  // private synthetic fixtures deliberately do not use this production admission guard
  for (const value of settings.allowedDomains) {
    const normalized = domainRule(value);
    const name = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
    let host: string;
    try {
      // normalize alternate URL numeric spellings before evaluating the endpoint
      host = new URL(`http://${name}`).hostname;
    } catch {
      throw new Error('Conductor host network rule is not representable');
    }
    // a literal grant bypasses native defenses that otherwise reject private addresses
    if (host !== name || host === 'localhost' || host.endsWith('.localhost') || isIPv4(host) && nonPublicAddress(host)) throw new Error('Conductor host network rule allows a private endpoint');
  }
}

// canonical records make policy fingerprints independent of input ordering
function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

// reject authority-like names before adding an explicit value to toml or a sealed json source
function allowedEnvironmentName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name) && !blockedEnvironment.test(name) && !reservedKeys.has(name);
}

// fixed guest environment is regenerated during every actual compilation
function environmentDefaults(roleHome: string, tempDirectory: string): Record<string, string> {
  return { PATH: '/usr/bin:/bin', HOME: roleHome, SHELL: '/bin/bash', LANG: 'C.UTF-8', TMPDIR: tempDirectory };
}

// project admitted values only without inheriting the host process environment
function commandEnvironment(settings: PolicySettings, scope: CodexConductorPolicyScope, roleHome: string, tempDirectory: string): Readonly<Record<string, string>> {
  const values = environmentDefaults(roleHome, tempDirectory);
  // explicit unsupported variables require a distinct trusted provisioning decision
  for (const name of sorted(settings.env)) {
    // keep runtime selectors, provider credentials and proxy settings out of the command
    if (!allowedEnvironmentName(name)) throw new Error('Conductor command environment variable unsupported');
    const value = Object.hasOwn(scope.commandEnvironment, name) ? scope.commandEnvironment[name] : undefined;
    // absent allowed values stay absent; no fallback to ambient environment
    if (value === undefined) continue;
    // reject controls and limit the literal rendered into the private profile
    if (Buffer.byteLength(value) > 4096 || /[\x00-\x1f\x7f-\x9f\p{Cs}]/u.test(value)) throw new Error('Conductor command environment value unsupported');
    Object.defineProperty(values, name, { value, enumerable: true });
  }
  return Object.freeze(values);
}

// compile named rules inside an independently verified outer mount view
export function compileCodexConductorPolicy(settings: PolicySettings, scope: CodexConductorPolicyScope): CompiledCodexConductorPolicy {
  // only an explicit false selects direct networking and a wider in-namespace write view
  const sandboxed = scope.sandboxed !== false;
  const lists = [settings.allowWrite, settings.denyWrite, settings.denyRead, settings.allowedDomains, settings.deniedDomains, settings.env, settings.repositories ?? [], scope.privatePaths, scope.readOnlyPaths, scope.protectedRoots];
  // bound both the filesystem inspection and the rendered profile
  if (lists.reduce((count, rules) => count + rules.length, 0) > maxRules) throw new Error('Conductor policy exceeds rule limit');
  const cwd = directory(scope.cwd);
  const home = directory(scope.operatorHome);
  const { roleHome, tempDirectory, maskedStorageRoot } = projectedStorage(scope, home);
  // command storage cannot contain the holder or inherit an ordinary profile
  if (roleHome === home || beneath(home, roleHome) || beneath(cwd, roleHome) || beneath(roleHome, cwd) || beneath(roleHome, tempDirectory) || beneath(tempDirectory, roleHome) || beneath(cwd, tempDirectory) || beneath(tempDirectory, cwd)) throw new Error('Conductor policy scopes overlap');
  // resolve home-relative operator rules against the verified launch account
  const path = (value: string) => canonicalPolicyPath(value, home);
  const protectedRoots = sorted(scope.protectedRoots.map(path));
  // the worktree cannot be an ancestor of another protected project
  const repositories = sorted((settings.repositories ?? []).map(path)).filter(repository => repository !== cwd);
  // mask procfs aliases into the profile or app-server descriptor table
  const denyRead = new Set(sorted([...(sandboxed ? settings.denyRead : []), ...scope.privatePaths, '/proc', ...homeSources.map(name => join(home, name))].map(path)));
  denyRead.add(roleHome);
  const authoredReadOnly = new Set(sorted([...(sandboxed ? settings.denyWrite : []), ...scope.readOnlyPaths, ...protectedRoots].map(path)));
  const readOnly = new Set([...authoredReadOnly, ...workspaceSources.map(name => path(join(cwd, name)))]);
  const writeRoots = new Set([cwd, tempDirectory]);
  // operator writable paths must be enrolled exact directories
  for (const value of sandboxed ? settings.allowWrite : []) {
    const root = directory(path(value));
    // Git write exceptions only come from the selected workspace metadata
    if (root.split('/').includes('.git')) throw new Error('Conductor policy cannot add an arbitrary Git write root');
    writeRoots.add(root);
  }
  let linkedGit: { write: string; read: string } | undefined;
  // pin the real git directories without manufacturing placeholder files
  if (scope.git !== undefined) {
    const git = directory(scope.git.directory);
    const common = directory(scope.git.commonDirectory);
    // linked worktrees can write git objects and refs without redirecting config
    if (git !== common) {
      readOnly.add(path(join(cwd, '.git')));
      // do not permit an arbitrary declared git directory to escape its worktree admin root
      if (!beneath(git, join(common, 'worktrees')) || git === join(common, 'worktrees')) throw new Error('Conductor linked Git scope unavailable');
      linkedGit = { write: git, read: join(common, 'worktrees') };
      // Git's shared data dirs are existing bounded write roots
      for (const name of ['objects', 'refs', 'logs']) writeRoots.add(directory(join(common, name)));
      readOnly.add(path(join(common, 'packed-refs')));
    } else if (git !== join(cwd, '.git')) {
      throw new Error('Conductor Git scope unavailable');
    }
    writeRoots.add(git);
    // exact existing or absent protected directions must stay fixed at launch
    for (const name of gitDirections) readOnly.add(path(join(git, name)));
    // keep common configuration immutable independently of linked admin data
    for (const name of gitDirections) readOnly.add(path(join(common, name)));
  } else {
    readOnly.add(path(join(cwd, '.git')));
  }
  // mandatory private or runtime paths cannot be overridden by a narrow write
  for (const root of writeRoots) {
    // the exact linked admin override never overrides an authored restriction
    const outsideReadOnly = (exclusion: string) => beneath(root, exclusion) && !(root === linkedGit?.write && exclusion === linkedGit.read && !authoredReadOnly.has(exclusion));
    // outer mount pinning protects contained readonly and denied sources from replacement
    if (beneath(home, root) || repositories.some(repository => beneath(repository, root)) || protectedRoots.some(protectedRoot => beneath(root, protectedRoot) || protectedRoot !== maskedStorageRoot && beneath(protectedRoot, root)) || [...readOnly].some(outsideReadOnly) || [...denyRead].some(exclusion => beneath(root, exclusion))) throw new Error('Conductor write root overlaps protected state');
  }
  const domains = new Map<string, 'allow' | 'deny'>();
  // build the same deny-first semantics even for duplicated selectors
  for (const host of sandboxed ? settings.allowedDomains : []) domains.set(domainRule(host), 'allow');
  // native deny-all uses restricted networking instead of a broader allowlist
  for (const host of sandboxed ? settings.deniedDomains : []) {
    // validate the remaining authored rules even with deny-all present
    if (host !== '*') domains.set(domainRule(host), 'deny');
  }
  const networkProxy = sandboxed && !settings.deniedDomains.includes('*') && settings.allowedDomains.length > 0;
  const fs = new Map<string, 'read' | 'write' | 'deny'>([[':root', 'read']]);
  // off may write the existing isolated system scratch but never remount the protected role root
  if (!sandboxed) fs.set('/tmp', 'write');
  // render exact roots without adding outer mounts when the inner policy changes
  for (const root of writeRoots) fs.set(root, 'write');
  // a child read rule under a deny root could reopen inaccessible data
  for (const entry of readOnly) {
    // deny wins for the entire narrower subtree
    if (![...denyRead].some(deny => beneath(entry, deny))) fs.set(entry, 'read');
  }
  // hidden paths are denied across model-native file and shell tools
  for (const entry of denyRead) fs.set(entry, 'deny');
  const env = commandEnvironment(settings, scope, roleHome, tempDirectory);
  const name = codexConductorPermissionProfile;
  // render and attest the same immutable rule matrices
  const filesystem = Object.freeze(Object.fromEntries(sorted(fs.keys()).map(key => [key, fs.get(key)!])));
  const domainRules = Object.freeze(Object.fromEntries(sorted(domains.keys()).map(key => [key, domains.get(key)!])));
  const network = Object.freeze({ enabled: !sandboxed || networkProxy, allow_local_binding: false, allow_upstream_proxy: false,
    dangerously_allow_non_loopback_proxy: false, dangerously_allow_all_unix_sockets: false,
    proxy_url: 'http://127.0.0.1:0', enable_socks5: true, socks_url: 'socks5://127.0.0.1:0', enable_socks5_udp: false } as const);
  const nativeProfile = Object.freeze({ filesystem, network: Object.freeze({ ...network, domains: domainRules }) });
  // escape every non-static key and value as a TOML-compatible basic string
  const row = (key: string, value: string) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`;
  const rootToml = `default_permissions = "${name}"\napproval_policy = "never"\nallow_login_shell = false\n`;
  const profileToml = [
    '[shell_environment_policy]', 'inherit = "none"',
    '[shell_environment_policy.set]', ...sorted(Object.keys(env)).map(key => row(key, env[key]!)),
    `[permissions.${name}.filesystem]`, ...Object.entries(filesystem).map(([key, value]) => row(key, value)),
    `[permissions.${name}.network]`, ...Object.entries(network).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
    `[permissions.${name}.network.domains]`, ...Object.entries(domainRules).map(([key, value]) => row(key, value)), ''
  ].join('\n');
  const result = Object.freeze({ name, rootToml, profileToml, nativeProfile, networkProxy, ...(!sandboxed ? { sandboxed } : {}),
    allowedDomains: Object.freeze(sorted([...domains].filter(([, rule]) => rule === 'allow').map(([host]) => host))), commandEnvironment: env,
    readOnlyPaths: Object.freeze(sorted(readOnly)), sourceMasks: Object.freeze(sorted(workspaceSources.map(name => path(join(cwd, name))))), denyReadPaths: Object.freeze(sorted(denyRead)), writeRoots: Object.freeze(sorted(writeRoots)) });
  // retain only separately bounded authored inputs and the actual filtered environment
  compiledPolicies.set(result, captureSource(settings, scope, { cwd, operatorHome: home, roleHome, tempDirectory, commandEnvironment: env }));
  return result;
}

// copy only plain own data properties without executing accessors or proxy traps
function data(value: unknown, maximum: number): Record<string, unknown> {
  // serialized policy input must be an ordinary record with no inherited working fields
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error(sourceUnavailable);
  const keys = Reflect.ownKeys(value);
  // reject unbounded dictionaries before descending into their values
  if (keys.length > maximum) throw new Error(sourceUnavailable);
  const result = Object.create(null) as Record<string, unknown>;
  // preserve no extra symbol, accessor, nonenumerable or prototype-shaped field
  for (const key of keys) {
    if (typeof key !== 'string' || reservedKeys.has(key)) throw new Error(sourceUnavailable);
    const member = Object.getOwnPropertyDescriptor(value, key);
    // only direct data can cross the sealed source boundary
    if (member === undefined || !member.enumerable || !Object.hasOwn(member, 'value')) throw new Error(sourceUnavailable);
    result[key] = member.value;
  }
  return result;
}

// validate exact field names at every fixed-depth policy source record
function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const record = data(value, required.length + optional.length);
  // refuse unknown fields even when their values would not be used by the compiler
  if (!required.every(key => Object.hasOwn(record, key))
      || Object.keys(record).some(key => !required.includes(key) && !optional.includes(key))) throw new Error(sourceUnavailable);
  return record;
}

// account for source bytes incrementally before constructing a serialized snapshot
type Budget = { bytes: number; rules: number };

// admit bounded exact text and accrue its full escaped json footprint
function text(value: unknown, budget: Budget, maximum = 4096, empty = false): string {
  // a control, invalid unicode or unbounded literal cannot become policy input
  if (typeof value !== 'string' || !empty && value.length === 0 || value.length > maximum || Buffer.byteLength(value) > maximum
      || /[\x00-\x1f\x7f-\x9f\p{Cs}]/u.test(value)) throw new Error(sourceUnavailable);
  budget.bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
  // never build a large intermediate document only to reject its final length
  if (budget.bytes > maxSourceBytes) throw new Error(sourceUnavailable);
  return value;
}

// scope paths in retained sources are canonical spelling rather than authored home selectors
function sourcePath(value: unknown, budget: Budget): string {
  const path = text(value, budget);
  // filesystem identity is deliberately checked later by the actual host compiler
  if (!isAbsolute(path) || path === '/' || normalize(path) !== path || path.endsWith('/') || /[\\*?\[\]{}]/u.test(path)) throw new Error(sourceUnavailable);
  return path;
}

// validate dense bounded source arrays without invoking injected property readers
function rules(value: unknown, budget: Budget, paths = false, maximum = 4096): readonly string[] {
  // borrowed array subclasses and hidden policy selectors are never accepted
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > maxRules
      || (budget.rules += value.length) > maxRules || Reflect.ownKeys(value).length !== value.length + 1) throw new Error(sourceUnavailable);
  const result: string[] = [];
  // order is the authored source order and remains bound by the digest
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, String(i));
    // no missing index or user-defined getter can alter the snapshot
    if (item === undefined || !item.enumerable || !Object.hasOwn(item, 'value')) throw new Error(sourceUnavailable);
    result.push(paths ? sourcePath(item.value, budget) : text(item.value, budget, maximum));
  }
  return Object.freeze(result);
}

// recover only the fields the named profile compiler actually consumes
function sourceSettings(value: unknown, budget: Budget): PolicySettings {
  const fields = exact(value, ['allowedDomains', 'deniedDomains', 'allowWrite', 'denyWrite', 'denyRead', 'env'], ['repositories']);
  const environment = rules(fields.env, budget, false, 128);
  // a forged source cannot nominate an ambient runtime or secret-like environment name
  if (environment.some(name => !allowedEnvironmentName(name))) throw new Error(sourceUnavailable);
  return Object.freeze({ allowedDomains: rules(fields.allowedDomains, budget, false, 253), deniedDomains: rules(fields.deniedDomains, budget, false, 253),
    allowWrite: rules(fields.allowWrite, budget), denyWrite: rules(fields.denyWrite, budget), denyRead: rules(fields.denyRead, budget), env: environment,
    ...(Object.hasOwn(fields, 'repositories') ? { repositories: rules(fields.repositories, budget) } : {}) });
}

// independently parse the only authorized private namespace source selectors
function storage(value: unknown, budget: Budget): NonNullable<PolicySourceScope['namespaceStorage']> {
  const fields = exact(value, ['roleHomeSource', 'tempDirectorySource']);
  return Object.freeze({ roleHomeSource: sourcePath(fields.roleHomeSource, budget), tempDirectorySource: sourcePath(fields.tempDirectorySource, budget) });
}

// retain exactly the five builtin values and explicitly filtered command environment
function sourceEnvironment(value: unknown, names: readonly string[], roleHome: string, tempDirectory: string, budget: Budget): Readonly<Record<string, string>> {
  const found = data(value, names.length + 5);
  const defaults = environmentDefaults(roleHome, tempDirectory);
  const allowed = new Set(names);
  const values = { ...defaults };
  // builtin paths and shell are fixed; an explicitly admitted locale keeps the compiler's own value
  for (const [name, value] of Object.entries(defaults)) {
    if (allowed.has(name) && allowedEnvironmentName(name)) values[name] = text(found[name], budget, 4096, true);
    else if (found[name] !== value) throw new Error(sourceUnavailable);
  }
  // the digest has a single key order regardless of the caller's json property order
  for (const name of Object.keys(found).sort()) {
    // builtin values were checked above and are accounted for by the final byte limit
    if (Object.hasOwn(defaults, name)) continue;
    if (!allowed.has(name) || !allowedEnvironmentName(name)) throw new Error(sourceUnavailable);
    text(name, budget, 128);
    values[name] = text(found[name], budget, 4096, true);
  }
  return Object.freeze(values);
}

// canonicalize the fixed host scope without treating its serialized paths as admitted mounts
function sourceScope(value: unknown, settings: PolicySettings, budget: Budget): PolicySourceScope {
  const found = exact(value, ['cwd', 'operatorHome', 'roleHome', 'tempDirectory', 'privatePaths',
    'readOnlyPaths', 'protectedRoots', 'commandEnvironment'], ['namespaceStorage', 'git', 'sandboxed']);
  // only the non-default mode adds canonical bytes to an existing source schema
  if (Object.hasOwn(found, 'sandboxed') && found.sandboxed !== false) throw new Error(sourceUnavailable);
  const roleHome = sourcePath(found.roleHome, budget);
  const tempDirectory = sourcePath(found.tempDirectory, budget);
  const git = Object.hasOwn(found, 'git') ? exact(found.git, ['directory', 'commonDirectory']) : undefined;
  return Object.freeze({ cwd: sourcePath(found.cwd, budget), operatorHome: sourcePath(found.operatorHome, budget), roleHome, tempDirectory,
    privatePaths: rules(found.privatePaths, budget, true), readOnlyPaths: rules(found.readOnlyPaths, budget, true),
    protectedRoots: rules(found.protectedRoots, budget, true),
    commandEnvironment: sourceEnvironment(found.commandEnvironment, settings.env, roleHome, tempDirectory, budget),
    ...(found.sandboxed === false ? { sandboxed: false } : {}),
    ...(Object.hasOwn(found, 'namespaceStorage') ? { namespaceStorage: storage(found.namespaceStorage, budget) } : {}),
    ...(git === undefined ? {} : { git: Object.freeze({ directory: sourcePath(git.directory, budget), commonDirectory: sourcePath(git.commonDirectory, budget) }) }),
  });
}

// compute canonical diagnostic source bytes without conferring launch or storage authority
function sealSource(settings: unknown, scope: unknown): CodexConductorPolicySource {
  const budget: Budget = { bytes: 0, rules: 0 };
  const selected = sourceSettings(settings, budget);
  const row = { schema: policySourceSchema, settings: selected, scope: sourceScope(scope, selected, budget) } as const;
  const canonical = JSON.stringify(row);
  // account for field names and builtins independently of the running input budget
  if (Buffer.byteLength(canonical) > maxSourceBytes) throw new Error(sourceUnavailable);
  return Object.freeze({ ...row, sha256: createHash('sha256').update(canonical).digest('hex') });
}

// snapshot only inputs that were consumed by the real compiler and its filtered environment
function captureSource(settings: PolicySettings, scope: CodexConductorPolicyScope,
  compiled: Pick<PolicySourceScope, 'cwd' | 'operatorHome' | 'roleHome' | 'tempDirectory' | 'commandEnvironment'>): CodexConductorPolicySource | undefined {
  try {
    // canonical scope paths were already checked by the compiler; retain the actual expanded spelling
    const canonical = (values: readonly string[]): string[] => values.map(path =>
      path === '~' || path.startsWith('~/') ? `${compiled.operatorHome}${path.slice(1)}` : path);
    return sealSource({
      allowedDomains: settings.allowedDomains, deniedDomains: settings.deniedDomains, allowWrite: settings.allowWrite,
      denyWrite: settings.denyWrite, denyRead: settings.denyRead, env: settings.env,
      ...(settings.repositories === undefined ? {} : { repositories: settings.repositories }),
    }, {
      ...compiled, privatePaths: canonical(scope.privatePaths), readOnlyPaths: canonical(scope.readOnlyPaths), protectedRoots: canonical(scope.protectedRoots),
      ...(scope.sandboxed === false ? { sandboxed: false } : {}),
      ...(scope.namespaceStorage === undefined ? {} : { namespaceStorage: { roleHomeSource: scope.namespaceStorage.roleHomeSource,
        tempDirectorySource: scope.namespaceStorage.tempDirectorySource } }),
      ...(scope.git === undefined ? {} : { git: { directory: scope.git.directory, commonDirectory: scope.git.commonDirectory } }),
    });
  } catch {
    // existing in-process compilation is not evidence that a source can enter a bounded sealed handoff
    return undefined;
  }
}

/** export only the sanitized saved source of an actual compiled policy object */
export function codexConductorPolicySource(value: unknown): CodexConductorPolicySource | undefined {
  return value !== null && typeof value === 'object' ? compiledPolicies.get(value) : undefined;
}

// compare directory aliases without truncating large filesystem identities
function directoryIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

// add a fresh disjoint watch profile projection without lifting any original deny or write condition
function overrideStorage(scope: PolicySourceScope, value: unknown): PolicySourceScope {
  const budget: Budget = { bytes: 0, rules: 0 };
  const found = exact(value, ['roleHomeSource', 'tempDirectorySource', 'privateRoot']);
  const privateRoot = directory(sourcePath(found.privateRoot, budget));
  const projection = storage({ roleHomeSource: found.roleHomeSource, tempDirectorySource: found.tempDirectorySource }, budget);
  const previous = scope.namespaceStorage;
  const stat = lstatSync(privateRoot);
  // disallow adopting the main profile or exposing control storage through the visible worktree
  if (previous === undefined || process.getuid === undefined || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700
      || beneath(privateRoot, scope.cwd) || beneath(scope.cwd, privateRoot)
      || [previous.roleHomeSource, previous.tempDirectorySource].some(path => beneath(privateRoot, path) || beneath(path, privateRoot))
      || Object.values(projection).some(path => path === privateRoot || !beneath(path, privateRoot))) throw new Error(sourceUnavailable);
  const old = [scope.cwd, scope.operatorHome, previous.roleHomeSource, previous.tempDirectorySource];
  const added = [privateRoot, projection.roleHomeSource, projection.tempDirectorySource];
  // bind-mount aliases can have distinct canonical names while exposing the same actual protected inode
  const seen = new Set(old.map(path => directoryIdentity(directory(path))));
  for (const path of added) {
    const identity = directoryIdentity(directory(path));
    // an aliased source may not borrow main or workspace storage through a different spelling
    if (seen.has(identity)) throw new Error(sourceUnavailable);
    seen.add(identity);
  }
  return Object.freeze({ ...scope, namespaceStorage: projection,
    privatePaths: Object.freeze([...new Set([...scope.privatePaths, privateRoot])]) });
}

/** validate and freeze only policy source data; this does not inspect the filesystem or grant a compiler brand */
export function readCodexConductorPolicySource(value: unknown): CodexConductorPolicySource | undefined {
  try {
    const found = exact(value, ['schema', 'settings', 'scope', 'sha256']);
    // recompute canonical bytes from known types and reject malformed or semantically changed sources
    if (found.schema !== policySourceSchema || typeof found.sha256 !== 'string' || !sha256.test(found.sha256)) return undefined;
    const canonical = sealSource(found.settings, found.scope);
    return canonical.sha256 === found.sha256 ? canonical : undefined;
  } catch { return undefined; }
}

/** rebuild actual named policy against the local filesystem; the source digest alone is not authority */
export function compileCodexConductorPolicySource(source: unknown, namespaceStorageOverride?: CodexConductorPolicyStorageOverride): CompiledCodexConductorPolicy {
  const canonical = readCodexConductorPolicySource(source);
  // a descriptor must carry valid data before local filesystem recompilation can start
  if (canonical === undefined) throw new Error(sourceUnavailable);
  const scope = namespaceStorageOverride === undefined ? canonical.scope : overrideStorage(canonical.scope, namespaceStorageOverride);
  return compileCodexConductorPolicy(canonical.settings, scope);
}
