import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeQuestionDiscoveryProblem, nativeQuestionContextDimensions, nativeQuestionDependencyDimensions, nativeQuestionOmxDimensions, type NativeQuestionContextDimension, type NativeQuestionDependencyDimension, type NativeQuestionKind, type NativeQuestionLaunchContext, type NativeQuestionOmxDimension } from '../agent-compatibility/contracts.js';
import type { AdapterConfigs } from './types.js';
import { hostHolderRuntime, type HostHolderRuntime } from './host-runtime.js';
import { nativeCodexDetachedVariables, nativeCodexLaunchContext, nativeCodexProcessSpec } from './native-codex-launch.js';
import { adhocScratchPlace } from '../places/places.js';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import { CodexLineClient } from '../transports/codex.js';
import { connectHolder, isObject, type HolderHello, type LineChannel } from '../transports/structured.js';
import type { HolderRef, HolderWindows } from '../transports/structured-agents.js';
import type { NativeCodexHostEvidenceCollector, NativeCodexHostFileEvidence, NativeCodexHostObservation, NativeManifestEvidencePart } from './native-codex-manifest.js';

export type NativeCodexProcessInspection = Readonly<{
  runtime: NativeCodexHostObservation['runtime'];
  configuredProgram: NativeCodexHostFileEvidence;
  entrypoint: NativeCodexHostFileEvidence;
  nativeExecutable: NativeCodexHostFileEvidence;
  home: string;
  codexHome: string;
  outsideTmux: true;
}>;

export type NativeCodexArtifactEvidence = Readonly<{ path: string; bytes: number; contentSha256: string }>;
export type NativeCodexArtifactInspection = Readonly<{ files: NativeCodexArtifactEvidence[]; absent: string[]; trees: NativeCodexArtifactEvidence[] }>;

export interface NativeCodexHostInspector {
  // bind the holder child to its actual app-server descendant and executable files
  inspectProcess(child: Pick<HolderHello, 'pid' | 'startTime'>, configuredProgram: string): Promise<NativeCodexProcessInspection>;
  // hash exact host paths and bounded selected distribution trees
  inspectArtifacts(required: readonly string[], optional: readonly string[], trees: readonly string[]): Promise<NativeCodexArtifactInspection>;
}

export interface NativeCodexMetadataClient {
  request(method: string, params?: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  close(): void;
}

export type NativeCodexHostEvidenceOptions = Readonly<{
  runtime?: HostHolderRuntime;
  inspector?: NativeCodexHostInspector;
  connect?: typeof connectHolder;
  client?: (channel: LineChannel) => NativeCodexMetadataClient;
  readModule?: (relativePath: string) => Promise<Buffer>;
  timeoutMs?: number;
}>;

const maximumMetadataBytes = 512 * 1024;
const maximumHostOutputBytes = 256 * 1024;
const maximumArtifactPaths = 128;

export class NativeCodexHostEvidenceError extends Error {
  readonly code = 'compatibility_probe_unavailable';

  // publish one stable content-free discovery failure
  constructor(readonly reason: `host_evidence_${string}` = 'host_evidence_unavailable') { super('native Codex host evidence unavailable'); }
}

class NativeCodexHostInspectionError extends Error {
  // carry only a fixed helper outcome, never private output
  constructor(readonly reason: string) { super('native Codex host inspection unavailable'); }
}

// quote one fixed host-shell value
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// parse one bounded JSON result from verified host Node
function hostJson(output: string): unknown {
  // truncated or excessive output cannot prove host identity
  if (Buffer.byteLength(output) > maximumHostOutputBytes) throw new Error('native Codex host evidence unavailable');
  try { return JSON.parse(output); } catch { throw new Error('native Codex host evidence unavailable'); }
}

// validate one host-produced artifact
function artifact(value: unknown): NativeCodexArtifactEvidence | undefined {
  const record = isObject(value) ? value : undefined;
  // accept only absolute paths and cryptographic content metadata
  if (record === undefined || typeof record.path !== 'string' || !record.path.startsWith('/') || !Number.isSafeInteger(record.bytes) || Number(record.bytes) < 0 || typeof record.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(record.contentSha256)) return undefined;
  return { path: record.path, bytes: Number(record.bytes), contentSha256: record.contentSha256 };
}

/** Actual host namespace inspector using the verified holder Node and tmux bridge. */
export class TmuxNativeCodexHostInspector implements NativeCodexHostInspector {
  private readonly tmux: string;
  private readonly socket: string;

  // bind inspection to the same host runtime used by holders
  constructor(private readonly runtime: HostHolderRuntime, environment: NodeJS.ProcessEnv = process.env) {
    this.tmux = environment.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    const directory = environment.RAC_HOST_TMUX_DIR;
    // container-local evidence is never a host proof
    if (directory === undefined || !directory.startsWith('/')) throw new Error('native Codex host bridge unavailable');
    this.socket = join(directory, 'default');
  }

  // inspect the unique deepest app-server process below one exact holder child
  async inspectProcess(child: Pick<HolderHello, 'pid' | 'startTime'>, configuredProgram: string): Promise<NativeCodexProcessInspection> {
    // require a stable holder lifetime and configured absolute executable
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || child.startTime === undefined || !/^\d+$/u.test(child.startTime) || !configuredProgram.startsWith('/')) throw new Error('native Codex host process unavailable');
    const script = `const fs=require('node:fs'),crypto=require('node:crypto'),root=${child.pid},expected=${JSON.stringify(child.startTime)},program=${JSON.stringify(configuredProgram)},detached=${JSON.stringify(nativeCodexDetachedVariables)};
const stat=p=>{const s=fs.readFileSync('/proc/'+p+'/stat','utf8'),f=s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/);return{ppid:Number(f[1]),startTime:f[19]}};if(stat(root).startTime!==expected)process.exit(2);
const rows=[];for(const name of fs.readdirSync('/proc').filter(x=>/^\\d+$/.test(x))){try{const pid=Number(name),s=stat(pid),argv=fs.readFileSync('/proc/'+pid+'/cmdline').toString().split('\\0').filter(Boolean);rows.push({pid,...s,argv})}catch{}}
const by=new Map(rows.map(x=>[x.pid,x])),depth=p=>{let d=0,n=by.get(p),seen=new Set;while(n&&n.pid!==root&&!seen.has(n.pid)){seen.add(n.pid);n=by.get(n.ppid);d++}return n?.pid===root?d:-1};
const found=rows.filter(x=>depth(x.pid)>=0&&x.argv.includes('app-server')&&x.argv.includes('--listen')).sort((a,b)=>depth(b.pid)-depth(a.pid));if(!found.length||found[1]&&depth(found[1].pid)===depth(found[0].pid))process.exit(3);const native=found[0];
const raw=fs.readFileSync('/proc/'+native.pid+'/environ').toString().split('\\0').filter(Boolean),names=raw.map(x=>x.split('=',1)[0]);if(detached.some(x=>names.includes(x)))process.exit(4);const env=Object.fromEntries(raw.map(x=>{const i=x.indexOf('=');return[x.slice(0,i),x.slice(i+1)]}));
const hashFile=p=>{const fd=fs.openSync(p,'r'),h=crypto.createHash('sha256'),b=Buffer.alloc(65536);let total=0,n;try{while((n=fs.readSync(fd,b,0,b.length,null))>0){h.update(b.subarray(0,n));total+=n}}finally{fs.closeSync(fd)}return{total,digest:h.digest('hex')}};
const file=(p,shown=p)=>{const s=fs.statSync(p,{bigint:true}),h=hashFile(p);if(!s.isFile())process.exit(5);return{path:shown,device:String(s.dev),inode:String(s.ino),mode:Number(s.mode),size:Number(s.size),modifiedNs:String(s.mtimeNs),contentSha256:h.digest}};
const entry=fs.realpathSync(program),nativePath=fs.realpathSync('/proc/'+native.pid+'/exe');process.stdout.write(JSON.stringify({runtime:{probe:'metadata-only-app-server',discovery:'proc-tree',pid:native.pid,startTime:native.startTime,configuredProgramPath:program,entrypointPath:entry,nativeExecutablePath:nativePath},configuredProgram:file(program,program),entrypoint:file(entry),nativeExecutable:file(nativePath),home:env.HOME,codexHome:env.CODEX_HOME||env.HOME+'/.codex',outsideTmux:true}));`;
    const value = await this.hostNode(script);
    const record = isObject(value) ? value : undefined;
    const runtime = isObject(record?.runtime) ? record.runtime : undefined;
    // retain only exact manifest file shapes from the helper
    const file = (candidate: unknown): NativeCodexHostFileEvidence | undefined => {
      const item = isObject(candidate) ? candidate : undefined;
      if (item === undefined || typeof item.path !== 'string' || typeof item.device !== 'string' || typeof item.inode !== 'string' || !Number.isSafeInteger(item.mode) || !Number.isSafeInteger(item.size) || typeof item.modifiedNs !== 'string' || typeof item.contentSha256 !== 'string') return undefined;
      return item as NativeCodexHostFileEvidence;
    };
    const configured = file(record?.configuredProgram), entrypoint = file(record?.entrypoint), nativeExecutable = file(record?.nativeExecutable);
    // missing home, detached environment or artifact proof fails closed
    if (runtime === undefined || configured === undefined || entrypoint === undefined || nativeExecutable === undefined || typeof record?.home !== 'string' || !record.home.startsWith('/') || typeof record.codexHome !== 'string' || !record.codexHome.startsWith('/') || record.outsideTmux !== true) throw new Error('native Codex host process unavailable');
    return { runtime: runtime as NativeCodexHostObservation['runtime'], configuredProgram: configured, entrypoint, nativeExecutable, home: record.home, codexHome: record.codexHome, outsideTmux: true };
  }

  // hash required and optional files plus selected distribution trees
  async inspectArtifacts(required: readonly string[], optional: readonly string[], trees: readonly string[]): Promise<NativeCodexArtifactInspection> {
    const paths = [...required, ...optional, ...trees];
    // prevent an unbounded or nonabsolute host scan
    if (paths.length > maximumArtifactPaths || paths.some(path => !path.startsWith('/') || Buffer.byteLength(path) > 4096)) throw new Error('native Codex host artifacts unavailable');
    const script = `const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),required=${JSON.stringify(required)},optional=${JSON.stringify(optional)},roots=${JSON.stringify(trees)};
const hashFile=p=>{const fd=fs.openSync(p,'r'),h=crypto.createHash('sha256'),b=Buffer.alloc(65536);let total=0,n;try{while((n=fs.readSync(fd,b,0,b.length,null))>0){h.update(b.subarray(0,n));total+=n;if(total>67108864)process.exit(8)}}finally{fs.closeSync(fd)}return{path:p,bytes:total,contentSha256:h.digest('hex')}};
const evidence=p=>{const s=fs.lstatSync(p);if(s.isFile())return hashFile(p);if(!s.isSymbolicLink())process.exit(6);const target=fs.readlinkSync(p),resolved=fs.realpathSync(p),f=hashFile(resolved),h=crypto.createHash('sha256').update(JSON.stringify(['symlink',target,f.contentSha256])).digest('hex');return{path:p,bytes:f.bytes,contentSha256:h}};
const files=[],absent=[];for(const p of [...required,...optional]){try{files.push(evidence(p))}catch(e){if(optional.includes(p)&&e.code==='ENOENT')absent.push(p);else process.exit(7)}}
// reject tree links whose transitive target cannot be proved within this bounded distribution
const trees=[];for(const root of roots){
  // reject a linked distribution root
  if(!fs.lstatSync(root).isDirectory())process.exit(9);
  const pending=[''],entries=[];let visited=0,total=0;
  // walk only real bounded directories
  while(pending.length){
    const rel=pending.pop(),dir=path.join(root,rel);
    // inspect each entry in deterministic order
    for(const name of fs.readdirSync(dir).sort()){
      const next=path.join(rel,name),full=path.join(root,next),s=fs.lstatSync(full);
      // do not silently admit unproved transitive links
      if(++visited>4096||s.isSymbolicLink())process.exit(9);
      // descend only into real directories
      if(s.isDirectory()){pending.push(next);continue}
      // reject special files before reading them
      if(!s.isFile())process.exit(9);
      // cap cumulative bytes before continuing
      const f=hashFile(full);total+=f.bytes;if(total>67108864)process.exit(8);
      entries.push([next,f.bytes,f.contentSha256]);
    }
  }
  const h=crypto.createHash('sha256');for(const e of entries.sort((a,b)=>a[0].localeCompare(b[0])))h.update(JSON.stringify(e));
  trees.push({path:root,bytes:total,contentSha256:h.digest('hex')});
}process.stdout.write(JSON.stringify({files,absent,trees}));`;
    const value = await this.hostNode(script);
    const record = isObject(value) ? value : undefined;
    const files = Array.isArray(record?.files) ? record.files.map(artifact) : [];
    const treeEvidence = Array.isArray(record?.trees) ? record.trees.map(artifact) : [];
    const absent = Array.isArray(record?.absent) && record.absent.every(path => typeof path === 'string') ? record.absent as string[] : [];
    // require exact coverage rather than silently omitting an artifact
    if (record === undefined || files.some(item => item === undefined) || treeEvidence.some(item => item === undefined) || new Set([...files.map(item => item!.path), ...absent]).size !== required.length + optional.length || required.some(path => !files.some(item => item?.path === path)) || optional.some(path => !files.some(item => item?.path === path) && !absent.includes(path)) || trees.some(path => !treeEvidence.some(item => item?.path === path))) throw new Error('native Codex host artifacts unavailable');
    return { files: files as NativeCodexArtifactEvidence[], absent, trees: treeEvidence as NativeCodexArtifactEvidence[] };
  }

  // run one bounded script through verified host Node
  private async hostNode(script: string): Promise<unknown> {
    const result = await run(this.tmux, ['-S', this.socket, 'run-shell', tmuxFormatLiteral(`${quote(this.runtime.node)} -e ${quote(script)}`)], undefined, 15_000);
    // never include private host output in diagnostics
    if (result.timedOut === true) throw new NativeCodexHostInspectionError('timeout');
    if (result.stdoutTruncated === true) throw new NativeCodexHostInspectionError('output_bound');
    if (result.code !== 0) throw new NativeCodexHostInspectionError(`helper_exit_${result.code}`);
    return hostJson(result.stdout);
  }
}

// encode JSON metadata deterministically before hashing it
function canonical(value: unknown): string {
  const visit = (item: unknown): unknown => {
    // preserve JSON primitives exactly
    if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return item;
    // preserve array order from the native protocol
    if (Array.isArray(item)) return item.map(visit);
    if (isObject(item)) {
      const result: Record<string, unknown> = Object.create(null);
      // sort only object keys for deterministic framing
      for (const key of Object.keys(item).sort()) {
        if (item[key] !== undefined) result[key] = visit(item[key]);
      }
      return result;
    }
    throw new Error('native Codex metadata unavailable');
  };
  const serialized = JSON.stringify(visit(value));
  // no single RPC response may exceed the private metadata bound
  if (Buffer.byteLength(serialized) > maximumMetadataBytes) throw new Error('native Codex metadata unavailable');
  return serialized;
}

// convert private metadata to a content-only evidence part
function metadataPart(label: string, value: unknown): NativeManifestEvidencePart {
  const serialized = canonical(value);
  return { label, bytes: Buffer.byteLength(serialized), contentSha256: createHash('sha256').update(serialized).digest('hex') };
}

// convert one host artifact into path and content evidence
function artifactParts(label: string, value: NativeCodexArtifactEvidence): NativeManifestEvidencePart[] {
  return [{ label: `${label}-path`, value: value.path }, { label: `${label}-content`, bytes: value.bytes, contentSha256: value.contentSha256 }];
}

// find the selected plugin distribution root from a maintained source path
function pluginRoot(path: string): string | undefined {
  const parts = path.split('/');
  const index = parts.lastIndexOf('cache');
  // a cache provider, package and version identify one installed distribution
  if (index < 0 || parts.length <= index + 3) return undefined;
  return parts.slice(0, index + 4).join('/') || '/';
}

// read the exact running module, with TypeScript fallback only in source tests
async function defaultReadModule(relativePath: string): Promise<Buffer> {
  const compiled = fileURLToPath(new URL(`../${relativePath}.js`, import.meta.url));
  try { return await readFile(compiled); } catch { return await readFile(compiled.replace(/\.js$/u, '.ts')); }
}

// extract one bounded runtime version without imposing a ceiling
function runtimeVersion(initialized: unknown): string | undefined {
  const response = isObject(initialized) ? initialized : undefined;
  const server = isObject(response?.serverInfo) ? response.serverInfo : undefined;
  const direct = typeof server?.version === 'string' ? server.version : typeof response?.version === 'string' ? response.version : undefined;
  // older app-server builds report a user-agent version
  const agent = typeof response?.userAgent === 'string' ? /(?:^|\/)(\d[^\s/]*)(?:\s|$)/u.exec(response.userAgent)?.[1] : undefined;
  const value = direct ?? agent;
  return value !== undefined && value.length > 0 && value.length <= 128 ? value : undefined;
}

// run one bounded metadata RPC, never a user decision
async function diagnostic<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('native Codex metadata unavailable')), timeoutMs); })]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

type SelectedOmx = { hooks: Record<string, unknown>[]; skills: Record<string, unknown>[]; hookPaths: string[]; skillPaths: string[]; roots: string[]; version: string };

// select only the effective trusted OMX hooks and maintained native interview skill
function selectedOmx(hooksValue: unknown, skillsValue: unknown): SelectedOmx | undefined {
  const hookCatalog = isObject(hooksValue) && Array.isArray(hooksValue.data) ? hooksValue.data : undefined;
  const skillCatalog = isObject(skillsValue) && Array.isArray(skillsValue.data) ? skillsValue.data : undefined;
  // malformed discovery cannot prove an OMX installation
  if (hookCatalog === undefined || skillCatalog === undefined) return undefined;
  const hooks = hookCatalog.flatMap(entry => isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks.filter(isObject) : [] as Record<string, unknown>[])
    .filter(hook => hook.source === 'plugin' && typeof hook.pluginId === 'string' && hook.pluginId.split('@')[0] === 'oh-my-codex' && hook.enabled === true);
  // never validate a partially reviewed plugin after its hooks change
  if (hooks.some(hook => hook.trustStatus !== 'trusted' && !(hook.isManaged === true && hook.trustStatus === 'managed'))) throw new NativeQuestionDiscoveryProblem('omx_hook_trust_required');
  const loadErrors = hookCatalog.flatMap(entry => isObject(entry) && Array.isArray(entry.errors) ? entry.errors : []);
  const skills = skillCatalog.flatMap(entry => isObject(entry) && Array.isArray(entry.skills) ? entry.skills.filter(isObject) : [] as Record<string, unknown>[])
    .filter(skill => skill.enabled === true && (skill.name === 'deep-interview' || skill.name === 'oh-my-codex:deep-interview'));
  const observedHookPaths = hooks.map(hook => hook.sourcePath).filter((path): path is string => typeof path === 'string' && path.startsWith('/'));
  const observedSkillPaths = skills.map(skill => skill.path).filter((path): path is string => typeof path === 'string' && path.startsWith('/'));
  const hookPaths = [...new Set(observedHookPaths)];
  const skillPaths = [...new Set(observedSkillPaths)];
  const roots = [...new Set([...hookPaths, ...skillPaths].map(pluginRoot).filter((root): root is string => root !== undefined))];
  // trust, source paths, maintained skill and one common distribution are all mandatory
  if (!hooks.some(hook => hook.eventName === 'userPromptSubmit') || skills.length < 1 || loadErrors.length > 0 || observedHookPaths.length !== hooks.length || observedSkillPaths.length !== skills.length || roots.length !== 1) return undefined;
  const version = roots[0]!.split('/').at(-1);
  if (version === undefined || version === '') return undefined;
  return { hooks, skills, hookPaths, skillPaths, roots, version };
}

const verifiedModuleFiles = [
  'transports/holder.js',
  'transports/structured.js',
  'transports/structured-agents.js',
  'transports/codex.js',
  'transports/codex-agent.js',
  'transports/native-answer-journal.js',
  'transports/native-answer-binding.js',
  'transports/native-codex-runtime.js',
  'transports/codex-preflight.js',
  'agent-compatibility/service.js',
  'agent-compatibility/manifest.js',
  'agent-compatibility/store.js',
  'adapters/codex-structured.js',
  'adapters/native-codex-launch.js',
  'adapters/native-codex-manifest.js',
  'adapters/native-codex-host-evidence.js'
] as const;

// enumerate instruction candidates deterministically without reading outside the host helper
function contextPaths(home: string, codexHome: string, cwd: string): { optional: string[]; repositoryConfig: string[]; instructions: string[]; account: string[] } {
  const repositoryConfig = [join(cwd, '.codex', 'config.toml')];
  // rotating authentication tokens are not a compatibility generation
  const account = [join(codexHome, 'config.toml')];
  const instructions = [join(codexHome, 'AGENTS.md'), join(codexHome, 'AGENTS.override.md')];
  let current = cwd;
  // include every possible instruction layer through the filesystem root
  while (true) {
    instructions.push(join(current, 'AGENTS.md'), join(current, 'AGENTS.override.md'));
    const parent = current.slice(0, current.lastIndexOf('/')) || '/';
    if (parent === current) break;
    current = parent;
  }
  // deduplicate account and root candidates while retaining precedence order
  const optional = [...new Set([...account, ...repositoryConfig, ...instructions, join(home, '.codex', 'config.toml')])];
  return { optional, repositoryConfig, instructions: [...new Set(instructions)], account };
}

/** Disposable holder-backed metadata observation source for compatibility discovery. */
export class NativeCodexHostEvidence implements NativeCodexHostEvidenceCollector {
  readonly bridgeIdentity: string;
  private readonly runtime: HostHolderRuntime;
  private readonly inspector: NativeCodexHostInspector;
  private readonly connect: typeof connectHolder;
  private readonly createClient: (channel: LineChannel) => NativeCodexMetadataClient;
  private readonly readModule: (relativePath: string) => Promise<Buffer>;
  private readonly timeoutMs: number;

  // bind discovery to the same holder runtime and adapter configuration as normal launches
  constructor(private readonly windows: HolderWindows, private readonly configs: AdapterConfigs, options: NativeCodexHostEvidenceOptions = {}) {
    const runtime = options.runtime ?? hostHolderRuntime(process.env, undefined, verifiedModuleFiles);
    // no container-local fallback can satisfy host discovery
    if (runtime === undefined) throw new Error('native Codex host evidence bridge unavailable');
    this.runtime = runtime;
    this.bridgeIdentity = runtime.fingerprint;
    this.inspector = options.inspector ?? new TmuxNativeCodexHostInspector(runtime);
    this.connect = options.connect ?? connectHolder;
    this.createClient = options.client ?? (channel => {
      let failed = false;
      const client = new CodexLineClient(channel, { request: () => { failed = true; }, notification: () => {}, failed: () => { failed = true; } });
      return {
        request: async (method, params) => {
          const result = await client.request(method, params);
          // a server callback is never expected during metadata-only discovery
          if (failed) throw new Error('native Codex metadata protocol unavailable');
          return result;
        },
        notify: (method, params) => client.notify(method, params),
        close: () => client.close()
      };
    });
    this.readModule = options.readModule ?? defaultReadModule;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    // diagnostic deadlines remain bounded and positive
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 60_000) throw new RangeError('invalid native Codex host evidence timeout');
  }

  // inspect a real holder's selected executable and detached child environment
  async inspectChild(child: Pick<HolderHello, 'pid' | 'startTime'>): Promise<NativeCodexProcessInspection> {
    const program = this.configs.codex?.program;
    if (program === undefined || !program.startsWith('/')) throw new NativeCodexHostEvidenceError('host_evidence_process_identity');
    return await this.inspector.inspectProcess(child, program);
  }

  // collect only metadata and host identities; never start a thread or turn
  async collect(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeCodexHostObservation> {
    let holder: HolderRef | undefined;
    let client: NativeCodexMetadataClient | undefined;
    let stage = 'context';
    try {
      const spec = this.specFor(kind, context);
      stage = 'holder_launch';
      holder = await this.windows.openHolderWindow(adhocScratchPlace(context.cwd), `compatibility-${randomUUID()}`, { kind, program: spec.program, args: spec.args, env: spec.env, diagnostic: true });
      if (holder === undefined || !await this.windows.holderRunning(holder)) throw new Error('native Codex metadata holder unavailable');
      stage = 'holder_connect';
      const connected = await this.connect(holder.socket);
      if (connected === undefined || connected.hello.startTime === undefined) throw new Error('native Codex holder identity unavailable');
      // verify the exact child before speaking even metadata protocol to it
      stage = 'process_identity';
      await this.inspectChild(connected.hello);
      client = this.createClient(connected.channel);
      stage = 'initialize';
      // match the actual managed client's initialization contract
      const initialized = await diagnostic(client.request('initialize', { clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }), this.timeoutMs);
      client.notify('initialized');
      return await this.collectLive(kind, context, connected.hello, initialized, (method, params) => client!.request(method, params));
    } catch (error) {
      // preserve only safe stage distinctions
      if (error instanceof NativeCodexHostEvidenceError || error instanceof NativeQuestionDiscoveryProblem) throw error;
      throw new NativeCodexHostEvidenceError(`host_evidence_${stage}`);
    } finally {
      client?.close();
      // remove only the disposable metadata holder
      if (holder !== undefined) await this.windows.closeHolder(holder).catch(() => undefined);
    }
  }

  // reproduce the manifest on the actual already-initialized child before any user turn
  async collectLive(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>): Promise<NativeCodexHostObservation> {
    let stage = 'process_identity';
    try {
      const spec = this.specFor(kind, context);
      const process = await this.inspectChild(hello);
      stage = 'features';
      const features = await diagnostic(request('experimentalFeature/list', {}), this.timeoutMs);
      // a metadata-only admission still requires the actual native input feature
      if (!isObject(features) || !Array.isArray(features.data) || !features.data.some(feature => isObject(feature) && feature.name === 'default_mode_request_user_input' && feature.enabled === true)) throw new Error('native question feature unavailable');
      stage = 'hooks';
      const hooks = await diagnostic(request('hooks/list', { cwds: [context.cwd] }), this.timeoutMs);
      stage = 'skills';
      const skills = await diagnostic(request('skills/list', { cwds: [context.cwd], forceReload: true }), this.timeoutMs);
      stage = 'config';
      const config = await diagnostic(request('config/read', { cwd: context.cwd, includeLayers: true }), this.timeoutMs);
      // distinguish account switches without hashing rotating credentials
      stage = 'account';
      const account = await diagnostic(request('account/read', { refreshToken: false }), this.timeoutMs);
      if (!isObject(account) || account.account !== null && !isObject(account.account) || typeof account.requiresOpenaiAuth !== 'boolean') throw new Error('native account identity unavailable');
      stage = 'runtime_version';
      const version = runtimeVersion(initialized);
      // installed runtime version is diagnostic, but its absence makes this observation incomplete
      if (version === undefined || isObject(initialized) && typeof initialized.codexHome === 'string' && initialized.codexHome !== process.codexHome) throw new Error('native Codex runtime version unavailable');
      // distinguish plugin metadata from executable version evidence
      stage = 'omx_metadata';
      const selected = kind === 'omx' ? selectedOmx(hooks, skills) : undefined;
      if (kind === 'omx' && selected === undefined) throw new Error('native OMX metadata unavailable');
      const paths = contextPaths(process.home, process.codexHome, context.cwd);
      const required = [this.runtime.holder, ...(selected?.hookPaths ?? []), ...(selected?.skillPaths ?? [])];
      stage = 'host_artifacts';
      const artifacts = await this.inspector.inspectArtifacts(required, paths.optional, selected?.roots ?? []);
      stage = 'module_artifacts';
      const modules = await this.moduleEvidence();
      stage = 'observation';
      return this.observation(kind, context, spec, process, initialized, features, hooks, config, account, artifacts, paths, modules, version, selected);
    } catch (error) {
      // collapse every private protocol, process and filesystem failure
      if (error instanceof NativeQuestionDiscoveryProblem) throw error;
      const detail = error instanceof NativeCodexHostInspectionError ? `_${error.reason}` : '';
      throw new NativeCodexHostEvidenceError(`host_evidence_${stage}${detail}`);
    }
  }

  // compile and compare the exact selected launch context, including security policy
  private specFor(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): ReturnType<typeof nativeCodexProcessSpec> {
    const spec = nativeCodexProcessSpec(this.configs, kind, { ...(context.model === undefined ? {} : { model: { model: context.model, ...(context.reasoningEffort === undefined ? {} : { effort: context.reasoningEffort }) } }), ...(context.security === undefined ? {} : { security: context.security }) });
    if (canonical(nativeCodexLaunchContext(context.cwd, spec, context.security)) !== canonical(context)) throw new Error('native Codex launch context changed');
    return spec;
  }

  // hash only the reviewed modules that own native question behavior
  private async moduleEvidence(): Promise<Record<string, NativeManifestEvidencePart>> {
    const result: Record<string, NativeManifestEvidencePart> = {};
    // do not substitute a whole RAC build fingerprint for owning modules
    for (const file of verifiedModuleFiles) {
      const relative = file.replace(/\.js$/u, '');
      const bytes = await this.readModule(relative);
      result[file] = { label: `module-${file}`, bytes: bytes.length, contentSha256: createHash('sha256').update(bytes).digest('hex') };
    }
    return result;
  }

  // map exact requested host paths to content or explicit absence evidence
  private hostParts(label: string, paths: readonly string[], artifacts: NativeCodexArtifactInspection): NativeManifestEvidencePart[] {
    const parts: NativeManifestEvidencePart[] = [];
    // preserve path order for config and instruction precedence
    for (const [index, path] of paths.entries()) {
      const found = artifacts.files.find(item => item.path === path);
      if (found !== undefined) parts.push(...artifactParts(`${label}-${index}`, found));
      else if (artifacts.absent.includes(path)) parts.push({ label: `${label}-${index}-absent`, value: path });
      else throw new Error('native Codex host path evidence unavailable');
    }
    return parts;
  }

  // assemble the complete typed observation consumed by manifest discovery
  private observation(
    kind: NativeQuestionKind,
    context: NativeQuestionLaunchContext,
    spec: ReturnType<typeof nativeCodexProcessSpec>,
    process: NativeCodexProcessInspection,
    initialized: unknown,
    features: unknown,
    hooks: unknown,
    config: unknown,
    account: unknown,
    artifacts: NativeCodexArtifactInspection,
    paths: ReturnType<typeof contextPaths>,
    modules: Record<string, NativeManifestEvidencePart>,
    version: string,
    selected: SelectedOmx | undefined
  ): NativeCodexHostObservation {
    const holder = artifacts.files.find(item => item.path === this.runtime.holder);
    if (holder === undefined) throw new Error('native holder evidence unavailable');
    const dependency = {} as Record<Exclude<NativeQuestionDependencyDimension, 'hostExecutableContent' | 'hostExecutableEntrypoint'>, NativeManifestEvidencePart[]>;
    dependency.appServerProtocol = [metadataPart('initialize-protocol', initialized), modules['transports/codex.js']!];
    dependency.appServerSchema = [metadataPart('config-schema', config), metadataPart('feature-schema', features), modules['transports/codex.js']!];
    // unrelated skill enumeration is not part of the native question protocol; only the maintained OMX skill is
    dependency.effectiveFeatureSurface = [metadataPart('features', features), metadataPart('hooks', hooks), metadataPart('native-question-skill', selected?.skills ?? [])];
    dependency.holderProtocol = [...artifactParts('host-holder', holder), modules['transports/holder.js']!, modules['transports/structured.js']!];
    dependency.structuredClient = [modules['transports/codex.js']!, modules['transports/codex-agent.js']!, modules['transports/structured.js']!, modules['transports/structured-agents.js']!, modules['adapters/codex-structured.js']!];
    dependency.requestIdentity = [modules['transports/codex.js']!, modules['transports/native-answer-binding.js']!];
    dependency.answerJournal = [modules['transports/native-answer-journal.js']!, modules['transports/native-answer-binding.js']!];
    dependency.adapterLaunch = [modules['adapters/native-codex-launch.js']!, modules['adapters/native-codex-host-evidence.js']!, modules['adapters/native-codex-manifest.js']!, modules['transports/native-codex-runtime.js']!, modules['agent-compatibility/service.js']!, modules['agent-compatibility/manifest.js']!, modules['agent-compatibility/store.js']!];
    dependency.reconciliation = [modules['transports/codex-agent.js']!, modules['transports/native-answer-binding.js']!, modules['transports/codex-preflight.js']!];
    dependency.hostBridge = [{ label: 'verified-host-bridge', value: this.bridgeIdentity }, modules['adapters/native-codex-host-evidence.js']!, ...artifactParts('host-holder', holder)];
    dependency.childEnvironmentSanitizationPolicy = [metadataPart('detached-environment-names', nativeCodexDetachedVariables), modules['adapters/native-codex-launch.js']!, { label: 'outside-tmux-proof', value: process.outsideTmux ? 'true' : 'false' }];
    // dimension additions must be implemented explicitly rather than silently fabricated
    if (Object.keys(dependency).length !== nativeQuestionDependencyDimensions.length - 2) throw new Error('native dependency evidence incomplete');

    const configRecord = isObject(config) && isObject(config.config) ? config.config : undefined;
    const selectedModel = context.model ?? (typeof configRecord?.model === 'string' ? configRecord.model : undefined);
    const selectedEffort = context.reasoningEffort ?? (typeof configRecord?.model_reasoning_effort === 'string' ? configRecord.model_reasoning_effort : undefined);
    const manifestContext = {} as Record<NativeQuestionContextDimension, NativeManifestEvidencePart[]>;
    manifestContext.accountStateRoot = [{ label: 'account-state-root', value: process.codexHome }, metadataPart('effective-account', account), ...this.hostParts('account-state', paths.account, artifacts)];
    manifestContext.home = [{ label: 'effective-home', value: process.home }];
    manifestContext.codexHome = [{ label: 'effective-codex-home', value: process.codexHome }];
    manifestContext.profile = [{ label: 'launch-profile', value: context.profile ?? 'native-default' }, metadataPart('process-spec', spec)];
    manifestContext.configLayers = [metadataPart('effective-config-layers', config)];
    manifestContext.cwd = [{ label: 'effective-cwd', value: context.cwd }];
    manifestContext.projectTrust = [metadataPart('effective-project-trust', config)];
    manifestContext.repoLocalConfig = this.hostParts('repo-config', paths.repositoryConfig, artifacts);
    manifestContext.instructions = this.hostParts('instructions', paths.instructions, artifacts);
    manifestContext.interactionMode = [{ label: 'interaction-mode', value: context.interactionMode }];
    manifestContext.modelFamily = [{ label: 'selected-model', value: selectedModel ?? 'native-default' }];
    manifestContext.reasoningEffort = [{ label: 'selected-reasoning-effort', value: selectedEffort ?? 'native-default' }];

    let omx: Record<NativeQuestionOmxDimension, NativeManifestEvidencePart[]> | undefined;
    if (kind === 'omx') {
      if (selected === undefined) throw new Error('native OMX evidence unavailable');
      const hookSources = this.hostParts('hook-source', selected.hookPaths, artifacts);
      const skillSources = this.hostParts('skill-source', selected.skillPaths, artifacts);
      const pluginTrees = selected.roots.flatMap((path, index) => {
        const tree = artifacts.trees.find(item => item.path === path);
        return tree === undefined ? [] : artifactParts(`plugin-tree-${index}`, tree);
      });
      if (pluginTrees.length === 0) throw new Error('native OMX distribution evidence unavailable');
      omx = {} as Record<NativeQuestionOmxDimension, NativeManifestEvidencePart[]>;
      omx.plugin = [metadataPart('selected-plugin', selected.hooks.map(hook => hook.pluginId))];
      omx.pluginSource = pluginTrees;
      omx.pluginTrust = [metadataPart('plugin-trust', selected.hooks.map(hook => ({ pluginId: hook.pluginId, trustStatus: hook.trustStatus })))];
      omx.pluginLoadState = [metadataPart('plugin-load-state', selected.hooks.map(hook => ({ pluginId: hook.pluginId, enabled: hook.enabled })))];
      omx.hook = [metadataPart('selected-hooks', selected.hooks)];
      omx.hookSourcePath = hookSources;
      omx.skill = [metadataPart('selected-skills', selected.skills)];
      omx.skillSourcePath = skillSources;
      // retain the manifest dimensions for old holder proofs while binding new admission to live metadata
      omx.activationReceiptContract = [modules['adapters/native-codex-host-evidence.js']!, metadataPart('hook-contract', selected.hooks)];
      omx.nativeSkillInputContract = [modules['transports/codex.js']!, metadataPart('skill-contract', selected.skills)];
      if (Object.keys(omx).length !== nativeQuestionOmxDimensions.length) throw new Error('native OMX evidence incomplete');
    }
    return {
      schemaVersion: 1,
      kind,
      bridgeIdentity: this.bridgeIdentity,
      runtime: process.runtime,
      configuredProgram: process.configuredProgram,
      entrypoint: process.entrypoint,
      nativeExecutable: process.nativeExecutable,
      effective: { cwd: context.cwd, interactionMode: 'default', ...(context.profile === undefined ? {} : { profile: context.profile }), ...(selectedModel === undefined ? {} : { model: selectedModel }), ...(selectedEffort === undefined ? {} : { reasoningEffort: selectedEffort }) },
      dependencies: dependency,
      context: manifestContext,
      ...(omx === undefined ? {} : { omx }),
      diagnostics: { runtimeVersion: version, ...(kind === 'omx' ? { omxVersion: selected!.version } : {}) }
    };
  }
}
