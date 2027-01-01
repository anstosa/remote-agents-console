import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const schema = 'rac-codex-conductor-module-closure/v1';
const entry = 'app/transports/codex-conductor-host-bootstrap.js';
const maximumModule = 512 * 1024;
const maximumManifest = 2 * 1024 * 1024;
const maximumModules = 128;
const maximumEdges = 48;

// only named builtins used by the reviewed host bootstrap closure
const builtins = Object.freeze(['node:child_process', 'node:crypto', 'node:fs', 'node:fs/promises',
  'node:net', 'node:os', 'node:path', 'node:timers/promises', 'node:url', 'node:util']);

// record reviewed import edges rather than scanning arbitrary packages or workspaces
const app: Readonly<Record<string, readonly string[]>> = {
  'transports/codex-conductor-host-bootstrap.js': ['node:crypto', 'node:fs', 'node:path', 'zod',
    '../adapters/codex-conductor-policy.js', './codex-conductor-context.js', './codex-conductor-cold-handoff.js', './codex-conductor-containment.js',
    './codex-conductor-holder.js', './codex-conductor-accepted-answers.js', './codex-conductor-operator-permits.js', './structured.js', './codex-conductor-host-receiver.js'],
  'adapters/codex-conductor-policy.js': ['node:crypto', 'node:fs', 'node:net', 'node:path', 'node:util'],
  // the sealed entry owns the real host factory, not parent-supplied verifier callbacks
  'transports/codex-conductor-host-receiver.js': ['node:fs', 'node:path', 'node:util', 'zod',
    './codex-conductor-bootstrap-channel.js', './codex-conductor-control-socket.js', './codex-conductor-host-bootstrap.js',
    './codex-conductor-host-runtime.js', './codex-conductor-host-self.js', './codex-conductor-host-metadata.js'],
  // nonproductive metadata has a separate strict descriptor and no role head or turn writer
  'transports/codex-conductor-host-metadata.js': ['node:crypto', 'node:fs', 'node:path', 'node:timers/promises', 'node:util', 'zod',
    '../adapters/codex-conductor-launch.js', '../adapters/codex-conductor-policy.js', './codex-conductor-context.js',
    './codex-conductor-containment.js', './codex-conductor-host-sources.js', './codex-conductor-holder.js', './codex-conductor-readback.js',
    './codex-conductor-runtime-receipts.js', './codex.js', './structured.js', './codex-conductor-target-probe.js'],
  // reviewed synthetic probes are sealed package resources rather than mutable host scripts
  'transports/codex-conductor-target-probe.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'zod',
    './codex-conductor-probe-resources-generated.js'],
  'transports/codex-conductor-probe-resources-generated.js': [],
  'transports/codex-conductor-bootstrap-channel.js': ['node:crypto', 'node:fs', 'node:net', './codex-conductor-control-socket.js', './codex-conductor-peer.js'],
  'transports/codex-conductor-host-runtime.js': ['node:crypto', 'node:fs', 'node:path', 'node:util', './codex-conductor-accepted-answers.js',
    './codex-conductor-admission-head.js', './codex-conductor-context.js', './codex-conductor-control-socket.js',
    './codex-conductor-holder-control.js', './codex-conductor-host-bootstrap.js', './codex-conductor-host-sources.js', './codex-conductor-runtime-receipts.js',
    './codex-conductor-host-policy.js', './codex-conductor-host-sidecars.js', './codex-conductor-host-helper.js', './codex-conductor-cold-handoff.js'],
  // cold history staging copies only the verified private rollout and inactive journal
  'transports/codex-conductor-cold-handoff.js': ['node:crypto', 'node:fs', 'node:fs/promises', 'node:path', 'zod',
    './codex-conductor-compaction.js', './codex-conductor-handoff.js', './codex-conductor-holder.js'],
  // focused handoff remains a fixed no-principal host operation rather than a parent supplied executable
  'transports/codex-conductor-host-helper.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:timers/promises', 'node:util', 'zod',
    '../adapters/codex-conductor-launch.js', './codex-conductor-compaction.js', './codex-conductor-context.js', './codex-conductor-handoff.js',
    './codex-conductor-helper.js', './codex-conductor-history.js', './codex-conductor-prompt-provenance.js', './codex-conductor-readback.js', './codex-conductor-runtime-receipts.js'],
  'transports/codex-conductor-prompt-provenance.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'zod'],
  'transports/codex-conductor-compaction.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:fs/promises', 'node:path', 'node:util', 'zod',
    '../settings/files.js', './codex-conductor-context.js', './codex-conductor-handoff.js'],
  'transports/codex-conductor-handoff.js': ['node:crypto', 'zod', '../domain/agent-id.js', './codex-capability-neutral.js'],
  'transports/codex-conductor-helper.js': ['node:crypto', 'node:fs/promises', 'node:os', 'node:path', './codex-audit.js',
    './codex-capability-neutral.js', './codex-conductor-handoff.js', './codex-conductor-containment.js', './codex.js', './structured.js'],
  'transports/codex-conductor-history.js': ['node:crypto', './codex-conductor-handoff.js'],
  'transports/codex-conductor-readback.js': ['node:crypto', 'node:fs', 'node:path', 'node:util', 'zod', '../adapters/codex-conductor-launch.js',
    './codex-capability-neutral.js', './codex-conductor-context.js', './codex-conductor-holder.js', './codex-conductor-runtime-receipts.js'],
  'transports/codex-capability-neutral.js': ['node:crypto'],
  'transports/codex-audit.js': [],
  // dedicated sidecars share the sealed physical owner without importing application services
  'transports/codex-conductor-host-sidecars.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:timers/promises', 'node:util', 'zod',
    '../watches/codex-command.js', './codex-conductor-host-watches.js', './codex-conductor-sidecar-control.js'],
  'transports/codex-conductor-host-watches.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:util',
    '../adapters/codex-conductor-launch.js', '../adapters/codex-conductor-policy.js', '../watches/codex-command.js',
    './codex-conductor-containment.js', './structured.js'],
  'watches/codex-command.js': ['node:crypto', 'node:path', 'node:util', '../adapters/codex-conductor-policy.js',
    '../transports/codex.js', '../transports/structured.js'],
  'transports/codex-conductor-host-policy.js': ['node:crypto', 'node:fs', 'node:util', '../adapters/codex-conductor-launch.js', '../adapters/codex-conductor-policy.js'],
  'adapters/codex-conductor-launch.js': ['node:crypto', 'node:path', 'node:net', './codex-conductor-policy.js'],
  'transports/codex-conductor-host-self.js': ['node:fs', 'node:path'],
  'transports/codex-conductor-host-sources.js': ['node:crypto', 'node:fs', 'node:path', 'node:util', './codex-conductor-host-self.js'],
  'transports/codex-conductor-admission-head.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:util', 'zod',
    './codex-conductor-holder-control.js', './codex-conductor-control-socket.js', './codex-conductor-host-self.js', './codex-conductor-sidecar-control.js'],
  'transports/codex-conductor-sidecar-control.js': ['node:crypto', 'zod'],
  'transports/codex-conductor-runtime-receipts.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:util', 'zod',
    './codex-conductor-admission-head.js', './codex-conductor-context.js', './codex-conductor-compaction.js'],
  'transports/codex-conductor-accepted-answers.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:util', 'zod',
    '../auth/codex-conductor-answer.js', './codex.js', './codex-conductor-operator-permits.js', './structured.js'],
  'auth/codex-conductor-answer.js': ['node:util'],
  'transports/codex-conductor-holder.js': ['node:crypto', 'node:fs', 'node:fs/promises', 'node:path', '../settings/files.js',
    './codex-conductor-containment.js', './codex-conductor-control-socket.js', './codex-conductor-holder-control.js', './structured.js'],
  'transports/codex-conductor-containment.js': ['node:crypto', 'node:child_process', 'node:fs', 'node:fs/promises', 'node:path'],
  'transports/codex-conductor-control-socket.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:net', 'node:fs/promises',
    'node:path', './codex-conductor-peer.js', './structured.js', './codex-conductor-sidecar-control.js'],
  // reciprocal kernel peer checks are part of the protected host receiver closure
  'transports/codex-conductor-peer.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:fs/promises',
    'node:net', 'node:path', 'node:url', 'node:util'],
  'transports/codex-conductor-operator-permits.js': ['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:util', 'zod', './codex.js', './structured.js'],
  'transports/codex-conductor-holder-control.js': ['node:crypto', 'node:util', './codex.js', './codex-conductor-context.js', './structured.js', './codex-conductor-sidecar-control.js'],
  'transports/codex-conductor-context.js': ['node:crypto', './structured.js', '../domain/agent-id.js'],
  // identity validation is inert shared data inside the same sealed graph
  'domain/agent-id.js': [],
  'transports/codex.js': ['node:crypto', 'node:path', 'node:util', './structured.js'],
  'transports/structured.js': ['node:fs', 'node:net', 'node:timers/promises', 'node:url'],
  'settings/files.js': ['node:fs', 'node:fs/promises', 'node:crypto', 'node:path', './contracts.js'],
  'settings/contracts.js': [],
};
const zod: Readonly<Record<string, readonly string[]>> = {
  'index.js': ['./v3/external.js'],
  'v3/external.js': ['./errors.js', './helpers/parseUtil.js', './helpers/typeAliases.js', './helpers/util.js', './types.js', './ZodError.js'],
  'v3/errors.js': ['./locales/en.js'],
  'v3/types.js': ['./ZodError.js', './errors.js', './helpers/errorUtil.js', './helpers/parseUtil.js', './helpers/util.js'],
  'v3/ZodError.js': ['./helpers/util.js'],
  'v3/helpers/errorUtil.js': [],
  'v3/helpers/parseUtil.js': ['../errors.js', '../locales/en.js'],
  'v3/helpers/typeAliases.js': [],
  'v3/helpers/util.js': [],
  'v3/locales/en.js': ['../ZodError.js', '../helpers/util.js'],
};

export type CodexConductorModuleClosure = Readonly<{ manifest: string; manifestSha256: string }>;
type Edge = readonly [specifier: string, target: string];
type Member = Readonly<{ id: string; format: 'module'; sha256: string; source: string; edges: readonly Edge[] }>;
const unavailable = 'Conductor compiled module closure unavailable';

// compare the original directory entry and all relevant attributes to the opened file
function stamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.uid, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

// capture stable bytes from a fixed file within the already selected real package
function captureFile(root: string, name: string, maximum = maximumModule): Buffer {
  const path = join(root, name);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    // pnpm can use hardlinks for its owned store; no inode is mounted or trusted by number alone
    if (!before.isFile() || before.nlink < 1n || before.size < 1n || before.size > BigInt(maximum)
        || realpathSync(path) !== path || stamp(lstatSync(path, { bigint: true })) !== stamp(before)) throw new Error(unavailable);
    const source = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    // consume at most one byte past the pinned length to detect growth
    while (offset < source.length) {
      const count = readSync(fd, source, offset, source.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    // no pathname is reopened as an executable or trusted after capturing these bytes
    if (offset !== Number(before.size) || stamp(fstatSync(fd, { bigint: true })) !== stamp(before)
        || realpathSync(path) !== path || stamp(lstatSync(path, { bigint: true })) !== stamp(before)) throw new Error(unavailable);
    return source.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

// use the actual server esm resolution but never execute package code to find the root
function resolvedZod(): string {
  const resolvedEntry = realpathSync(fileURLToPath(import.meta.resolve('zod')));
  const metadata = realpathSync(fileURLToPath(import.meta.resolve('zod/package.json')));
  const root = dirname(metadata);
  // this fixed closure requires this layout, not an exact release number
  if (resolvedEntry !== join(root, 'index.js') || metadata !== join(root, 'package.json')) throw new Error(unavailable);
  const declared: unknown = JSON.parse(captureFile(root, 'package.json', 16 * 1024).toString('utf8'));
  if (declared === null || typeof declared !== 'object' || !('name' in declared) || declared.name !== 'zod'
      || !('type' in declared) || declared.type !== 'module') throw new Error(unavailable);
  return root;
}

// resolve only the declared app or package edge without the host default resolver
function edgesFor(prefix: 'app' | 'zod', parent: string, references: readonly string[]): Edge[] {
  return [...references].sort().map(specifier => {
    // bare package lookup is confined to the server's resolved zod entry
    if (specifier === 'zod') return [specifier, 'zod/index.js'];
    if (specifier.startsWith('node:') && builtins.includes(specifier)) return [specifier, specifier];
    const target = posix.normalize(posix.join(posix.dirname(parent), specifier));
    // every relative edge stays in its reviewed package
    if (!(specifier.startsWith('./') || specifier.startsWith('../')) || !Object.hasOwn(prefix === 'app' ? app : zod, target)) throw new Error(unavailable);
    return [specifier, `${prefix}/${target}`];
  });
}

/** capture only this application's fixed emitted closure and its installed zod dependency */
export function captureCodexConductorModuleClosure(): CodexConductorModuleClosure {
  try {
    // callers cannot supply the workspace, executable module path or package selector
    const dist = realpathSync(fileURLToPath(new URL('../../dist/', import.meta.url)));
    const modules: Member[] = [];
    const sources = [['app', dist, app], ['zod', resolvedZod(), zod]] as const;
    // capture the two fixed trusted roots with the same deterministic module ordering
    for (const [prefix, root, graph] of sources) {
      for (const name of Object.keys(graph).sort()) {
        const bytes = captureFile(root, name);
        modules.push({ id: `${prefix}/${name}`, format: 'module', sha256: createHash('sha256').update(bytes).digest('hex'),
          source: bytes.toString('base64'), edges: edgesFor(prefix, name, graph[name]!) });
      }
    }
    const manifest = JSON.stringify({ schema, entry, modules });
    // cap the serialized transfer before returning any source to the host publisher
    if (Buffer.byteLength(manifest) > maximumManifest) throw new Error(unavailable);
    return Object.freeze({ manifest, manifestSha256: createHash('sha256').update(manifest).digest('hex') });
  } catch {
    throw new Error(unavailable);
  }
}

/** fixed loader source for an independently sealed host node; does not sandbox javascript or authorize launch */
export const codexConductorModuleClosureLoader = String.raw`
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';

const builtin = new Set(${JSON.stringify(builtins)});
const schema = ${JSON.stringify(schema)};
const requiredEntry = ${JSON.stringify(entry)};
const unavailable = 'Conductor frozen module closure unavailable';
const hash = /^[a-f0-9]{64}$/u;
const idPattern = /^(app|zod)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:js|mjs)$/u;
const relative = /^(?:\.\.?\/)+(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:js|mjs)$/u;
let installed = false;

// verify bounded strict json records before installing any process hooks
function shape(value, keys) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function require(condition) {
  if (!condition) throw new Error(unavailable);
}

// fail closed before any unsupported format can enter the module hook chain
function unsupportedGraph() {
  throw Object.assign(new Error(unavailable), { code: 'codex_conductor_module_graph_unsupported' });
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function edgeMatches(id, specifier, target) {
  // a builtin must be named explicitly and a bare package only routes to installed zod
  if (builtin.has(specifier)) return target === specifier;
  if (specifier === 'zod') return id.startsWith('app/') && target === 'zod/index.js';
  // no file url, network, bare resolver, query or import-map override can participate
  if (typeof specifier !== 'string' || specifier.length > 200 || !relative.test(specifier) || !idPattern.test(target)
      || specifier.startsWith('/') || id.split('/')[0] !== target.split('/')[0]) return false;
  const expected = new URL(specifier, 'file:///reserved/' + id).pathname;
  return expected === '/reserved/' + target;
}

// expected digest must come from the independently frozen launch admission
export async function loadCodexConductorModuleClosure(input, expectedDigest) {
  const loaderParent = import.meta.url;
  require(!installed && typeof registerHooks === 'function' && typeof expectedDigest === 'string' && hash.test(expectedDigest)
    && (typeof input === 'string' || Buffer.isBuffer(input)));
  const length = typeof input === 'string' ? Buffer.byteLength(input) : input.length;
  require(length > 0 && length <= ${maximumManifest});
  // never parse or install a manifest whose exact bytes differ from admission
  const bytes = Buffer.from(input);
  require(digest(bytes) === expectedDigest);
  const document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  require(shape(document, ['schema', 'entry', 'modules']) && document.schema === schema && document.entry === requiredEntry
    && Array.isArray(document.modules) && document.modules.length > 0 && document.modules.length <= ${maximumModules});
  const members = new Map();
  const byUrl = new Map();
  // canonical absolute virtual esm paths avoid filesystem package-scope format lookup
  const prefix = 'file:///__rac_codex_conductor_modules__/' + expectedDigest + '/';
  for (const row of document.modules) {
    require(shape(row, ['id', 'format', 'sha256', 'source', 'edges']));
    // the imported commonjs translator can consult the default resolver before sync hooks
    if (row.format !== 'module' || typeof row.id === 'string' && row.id.endsWith('.cjs')) unsupportedGraph();
    require(typeof row.id === 'string' && row.id.length <= 200 && idPattern.test(row.id)
      && !members.has(row.id) && typeof row.sha256 === 'string' && hash.test(row.sha256)
      && typeof row.source === 'string' && row.source.length > 0 && row.source.length <= ${Math.ceil(maximumModule / 3) * 4}
      && Array.isArray(row.edges) && row.edges.length <= ${maximumEdges});
    const source = Buffer.from(row.source, 'base64');
    // the returned non-null source is the exact verified snapshot
    require(source.length <= ${maximumModule} && source.toString('base64') === row.source && digest(source) === row.sha256);
    const edges = new Map();
    // each parent and specifier combination must designate one approved target
    for (const pair of row.edges) {
      require(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string');
      // a commonjs path is not an esm import alias
      if (pair[0].endsWith('.cjs') || pair[1].endsWith('.cjs')) unsupportedGraph();
      require(!edges.has(pair[0]) && edgeMatches(row.id, pair[0], pair[1]));
      edges.set(pair[0], pair[1]);
    }
    const member = { url: prefix + row.id + '.mjs', edges, source, witnessed: new Set() };
    members.set(row.id, member);
    byUrl.set(member.url, member);
  }
  const initial = members.get(requiredEntry);
  require(initial !== undefined);
  const visited = new Set();
  const pending = [requiredEntry];
  // reject dangling edges and stray modules that are not part of the entry closure
  while (pending.length) {
    const id = pending.pop();
    if (visited.has(id)) continue;
    const member = members.get(id);
    require(member !== undefined);
    visited.add(id);
    for (const target of member.edges.values()) {
      if (!builtin.has(target)) pending.push(target);
    }
  }
  require(visited.size === members.size);
  installed = true;
  let entryPending = true;
  // synchronous hooks stay registered for the lifetime of this dedicated process
  registerHooks({
    resolve(specifier, context) {
      // the loader itself alone can enter the specified root once
      if (entryPending && specifier === initial.url && context.parentURL === loaderParent) {
        entryPending = false;
        return { url: initial.url, format: 'module', shortCircuit: true };
      }
      const parent = byUrl.get(context.parentURL);
      const target = parent?.edges.get(specifier);
      require(target !== undefined);
      parent.witnessed.add(specifier);
      if (builtin.has(target)) return { url: target, format: 'builtin', shortCircuit: true };
      const selected = members.get(target);
      require(selected !== undefined);
      return { url: selected.url, format: 'module', shortCircuit: true };
    },
    load(url) {
      // no resolver or load fallback can observe a project or install directory
      if (builtin.has(url)) return { format: 'builtin', source: '', shortCircuit: true };
      const member = byUrl.get(url);
      require(member !== undefined);
      return { format: 'module', source: member.source, shortCircuit: true };
    },
  });
  const bootstrap = await import(initial.url);
  // this fixed static closure must witness exactly its reviewed edges during linking
  for (const member of members.values()) require(member.witnessed.size === member.edges.size);
  return bootstrap;
}
`;
