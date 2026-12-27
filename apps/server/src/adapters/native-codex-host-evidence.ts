import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { valid } from 'semver';
import { readBounded } from '../settings/files.js';
import { stockOmxInitializerCommand } from '../agent-updates/managed-omx-runtime.js';
import { NativeQuestionDiscoveryProblem, nativeQuestionContextDimensions, nativeQuestionDependencyDimensions, nativeQuestionOmxDimensions, type NativeQuestionContextDimension, type NativeQuestionDependencyDimension, type NativeQuestionKind, type NativeQuestionLaunchContext, type NativeQuestionOmxDimension } from '../agent-compatibility/contracts.js';
import { NativeHookTrustError, type NativeHookTrustCandidate, type NativeHookTrustEvidence, type NativeHookTrustSnapshot } from '../agent-compatibility/hook-trust.js';
import type { AdapterConfigs } from './types.js';
import { hostHolderRuntime, type HostHolderRuntime } from './host-runtime.js';
import { nativeCodexDetachedVariables, nativeCodexLaunchContext, nativeCodexProcessSpec, nativeStockOmxCompatibilitySpec, nativeStockOmxLaunchContext, type NativeCodexProcessSpec, type NativeStockOmxProcessIdentity, type NativeStockOmxProcessSpec } from './native-codex-launch.js';
import { hasNativeOmxWorkflowHookFloor } from './native-omx-hooks.js';
import { omxCacheRoot, omxInstalledHook, omxMarketplaceSource, racGeneratedHook, type OmxToolingHookInstall } from './native-tooling-hook-trust.js';
import { adhocScratchPlace } from '../places/places.js';
import { resolveLaunchUserHome } from '../places/launch-home.js';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import { CodexLineClient } from '../transports/codex.js';
import { connectHolder, isObject, type HolderHello, type LineChannel, type NativeAgentCapabilities } from '../transports/structured.js';
import type { HolderRef, HolderWindows } from '../transports/structured-agents.js';
import { stockOmxTrustedInventory, type StockOmxForkCreatorIdentity } from '../transports/stock-omx-activation.js';
import { decodeStockOmxHolderEndpoint, managedStockOmxCommand, materializeStockOmxEnvironment, pinManagedStockOmx, retireStockOmxForkCreator, stockOmxExecutionEnvironment, type ManagedStockPin, type StockOmxHolderEndpoint } from '../transports/stock-omx-holder-control.js';
import { StockOmxHostCapture, type StockOmxHostCaptureScope } from '../transports/stock-omx-host-capture.js';
import type { StockOmxOwnerHostBaseline, StockOmxProcessEvidence } from '../transports/stock-omx-owner.js';
import type { NativeCodexHostEvidenceCollector, NativeCodexHostFileEvidence, NativeCodexHostObservation, NativeManifestEvidencePart } from './native-codex-manifest.js';

export type NativeCodexProcessInspection = Readonly<{
  runtime: NativeCodexHostObservation['runtime'];
  configuredProgram: NativeCodexHostFileEvidence;
  entrypoint: NativeCodexHostFileEvidence;
  nativeExecutable: NativeCodexHostFileEvidence;
  home: string;
  codexHome: string;
  canonicalCodexHome?: string;
  outsideTmux: true;
  stockOmx?: Readonly<{
    root: string;
    wrapperPid: number;
    wrapperStartTime: string;
    codexConfiguredProgram: NativeCodexHostFileEvidence;
    toolingVersion?: string;
  }>;
}>;

export type NativeCodexProcessExpectation = Readonly<
  | { kind: 'codex' }
  | { kind: 'omx'; codexProgram: string; omxRoot: string; managedRoot?: Readonly<{ root: string; node: string }>; managed?: ManagedStockPin; scopedMetadata?: true }
>;

export type NativeCodexArtifactEvidence = Readonly<{
  path: string;
  bytes: number;
  contentSha256: string;
  normalizedSessionInstructions?: Readonly<{ bytes: number; contentSha256: string }>;
}>;
export type NativeCodexArtifactInspection = Readonly<{ files: NativeCodexArtifactEvidence[]; absent: string[]; trees: NativeCodexArtifactEvidence[] }>;
export type NativeCodexFeatureCapabilities = NativeAgentCapabilities;

export interface NativeCodexHostInspector {
  // bind the holder child to its actual app-server descendant and executable files
  inspectProcess(child: Pick<HolderHello, 'pid' | 'startTime'>, configuredProgram: string, expectation?: NativeCodexProcessExpectation): Promise<NativeCodexProcessInspection>;
  // hash exact host paths and bounded selected distribution trees
  inspectArtifacts(required: readonly string[], optional: readonly string[], trees: readonly string[]): Promise<NativeCodexArtifactInspection>;
  // pin the immutable package and cache together from the actual host selector
  pinManagedStock?(identity: NativeStockOmxProcessIdentity): Promise<ManagedStockPin>;
  // bind the profile cache to independently resolved installed tooling
  omxToolingHooks?(program: string, root: string, cwd: string, marketplace: string): Promise<OmxToolingHookInstall | undefined>;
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
  stockCapture?: Pick<StockOmxHostCapture, 'baseline'>;
  stockContainedEnvironment?: boolean;
  stockMetadataCheckout?: string;
  retireStockCreator?: typeof retireStockOmxForkCreator;
}>;

const maximumMetadataBytes = 512 * 1024;
const mandatoryProjectionVersion = 'native-question-admission/v2';
const maximumHostOutputBytes = 256 * 1024;
const maximumArtifactPaths = 128;
const profileTrustCommits = new Map<string, Promise<void>>();
// read the npm package owning the exact configured OMX entrypoint without executing it
const omxPackageReader = `
const read=(file,limit)=>{if(fs.realpathSync(file)!==file||!fs.lstatSync(file).isFile())throw Error();const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const b=Buffer.alloc(limit+1),size=fs.readSync(fd,b,0,b.length,0);if(size>limit)throw Error();return b.subarray(0,size)}finally{fs.closeSync(fd)}};
const omxPackage=entry=>{const root=path.resolve(entry,'../../..');if(!root.endsWith('/lib/node_modules/oh-my-codex'))throw Error();
const bytes=read(path.join(root,'package.json'),32768),data=JSON.parse(bytes),bin=typeof data.bin==='object'&&data.bin?.omx;
if(data.name!=='oh-my-codex'||typeof data.version!=='string'||typeof bin!=='string'||path.resolve(root,bin)!==entry)throw Error();
return {root,bytes,version:data.version}};
`;

// serialize native profile writes across direct and stock metadata clients
async function withProfileTrustCommit<T>(profile: string, operation: () => Promise<T>): Promise<T> {
  const previous = profileTrustCommits.get(profile);
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  profileTrustCommits.set(profile, turn);
  try {
    await previous;
    return await operation();
  } finally {
    release();
    // leave a waiting successor's exact reservation intact
    if (profileTrustCommits.get(profile) === turn) profileTrustCommits.delete(profile);
  }
}

// reduce one independently captured process to the public holder retirement identity
function stockRetirementProcess(value: StockOmxProcessEvidence): StockOmxForkCreatorIdentity['wrapper'] {
  return { pid: value.pid, startTime: value.startTime, bootId: value.bootId, uid: value.uid };
}

// bind metadata-only cleanup to the frozen preLaunch pointer and process pair
function stockRetirementIdentity(baseline: StockOmxOwnerHostBaseline): StockOmxForkCreatorIdentity {
  return {
    stateRoot: baseline.stateRoot,
    ownerId: baseline.before.value.session_id,
    wrapper: stockRetirementProcess(baseline.wrapper),
    child: stockRetirementProcess(baseline.child),
  };
}

export class NativeCodexHostEvidenceError extends Error {
  readonly code = 'compatibility_probe_unavailable';

  // publish one stable content-free discovery failure
  constructor(readonly reason: `host_evidence_${string}` = 'host_evidence_unavailable') { super('native Codex host evidence unavailable'); }
}

class NativeCodexHostInspectionError extends Error {
  // carry only a fixed helper outcome, never private output
  constructor(readonly reason: string) { super('native Codex host inspection unavailable'); }
}

class NativeStockMetadataError extends Error {
  // retain only a fixed stage for the caller's content-free error boundary
  constructor(readonly stage: string) { super('native stock OMX metadata unavailable'); }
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
  const normalized = isObject(record?.normalizedSessionInstructions) ? record.normalizedSessionInstructions : undefined;
  // accept only absolute paths and cryptographic content metadata
  if (record === undefined || typeof record.path !== 'string' || !record.path.startsWith('/') || !Number.isSafeInteger(record.bytes) || Number(record.bytes) < 0 || typeof record.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(record.contentSha256)
      || normalized !== undefined && (!Number.isSafeInteger(normalized.bytes) || Number(normalized.bytes) < 0 || typeof normalized.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(normalized.contentSha256))) return undefined;
  return { path: record.path, bytes: Number(record.bytes), contentSha256: record.contentSha256,
    ...(normalized === undefined ? {} : { normalizedSessionInstructions: { bytes: Number(normalized.bytes), contentSha256: normalized.contentSha256 as string } }) };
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

  // resolve a managed selector using the same host-side pin used by contained workers
  async pinManagedStock(identity: NativeStockOmxProcessIdentity): Promise<ManagedStockPin> {
    const managed = identity.managed;
    if (managed === undefined) throw new NativeCodexHostInspectionError('managed_pin');
    const script = `const fs=require('node:fs'), pin=${pinManagedStockOmx.toString()};process.stdout.write(JSON.stringify(pin(${JSON.stringify(managed.root)},${JSON.stringify(managed.node)},${JSON.stringify(identity.wrapperProgram)},${JSON.stringify(join(managed.root, 'current/cache'))},{uid:process.getuid(), realpath:fs.realpathSync, readlink:fs.readlinkSync,lstat:fs.lstatSync})));`;
    const value = await this.hostNode(script);
    // retain only the exact three reviewed path fields from the verified host helper
    if (!isObject(value) || typeof value.program !== 'string' || value.node !== managed.node || typeof value.cache !== 'string') throw new NativeCodexHostInspectionError('managed_pin');
    return { program: value.program, node: managed.node, cache: value.cache };
  }

  // inspect the unique deepest app-server process below one exact holder child
  async inspectProcess(child: Pick<HolderHello, 'pid' | 'startTime'>, configuredProgram: string, expectation: NativeCodexProcessExpectation = { kind: 'codex' }): Promise<NativeCodexProcessInspection> {
    // require a stable holder lifetime and configured absolute executable
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || child.startTime === undefined || !/^\d+$/u.test(child.startTime) || !configuredProgram.startsWith('/')) throw new Error('native Codex host process unavailable');
    // stock OMX additionally requires one absolute configured Codex program and root
    if (expectation.kind === 'omx' && (!expectation.codexProgram.startsWith('/') || !expectation.omxRoot.startsWith('/'))) throw new Error('native Codex host process unavailable');
    // stock direct OMX emits a child-only HUD marker; without tmux or a leader pane it is not authority
    const script = `const fs=require('node:fs'),crypto=require('node:crypto'),path=require('node:path'),root=${child.pid},expected=${JSON.stringify(child.startTime)},program=${JSON.stringify(configuredProgram)},mode=${JSON.stringify(expectation.kind)},codexProgram=${JSON.stringify(expectation.kind === 'omx' ? expectation.codexProgram : '')},expectedOmxRoot=${JSON.stringify(expectation.kind === 'omx' ? expectation.omxRoot : '')},detached=${JSON.stringify(nativeCodexDetachedVariables)},managed=${JSON.stringify(expectation.kind === 'omx' ? expectation.managed ?? null : null)},managedRoot=${JSON.stringify(expectation.kind === 'omx' ? expectation.managedRoot ?? null : null)},scoped=${expectation.kind === 'omx' && expectation.scopedMetadata === true};
${omxPackageReader}
const stat=p=>{const s=fs.readFileSync('/proc/'+p+'/stat','utf8'),f=s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/);return{ppid:Number(f[1]),startTime:f[19]}};if(stat(root).startTime!==expected)process.exit(2);
const rows=[];for(const name of fs.readdirSync('/proc').filter(x=>/^\\d+$/.test(x))){try{const pid=Number(name),s=stat(pid),argv=fs.readFileSync('/proc/'+pid+'/cmdline').toString().split('\\0').filter(Boolean);rows.push({pid,...s,argv})}catch{}}
const by=new Map(rows.map(x=>[x.pid,x])),depth=p=>{let d=0,n=by.get(p),seen=new Set;while(n&&n.pid!==root&&!seen.has(n.pid)){seen.add(n.pid);n=by.get(n.ppid);d++}return n?.pid===root?d:-1};
const configuredEntry=fs.realpathSync(program),wrapper=by.get(root);if(!wrapper)process.exit(2);let entry=configuredEntry,wrapperEntry;if(mode==='omx'){const sequence=['--direct','app-server','--listen','stdio://'],at=wrapper.argv.findIndex((value,index)=>sequence.every((part,offset)=>wrapper.argv[index+offset]===part));if(at<1)process.exit(10);wrapperEntry=wrapper.argv[at-1];entry=fs.realpathSync(wrapperEntry)}
const minimumDepth=mode==='omx'?1:0,found=rows.filter(x=>depth(x.pid)>=minimumDepth&&x.argv.includes('app-server')&&x.argv.includes('--listen')).sort((a,b)=>depth(b.pid)-depth(a.pid));if(!found.length||found[1]&&depth(found[1].pid)===depth(found[0].pid))process.exit(3);const native=found[0];
const readEnv=pid=>Object.fromEntries(fs.readFileSync('/proc/'+pid+'/environ').toString().split('\\0').filter(Boolean).map(x=>{const i=x.indexOf('=');return[x.slice(0,i),x.slice(i+1)]}));const env=readEnv(native.pid),names=Object.keys(env),allowedOmx=new Set(['OMX_CODEX_LAUNCH_ID','OMX_ENTRY_PATH','OMX_SESSION_ID']);if(mode==='omx'){const original=readEnv(root);if(env.OMX_TMUX_HUD_OWNER==='1'&&!Object.hasOwn(original,'OMX_TMUX_HUD_OWNER')&&!['TMUX','TMUX_PANE','OMX_TMUX_HUD_LEADER_PANE'].some(x=>names.includes(x)))allowedOmx.add('OMX_TMUX_HUD_OWNER')}const invalidDetached=detached.filter(x=>names.includes(x)&&!(mode==='omx'&&allowedOmx.has(x)));if(invalidDetached.length){process.stdout.write(JSON.stringify({refusal:'detached',names:invalidDetached}));process.exit(0)};if(mode==='omx'&&(env.OMX_ROOT!==expectedOmxRoot||env.OMX_STATE_ROOT!==expectedOmxRoot))process.exit(11);
if(managedRoot){const rel=path.relative(managedRoot.root,entry),generation=rel.split('/')[1];if(wrapperEntry!==entry||fs.realpathSync(managedRoot.root)!==managedRoot.root||!generation||!/^[a-f0-9]{24}$/.test(generation)||rel!=='releases/'+generation+'/lib/node_modules/oh-my-codex/dist/cli/omx.js')process.exit(14);const cache=path.join(managedRoot.root,'releases',generation,'cache'),info=fs.lstatSync(cache);if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o7022)!==0||fs.realpathSync(cache)!==cache||fs.realpathSync('/proc/'+root+'/exe')!==managedRoot.node||readEnv(root).XDG_CACHE_HOME!==cache||env.XDG_CACHE_HOME!==cache)process.exit(14)}
if(managed&&(entry!==configuredEntry||entry!==managed.program||fs.realpathSync('/proc/'+root+'/exe')!==managed.node||readEnv(root).XDG_CACHE_HOME!==managed.cache||env.XDG_CACHE_HOME!==managed.cache))process.exit(14);
if(scoped){const status=pid=>Object.fromEntries(fs.readFileSync('/proc/'+pid+'/status','utf8').split('\\n').filter(row=>row.includes(':')).map(row=>{const at=row.indexOf(':');return [row.slice(0,at),row.slice(at+1).trim()]})),outer=status(wrapper.ppid),inner=status(root),descendant=status(native.pid),count=Number(inner.Seccomp_filters);if(inner.NoNewPrivs!=='1'||inner.Seccomp!=='2'||descendant.NoNewPrivs!=='1'||descendant.Seccomp!=='2'||!Number.isSafeInteger(count)||!(count>Number(outer.Seccomp_filters))||!(Number(descendant.Seccomp_filters)>=count))process.exit(15)}
const hashFile=p=>{const fd=fs.openSync(p,'r'),h=crypto.createHash('sha256'),b=Buffer.alloc(65536);let total=0,n;try{while((n=fs.readSync(fd,b,0,b.length,null))>0){h.update(b.subarray(0,n));total+=n}}finally{fs.closeSync(fd)}return{total,digest:h.digest('hex')}};
const file=(p,shown=p)=>{const s=fs.statSync(p,{bigint:true}),h=hashFile(p);if(!s.isFile())process.exit(5);return{path:shown,device:String(s.dev),inode:String(s.ino),mode:Number(s.mode),size:Number(s.size),modifiedNs:String(s.mtimeNs),contentSha256:h.digest}};
const nativePath=fs.realpathSync('/proc/'+native.pid+'/exe'),wrapperExecutable=fs.statSync('/proc/'+root+'/exe',{bigint:true}),nativeExecutable=fs.statSync('/proc/'+native.pid+'/exe',{bigint:true});
// a same-executable stock descendant is still the JavaScript launcher, not the native app-server
if(mode==='omx'&&wrapperExecutable.dev===nativeExecutable.dev&&wrapperExecutable.ino===nativeExecutable.ino)process.exit(12);
// canonicalize existing profiles for shared write ownership without requiring profiles to exist at discovery
const codexHome=env.CODEX_HOME||env.HOME+'/.codex';let canonicalCodexHome;try{canonicalCodexHome=fs.realpathSync(codexHome)}catch{}
// unavailable package identity does not change ordinary stock launch admission
let toolingVersion;if(mode==='omx'&&(configuredEntry===entry||managedRoot!==null)){try{toolingVersion=omxPackage(entry).version}catch{}}
const stockOmx=mode==='omx'?{root:expectedOmxRoot,wrapperPid:wrapper.pid,wrapperStartTime:wrapper.startTime,codexConfiguredProgram:file(codexProgram,codexProgram),toolingVersion}:undefined;process.stdout.write(JSON.stringify({runtime:{probe:'metadata-only-app-server',discovery:'proc-tree',pid:native.pid,startTime:native.startTime,configuredProgramPath:program,entrypointPath:entry,nativeExecutablePath:nativePath},configuredProgram:file(managedRoot===null?program:entry,program),entrypoint:file(entry),nativeExecutable:file(nativePath),home:env.HOME,codexHome,canonicalCodexHome,outsideTmux:true,...(stockOmx?{stockOmx}:{})}));`;
    const value = await this.hostNode(script);
    const record = isObject(value) ? value : undefined;
    // disclose only fixed forbidden variable names, never environment values
    if (record?.refusal === 'detached' && Array.isArray(record.names) && record.names.length > 0 && record.names.every(name => typeof name === 'string' && nativeCodexDetachedVariables.includes(name as typeof nativeCodexDetachedVariables[number]))) {
      throw new NativeCodexHostInspectionError(`detached_${record.names.join('_').toLowerCase()}`);
    }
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
    const stock = isObject(record.stockOmx) ? record.stockOmx : undefined;
    const codexConfiguredProgram = file(stock?.codexConfiguredProgram);
    // stock wrapper evidence must bind the root process and configured Codex descendant source
    if (expectation.kind === 'omx' && (stock?.root !== expectation.omxRoot || stock.wrapperPid !== child.pid || stock.wrapperStartTime !== child.startTime || codexConfiguredProgram === undefined)) throw new Error('native Codex host process unavailable');
    return {
      runtime: runtime as NativeCodexHostObservation['runtime'],
      configuredProgram: configured,
      entrypoint,
      nativeExecutable,
      home: record.home,
      codexHome: record.codexHome,
      ...(typeof record.canonicalCodexHome === 'string' && record.canonicalCodexHome.startsWith('/') ? { canonicalCodexHome: record.canonicalCodexHome } : {}),
      outsideTmux: true,
      ...(expectation.kind === 'omx' ? { stockOmx: { root: expectation.omxRoot, wrapperPid: child.pid, wrapperStartTime: child.startTime, codexConfiguredProgram: codexConfiguredProgram!,
        ...(typeof stock?.toolingVersion === 'string' && valid(stock.toolingVersion) !== null ? { toolingVersion: stock.toolingVersion } : {}) } } : {})
    };
  }

  // hash required and optional files plus selected distribution trees
  async inspectArtifacts(required: readonly string[], optional: readonly string[], trees: readonly string[]): Promise<NativeCodexArtifactInspection> {
    const paths = [...required, ...optional, ...trees];
    // prevent an unbounded or nonabsolute host scan
    if (paths.length > maximumArtifactPaths || paths.some(path => !path.startsWith('/') || Buffer.byteLength(path) > 4096)) throw new Error('native Codex host artifacts unavailable');
    const script = `const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),required=${JSON.stringify(required)},optional=${JSON.stringify(optional)},roots=${JSON.stringify(trees)};
// project only stock OMX's optional bounded directory/file inventory inside its exact generated runtime block
const projectCodebaseMap=text=>{
  const startMarker='<!-- OMX:RUNTIME:START -->\\n<session_context>\\n',endMarker='\\n</session_context>\\n<!-- OMX:RUNTIME:END -->',start=text.indexOf(startMarker),end=text.indexOf(endMarker);
  // ambiguous runtime markers retain every original byte
  if(start<0||end<=start||text.indexOf(startMarker,start+startMarker.length)!==-1||text.indexOf(endMarker,end+endMarker.length)!==-1)return text;
  const body=text.slice(start+startMarker.length,end),header='\\n\\n**Codebase Map:**\\n',at=body.indexOf(header);
  // recognize exactly one distinct optional generated section
  if(at<0||body.indexOf(header,at+header.length)!==-1)return text;
  const finish=body.indexOf('\\n\\n',at+header.length);
  // stock runtime always retains a subsequent required section
  if(finish<0)return text;
  const map=body.slice(at+header.length,finish),lines=map.split('\\n'),shape=/^  (?:(?:[A-Za-z0-9._@+\\-]+\\/)+|\\(root\\)): [A-Za-z0-9._@+\\-]+(?:, [A-Za-z0-9._@+\\-]+)*$/u;
  // only bounded source inventory lines are informational; free-form text remains exact
  if(map.length<1||map.length>1000||lines.length>28||!lines.every(line=>shape.test(line)))return text;
  return text.slice(0,start+startMarker.length)+body.slice(0,at)+body.slice(finish)+text.slice(end)
};
const normalizedSessionInstructions=p=>{const b=fs.readFileSync(p);if(b.length>65536)return;const text=b.toString('utf8');if(!Buffer.from(text,'utf8').equals(b))return;const pattern=/^(<!-- OMX:RUNTIME:START -->\\n<session_context>\\n\\*\\*Session:\\*\\* )(omx-[0-9]+-[a-z0-9]{6})( \\| )([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z)$/mu,match=pattern.exec(text);if(!match||match[2]!==path.basename(path.dirname(p)))return;const normalized=projectCodebaseMap(text.replace(pattern,'$1<rac-isolated-omx-session>$3<rac-isolated-omx-started-at>')),bytes=Buffer.byteLength(normalized);return{bytes,contentSha256:crypto.createHash('sha256').update(normalized).digest('hex')}};
const hashFile=p=>{const fd=fs.openSync(p,'r'),h=crypto.createHash('sha256'),b=Buffer.alloc(65536);let total=0,n;try{while((n=fs.readSync(fd,b,0,b.length,null))>0){h.update(b.subarray(0,n));total+=n;if(total>67108864)process.exit(8)}}finally{fs.closeSync(fd)}const normalized=normalizedSessionInstructions(p);return{path:p,bytes:total,contentSha256:h.digest('hex'),...(normalized?{normalizedSessionInstructions:normalized}:{})}};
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

  // inspect owning package and its matching cache without executing any tooling code
  async omxToolingHooks(program: string, root: string, cwd: string, marketplace: string): Promise<OmxToolingHookInstall | undefined> {
    // reject unexpected inputs before crossing the host bridge
    if ([program, root, cwd, marketplace].some(path => !path.startsWith('/') || Buffer.byteLength(path) > 4096)) return undefined;
    const script = `const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const program=${JSON.stringify(program)},root=${JSON.stringify(root)},cwd=${JSON.stringify(cwd)},node=${JSON.stringify(this.runtime.node)},marketplace=${JSON.stringify(marketplace)};
${omxPackageReader}
const inRepo=dir=>{for(let p=dir;;p=path.dirname(p)){try{fs.lstatSync(path.join(p,'.git'));return true}catch(e){if(e.code!=='ENOENT')throw e}if(p===path.dirname(p))return false}};
const inside=(dir,file)=>{const rel=path.relative(dir,file);return rel===''||!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../')};
try{
const entry=fs.realpathSync(program),pkg=omxPackage(entry),workspace=fs.realpathSync(cwd);
// require the configured global npm entrypoint, not a project plugin or project npm package
if(fs.realpathSync(marketplace)!==pkg.root||pkg.version!==path.basename(root)||inRepo(pkg.root)||inRepo(root)||inside(workspace,root)||inside(workspace,pkg.root)||fs.realpathSync(root)!==root)throw Error();
const installed=path.join(pkg.root,'plugins','oh-my-codex'),digest=crypto.createHash('sha256').update(pkg.bytes);
const pairs=['.codex-plugin/plugin.json','hooks/hooks.json','hooks/codex-native-hook.mjs'];
const buffers=pairs.map((file,index)=>{const limit=index===2?2097152:32768,a=read(path.join(installed,file),limit),b=read(path.join(root,file),limit);if(!a.equals(b))throw Error();digest.update(a);return a});
const plugin=JSON.parse(buffers[0]);if(plugin.name!=='oh-my-codex'||plugin.version!==pkg.version||plugin.hooks!=='./hooks/hooks.json')throw Error();
// verify the generated launcher record separately from shipped package bytes
const pinFile=read(path.join(root,'hooks/omx-command.json'),8192),pin=JSON.parse(pinFile);
if(typeof pin.command!=='string'||!path.isAbsolute(pin.command)||fs.realpathSync(pin.command)!==fs.realpathSync(node)||!Array.isArray(pin.argsPrefix)||pin.argsPrefix.length!==1||!path.isAbsolute(pin.argsPrefix[0])||fs.realpathSync(pin.argsPrefix[0])!==entry)throw Error();
digest.update(pinFile);
process.stdout.write(JSON.stringify({root,manifest:JSON.parse(buffers[1]),identity:digest.digest('hex')}));
}catch{process.stdout.write('null')}`;
    const value = await this.hostNode(script);
    // require one exact canonical cache coordinate and bounded manifest evidence
    return isObject(value) && value.root === root && isObject(value.manifest) && typeof value.identity === 'string' && /^[a-f0-9]{64}$/u.test(value.identity)
      ? { root, manifest: value.manifest, identity: value.identity } : undefined;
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

// normalize only Codex's source-proved environment-derived terminal presentation token in its User-Agent
function stableInitializeProtocol(value: unknown): unknown {
  const response = isObject(value) ? value : undefined;
  const userAgent = typeof response?.userAgent === 'string' ? response.userAgent : undefined;
  if (response === undefined || userAgent === undefined) return value;
  const match = /^(\S+\/\S+ \([^\r\n]{1,512}; [^\r\n]{1,128}\)) (\S{1,256}) \(remote-agent-console; 1\.0\.0\)$/u.exec(userAgent);
  // an unknown future format remains exact and therefore fail-closed across wrapper lifetimes
  if (match === null) return value;
  return { ...response, userAgent: `${match[1]} <terminal-presentation> (remote-agent-console; 1.0.0)` };
}

type InitializeProtocolFields = Readonly<Record<string, string>>;

// retain only per-field hashes so cross-lifetime diagnostics never retain private initialize values
function initializeProtocolFields(value: unknown): InitializeProtocolFields | undefined {
  const response = isObject(value) ? value : undefined;
  if (response === undefined) return undefined;
  const fields: Record<string, string> = Object.create(null);
  // bound and hash every actual field while preserving unknown newer fields internally
  for (const key of Object.keys(response)) fields[key] = createHash('sha256').update(canonical(response[key])).digest('hex');
  return fields;
}

// identify only one fixed initialize subfield category and never its value or an unknown field name
function initializeProtocolMismatch(expected: InitializeProtocolFields | undefined, actual: unknown): string | undefined {
  const observed = initializeProtocolFields(actual);
  if (expected === undefined || observed === undefined) return 'malformed';
  const known = new Map([
    ['serverInfo', 'server_info'], ['userAgent', 'user_agent'], ['codexHome', 'codex_home'],
    ['platformFamily', 'platform_family'], ['platformOs', 'platform_os'],
  ]);
  // documented fields retain distinct content-free categories
  for (const [field, category] of known) if (expected[field] !== observed[field]) return category;
  const expectedKeys = Object.keys(expected).sort();
  const observedKeys = Object.keys(observed).sort();
  // unknown newer fields remain exact but collapse to one non-leaking category
  if (expectedKeys.length !== observedKeys.length || expectedKeys.some((key, index) => key !== observedKeys[index] || expected[key] !== observed[key])) return 'other_fields';
  return undefined;
}

const stockSessionInstructions = '<rac-isolated-omx-session-model-instructions>';

// recognize only the session instruction path generated by the current stock OMX launcher
function stockSessionInstructionsPath(value: unknown, stockRoot: string | undefined): string | undefined {
  // direct Codex evidence and malformed stock responses have no projectable coordinate
  if (stockRoot === undefined) return undefined;
  const response = isObject(value) ? value : undefined;
  const config = isObject(response?.config) ? response.config : undefined;
  const instructions = config?.model_instructions_file;
  const prefix = `${stockRoot}/.omx/state/sessions/`;
  // the coordinate must stay below the exact isolated root and end at the generated file
  if (typeof instructions !== 'string' || !instructions.startsWith(prefix) || !instructions.endsWith('/AGENTS.md')) return undefined;
  const session = instructions.slice(prefix.length, -'/AGENTS.md'.length);
  return /^omx-[0-9]+-[a-z0-9]{6}$/u.test(session) ? instructions : undefined;
}

// remove only OMX's proved per-launch instruction coordinate from stock compatibility evidence
function stableConfigEvidence(value: unknown, stockRoot: string | undefined, instructionsArtifact: NativeCodexArtifactEvidence | undefined): unknown {
  // direct Codex evidence and malformed stock responses retain native bytes exactly
  if (stockRoot === undefined) return value;
  const response = isObject(value) ? value : undefined;
  const config = isObject(response?.config) ? response.config : undefined;
  // incomplete layer provenance cannot authorize a compatibility projection
  if (response === undefined || config === undefined || !Array.isArray(response.layers) || !isObject(response.origins)) return value;
  const instructions = stockSessionInstructionsPath(value, stockRoot);
  const normalizedInstructions = instructionsArtifact?.normalizedSessionInstructions;
  // executable guidance must match its path id and strict timestamp line before the remaining bytes may be projected
  if (instructions === undefined || instructionsArtifact?.path !== instructions || normalizedInstructions === undefined
      || !Number.isSafeInteger(normalizedInstructions.bytes) || normalizedInstructions.bytes < 0 || !/^[a-f0-9]{64}$/u.test(normalizedInstructions.contentSha256)) return value;
  const sessionName = canonical({ type: 'sessionFlags' });
  const candidates = response.layers.map((layerValue, index) => ({ index, layer: isObject(layerValue) ? layerValue : undefined }))
    .filter(candidate => candidate.layer !== undefined && canonical(candidate.layer.name) === sessionName);
  // duplicate session layers are ambiguous and therefore remain unmodified
  if (candidates.length !== 1) return value;
  const selected = candidates[0]!;
  const layerConfig = isObject(selected.layer!.config) ? selected.layer!.config : undefined;
  const nativeVersion = selected.layer!.version;
  // the effective coordinate must come from this exact native session layer
  if (layerConfig === undefined || layerConfig.model_instructions_file !== instructions || typeof nativeVersion !== 'string') return value;
  const instructionOrigin = response.origins.model_instructions_file;
  // the native origin must point to the same exact layer generation
  if (!isObject(instructionOrigin) || canonical(instructionOrigin.name) !== sessionName || instructionOrigin.version !== nativeVersion) return value;
  const projectedInstructions = `${stockSessionInstructions}:${normalizedInstructions.bytes}:${normalizedInstructions.contentSha256}`;
  const projectedLayerConfig = { ...layerConfig, model_instructions_file: projectedInstructions };
  const projectedVersion = createHash('sha256').update(canonical(projectedLayerConfig)).digest('hex');
  const layers = response.layers.map((layerValue, index) => index === selected.index ? { ...selected.layer, config: projectedLayerConfig, version: projectedVersion } : layerValue);
  let validOrigins = true;
  const origins = Object.fromEntries(Object.entries(response.origins).map(([key, originValue]) => {
    const origin = isObject(originValue) ? originValue : undefined;
    // only metadata naming the exact projected native layer may follow its projected version
    if (origin === undefined || canonical(origin.name) !== sessionName) return [key, originValue];
    if (origin.version !== nativeVersion) {
      validOrigins = false;
      return [key, originValue];
    }
    return [key, { ...origin, version: projectedVersion }];
  }));
  // inconsistent origin generations remain exact and fail closed
  if (!validOrigins) return value;
  return { ...response, config: { ...config, model_instructions_file: projectedInstructions }, origins, layers };
}

// diagnostic categories are fixed public configuration names, never private paths, keys or values
const stockConfigDiagnosticKeys = ['model', 'model_reasoning_effort', 'model_instructions_file', 'sandbox_mode', 'sandbox_workspace_write', 'approval_policy', 'permissions', 'projects', 'features', 'hooks', 'plugins', 'mcp_servers', 'shell_environment_policy', 'tui', 'personality'] as const;
type StockConfigDiagnostics = Readonly<Record<string, string>>;

// retain only bounded hashes of configuration sections for advisory mismatch diagnosis
function stockConfigDiagnostics(value: unknown, instructionProjected: boolean): StockConfigDiagnostics {
  const response = isObject(value) ? value : {};
  const config = isObject(response.config) ? response.config : {};
  const layers = Array.isArray(response.layers) ? response.layers : [];
  const result: Record<string, string> = {};
  const known = new Set<string>(stockConfigDiagnosticKeys);
  // distinguish missing and present fields without exposing either value
  const hash = (section: unknown): string => createHash('sha256').update(canonical(section === undefined ? ['missing'] : ['present', section])).digest('hex');
  // each known effective field and its layer contributions receive independent evidence
  for (const name of stockConfigDiagnosticKeys) {
    result[`effective_${name}`] = hash(config[name]);
    result[`layer_${name}`] = hash(layers.map(layer => isObject(layer) && isObject(layer.config) && Object.hasOwn(layer.config, name) ? ['present', layer.config[name]] : ['missing']));
  }
  // unfamiliar fields remain exact in admission and are grouped only for safe diagnosis
  const otherConfig = (entry: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(entry).filter(([key]) => !known.has(key)));
  result.effective_other = hash(otherConfig(config));
  result.layer_other = hash(layers.map(layer => isObject(layer) && isObject(layer.config) ? otherConfig(layer.config) : layer));
  result.layer_provenance = hash(layers.map(layer => isObject(layer) ? Object.fromEntries(Object.entries(layer).filter(([key]) => key !== 'config' && key !== 'version')) : layer));
  result.layer_versions = hash(layers.map(layer => isObject(layer) ? ['version', layer.version ?? null] : null));
  result.origins = hash(response.origins);
  result.response_other = hash(Object.fromEntries(Object.entries(response).filter(([key]) => !['config', 'layers', 'origins'].includes(key))));
  result.instruction_projection = hash(instructionProjected);
  return Object.freeze(result);
}

// native command metadata fields understood by automatic declaration matching
const toolingHookFields = new Set([
  'key', 'currentHash', 'eventName', 'source', 'sourcePath', 'handlerType', 'trustStatus', 'enabled', 'isManaged',
  'matcher', 'pluginId', 'async', 'timeoutSec', 'additionalContextLimit', 'statusMessage', 'command', 'displayOrder', 'environmentId'
]);

// parse one hook row without granting future unknown handler types write authority
function hookTrustCandidate(value: unknown): NativeHookTrustCandidate | undefined {
  const hook = isObject(value) ? value : undefined;
  // require every identity and state field used by review or commit
  if (hook === undefined || typeof hook.key !== 'string' || typeof hook.currentHash !== 'string' || !/^sha256:[a-f0-9]{64}(?:\/sha256:[a-f0-9]{64})?$/u.test(hook.currentHash) || typeof hook.eventName !== 'string' || typeof hook.source !== 'string' || !stableHookSources.has(hook.source) || typeof hook.sourcePath !== 'string' || !hook.sourcePath.startsWith('/') || typeof hook.handlerType !== 'string' || typeof hook.trustStatus !== 'string' || !stableHookTrust.has(hook.trustStatus) || typeof hook.enabled !== 'boolean' || typeof hook.isManaged !== 'boolean' || hook.matcher !== null && hook.matcher !== undefined && typeof hook.matcher !== 'string' || hook.pluginId !== null && hook.pluginId !== undefined && typeof hook.pluginId !== 'string') return undefined;
  // known command handlers must show the exact command under review
  if (hook.handlerType === 'command' && typeof hook.command !== 'string') return undefined;
  // known MCP handlers must show both exact routing names under review
  if (hook.handlerType === 'mcpTool' && (typeof hook.server !== 'string' || typeof hook.tool !== 'string')) return undefined;
  // unrepresented execution metadata stays manual without blocking unrelated review rows
  const toolingEnvelopeUnsupported = hook.handlerType === 'command' && (
    Object.keys(hook).some(key => !toolingHookFields.has(key))
    || hook.async !== undefined && typeof hook.async !== 'boolean'
    || !Number.isSafeInteger(hook.timeoutSec) || Number(hook.timeoutSec) < 1
    || hook.additionalContextLimit != null && (!Number.isSafeInteger(hook.additionalContextLimit) || Number(hook.additionalContextLimit) < 0)
    || hook.statusMessage != null && typeof hook.statusMessage !== 'string'
    || hook.environmentId != null
  );
  return Object.freeze({
    key: hook.key,
    currentHash: hook.currentHash,
    event: hook.eventName,
    source: hook.source,
    sourcePath: hook.sourcePath,
    handler: hook.handlerType,
    trustStatus: hook.trustStatus,
    enabled: hook.enabled,
    isManaged: hook.isManaged,
    ...(typeof hook.matcher === 'string' ? { matcher: hook.matcher } : {}),
    ...(typeof hook.pluginId === 'string' ? { pluginId: hook.pluginId } : {}),
    ...(typeof hook.async === 'boolean' ? { async: hook.async } : {}),
    ...(typeof hook.timeoutSec === 'number' ? { timeoutSec: hook.timeoutSec } : {}),
    ...(typeof hook.additionalContextLimit === 'number' ? { additionalContextLimit: hook.additionalContextLimit } : {}),
    ...(typeof hook.statusMessage === 'string' ? { statusMessage: hook.statusMessage } : {}),
    ...(toolingEnvelopeUnsupported ? { toolingEnvelopeUnsupported: true as const } : {}),
    ...(typeof hook.command === 'string' ? { command: hook.command } : {}),
    ...(typeof hook.server === 'string' ? { server: hook.server } : {}),
    ...(typeof hook.tool === 'string' ? { tool: hook.tool } : {})
  });
}

// require one enabled user-layer version and its exact non-effective config
function managedTrustLayer(value: unknown, path: string): Readonly<{ config: Record<string, unknown>; version: string }> | undefined {
  const rows: unknown[] = isObject(value) && Array.isArray(value.layers) ? value.layers : [];
  const users = rows.filter(row => isObject(row) && isObject(row.name) && row.name.type === 'user' && row.name.file === path);
  const layer = users.length === 1 && isObject(users[0]) ? users[0] : undefined;
  return layer !== undefined && layer.disabledReason == null && isObject(layer.config) && typeof layer.version === 'string'
    && layer.version.length > 0 && layer.version.length <= 1024 ? { config: layer.config, version: layer.version } : undefined;
}

// project only exact trust edits and preclude native normalization of unrelated rows
function managedTrustProjection(config: Record<string, unknown>, selected: Readonly<Record<string, string>>): unknown {
  const hooks = config.hooks ?? {};
  if (!isObject(hooks)) return undefined;
  const state = hooks.state ?? {};
  if (!isObject(state)) return undefined;
  const updated = { ...state };
  for (const [key, row] of Object.entries(state)) {
    if (!isObject(row) || typeof row.trusted_hash === 'string' && row.trusted_hash.includes('/') && !Object.hasOwn(selected, key)) return undefined;
  }
  for (const [key, hash] of Object.entries(selected)) {
    const [trusted_hash, trusted_content_hash] = hash.split('/');
    updated[key] = { ...(isObject(state[key]) ? state[key] : {}), trusted_hash, trusted_content_hash };
  }
  return { ...config, hooks: { ...hooks, state: updated } };
}

// bind a reviewed inventory to one actual profile and executable file identity
function hookTrustSnapshot(value: unknown, cwd: string, process: NativeCodexProcessInspection): NativeHookTrustSnapshot {
  const response = isObject(value) ? value : undefined;
  const entries = Array.isArray(response?.data) ? response.data : [];
  const entry = entries.length === 1 && isObject(entries[0]) ? entries[0] : undefined;
  const hooks = Array.isArray(entry?.hooks) ? entry.hooks.map(hookTrustCandidate) : [];
  // incomplete, warning-bearing, duplicate or malformed discovery cannot become trust authority
  if (entry === undefined || entry.cwd !== cwd || !Array.isArray(entry.errors) || entry.errors.length !== 0 || !Array.isArray(entry.warnings) || entry.warnings.length !== 0 || !Array.isArray(entry.hooks) || hooks.some(hook => hook === undefined) || new Set(hooks.map(hook => hook!.key)).size !== hooks.length) throw new NativeHookTrustError('hook_trust_inventory_unavailable', 503);
  const binding = createHash('sha256').update(canonical({ codexHome: process.codexHome, canonicalCodexHome: process.canonicalCodexHome, configuredProgram: process.configuredProgram, entrypoint: process.entrypoint, nativeExecutable: process.nativeExecutable })).digest('hex');
  return Object.freeze({ profile: process.codexHome, binding, hooks: hooks as NativeHookTrustCandidate[] });
}

// compare every reviewed hook field, including unselected rows and executable binding
function sameHookTrustSnapshot(left: NativeHookTrustSnapshot, right: NativeHookTrustSnapshot): boolean {
  return canonical(left) === canonical(right);
}

// classify one stale hook review without logging commands, paths, hashes or executable identities
function hookTrustSnapshotMismatch(current: NativeHookTrustSnapshot, reviewed: NativeHookTrustSnapshot): string {
  if (current.profile !== reviewed.profile) return 'profile';
  if (current.binding !== reviewed.binding) return 'binding';
  if (current.hooks.length !== reviewed.hooks.length) return 'hook_count';
  // compare only fixed mismatch categories for rows at the native display order
  for (let index = 0; index < current.hooks.length; index += 1) {
    const observed = current.hooks[index]!;
    const expected = reviewed.hooks[index]!;
    if (observed.key !== expected.key) return 'hook_key';
    if (observed.currentHash !== expected.currentHash) {
      const [observedDeclaration, observedContent] = observed.currentHash.split('/', 2);
      const [expectedDeclaration, expectedContent] = expected.currentHash.split('/', 2);
      if (observedDeclaration !== expectedDeclaration) return 'declaration_hash';
      if (observedContent !== expectedContent) return 'content_hash';
      return 'hash';
    }
    const { currentHash: _observedHash, ...observedMetadata } = observed;
    const { currentHash: _expectedHash, ...expectedMetadata } = expected;
    if (canonical(observedMetadata) !== canonical(expectedMetadata)) return 'hook_metadata';
  }
  return 'unknown';
}

// independently restrict native writes to explicit, enabled, unmanaged supported hooks
function nativeTrustable(hook: NativeHookTrustCandidate): boolean {
  return /^sha256:[a-f0-9]{64}(?:\/sha256:[a-f0-9]{64})?$/u.test(hook.currentHash) && hook.enabled && !hook.isManaged && hook.source !== 'unknown' && (hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified') && (hook.handler === 'command' && hook.command !== undefined || hook.handler === 'mcpTool' && hook.server !== undefined && hook.tool !== undefined);
}

// project only the mandatory native-question feature from the dual-use catalog
function mandatoryFeatureProjection(value: unknown): Readonly<{ projection: string; nativeQuestion: Readonly<{ name: string; enabled: true }> }> | undefined {
  const response = isObject(value) ? value : undefined;
  const matches = Array.isArray(response?.data) ? response.data.filter(feature => isObject(feature) && feature.name === 'default_mode_request_user_input') : [];
  // duplicates or disabled state cannot prove one mandatory feature contract
  if (matches.length !== 1 || matches[0]!.enabled !== true) return undefined;
  return { projection: mandatoryProjectionVersion, nativeQuestion: { name: 'default_mode_request_user_input', enabled: true } };
}

// convert one host artifact into path and content evidence
function artifactParts(label: string, value: NativeCodexArtifactEvidence): NativeManifestEvidencePart[] {
  return [{ label: `${label}-path`, value: value.path }, { label: `${label}-content`, bytes: value.bytes, contentSha256: value.contentSha256 }];
}

// bind one inspected executable path, inode generation and exact content
function hostFileParts(label: string, value: NativeCodexHostFileEvidence): NativeManifestEvidencePart[] {
  return [
    { label: `${label}-path`, value: value.path },
    { label: `${label}-stat`, value: `${value.device}:${value.inode}:${value.mode}:${value.modifiedNs}` },
    { label: `${label}-content`, bytes: value.size, contentSha256: value.contentSha256 },
  ];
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
  // older app-server builds report a leading user-agent version rather than a terminal version
  const agent = typeof response?.userAgent === 'string' ? /^(?:[^\s/]+\/)?(\d[^\s/]*)(?:\s|$)/u.exec(response.userAgent)?.[1] : undefined;
  const value = direct ?? agent;
  return value !== undefined && value.length > 0 && value.length <= 128 ? value : undefined;
}

// compare a stable protocol floor without imposing any upper version bound
function stableFeatureFloor(version: string): boolean {
  // reattached holders retain the native user-agent suffix after the client prefix
  // compare only its leading runtime token and never the terminal or client version
  const retained = /^(\S+) \([^()]+; [^()]+\) [^()\s]+ \(remote-agent-console; [^()\s]+\)$/u.exec(version);
  const token = retained?.[1] ?? version;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(token);
  // malformed or non-printable labels cannot prove optional protocol methods
  if (match === null || /[\u0000-\u001f\u007f]/u.test(version) || /\s/u.test(token) || valid(token) === null) return false;
  const current = match.slice(1).map(Number);
  const floor = [0, 174, 0];
  // compare only the documented stable floor and accept every newer version
  for (let index = 0; index < floor.length; index += 1) {
    // any newer component satisfies the floor
    if (current[index]! > floor[index]!) return true;
    // any older component misses the floor
    if (current[index]! < floor[index]!) return false;
  }
  return true;
}

// run one bounded metadata RPC, never a user decision
async function diagnostic<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('native Codex metadata unavailable')), timeoutMs); })]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

const stableHookEvents = new Set(['preModelRequest', 'postModelRequest', 'preToolUse', 'permissionRequest', 'postToolUse', 'preCompact', 'postCompact', 'sessionStart', 'sessionEnd', 'userPromptSubmit', 'subagentStart', 'subagentStop', 'stop', 'interrupt']);
const stableHookSources = new Set(['system', 'user', 'project', 'mdm', 'sessionFlags', 'plugin', 'cloudRequirements', 'cloudManagedConfig', 'legacyManagedConfigFile', 'legacyManagedConfigMdm', 'unknown']);
const stableHookTrust = new Set(['managed', 'untrusted', 'trusted', 'modified']);
const safeMetadataToken = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

// prove the bounded config projection needed by both redacted config and MCP summaries
function readableConfig(value: unknown): boolean {
  const response = isObject(value) ? value : undefined;
  // config values remain private but their container and layer schema must be complete
  if (!isObject(response?.config) || !isObject(response.origins) || !Array.isArray(response.layers) || response.layers.length > 64) return false;
  const servers = response.config.mcp_servers;
  // absent MCP config is a valid empty catalog
  if (servers === undefined || servers === null) return true;
  // private entries must be bounded objects with only a valid optional enabled flag inspected
  if (!isObject(servers) || Object.keys(servers).length > 256) return false;
  return Object.values(servers).every(server => isObject(server) && (server.enabled === undefined || typeof server.enabled === 'boolean'));
}

// prove one exact workspace hook response without reading executable metadata into capability state
function readableHooks(value: unknown, cwd: string): boolean {
  const response = isObject(value) ? value : undefined;
  // discovery must contain one unambiguous bounded workspace entry
  if (!Array.isArray(response?.data) || response.data.length > 64) return false;
  const entries = response.data.filter(entry => isObject(entry) && entry.cwd === cwd);
  // load diagnostics are counted later but never displayed verbatim
  if (entries.length !== 1 || !isObject(entries[0]) || !Array.isArray(entries[0].hooks) || !Array.isArray(entries[0].errors) || !Array.isArray(entries[0].warnings) || entries[0].hooks.length > 512) return false;
  return entries[0].hooks.every(hook => isObject(hook) && typeof hook.eventName === 'string' && stableHookEvents.has(hook.eventName) && typeof hook.source === 'string' && stableHookSources.has(hook.source) && typeof hook.trustStatus === 'string' && stableHookTrust.has(hook.trustStatus) && typeof hook.enabled === 'boolean');
}

// prove a bounded local plugin catalog using only fields the redacted display accepts
function readablePlugins(value: unknown): boolean {
  const response = isObject(value) ? value : undefined;
  // remote catalog data and marketplace paths are outside this read surface
  if (!Array.isArray(response?.marketplaces) || response.marketplaces.length > 64) return false;
  let total = 0;
  // validate every local marketplace page before enabling its display
  for (const rawMarketplace of response.marketplaces) {
    const marketplace = isObject(rawMarketplace) ? rawMarketplace : undefined;
    // an incomplete marketplace cannot prove a safe parser contract
    if (marketplace === undefined || typeof marketplace.name !== 'string' || !Array.isArray(marketplace.plugins) || marketplace.plugins.length > 512) return false;
    // accept only printable bounded plugin presentation fields
    for (const rawPlugin of marketplace.plugins) {
      const plugin = isObject(rawPlugin) ? rawPlugin : undefined;
      total += 1;
      // local version and name are the only strings later exposed
      if (plugin === undefined || typeof plugin.name !== 'string' || plugin.name.trim() === '' || plugin.name.length > 256 || /[\u0000-\u001f\u007f]/u.test(plugin.name) || typeof plugin.installed !== 'boolean' || typeof plugin.enabled !== 'boolean' || plugin.localVersion !== undefined && plugin.localVersion !== null && (typeof plugin.localVersion !== 'string' || plugin.localVersion.trim() === '' || plugin.localVersion.length > 256 || /[\u0000-\u001f\u007f]/u.test(plugin.localVersion)) || total > 255) return false;
    }
  }
  return true;
}

// prove the historical usage bucket without accepting account or credit metadata as capability evidence
function readableUsage(value: unknown): boolean {
  const response = isObject(value) ? value : undefined;
  const limits = isObject(response?.rateLimits) ? response.rateLimits : undefined;
  // one missing stable bucket cannot support a truthful usage read
  if (limits === undefined) return false;
  // validate one optional stable usage window without reading account metadata
  const window = (candidate: unknown): boolean => candidate === undefined || candidate === null || isObject(candidate) && Number.isSafeInteger(candidate.usedPercent) && Number(candidate.usedPercent) >= 0 && Number(candidate.usedPercent) <= 100 && (candidate.windowDurationMins === undefined || candidate.windowDurationMins === null || Number.isSafeInteger(candidate.windowDurationMins) && Number(candidate.windowDurationMins) >= 0) && (candidate.resetsAt === undefined || candidate.resetsAt === null || Number.isSafeInteger(candidate.resetsAt) && Number(candidate.resetsAt) >= 0);
  return window(limits.primary) && window(limits.secondary);
}

// prove the bounded thread-list page used to discover exact direct children later
function readableThreadList(value: unknown): boolean {
  const response = isObject(value) ? value : undefined;
  // capability discovery requests one row and validates the stable ownership fields
  if (!Array.isArray(response?.data) || response.data.length > 1 || response.nextCursor !== undefined && response.nextCursor !== null && (typeof response.nextCursor !== 'string' || response.nextCursor.length === 0 || response.nextCursor.length > 4096)) return false;
  return response.data.every(thread => isObject(thread) && typeof thread.id === 'string' && safeMetadataToken.test(thread.id) && typeof thread.cwd === 'string' && (thread.parentThreadId === null || thread.parentThreadId === undefined || typeof thread.parentThreadId === 'string') && isObject(thread.status) && typeof thread.status.type === 'string' && thread.source !== undefined);
}

// prove the stable feature-list projection without accepting descriptions or announcements
function readableFeatureList(value: unknown): boolean {
  const response = isObject(value) ? value : undefined;
  const stages = new Set(['beta', 'underDevelopment', 'stable', 'deprecated', 'removed']);
  // one bounded page must contain only stable keys, fixed stages and booleans
  if (!Array.isArray(response?.data) || response.data.length > 100 || response.nextCursor !== undefined && response.nextCursor !== null && (typeof response.nextCursor !== 'string' || response.nextCursor.length === 0 || response.nextCursor.length > 4096)) return false;
  return response.data.every(feature => isObject(feature) && typeof feature.name === 'string' && safeMetadataToken.test(feature.name) && typeof feature.stage === 'string' && stages.has(feature.stage) && typeof feature.enabled === 'boolean' && typeof feature.defaultEnabled === 'boolean');
}

// prove the bounded stock experimental collaboration catalog without exposing hidden instructions
function readableCollaborationModes(value: unknown): boolean {
  const response = isObject(value) ? value : undefined;
  // stock returns one bounded data array and no capability or effective-turn claims
  if (!Array.isArray(response?.data) || response.data.length > 64) return false;
  const names = new Set<string>();
  // every preset must retain the generated mask shape and a unique safe name
  for (const row of response.data) {
    const preset = isObject(row) ? row : undefined;
    const name = typeof preset?.name === 'string' && safeMetadataToken.test(preset.name) ? preset.name : undefined;
    // nullable mask fields may override only the generated mode, model and effort values
    if (name === undefined || names.has(name)
        || preset?.mode !== undefined && preset.mode !== null && preset.mode !== 'plan' && preset.mode !== 'default'
        || preset?.model !== undefined && preset.model !== null && (typeof preset.model !== 'string' || !safeMetadataToken.test(preset.model))
        || preset?.reasoning_effort !== undefined && preset.reasoning_effort !== null && (typeof preset.reasoning_effort !== 'string' || !safeMetadataToken.test(preset.reasoning_effort))) return false;
    names.add(name);
  }
  return true;
}

type SelectedOmx = { hooks: Record<string, unknown>[]; skills: Record<string, unknown>[]; hookPaths: string[]; skillPaths: string[]; roots: string[]; version: string };

// select only the effective trusted OMX hooks and maintained native interview skill
function selectedOmx(hooksValue: unknown, skillsValue: unknown, stockMetadata: boolean): SelectedOmx | undefined {
  const hookCatalog = isObject(hooksValue) && Array.isArray(hooksValue.data) ? hooksValue.data : undefined;
  const skillCatalog = isObject(skillsValue) && Array.isArray(skillsValue.data) ? skillsValue.data : undefined;
  // malformed discovery cannot prove an OMX installation
  if (hookCatalog === undefined || skillCatalog === undefined) return undefined;
  const enabledHooks = hookCatalog.flatMap(entry => isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks.filter(isObject) : [] as Record<string, unknown>[])
    .filter(hook => hook.enabled === true);
  const hooks = enabledHooks.filter(hook => hook.source === 'plugin' && typeof hook.pluginId === 'string' && hook.pluginId.split('@')[0] === 'oh-my-codex');
  // stock startup requires the full enabled inventory to be trusted, not only the plugin manifest rows
  if ((stockMetadata ? enabledHooks : hooks).some(hook => hook.trustStatus !== 'trusted' && !(hook.isManaged === true && hook.trustStatus === 'managed'))) throw new NativeQuestionDiscoveryProblem('omx_hook_trust_required');
  const loadErrors = hookCatalog.flatMap(entry => isObject(entry) && Array.isArray(entry.errors) ? entry.errors : []);
  const skills = skillCatalog.flatMap(entry => isObject(entry) && Array.isArray(entry.skills) ? entry.skills.filter(isObject) : [] as Record<string, unknown>[])
    .filter(skill => skill.enabled === true && (skill.name === 'deep-interview' || skill.name === 'oh-my-codex:deep-interview'));
  const observedHookPaths = hooks.map(hook => hook.sourcePath).filter((path): path is string => typeof path === 'string' && path.startsWith('/'));
  const observedSkillPaths = skills.map(skill => skill.path).filter((path): path is string => typeof path === 'string' && path.startsWith('/'));
  const hookPaths = [...new Set(observedHookPaths)];
  const skillPaths = [...new Set(observedSkillPaths)];
  const roots = [...new Set([...hookPaths, ...skillPaths].map(pluginRoot).filter((root): root is string => root !== undefined))];
  // workflow hook floor, source paths, maintained skill and one common distribution are mandatory
  if (!hasNativeOmxWorkflowHookFloor(hooks) || skills.length < 1 || loadErrors.length > 0 || observedHookPaths.length !== hooks.length || observedSkillPaths.length !== skills.length || roots.length !== 1) return undefined;
  const version = roots[0]!.split('/').at(-1);
  if (version === undefined || version === '') return undefined;
  return { hooks, skills, hookPaths, skillPaths, roots, version };
}

// read these admission manifest inputs from the console build
const manifestModuleFiles = [
  'transports/holder.js',
  'transports/structured.js',
  'transports/structured-agents.js',
  'transports/codex.js',
  'transports/codex-agent.js',
  'transports/stock-omx-observation.js',
  'transports/native-answer-journal.js',
  'transports/native-answer-binding.js',
  'transports/native-launch-error.js',
  'transports/native-codex-runtime.js',
  'transports/codex-preflight.js',
  'agent-compatibility/service.js',
  'agent-compatibility/manifest.js',
  'agent-compatibility/store.js',
  'adapters/codex-structured.js',
  'adapters/host-runtime.js',
  'adapters/native-codex-launch.js',
  'adapters/response-urls.js',
  'adapters/stock-omx-bootstrap-hook.js',
  'adapters/native-omx-hooks.js',
  'adapters/native-tooling-hook-trust.js',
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
export class NativeCodexHostEvidence implements NativeCodexHostEvidenceCollector, NativeHookTrustEvidence {
  readonly bridgeIdentity: string;
  private readonly runtime: HostHolderRuntime;
  private readonly inspector: NativeCodexHostInspector;
  private readonly connect: typeof connectHolder;
  private readonly createClient: (channel: LineChannel) => NativeCodexMetadataClient;
  private readonly readModule: (relativePath: string) => Promise<Buffer>;
  private readonly timeoutMs: number;
  private readonly stockCapture: Pick<StockOmxHostCapture, 'baseline'> | undefined;
  private readonly stockContainedEnvironment: boolean;
  private readonly stockMetadataCheckout: string | undefined;
  private readonly retireStockCreator: typeof retireStockOmxForkCreator;
  private stockInitializeBaseline: InitializeProtocolFields | undefined;
  private readonly stockConfigDiagnosticBaselines = new Map<string, StockConfigDiagnostics>();

  // bind discovery to the same holder runtime and adapter configuration as normal launches
  constructor(private readonly windows: HolderWindows, private readonly configs: AdapterConfigs, options: NativeCodexHostEvidenceOptions = {}) {
    // prove the host entrypoint without comparing unused host copies of server modules
    const runtime = options.runtime ?? hostHolderRuntime();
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
    this.stockCapture = options.stockCapture;
    this.stockContainedEnvironment = options.stockContainedEnvironment === true;
    this.stockMetadataCheckout = options.stockMetadataCheckout;
    this.retireStockCreator = options.retireStockCreator ?? retireStockOmxForkCreator;
    // diagnostic deadlines remain bounded and positive
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 60_000) throw new RangeError('invalid native Codex host evidence timeout');
  }

  // inspect a real holder's selected executable and detached child environment
  async inspectChild(child: Pick<HolderHello, 'pid' | 'startTime'>): Promise<NativeCodexProcessInspection> {
    const program = this.configs.codex?.program;
    if (program === undefined || !program.startsWith('/')) throw new NativeCodexHostEvidenceError('host_evidence_process_identity');
    return await this.inspector.inspectProcess(child, program);
  }

  // inspect the opt-in wrapper root plus its unique Codex app-server descendant
  async inspectStockOmxChild(child: Pick<HolderHello, 'pid' | 'startTime'>, identity: NativeStockOmxProcessIdentity, scopedMetadata = false): Promise<NativeCodexProcessInspection> {
    const wrapper = this.configs.omx?.program;
    const codex = this.configs.codex?.program;
    // the retained launch identity cannot select different configured executables
    if (wrapper === undefined || codex === undefined || identity.wrapperProgram !== wrapper || identity.codexProgram !== codex || join(identity.omxRoot, '.omx', 'state') !== identity.stateRoot) throw new NativeCodexHostEvidenceError('host_evidence_process_identity');
    const deadline = Date.now() + Math.min(this.timeoutMs, 12_000);
    // the holder hello can precede the stock wrapper's native child exec
    for (;;) {
      try {
        // metadata must follow current; a retained incumbent is still bound to its own release
        const managed = scopedMetadata ? await this.inspector.pinManagedStock?.(identity) : undefined;
        if (scopedMetadata && managed === undefined) throw new NativeCodexHostInspectionError('managed_pin');
        return await this.inspector.inspectProcess(child, wrapper, { kind: 'omx', codexProgram: codex, omxRoot: identity.omxRoot,
          ...(identity.managed === undefined ? {} : { managedRoot: identity.managed }),
          ...(managed === undefined ? {} : { managed }), ...(scopedMetadata ? { scopedMetadata: true as const } : {}) });
      } catch (error) {
        // retry only the exact startup topology or same-executable launcher gaps, with the same immutable wrapper birth
        if (!(error instanceof NativeCodexHostInspectionError) || !['helper_exit_3', 'helper_exit_10', 'helper_exit_12'].includes(error.reason) || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }

  // compare one actual stock child only with the most recent same-profile metadata initialize response
  stockInitializeProtocolMismatch(initialized: unknown): string | undefined {
    return initializeProtocolMismatch(this.stockInitializeBaseline, initialized);
  }

  // negotiate optional stable features on the exact initialized child without mutating it
  async featureCapabilities(initialized: unknown, cwd: string, request: (method: string, params?: unknown) => Promise<unknown>): Promise<NativeCodexFeatureCapabilities> {
    const version = runtimeVersion(initialized);
    const stable = version !== undefined && stableFeatureFloor(version);
    const optionalTimeoutMs = Math.min(this.timeoutMs, 1_000);
    const [modelList, skillsList, configRead, hooksList, pluginsList, usageRead, childrenList, featureList, collaborationModeList] = await Promise.all([
      (async (): Promise<boolean> => {
        try {
          const value = await diagnostic(request('model/list', { limit: 100 }), optionalTimeoutMs);
          const response = isObject(value) ? value : undefined;
          // one well-formed bounded page proves the read method and response shape
          return Array.isArray(response?.data) && response.data.length <= 100 && response.data.every(model => isObject(model) && (typeof model.id === 'string' || typeof model.model === 'string')) && (response.nextCursor === undefined || response.nextCursor === null || typeof response.nextCursor === 'string');
        } catch {
          // an optional metadata failure leaves only this row unavailable
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        try {
          const value = await diagnostic(request('skills/list', { cwds: [cwd], forceReload: false }), optionalTimeoutMs);
          const response = isObject(value) ? value : undefined;
          const entries = Array.isArray(response?.data) ? response.data.filter(entry => isObject(entry) && entry.cwd === cwd) : [];
          const entry = entries.length === 1 && isObject(entries[0]) ? entries[0] : undefined;
          // exact workspace skills must have complete path-bearing metadata and no load errors
          return entry !== undefined && Array.isArray(entry.errors) && entry.errors.length === 0 && Array.isArray(entry.skills) && entry.skills.length <= 512 && entry.skills.every(skill => isObject(skill) && typeof skill.name === 'string' && typeof skill.path === 'string' && typeof skill.enabled === 'boolean');
        } catch {
          // an optional metadata failure leaves only this row unavailable
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        // supported read metadata is negotiated from the actual native response
        try {
          const value = await diagnostic(request('config/read', { cwd, includeLayers: true }), optionalTimeoutMs);
          return readableConfig(value);
        } catch {
          // private config discovery failure disables both redacted dependent reads
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        // hook read capability comes from its actual response
        try {
          const value = await diagnostic(request('hooks/list', { cwds: [cwd] }), optionalTimeoutMs);
          return readableHooks(value, cwd);
        } catch {
          // hook metadata failure leaves only the hook view unavailable
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        // local-only marketplace selection forbids network refetch and remote catalogs
        try {
          const value = await diagnostic(request('plugin/list', { cwds: [cwd], forceRefetch: false, marketplaceKinds: ['local'] }), optionalTimeoutMs);
          return readablePlugins(value);
        } catch {
          // plugin discovery failure leaves only the local catalog unavailable
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        // usage is read-only and never calls the reset-credit mutation
        try {
          const value = await diagnostic(request('account/rateLimits/read'), optionalTimeoutMs);
          return readableUsage(value);
        } catch {
          // an unavailable account snapshot leaves usage disabled
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        // thread discovery is account- and cwd-scoped before any child ownership filtering
        try {
          const value = await diagnostic(request('thread/list', { archived: false, currentAccountOnly: true, cwd, limit: 1, sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true, sortKey: 'created_at', sortDirection: 'asc' }), optionalTimeoutMs);
          return readableThreadList(value);
        } catch {
          // thread metadata failure leaves only the subagent overview unavailable
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        // global feature discovery proves the read schema before a selected thread exists
        try {
          const value = await diagnostic(request('experimentalFeature/list', { limit: 100 }), optionalTimeoutMs);
          return readableFeatureList(value);
        } catch {
          // feature metadata failure leaves only the inventory unavailable
          return false;
        }
      })(),
      (async (): Promise<boolean> => {
        // collaboration discovery is experimental but read-only in the installed generated schema
        try {
          const value = await diagnostic(request('collaborationMode/list', {}), optionalTimeoutMs);
          return readableCollaborationModes(value);
        } catch {
          // an unavailable experimental catalog leaves Plan staging disabled
          return false;
        }
      })()
    ]);
    return {
      modelList,
      skillsList,
      skillsTypedInput: stable && skillsList,
      threadSetName: stable,
      threadCompactStart: stable,
      threadGoalGet: stable,
      threadGoalSet: stable,
      threadGoalClear: stable,
      threadFork: stable,
      turnStartModel: stable && modelList,
      turnStartServiceTier: stable && modelList,
      turnSteer: stable,
      nativeWarningsRead: stable,
      nativeDebugConfigRead: configRead,
      nativeMcpRead: configRead,
      nativePluginsRead: pluginsList,
      nativeUsageRead: usageRead,
      nativeHooksRead: hooksList,
      // app/list can refresh external sources even when the stable bundle exposes it
      nativeAppsRead: false,
      nativeChildrenRead: childrenList,
      nativeFeatureRead: featureList,
      // these controls are bounded inspection or next-turn staging paths, not shared-profile write authority
      ...(stable && configRead ? {
        stockConfigSummaryStage: true,
        stockThreadSettingsUpdate: true,
        stockPermissionsRead: true,
        stockImportPreview: true,
        stockAccountRead: true,
        stockSandboxReadiness: true,
        stockRuntimeRead: true,
        stockFeedbackPreview: true,
      } : {}),
      collaborationModeList: collaborationModeList,
      turnStartCollaborationMode: stable && collaborationModeList
    };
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

  // collect stock-wrapper metadata in one caller-generated isolated OMX root
  async collectStock(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec): Promise<NativeCodexHostObservation> {
    try {
      return await this.withStockMetadataClient(context, spec, 'stock-compatibility', async ({ selected, hello, initialized, request }) =>
        await this.collectLiveStock(context, selected, hello, initialized, request, true));
    } catch (error) {
      // preserve only safe stage distinctions
      if (error instanceof NativeQuestionDiscoveryProblem) throw error;
      const failure = error instanceof NativeCodexHostEvidenceError ? error
        : new NativeCodexHostEvidenceError(`host_evidence_stock_${error instanceof NativeStockMetadataError ? error.stage : 'context'}`);
      // retain the fixed metadata stage in server logs without publishing private helper output
      console.warn(`[native stock OMX metadata] ${failure.reason}`);
      throw failure;
    }
  }

  // observe the enrolled stable profile and candidate runtime without starting a thread
  async collectManagedStock(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec): Promise<Readonly<{ observation: NativeCodexHostObservation; version: string }>> {
    // exact managed qualification never accepts a diagnostic legacy wrapper
    if (spec.stockOmx.managed === undefined) throw new NativeStockMetadataError('managed_enrollment');
    return await this.withStockMetadataClient(context, spec, 'stock-managed-update', async ({ selected, process, hello, initialized, request }) => {
      const program = selected.stockOmx.wrapperProgram;
      const profile = selected.env.CODEX_HOME;
      const version = process.stockOmx?.toolingVersion;
      // the native child must use the configured canonical ordinary profile and actual package version
      if (profile === undefined || process.codexHome !== profile || process.canonicalCodexHome !== profile
          || version === undefined || valid(version) !== version) throw new NativeStockMetadataError('managed_profile');
      let hooks: unknown;
      let config: unknown;
      const observation = await this.collectLiveStock(context, selected, hello, initialized, async (method, params) => {
        const response = await request(method, params);
        // consume the precise inventory and effective config included in the manifest observation
        if (method === 'hooks/list') hooks = response;
        if (method === 'config/read') config = response;
        return response;
      }, true);
      const marketplace = omxMarketplaceSource(config, profile);
      const initializer = stockOmxInitializerCommand(hooks, context.cwd);
      const stopper = selected.stockOmx.bootstrapStopper.command;
      // only user or system enrollment can point the stable marketplace at the managed package
      if (marketplace !== dirname(dirname(dirname(program))) || initializer === undefined
          || observation.diagnostics?.omxVersion !== version
          || stockOmxTrustedInventory(hooks, context.cwd, { initializer, stopper }) === undefined) throw new NativeStockMetadataError('managed_inventory');
      const snapshot = hookTrustSnapshot(hooks, context.cwd, process);
      const hook = snapshot.hooks.find(row => row.enabled && row.event === 'sessionStart' && row.command === initializer);
      const root = hook === undefined ? undefined : omxCacheRoot(hook, profile);
      // compare the selected cache and generated launcher against the actual installed package
      if (hook === undefined || root === undefined || root !== join(profile, 'plugins/cache/oh-my-codex-local/oh-my-codex', version)
          || !snapshot.hooks.some(row => row.enabled && racGeneratedHook(row, context.responseOrigin !== undefined, stopper))) throw new NativeStockMetadataError('managed_hook_binding');
      const installation = await this.inspector.omxToolingHooks?.(program, root, context.cwd, marketplace);
      // an executable or cache that cannot be physically tied to enrollment never qualifies
      if (installation === undefined || !omxInstalledHook(hook, installation)) throw new NativeStockMetadataError('managed_package_binding');
      return Object.freeze({ observation, version });
    });
  }

  // own one metadata-only stock wrapper until exact graceful retirement is proved
  private async withStockMetadataClient<T>(
    context: NativeQuestionLaunchContext,
    spec: NativeStockOmxProcessSpec,
    label: string,
    operation: (session: Readonly<{
      selected: NativeStockOmxProcessSpec;
      process: NativeCodexProcessInspection;
      hello: HolderHello;
      initialized: unknown;
      request: (method: string, params?: unknown) => Promise<unknown>;
    }>) => Promise<T>,
  ): Promise<T> {
    let holder: HolderRef | undefined;
    let client: NativeCodexMetadataClient | undefined;
    let endpoint: StockOmxHolderEndpoint | undefined;
    let retirementIdentity: StockOmxForkCreatorIdentity | undefined;
    let stage = 'context';
    try {
      const selected = this.stockSpecFor(context, spec);
      stage = 'explicit_environment';
      // metadata for contained launches uses the same explicit nonsecret environment rather than ambient shell settings
      const environment = this.stockContainedEnvironment
        ? stockOmxExecutionEnvironment(materializeStockOmxEnvironment(selected.env, selected.env.HOME || await resolveLaunchUserHome(), globalThis.process.env.RAC_HOST_PATH))
        : undefined;
      const managed = selected.stockOmx.managed;
      let command = [selected.program, ...selected.args];
      // the trusted fixed exec shim owns every metadata launch of the managed selector
      if (managed !== undefined) {
        stage = 'managed_metadata_scope';
        if (this.stockMetadataCheckout === undefined || environment === undefined || this.inspector.pinManagedStock === undefined) throw new NativeStockMetadataError(stage);
        const shim = await readBounded(join(this.stockMetadataCheckout, 'scripts/rac-managed-omx-metadata.py'), false, false, 16_384);
        const resources = await readBounded(join(this.stockMetadataCheckout, 'scripts/rac-managed-omx-resources.py'), false, false, 16_384);
        const pin = await this.inspector.pinManagedStock(selected.stockOmx);
        // both fixed sources must be present before candidate execution can inherit the resource policy
        if (shim === undefined || shim.length === 0 || resources === undefined || resources.length === 0
            || environment.XDG_CACHE_HOME !== join(managed.root, 'current/cache')) throw new NativeStockMetadataError(stage);
        environment.XDG_CACHE_HOME = pin.cache;
        command = ['/usr/bin/python3', '-I', '-S', '-B', '-c', `${resources}\n${shim}`, selected.stockOmx.omxRoot, ...managedStockOmxCommand(selected, pin)];
      }
      stage = 'holder_launch';
      holder = await this.windows.openHolderWindow(adhocScratchPlace(context.cwd), `${label}-${randomUUID()}`, {
        kind: 'omx', program: selected.program,
        // the outer env process discards ambient variables before the exact reviewed stock argv executes
        args: environment === undefined ? selected.args : ['-i', ...Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `${name}=${value}`), ...command],
        env: environment ?? selected.env,
        diagnostic: true, stockOmxHolder: { stateRoot: selected.stockOmx.stateRoot },
      });
      // only a live disposable wrapper may supply probe metadata
      if (holder?.host !== true || holder.nativeOmx !== undefined || holder.stockOmx !== undefined || holder.stockOmxHolder === undefined || !await this.windows.holderRunning(holder)) throw new Error('native stock OMX metadata holder unavailable');
      endpoint = decodeStockOmxHolderEndpoint(holder.stockOmxHolder);
      if (endpoint.stateRoot !== selected.stockOmx.stateRoot || dirname(endpoint.socket) !== dirname(holder.socket) || endpoint.socket === holder.socket) throw new Error('native stock OMX metadata holder unavailable');
      stage = 'holder_connect';
      const connected = await this.connect(holder.socket);
      // process evidence requires the holder's stable child birth
      if (connected === undefined) throw new Error('native stock OMX holder connection unavailable');
      stage = 'holder_child_birth';
      if (connected.hello.startTime === undefined) throw new Error('native stock OMX holder identity unavailable');
      stage = 'process_identity';
      const process = await this.inspectStockOmxChild(connected.hello, selected.stockOmx, managed !== undefined);
      stage = 'prelaunch_baseline';
      const baseline = await this.captureStockBaseline(context, selected, connected.hello, process);
      retirementIdentity = stockRetirementIdentity(baseline);
      client = this.createClient(connected.channel);
      stage = 'initialize';
      const initialized = await diagnostic(client.request('initialize', { clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }), this.timeoutMs);
      client.notify('initialized');
      // a profile change after inspection cannot authorize metadata or writes
      if (isObject(initialized) && typeof initialized.codexHome === 'string' && initialized.codexHome !== process.codexHome) throw new NativeHookTrustError('hook_trust_profile_changed', 409);
      this.stockInitializeBaseline = initializeProtocolFields(initialized);
      return await operation({ selected, process, hello: connected.hello, initialized, request: (method, params) => client!.request(method, params) });
    } catch (error) {
      // preserve typed application errors and attach only a fixed stage otherwise
      if (error instanceof NativeCodexHostEvidenceError || error instanceof NativeQuestionDiscoveryProblem || error instanceof NativeHookTrustError || error instanceof NativeStockMetadataError) throw error;
      // preserve a bounded host helper exit code for disposable diagnosis
      throw new NativeStockMetadataError(error instanceof NativeCodexHostInspectionError ? `${stage}_${error.reason}` : stage);
    } finally {
      // protocol closure never substitutes for exact wrapper retirement proof
      try { client?.close(); } catch { /* continue exact holder retirement */ }
      if (holder !== undefined && endpoint !== undefined && retirementIdentity !== undefined) {
        const retirement = await this.retireStockCreator(endpoint, retirementIdentity).catch(() => undefined);
        // a missing EOF receipt leaves the pane intact for bounded diagnosis
        if (retirement === undefined) throw new NativeStockMetadataError('retirement');
        try {
          await this.windows.closeHolder(holder);
        } catch {
          throw new NativeStockMetadataError('pane_cleanup');
        }
      }
    }
  }

  // freeze the metadata-only wrapper and child before any native initialization request
  private async captureStockBaseline(
    context: NativeQuestionLaunchContext,
    spec: NativeStockOmxProcessSpec,
    hello: Pick<HolderHello, 'pid' | 'startTime'>,
    process: NativeCodexProcessInspection,
  ): Promise<StockOmxOwnerHostBaseline> {
    const stock = process.stockOmx;
    // host capture may only follow the exact wrapper and child already proved by inspection
    if (stock === undefined || hello.startTime === undefined || stock.root !== spec.stockOmx.omxRoot
        || stock.wrapperPid !== hello.pid || stock.wrapperStartTime !== hello.startTime
        || process.runtime.pid <= 1 || !/^\d+$/u.test(process.runtime.startTime)) {
      throw new Error('native stock OMX preLaunch identity unavailable');
    }
    const scope: StockOmxHostCaptureScope = {
      stateRoot: spec.stockOmx.stateRoot, workspace: context.cwd,
      wrapperPid: stock.wrapperPid, wrapperStartTime: stock.wrapperStartTime,
      childPid: process.runtime.pid, childStartTime: process.runtime.startTime,
    };
    const baseline = await (this.stockCapture ?? new StockOmxHostCapture()).baseline(scope);
    // an injected or host-returned baseline cannot redirect the cleanup identity
    if (baseline.stateRoot !== scope.stateRoot || baseline.workspace !== scope.workspace
        || baseline.wrapper.pid !== scope.wrapperPid || baseline.wrapper.startTime !== scope.wrapperStartTime
        || baseline.child.pid !== scope.childPid || baseline.child.startTime !== scope.childStartTime) {
      throw new Error('native stock OMX preLaunch baseline changed');
    }
    return baseline;
  }

  // inspect current hook metadata through a disposable verified same-profile app-server
  async hookTrustSnapshot(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): Promise<NativeHookTrustSnapshot> {
    return await this.withHookTrustClient(kind, context, async (process, request) => await this.readHookTrust(context, process, request));
  }

  // re-read exact metadata, consume current controller authority and write only selected hashes
  async trustReviewedHooks(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, reviewed: NativeHookTrustSnapshot, selectedKeys: readonly string[], authorize: () => boolean): Promise<NativeHookTrustSnapshot> {
    return await this.withHookTrustClient(kind, context, async (process, request) => await withProfileTrustCommit(process.canonicalCodexHome ?? normalize(process.codexHome),
      async () => await this.writeReviewedHooks(context, process, request, reviewed, selectedKeys, authorize)));
  }

  // select proven tooling only in an exact prospective Codex launch
  async trustToolingHooks(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, enabled: () => boolean): Promise<number> {
    // direct OMX is not a supported native workflow owner
    if (kind !== 'codex' || !enabled()) return 0;
    return await this.withHookTrustClient(kind, context, async (process, request) => await this.applyToolingHooks(context, process, request, enabled));
  }

  // inspect stock OMX hooks through the same isolated wrapper lifetime as compatibility discovery
  async stockHookTrustSnapshot(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec): Promise<NativeHookTrustSnapshot> {
    try {
      return await this.withStockMetadataClient(context, spec, 'stock-hook-review', async ({ process, request }) => await this.readHookTrust(context, process, request));
    } catch (error) {
      // retain reviewed hook failures and collapse wrapper details
      if (error instanceof NativeHookTrustError) throw error;
      // a fixed lifecycle stage is useful to distinguish unavailable stock metadata gates
      const diagnosticStage = error instanceof NativeStockMetadataError ? error.stage : error instanceof NativeCodexHostEvidenceError ? error.reason : 'metadata_unavailable';
      console.warn(`[native stock OMX hook review] ${diagnosticStage}`);
      throw new NativeHookTrustError('hook_trust_unavailable', 503);
    }
  }

  // apply one reviewed stock OMX hook selection through a freshly proved wrapper
  async trustReviewedStockHooks(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec, reviewed: NativeHookTrustSnapshot, selectedKeys: readonly string[], authorize: () => boolean): Promise<NativeHookTrustSnapshot> {
    try {
      return await this.withStockMetadataClient(context, spec, 'stock-hook-commit', async ({ process, request }) => await withProfileTrustCommit(process.canonicalCodexHome ?? normalize(process.codexHome),
        async () => await this.writeReviewedHooks(context, process, request, reviewed, selectedKeys, authorize)));
    } catch (error) {
      // retain authorization and write ambiguity while collapsing wrapper details
      if (error instanceof NativeHookTrustError) throw error;
      throw new NativeHookTrustError('hook_trust_unavailable', 503);
    }
  }

  // retain stock metadata-only containment and retire before ordinary compatibility discovery
  async trustStockToolingHooks(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec, enabled: () => boolean): Promise<number> {
    // refuse without allocating when the installation setting is disabled
    if (!enabled()) return 0;
    return await this.withStockMetadataClient(context, spec, 'stock-hook-auto', async ({ process, request }) =>
      await this.applyToolingHooks(context, process, request, enabled, spec.stockOmx.bootstrapStopper.command));
  }

  // use incumbent direct codex for a bounded native trust cas, never the candidate wrapper
  async trustManagedStockTools(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec, expectedProgram: string,
    authorize: () => boolean, arm: (selected: Readonly<Record<string, string>>) => Promise<boolean>): Promise<boolean> {
    const { managed, codexProgram, wrapperProgram } = spec.stockOmx;
    const profile = spec.env.CODEX_HOME;
    // require an independently configured executable and the same explicit profile
    if (managed === undefined || profile === undefined || codexProgram.startsWith(managed.root + '/')
        || !this.stockContainedEnvironment || this.inspector.pinManagedStock === undefined || !authorize()) return false;
    const pin = await this.inspector.pinManagedStock(spec.stockOmx);
    const index = spec.args.indexOf(wrapperProgram);
    if (pin.program !== expectedProgram || index < 0 || spec.args[index + 1] !== '--direct') return false;
    const env = stockOmxExecutionEnvironment(materializeStockOmxEnvironment(spec.env, spec.env.HOME || await resolveLaunchUserHome(), globalThis.process.env.RAC_HOST_PATH));
    env.XDG_CACHE_HOME = pin.cache;
    const args = [...spec.args.slice(0, index), codexProgram, ...spec.args.slice(index + 2)];
    const direct: NativeCodexProcessSpec = { program: '/usr/bin/env',
      args: ['-i', ...Object.entries(env).map(([name, value]) => name + '=' + value), '/usr/bin/env', ...args], env };
    return await this.withHookTrustClient('codex', context, async (process, request) => {
      // the direct process must actually open the enrolled profile
      if (process.canonicalCodexHome !== profile || process.configuredProgram.path !== codexProgram
          || process.entrypoint.path.startsWith(managed.root + '/') || process.nativeExecutable.path.startsWith(managed.root + '/')) return false;
      const readConfig = async (): Promise<unknown> => await diagnostic(request('config/read', { cwd: context.cwd, includeLayers: true }), this.timeoutMs);
      const path = join(profile, 'config.toml');
      const marketplace = dirname(dirname(dirname(wrapperProgram)));
      // serialize against the existing exact-profile manual trust writer
      return await withProfileTrustCommit(profile, async () => {
        const initial = await readConfig();
        const layer = managedTrustLayer(initial, path);
        if (layer === undefined || omxMarketplaceSource(initial, profile) !== marketplace) return false;
        const reviewed = await this.readHookTrust(context, process, request);
        const verified = await this.toolingSelections(context, reviewed, request);
        // permit maintained plugin rows only, never workspace rules or generated flags
        const candidates = reviewed.hooks.filter(row => omxCacheRoot(row, profile) !== undefined && verified.has(row.key)
          && /^sha256:[a-f0-9]{64}\/sha256:[a-f0-9]{64}$/u.test(row.currentHash));
        if (candidates.length === 0) return true;
        const selected = Object.freeze(Object.fromEntries(candidates.map(row => [row.key, row.currentHash])));
        const projected = managedTrustProjection(layer.config, selected);
        if (projected === undefined) return false;
        const revalidate = async (current: NativeHookTrustSnapshot): Promise<boolean> => {
          const next = await readConfig();
          const currentPin = await this.inspector.pinManagedStock!(spec.stockOmx);
          if (managedTrustLayer(next, path)?.version !== layer.version || omxMarketplaceSource(next, profile) !== marketplace
              || canonical(currentPin) !== canonical(pin)) return false;
          const proven = await this.toolingSelections(context, current, request);
          // journal only exact hashes after re-proving their declarations
          return Object.keys(selected).every(key => proven.get(key) === verified.get(key)) && authorize() && await arm(selected);
        };
        let writtenVersion: string | undefined;
        await this.writeReviewedHooks(context, process, request, reviewed, Object.keys(selected), authorize, revalidate,
          { expectedVersion: layer.version, acknowledge: version => { writtenVersion = version; } });
        const after = await readConfig();
        const committed = managedTrustLayer(after, path);
        // compare the full user layer after the acknowledged transaction
        return writtenVersion !== undefined && committed?.version === writtenVersion
          && canonical(committed.config) === canonical(projected) && omxMarketplaceSource(after, profile) === marketplace;
      });
    }, direct);
  }

  // identify an exact tooling set again immediately before the existing native write
  private async applyToolingHooks(context: NativeQuestionLaunchContext, process: NativeCodexProcessInspection, request: (method: string, params?: unknown) => Promise<unknown>, enabled: () => boolean, stockStopper?: string): Promise<number> {
    return await withProfileTrustCommit(process.canonicalCodexHome ?? normalize(process.codexHome), async () => {
      // select inside the same serialization boundary used by manual writes
      if (!enabled()) return 0;
      const reviewed = await this.readHookTrust(context, process, request);
      const selected = await this.toolingSelections(context, reviewed, request, stockStopper);
      // a mixed inventory is normal; unmatched hooks stay with manual review
      if (selected.size === 0) return 0;
      const revalidate = async (current: NativeHookTrustSnapshot): Promise<boolean> => {
        const next = await this.toolingSelections(context, current, request, stockStopper);
        return [...selected].every(([key, binding]) => next.get(key) === binding);
      };
      await this.writeReviewedHooks(context, process, request, reviewed, [...selected.keys()], enabled, revalidate);
      return selected.size;
    });
  }

  // match native origins against generated flags or a verified installed OMX artifact
  private async toolingSelections(context: NativeQuestionLaunchContext, snapshot: NativeHookTrustSnapshot, request: (method: string, params?: unknown) => Promise<unknown>, stockStopper?: string): Promise<Map<string, string>> {
    const selected = new Map<string, string>();
    const installations = new Map<string, OmxToolingHookInstall | undefined>();
    const program = this.configs.omx?.program;
    let marketplace: Promise<string | undefined> | undefined;
    // check each enabled new or changed command without promoting all rows from a shared label
    for (const hook of snapshot.hooks) {
      // manual review remains the only path for unsupported or ambiguous rows
      if (!nativeTrustable(hook) || hook.handler !== 'command') continue;
      // exact generated flags cannot be supplied by the project layer
      if (racGeneratedHook(hook, context.responseOrigin !== undefined, stockStopper)) {
        selected.set(hook.key, hook.currentHash);
        continue;
      }
      const root = omxCacheRoot(hook, snapshot.profile);
      // no configured installed binary means the plugin path does not establish tooling ownership
      if (root === undefined || program === undefined || this.inspector.omxToolingHooks === undefined) continue;
      // a project or session override of the registered marketplace remains manual
      marketplace ??= diagnostic(request('config/read', { cwd: context.cwd, includeLayers: true }), this.timeoutMs)
        .then(value => omxMarketplaceSource(value, snapshot.profile), () => undefined);
      const source = await marketplace;
      // do not accept an identical cache mirror from an unproved marketplace source
      if (source === undefined) continue;
      // read each canonical cache root once per observation
      if (!installations.has(root)) installations.set(root, await this.inspector.omxToolingHooks(program, root, context.cwd, source).catch(() => undefined));
      const installation = installations.get(root);
      // bind the write to both the native hash and the inspected cache/package bytes
      if (installation !== undefined && omxInstalledHook(hook, installation)) selected.set(hook.key, `${hook.currentHash}/${installation.identity}`);
    }
    return selected;
  }

  // parse one current native hook inventory against the inspected profile
  private async readHookTrust(context: NativeQuestionLaunchContext, process: NativeCodexProcessInspection, request: (method: string, params?: unknown) => Promise<unknown>): Promise<NativeHookTrustSnapshot> {
    return hookTrustSnapshot(await diagnostic(request('hooks/list', { cwds: [context.cwd] }), this.timeoutMs), context.cwd, process);
  }

  // preserve exact reread, controller fencing, write acknowledgement and readback semantics
  private async writeReviewedHooks(context: NativeQuestionLaunchContext, process: NativeCodexProcessInspection, request: (method: string, params?: unknown) => Promise<unknown>, reviewed: NativeHookTrustSnapshot, selectedKeys: readonly string[], authorize: () => boolean, revalidate?: (current: NativeHookTrustSnapshot) => Promise<boolean>, cas?: { expectedVersion: string; acknowledge(version: string): void }): Promise<NativeHookTrustSnapshot> {
    const current = await this.readHookTrust(context, process, request);
    // any executable, profile, hash, handler or unselected-row drift invalidates the review
    if (!sameHookTrustSnapshot(current, reviewed)) {
      console.warn(`[native hook trust commit] ${hookTrustSnapshotMismatch(current, reviewed)}`);
      throw new NativeHookTrustError('hook_trust_stale_review', 409);
    }
    const selected = new Set(selectedKeys);
    // selection must be exact, unique and independently trustable at the write boundary
    if (selected.size !== selectedKeys.length || selected.size < 1 || selected.size > current.hooks.length || [...selected].some(key => !current.hooks.some(hook => hook.key === key && nativeTrustable(hook)))) throw new NativeHookTrustError('hook_trust_invalid_selection', 400);
    // recheck installed tooling identity after reviewing fresh exact native state
    if (revalidate !== undefined && !await revalidate(current)) throw new NativeHookTrustError('hook_trust_stale_review', 409);
    const value = Object.fromEntries(current.hooks.filter(hook => selected.has(hook.key)).map(hook => [hook.key, { trusted_hash: hook.currentHash }]));
    // exact leaf edits preserve per-hook enablement and unrelated settings during a native cas
    const edits = cas === undefined ? [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }] : Object.entries(value).flatMap(([key, row]) => {
      const [declaration, content] = row.trusted_hash.split('/');
      if (declaration === undefined || content === undefined) throw new NativeHookTrustError('hook_trust_invalid_selection', 400);
      const base = 'hooks.state.' + JSON.stringify(key);
      return [{ keyPath: base + '.trusted_hash', value: declaration, mergeStrategy: 'replace' },
        { keyPath: base + '.trusted_content_hash', value: content, mergeStrategy: 'replace' }];
    });
    // fence browser takeover/logout synchronously immediately before the exact RPC dispatch
    if (!authorize()) throw new NativeHookTrustError('hook_trust_authorization_lost', 409);
    let written: unknown;
    try {
      written = await diagnostic(request('config/batchWrite', { edits, reloadUserConfig: true,
        ...(cas === undefined ? {} : { filePath: join(process.codexHome, 'config.toml'), expectedVersion: cas.expectedVersion }) }), this.timeoutMs);
    } catch {
      // an attempted write with no authoritative response is ambiguous and must never be retried
      throw new NativeHookTrustError('hook_trust_write_unverified', 503);
    }
    // require the native write acknowledgement before reading the effective state back
    if (!isObject(written) || written.status !== 'ok' || typeof written.version !== 'string' || written.filePath !== join(process.codexHome, 'config.toml')) throw new NativeHookTrustError('hook_trust_write_unverified', 503);
    let after: NativeHookTrustSnapshot;
    try {
      after = await this.readHookTrust(context, process, request);
    } catch {
      // failed post-write discovery cannot distinguish success from an unchanged profile
      throw new NativeHookTrustError('hook_trust_write_unverified', 503);
    }
    const expected = Object.freeze({ ...current, hooks: current.hooks.map(hook => selected.has(hook.key) ? Object.freeze({ ...hook, trustStatus: 'trusted' }) : hook) });
    // readback must prove exactly the selected hashes became trusted and nothing else changed
    if (!sameHookTrustSnapshot(after, expected)) throw new NativeHookTrustError('hook_trust_write_unverified', 503);
    cas?.acknowledge(written.version);
    return after;
  }

  // own the entire disposable holder lifetime for one review or commit operation
  private async withHookTrustClient<T>(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, operation: (process: NativeCodexProcessInspection, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<T>, trustedDirect?: NativeCodexProcessSpec): Promise<T> {
    let holder: HolderRef | undefined;
    let client: NativeCodexMetadataClient | undefined;
    try {
      const spec = trustedDirect ?? this.specFor(kind, context);
      holder = await this.windows.openHolderWindow(adhocScratchPlace(context.cwd), `hook-review-${randomUUID()}`, { kind, program: spec.program, args: spec.args, env: spec.env, diagnostic: true });
      // only a live disposable holder may expose the selected profile
      if (holder === undefined || !await this.windows.holderRunning(holder)) throw new NativeHookTrustError('hook_trust_unavailable', 503);
      const connected = await this.connect(holder.socket);
      // bind every RPC to a stable inspected holder child
      if (connected === undefined || connected.hello.startTime === undefined) throw new NativeHookTrustError('hook_trust_unavailable', 503);
      const process = await this.inspectChild(connected.hello);
      // an explicitly selected profile must match the inspected process environment exactly
      if (spec.env.CODEX_HOME !== undefined && spec.env.CODEX_HOME !== process.codexHome) throw new NativeHookTrustError('hook_trust_profile_changed', 409);
      client = this.createClient(connected.channel);
      const initialized = await diagnostic(client.request('initialize', { clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }), this.timeoutMs);
      client.notify('initialized');
      // an app-server reporting a different profile cannot review or mutate this inspected child
      if (isObject(initialized) && typeof initialized.codexHome === 'string' && initialized.codexHome !== process.codexHome) throw new NativeHookTrustError('hook_trust_profile_changed', 409);
      return await operation(process, (method, params) => client!.request(method, params));
    } catch (error) {
      // retain only reviewed content-free hook errors at this boundary
      if (error instanceof NativeHookTrustError) throw error;
      throw new NativeHookTrustError('hook_trust_unavailable', 503);
    } finally {
      client?.close();
      // remove only the disposable metadata holder used by this operation
      if (holder !== undefined) await this.windows.closeHolder(holder).catch(() => undefined);
    }
  }

  // reproduce the manifest on the actual already-initialized child before any user turn
  async collectLive(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>): Promise<NativeCodexHostObservation> {
    return await this.collectLiveResolved(kind, context, async () => ({ spec: this.specFor(kind, context), process: await this.inspectChild(hello) }), initialized, request);
  }

  // reproduce the stock OMX manifest on an actual already-initialized wrapper child
  async collectLiveStock(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>, metadataBaseline = false): Promise<NativeCodexHostObservation> {
    return await this.collectLiveResolved('omx', context, async () => {
      const selected = this.stockSpecFor(context, spec);
      return { spec: selected, manifestSpec: nativeStockOmxCompatibilitySpec(selected), process: await this.inspectStockOmxChild(hello, selected.stockOmx, metadataBaseline && selected.stockOmx.managed !== undefined) };
    }, initialized, request, metadataBaseline);
  }

  // share one metadata projection after the selected process topology is proven
  private async collectLiveResolved(kind: NativeQuestionKind, context: NativeQuestionLaunchContext, resolve: () => Promise<Readonly<{ spec: NativeCodexProcessSpec; process: NativeCodexProcessInspection; manifestSpec?: NativeCodexProcessSpec }>>, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>, metadataBaseline = false): Promise<NativeCodexHostObservation> {
    let stage = 'process_identity';
    try {
      const { spec, process, manifestSpec = spec } = await resolve();
      stage = 'features';
      const features = await diagnostic(request('experimentalFeature/list', {}), this.timeoutMs);
      const mandatoryFeature = mandatoryFeatureProjection(features);
      // a metadata-only admission still requires the actual native input feature
      if (mandatoryFeature === undefined) throw new Error('native question feature unavailable');
      let hooks: unknown = { data: [] };
      let skills: unknown = { data: [] };
      // only OMX admission depends on selected trusted hook and skill metadata
      if (kind === 'omx') {
        stage = 'hooks';
        hooks = await diagnostic(request('hooks/list', { cwds: [context.cwd] }), this.timeoutMs);
        stage = 'skills';
        skills = await diagnostic(request('skills/list', { cwds: [context.cwd], forceReload: true }), this.timeoutMs);
      }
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
      const selected = kind === 'omx' ? selectedOmx(hooks, skills, metadataBaseline) : undefined;
      if (kind === 'omx' && selected === undefined) throw new Error('native OMX metadata unavailable');
      const paths = contextPaths(process.home, process.codexHome, context.cwd);
      const instructions = stockSessionInstructionsPath(config, process.stockOmx?.root);
      // capture generated executable guidance independently before removing only its launch coordinate
      const required = [this.runtime.holder, ...(selected?.hookPaths ?? []), ...(selected?.skillPaths ?? []), ...(instructions === undefined ? [] : [instructions])];
      stage = 'host_artifacts';
      const artifacts = await this.inspector.inspectArtifacts(required, paths.optional, selected?.roots ?? []);
      stage = 'module_artifacts';
      const modules = await this.moduleEvidence();
      stage = 'observation';
      return this.observation(kind, context, manifestSpec, process, initialized, mandatoryFeature, config, account, artifacts, paths, modules, version, selected, metadataBaseline);
    } catch (error) {
      // collapse every private protocol, process and filesystem failure
      if (error instanceof NativeQuestionDiscoveryProblem) throw error;
      const detail = error instanceof NativeCodexHostInspectionError ? `_${error.reason}` : '';
      throw new NativeCodexHostEvidenceError(`host_evidence_${stage}${detail}`);
    }
  }

  // compile and compare the exact selected launch context, including security policy
  private specFor(kind: NativeQuestionKind, context: NativeQuestionLaunchContext): ReturnType<typeof nativeCodexProcessSpec> {
    const spec = nativeCodexProcessSpec(this.configs, kind, { ...(context.model === undefined ? {} : { model: { model: context.model, ...(context.reasoningEffort === undefined ? {} : { effort: context.reasoningEffort }) } }), ...(context.security === undefined ? {} : { security: context.security }), ...(context.responseOrigin === undefined ? {} : { responseOrigin: context.responseOrigin }) });
    if (canonical(nativeCodexLaunchContext(context.cwd, spec, context.security)) !== canonical(context)) throw new Error('native Codex launch context changed');
    return spec;
  }

  // bind a stock process spec to its exact isolated launch context without changing shared context shape
  private stockSpecFor(context: NativeQuestionLaunchContext, spec: NativeStockOmxProcessSpec): NativeStockOmxProcessSpec {
    if (canonical(nativeStockOmxLaunchContext(context.cwd, spec, context.security)) !== canonical(context)) throw new Error('native stock OMX launch context changed');
    return spec;
  }

  // hash only the reviewed modules that own native question behavior
  private async moduleEvidence(): Promise<Record<string, NativeManifestEvidencePart>> {
    const result: Record<string, NativeManifestEvidencePart> = {};
    // hash local owning modules rather than the host's server build
    for (const file of manifestModuleFiles) {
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
    spec: NativeCodexProcessSpec,
    process: NativeCodexProcessInspection,
    initialized: unknown,
    mandatoryFeature: NonNullable<ReturnType<typeof mandatoryFeatureProjection>>,
    config: unknown,
    account: unknown,
    artifacts: NativeCodexArtifactInspection,
    paths: ReturnType<typeof contextPaths>,
    modules: Record<string, NativeManifestEvidencePart>,
    version: string,
    selected: SelectedOmx | undefined,
    metadataBaseline = false
  ): NativeCodexHostObservation {
    const holder = artifacts.files.find(item => item.path === this.runtime.holder);
    if (holder === undefined) throw new Error('native holder evidence unavailable');
    const instructions = stockSessionInstructionsPath(config, process.stockOmx?.root);
    const instructionArtifact = instructions === undefined ? undefined : artifacts.files.find(item => item.path === instructions);
    const configEvidence = stableConfigEvidence(config, process.stockOmx?.root, instructionArtifact);
    // diagnostic comparisons are advisory and never change the admitted manifest
    if (kind === 'omx') {
      try {
        const key = createHash('sha256').update(canonical(context)).digest('hex');
        const observed = stockConfigDiagnostics(configEvidence, configEvidence !== config);
        // retain only a bounded same-context metadata summary, never raw configuration
        if (metadataBaseline) {
          this.stockConfigDiagnosticBaselines.delete(key);
          this.stockConfigDiagnosticBaselines.set(key, observed);
          if (this.stockConfigDiagnosticBaselines.size > 32) this.stockConfigDiagnosticBaselines.delete(this.stockConfigDiagnosticBaselines.keys().next().value!);
        } else {
          const baseline = this.stockConfigDiagnosticBaselines.get(key);
          const changed = baseline === undefined ? [] : Object.keys(observed).filter(category => observed[category] !== baseline[category]);
          // report only fixed category names; concurrent metadata remains diagnostic only
          if (changed.length > 0) console.warn(`[native stock OMX config] ${changed.join(',')}`);
        }
      } catch { /* diagnostic failure must not change launch admission */ }
    }
    const dependency = {} as Record<Exclude<NativeQuestionDependencyDimension, 'hostExecutableContent' | 'hostExecutableEntrypoint'>, NativeManifestEvidencePart[]>;
    dependency.appServerProtocol = [metadataPart('initialize-protocol', process.stockOmx === undefined ? initialized : stableInitializeProtocol(initialized)), modules['transports/codex.js']!];
    dependency.appServerSchema = [metadataPart('config-schema', configEvidence), metadataPart('mandatory-feature-schema', mandatoryFeature), modules['transports/codex.js']!];
    // unrelated skill enumeration is not part of the native question protocol; only the maintained OMX skill is
    dependency.effectiveFeatureSurface = [metadataPart('mandatory-projection', mandatoryFeature), metadataPart('selected-omx-hooks', selected?.hooks ?? []), metadataPart('selected-omx-skill', selected?.skills ?? []), modules['adapters/native-omx-hooks.js']!];
    dependency.holderProtocol = [...artifactParts('host-holder', holder), modules['transports/holder.js']!, modules['transports/structured.js']!];
    dependency.structuredClient = [modules['transports/codex.js']!, modules['transports/codex-agent.js']!, modules['transports/stock-omx-observation.js']!, modules['transports/structured.js']!, modules['transports/structured-agents.js']!, modules['adapters/codex-structured.js']!];
    dependency.requestIdentity = [modules['transports/codex.js']!, modules['transports/native-answer-binding.js']!];
    dependency.answerJournal = [modules['transports/native-answer-journal.js']!, modules['transports/native-answer-binding.js']!];
    // extracted hook serializers remain part of the exact launch generation
    dependency.adapterLaunch = [modules['adapters/native-codex-launch.js']!, modules['adapters/response-urls.js']!, modules['adapters/native-codex-host-evidence.js']!, modules['adapters/native-tooling-hook-trust.js']!, modules['adapters/native-codex-manifest.js']!, modules['transports/native-codex-runtime.js']!, modules['agent-compatibility/service.js']!, modules['agent-compatibility/manifest.js']!, modules['agent-compatibility/store.js']!, modules['transports/native-launch-error.js']!, ...(process.stockOmx === undefined ? [] : [modules['adapters/stock-omx-bootstrap-hook.js']!, ...hostFileParts('stock-codex-configured', process.stockOmx.codexConfiguredProgram)])];
    dependency.reconciliation = [modules['transports/codex-agent.js']!, modules['transports/native-answer-binding.js']!, modules['transports/codex-preflight.js']!];
    dependency.hostBridge = [{ label: 'verified-host-bridge', value: this.bridgeIdentity }, modules['adapters/native-codex-host-evidence.js']!, modules['adapters/host-runtime.js']!, ...artifactParts('host-holder', holder)];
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
    manifestContext.configLayers = [metadataPart('effective-config-layers', configEvidence)];
    manifestContext.cwd = [{ label: 'effective-cwd', value: context.cwd }];
    manifestContext.projectTrust = [metadataPart('effective-project-trust', configEvidence)];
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
