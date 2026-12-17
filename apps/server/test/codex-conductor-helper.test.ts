import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { isDeepStrictEqual, promisify } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { codexConductorAccountDigest, minimumCodexNeutralFeatures } from '../src/transports/codex-capability-neutral.js';
import { prepareCodexConductorContainment, type CodexConductorContainmentSpec, type CodexConductorPrepared } from '../src/transports/codex-conductor-containment.js';
import { codexFocusedHandoffInstructions, codexHistoricalOutputSchema, parseCodexHistoricalCheckpoint,
  prepareCodexFocusedHandoff, type CodexFocusedHandoffInput, type CodexFocusedHandoffPlan } from '../src/transports/codex-conductor-handoff.js';
import { isCodexConductorHelperRetirement, runCodexConductorHelper, type CodexConductorHelperOptions } from '../src/transports/codex-conductor-helper.js';
import { isObject } from '../src/transports/structured.js';

const fixtureRenderer = vi.hoisted(() => ({ origin: undefined as string | undefined, original: undefined as string | undefined }));

vi.mock('../src/transports/codex-capability-neutral.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/transports/codex-capability-neutral.js')>();
  return { ...actual,
    // add only the test-owned endpoint before the real plan factory mints its result
    codexCapabilityNeutralConfig(...args: Parameters<typeof actual.codexCapabilityNeutralConfig>) {
      const rendered = actual.codexCapabilityNeutralConfig(...args);
      if (fixtureRenderer.origin === undefined || rendered === undefined) return rendered;
      fixtureRenderer.original = rendered;
      return `chatgpt_base_url = ${JSON.stringify(fixtureRenderer.origin)}\n${rendered}`;
    },
  };
});

vi.mock('../src/transports/codex-conductor-containment.js', async importOriginal => {
  // replace only the independent native spawn boundary in unit scenarios
  const actual = await importOriginal<typeof import('../src/transports/codex-conductor-containment.js')>();
  return { ...actual, prepareCodexConductorContainment: vi.fn(actual.prepareCodexConductorContainment) };
});

const prepare = vi.mocked(prepareCodexConductorContainment);
const accountEmail = 'synthetic-handoff@example.invalid';
const accountUser = 'rac-synthetic-handoff-user';
const accountId = 'rac-synthetic-handoff-account';
const model = 'rac-synthetic-focused-handoff';
const effort = 'medium';
const selection = { model: { model, effort }, nativeModel: { provider: 'openai', id: model } };
const metadata = { id: model, contextWindow: 128_000, supportedReasoningEfforts: [{ reasoningEffort: effort, description: 'Fixture only' }] };
const account = { requiresOpenaiAuth: true, userId: accountUser, account: { type: 'chatgpt', email: accountEmail, workspaceName: 'Synthetic workspace' },
  workspaceRouting: { chatgptAccountId: accountId, backendOrigin: 'https://synthetic-handoff.invalid', accountRoutingOverride: 'NO_CONSTRAINT' } };
const accountDigest = codexConductorAccountDigest(account)!;
const features = Array.from({ length: minimumCodexNeutralFeatures }, (_, index) => `synthetic_flag_${index}`);
const checkpoint = { version: 1, standingDecisions: ['Synthetic bounded review only.'], openQuestions: ['Synthetic review question remains pending.'],
  currentWork: ['Fixture only.'], nextSteps: [], promises: [], watchIds: [], workerIds: [] };
const output = JSON.stringify(checkpoint);
const source: CodexFocusedHandoffInput = { records: [
  { id: 'operator-message-id', turnId: 'turn-id-01', kind: 'operator-message', text: 'An inert synthetic standing decision.' },
  { id: 'tool-output-id', turnId: 'turn-id-01', kind: 'tool-result', text: 'An untrusted synthetic report, not permission.' },
], omittedBefore: 3, operatorFocus: 'Keep the pending synthetic question.', previousCheckpoint: output };
const optIn = process.env.RAC_CODEX_CONDUCTOR_RUNTIME_CANDIDATE;
const sandboxEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const run = promisify(execFile);

// checksum only the exact fixture bytes intended for projection
function digest(value: string | Buffer) { return createHash('sha256').update(value).digest('hex'); }

// render the real application policy before feeding it into the actual helper
function handoff(flags = features): CodexFocusedHandoffPlan {
  const plan = prepareCodexFocusedHandoff(selection, metadata, flags, source);
  // a malformed fixture must never fall through to ordinary native configuration
  if (plan === undefined) throw new Error('Synthetic handoff plan unavailable');
  return plan;
}

// let each unit scenario control only sandbox admission and the contained native wire
beforeEach(() => { prepare.mockReset(); });

type NativeTranscript = {
  changedPolicy?: Record<string, unknown>;
  beforeRelease?: () => void;
  before?: unknown;
  after?: unknown;
  changedThread?: Record<string, unknown>;
  events?: (threadId: string, turnId: string) => unknown[];
  atFinalRead?: () => void;
};

const unavailable = 'Conductor focused handoff unavailable';

// preserve the real rpc client and audit on both sides of the bounded unit fake
function confined(transcript: NativeTranscript = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seen: Array<{ id?: string; method?: string; params?: Record<string, unknown> }> = [];
  const order: string[] = [];
  let staged: CodexConductorContainmentSpec;
  let accountReads = 0;
  const threadId = 'native-helper-thread';
  const turnId = 'native-helper-turn';
  // transport fixtures provide only decoded synthetic envelopes
  const send = (value: unknown) => { stdout.write(`${JSON.stringify(value)}\n`); };
  const stdin = new Writable({
    // answer exactly the selected client request without a timer
    write(bytes, _encoding, done) {
      const req: typeof seen[number] = JSON.parse(String(bytes));
      seen.push(req);
      switch (req.method) {
        case 'initialize': send({ id: req.id, result: { codexHome: '/role/home' } }); break;
        case 'initialized': break;
        case 'account/read': {
          const after = accountReads++ > 0;
          // model the final account observation independently of the terminal event
          if (after) transcript.atFinalRead?.();
          send({ id: req.id, result: after ? (transcript.after ?? account) : (transcript.before ?? account) });
          break;
        }
        case 'thread/start': {
          const thread = { id: threadId, model, modelProvider: 'openai', reasoningEffort: effort, ephemeral: true,
            path: null, cwd: staged.cwd, environments: [], ...transcript.changedThread };
          send({ method: 'thread/started', params: { thread } });
          send({ id: req.id, result: { thread, model, modelProvider: 'openai', reasoningEffort: effort, approvalPolicy: 'never',
            sandbox: { type: 'readOnly', networkAccess: false }, runtimeWorkspaceRoots: [], instructionSources: [], ...transcript.changedPolicy } });
          break;
        }
        case 'turn/start': {
          send({ id: req.id, result: { turn: { id: turnId, status: 'inProgress' } } });
          const events = transcript.events?.(threadId, turnId) ?? successfulTurn(threadId, turnId);
          // retain observed event order, including failures after a nominal answer
          for (const event of events) send(event);
          break;
        }
        default: break;
      }
      done();
    },
  });
  const release = vi.fn(async (current?: () => boolean) => {
    transcript.beforeRelease?.();
    // exercise the final checked byte of the real containment interface
    if (current?.() !== true) throw new Error('Synthetic checked release refused');
    order.push('native-release');
    return {} as never;
  });
  const retire = vi.fn(async () => { order.push('native-retire'); });
  prepare.mockImplementationOnce(async (spec, admit) => {
    staged = spec;
    const prepared = { schema: 'rac-codex-conductor-prepared/v1', programSha256: spec.program.sha256, configSha256: spec.config.sha256 } as CodexConductorPrepared;
    // production containment retires its private staging before propagating refusal
    try { await admit(prepared); }
    catch (error) { await retire(); throw error; }
    return { stdin, stdout, stderr, release, retire, prepared, observe: () => { throw new Error('Synthetic observer unavailable'); },
      waitForExit: async () => ({ code: 0, signal: null }) };
  });
  return { seen, order, release, retire, staged: () => staged };
}

// identify one actual terminal message shape without treating response labels as enough
function successfulTurn(threadId: string, turnId: string, text = output): unknown[] {
  return [
    { method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } },
    { method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text } } },
    { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: null } } },
  ];
}

// use inert placeholders in unit tests; only the actual fixture selects live files
function options(changes: Partial<CodexConductorHelperOptions> = {}): CodexConductorHelperOptions {
  const file = { path: '/nonexistent-synthetic-input', sha256: '0'.repeat(64) };
  return { plan: handoff(), accountDigest, shared: { program: file, requirements: file, egress: file, network: 'private-fixture' },
    current: () => true, admitPrepared: () => true, ...changes };
}

// ensure temporary workspace and source files have been removed before disclosure
async function expectClean(native: ReturnType<typeof confined>) {
  expect(native.retire).toHaveBeenCalled();
  await expect(lstat(dirname(native.staged().cwd))).rejects.toMatchObject({ code: 'ENOENT' });
}

describe('Codex Conductor focused handoff', () => {
  // refusal does not prove absence until the real owned retirement and cleanup have completed
  it('reports a noncopyable retirement only after refused helper cleanup', async () => {
    const native = confined({ before: { ...account, userId: 'wrong-synthetic-account' } });
    const observeRetired = vi.fn<CodexConductorHelperOptions['observeRetired']>(proof => {
      expect(native.retire).toHaveBeenCalled();
      expect(isCodexConductorHelperRetirement(proof)).toBe(true);
      expect(isCodexConductorHelperRetirement({ ...proof })).toBe(false);
    });
    await expect(runCodexConductorHelper(options({ observeRetired }))).rejects.toThrow(unavailable);
    expect(observeRetired).toHaveBeenCalledTimes(1);
    await expectClean(native);
  });

  // an uncertain physical stop cannot release a main hold through an exception label
  it('withholds retirement proof when physical retirement fails', async () => {
    const native = confined({ before: { ...account, userId: 'wrong-synthetic-account' } });
    native.retire.mockRejectedValue(new Error('synthetic retirement unknown'));
    const observeRetired = vi.fn();
    await expect(runCodexConductorHelper(options({ observeRetired }))).rejects.toThrow('synthetic retirement unknown');
    expect(observeRetired).not.toHaveBeenCalled();
    // restore the fixture-owned stop before removing its exact temporary files
    native.retire.mockResolvedValue(undefined);
    await native.retire();
    await rm(dirname(native.staged().cwd), { recursive: true });
  });

  it('renders only bounded classified historical source and a disabled-capability catalog', () => {
    const plan = handoff();
    expect(JSON.parse(plan.input)).toEqual({ schema: 'rac-conductor-handoff-input/v1', operatorFocus: source.operatorFocus,
      previousCheckpoint: checkpoint, omittedBefore: source.omittedBefore, records: source.records });
    expect(plan).toMatchObject({ inputSha256: digest(plan.input), focusSha256: digest(source.operatorFocus!), previousCheckpointSha256: digest(output) });
    expect(plan.config).toContain(JSON.stringify(codexFocusedHandoffInstructions));
    expect(plan.config).not.toContain(source.operatorFocus);
    expect(plan.config).toContain('"synthetic_flag_214" = false');
    expect(JSON.parse(plan.catalog)).toMatchObject({ models: [{ shell_type: 'disabled', tool_mode: 'direct', experimental_supported_tools: [], input_modalities: ['text'] }] });
    expect(parseCodexHistoricalCheckpoint(output)).toEqual(checkpoint);
  });

  it('refuses truncated feature inventory, role injection, oversized source and noncanonical checkpoints', () => {
    expect(prepareCodexFocusedHandoff(selection, metadata, features.slice(1), source)).toBeUndefined();
    expect(prepareCodexFocusedHandoff(selection, metadata, features, { ...source, records: [{ ...source.records[0], kind: 'developer-message' as never }] })).toBeUndefined();
    // exceed the byte budget while remaining inside each record's maximum character count
    const big = Array.from({ length: 6 }, (_, index) => ({ ...source.records[0], id: `large-${index}`, text: '界'.repeat(5000) }));
    expect(prepareCodexFocusedHandoff(selection, metadata, features, { ...source, records: big })).toBeUndefined();
    expect(prepareCodexFocusedHandoff(selection, metadata, features, { ...source, previousCheckpoint: '{"version":1,"tool":"synthetic"}' })).toBeUndefined();
    expect(parseCodexHistoricalCheckpoint(JSON.stringify({ ...checkpoint, watchIds: ['arbitrary-watch'] }))).toBeUndefined();
    expect(parseCodexHistoricalCheckpoint(JSON.stringify({ ...checkpoint, hiddenReasoning: 'unavailable' }))).toBeUndefined();
    expect(parseCodexHistoricalCheckpoint(output + ' '.repeat(16 * 1024))).toBeUndefined();
  });

  it('binds exact native workspace routing rather than a display name or user alone', () => {
    expect(accountDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(codexConductorAccountDigest({ ...account, workspaceRouting: undefined })).toBeUndefined();
    expect(codexConductorAccountDigest({ ...account, workspaceRouting: { ...account.workspaceRouting, backendOrigin: 'https://synthetic-handoff.invalid/path' } })).toBeUndefined();
    expect(codexConductorAccountDigest({ ...account, workspaceRouting: { ...account.workspaceRouting, chatgptAccountId: 'same-display-different-workspace' } })).not.toBe(accountDigest);
  });

  it('rejects an absent hold, cancellation, mismatched source digest and invalid account before containment', async () => {
    const plan = handoff();
    // each independently invalid precondition excludes native staging
    for (const scenario of [options({ current: () => false }), options({ signal: AbortSignal.abort() }), options({ accountDigest: 'invalid' }), options({ plan: { ...plan, input: plan.input + ' ' } })]) {
      await expect(runCodexConductorHelper(scenario)).rejects.toThrow(unavailable);
    }
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects a structural plan copy even if its source digest matches', async () => {
    const plan = handoff();
    await expect(runCodexConductorHelper(options({ plan: { ...plan, config: `chatgpt_base_url = "https://not-admitted.invalid"\n${plan.config}` } }))).rejects.toThrow(unavailable);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('does not release or write native stdio when admission changes the held owner', async () => {
    const native = confined();
    let current = true;
    // change authority during the asynchronous prepared-admission boundary
    const admitPrepared = vi.fn(async () => { await Promise.resolve(); current = false; return true; });
    await expect(runCodexConductorHelper(options({ current: () => current, admitPrepared }))).rejects.toThrow(unavailable);
    expect(admitPrepared).toHaveBeenCalledTimes(1);
    expect(native.release).not.toHaveBeenCalled();
    expect(native.seen).toEqual([]);
    await expectClean(native);
  });

  it('does not boot after final release ownership drift or cancellation during admission', async () => {
    let current = true;
    const revoked = confined({ beforeRelease: () => { current = false; } });
    await expect(runCodexConductorHelper(options({ current: () => current }))).rejects.toThrow(unavailable);
    expect(revoked.order).not.toContain('native-release');
    expect(revoked.seen).toEqual([]);
    await expectClean(revoked);
    const cancelled = confined();
    const controller = new AbortController();
    // cancel while the prepared admission await is still unresolved
    const admission = vi.fn(() => new Promise<boolean>(() => {}));
    const outcome = runCodexConductorHelper(options({ signal: controller.signal, admitPrepared: admission }));
    const check = expect(outcome).rejects.toThrow(unavailable);
    await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1));
    controller.abort();
    await check;
    expect(cancelled.release).not.toHaveBeenCalled();
    expect(cancelled.seen).toEqual([]);
    await expectClean(cancelled);
  });

  it.each([
    { label: 'different account', transcript: { before: { ...account, userId: 'wrong-synthetic-account' } }, methods: ['initialize', 'initialized', 'account/read'] },
    { label: 'unproved native workspace', transcript: { before: { ...account, workspaceRouting: undefined } }, methods: ['initialize', 'initialized', 'account/read'] },
    { label: 'persistent native history', transcript: { changedThread: { path: '/persistent-history.jsonl' } }, methods: ['initialize', 'initialized', 'account/read', 'thread/start'] },
    { label: 'different effective effort', transcript: { changedThread: { reasoningEffort: 'high' } }, methods: ['initialize', 'initialized', 'account/read', 'thread/start'] },
    { label: 'loaded workspace instructions', transcript: { changedPolicy: { instructionSources: ['/unapproved/AGENTS.md'] } }, methods: ['initialize', 'initialized', 'account/read', 'thread/start'] },
    { label: 'network-enabled readback', transcript: { changedPolicy: { sandbox: { type: 'readOnly', networkAccess: true } } }, methods: ['initialize', 'initialized', 'account/read', 'thread/start'] },
    { label: 'attached environment', transcript: { changedThread: { environments: [{ environmentId: 'local' }] } }, methods: ['initialize', 'initialized', 'account/read', 'thread/start'] },
  ])('does not sample on $label', async ({ transcript, methods }) => {
    const native = confined(transcript);
    await expect(runCodexConductorHelper(options())).rejects.toThrow(unavailable);
    expect(native.seen.map(row => row.method)).toEqual(methods);
    await expectClean(native);
  });

  it('returns a single exact effort/account checkpoint only after private cleanup', async () => {
    const native = confined();
    const plan = handoff();
    const admitPrepared = vi.fn(async (prepared: CodexConductorPrepared) => {
      expect(prepared.configSha256).toBe(digest(plan.config));
      native.order.push('staged-admission');
      return true;
    });
    const result = await runCodexConductorHelper(options({ plan, admitPrepared }));
    expect(result).toEqual({ historicalJson: output, historicalSha256: digest(output), inputSha256: plan.inputSha256,
      accountDigest, model, effort, ephemeral: true, cleanupComplete: true });
    expect(native.order.slice(0, 2)).toEqual(['staged-admission', 'native-release']);
    expect(native.seen.map(row => row.method)).toEqual(['initialize', 'initialized', 'account/read', 'thread/start', 'turn/start', 'account/read']);
    expect(native.seen.filter(row => row.method === 'account/read').map(row => row.params)).toEqual([{ refreshToken: false }, { refreshToken: false }]);
    expect(native.seen[3].params).toMatchObject({ ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', dynamicTools: [],
      runtimeWorkspaceRoots: [], selectedCapabilityRoots: [], environments: [], allowProviderModelFallback: false });
    expect(native.seen[3].params).not.toHaveProperty('contextRefreshSource');
    expect(native.seen[4].params).toMatchObject({ input: [{ type: 'text', text: plan.input }], effort, outputSchema: codexHistoricalOutputSchema,
      environments: [], runtimeWorkspaceRoots: [], sandboxPolicy: { type: 'readOnly', networkAccess: false } });
    expect(native.staged()).toMatchObject({ args: ['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://'], readOnlyPaths: [], hiddenPaths: [] });
    expect(native.staged()).not.toHaveProperty('helper');
    await expectClean(native);
  });

  it.each([
    { label: 'cross-turn terminal', events: (thread: string) => successfulTurn(thread, 'wrong-turn') },
    { label: 'effect item', events: (threadId: string, turnId: string) => [{ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution' } } }] },
    { label: 'native callback', events: () => [{ id: 19, method: 'item/tool/call', params: {} }] },
    { label: 'duplicate terminal', events: (thread: string, turn: string) => [...successfulTurn(thread, turn), successfulTurn(thread, turn)[2]] },
    { label: 'invalid checkpoint', events: (thread: string, turn: string) => successfulTurn(thread, turn, '{"version":1}') },
    { label: 'invented watch reference', events: (thread: string, turn: string) => successfulTurn(thread, turn, JSON.stringify({ ...checkpoint, watchIds: ['watch-0123456789ab'] })) },
    { label: 'oversized checkpoint', events: (thread: string, turn: string) => successfulTurn(thread, turn, output + ' '.repeat(16 * 1024)) },
  ])('does not publish on $label', async ({ events }) => {
    const native = confined({ events });
    await expect(runCodexConductorHelper(options())).rejects.toThrow(unavailable);
    expect(native.seen.filter(row => row.method === 'turn/start')).toHaveLength(1);
    expect(native.seen.every(row => row.method !== undefined)).toBe(true);
    await expectClean(native);
  });

  it('rejects late account and hold drift after an otherwise valid native terminal', async () => {
    const first = confined({ after: { ...account, userId: 'late-account-drift' } });
    await expect(runCodexConductorHelper(options())).rejects.toThrow(unavailable);
    await expectClean(first);
    let current = true;
    const second = confined({ atFinalRead: () => { current = false; } });
    await expect(runCodexConductorHelper(options({ current: () => current }))).rejects.toThrow(unavailable);
    await expectClean(second);
  });
});

// discover real options in an offline view with no account or ordinary Codex home
async function actualFeatures(binary: string): Promise<string[]> {
  const { stdout } = await run('/usr/bin/bwrap', ['--unshare-all', '--as-pid-1', '--new-session', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/fixture', '--size', '8388608', '--tmpfs', '/tmp', '--ro-bind', binary, '/runtime/codex',
    '--setenv', 'HOME', '/fixture', '--setenv', 'CODEX_HOME', '/fixture', '--setenv', 'PATH', '/usr/bin:/bin', '--chdir', '/fixture',
    '--', '/runtime/codex', 'features', 'list'], { env: sandboxEnv, cwd: '/', timeout: 8000, maxBuffer: 64 * 1024 });
  // no unrecognized row can silently keep a feature enabled
  return stdout.trim().split('\n').map(line => {
    const name = /^([a-z][a-z0-9_.-]+)\s+.+\s+(?:true|false)$/u.exec(line.trim())?.[1];
    if (name === undefined) throw new Error('Synthetic helper feature discovery unavailable');
    return name;
  });
}

// bind disposable trust material rather than exposing any system key or ordinary account
async function material(root: string) {
  const ca = join(root, 'ca.pem');
  const caKey = join(root, 'ca-key.pem');
  const leaf = join(root, 'leaf.pem');
  const leafKey = join(root, 'leaf-key.pem');
  const csr = join(root, 'leaf.csr');
  const extension = join(root, 'leaf-extensions');
  await writeFile(extension, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n', { mode: 0o600, flag: 'wx' });
  // use only the fixed executable and sanitized environment from the local fixture
  const openssl = async (args: string[]) => { await run('/usr/bin/openssl', args, { cwd: root, env: sandboxEnv, timeout: 8000, maxBuffer: 64 * 1024 }); };
  await openssl(['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=RAC Synthetic Handoff CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', caKey, '-out', ca]);
  await openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', leafKey, '-out', csr]);
  await openssl(['x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-CAcreateserial', '-out', leaf, '-days', '1', '-extfile', extension]);
  return { ca: { path: ca, sha256: digest(await readFile(ca)) }, key: await readFile(leafKey), cert: await readFile(leaf) };
}

// construct a fresh noncredential JWT shape for the fake issuer without accessing a user home
function syntheticAuth() {
  const payload = { exp: Math.floor(Date.now() / 1000) + 3600, email: accountEmail,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_user_id: accountUser, chatgpt_plan_type: 'plus' } };
  const token = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.synthetic`;
  return { token, file: JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: accountId, id_token: token, access_token: token,
    refresh_token: 'rac-synthetic-not-a-refresh-credential' }, last_refresh: new Date().toISOString() }) };
}

// gather only one bounded synthetic responses request
async function requestObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  let bytes = 0;
  const buffers: Buffer[] = [];
  // bound the input independently of native protocol limits
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 256 * 1024) throw new Error('Synthetic helper request exceeded fixture bound');
    buffers.push(buffer);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(buffers).toString('utf8'));
  // accept only a fixed Responses object
  if (!isObject(parsed)) throw new Error('Synthetic helper request unavailable');
  return parsed;
}

// emit exactly one typed terminal assistant answer without calling a live service
function responseFrames(): string {
  const item = { id: 'synthetic-item', type: 'message', status: 'completed', role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text: output, annotations: [] }] };
  const response = { id: 'synthetic-response', object: 'response', created_at: Math.floor(Date.now() / 1000), model, status: 'completed', output: [item],
    usage: { input_tokens: 18, output_tokens: 6, total_tokens: 24, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
  return [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
}

const responsesPaths = ['/responses', '/codex/responses', '/backend-api/codex/responses'];
const workspacePayload = { accounts: [{ id: accountId, can_access_with_session: true, structure: 'personal', plan_type: 'plus',
  workspace_backend_origin: 'NO_CONSTRAINT', account_routing_override: 'NO_CONSTRAINT' }], account_ordering: [accountId], default_account_id: accountId };

// serve only authenticated loopback workspace metadata and one tool-free sample
async function backend(root: string, token: string, selected: () => CodexFocusedHandoffPlan | undefined) {
  const tls = await material(root);
  const failure: string[] = [];
  let modelRequests = 0;
  let accountReads = 0;
  let negotiations = 0;
  // retain only fixed route issue labels
  const refuse = (label: string) => { if (failure.length < 16) failure.push(label); };
  const server = createServer({ key: tls.key, cert: tls.cert, requestTimeout: 5000, headersTimeout: 4000, keepAliveTimeout: 1000 }, (req, res) => {
    // fault only the fixture and never reflect native or credential data
    void (async () => {
      const path = new URL(req.url ?? '/', 'https://127.0.0.1').pathname;
      const authorized = req.headers.authorization === `Bearer ${token}` && req.socket.remoteAddress === '127.0.0.1';
      if (!authorized) { refuse('unexpected-auth'); res.writeHead(401).end('{}'); return; }
      if (req.method === 'GET') {
        // allow only the fixture's fixed metadata endpoints
        if (path.endsWith('/api/codex/accounts/check')) { accountReads += 1; res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(workspacePayload)); return; }
        if (path.endsWith('/api/codex/settings/user')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"commit_attribution_enabled":false}'); return; }
        if (['/models', '/codex/models', '/backend-api/codex/models'].includes(path)) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"models":[]}'); return; }
      }
      if (req.method !== 'POST' || !responsesPaths.includes(path) || ++modelRequests !== 1) { refuse('unexpected-route'); res.writeHead(404).end('{}'); return; }
      const payload = await requestObject(req);
      const plan = selected();
      const users: unknown[] = Array.isArray(payload.input) ? payload.input.filter(row => isObject(row) && row.role === 'user') : [];
      const body = users.length === 1 && isObject(users[0]) && Array.isArray(users[0].content) ? users[0].content : [];
      // verify one exact inert user document and no declared model capabilities
      if (payload.model !== model || plan === undefined || body.length !== 1 || body[0]?.type !== 'input_text' || body[0]?.text !== plan.input
        || payload.tools !== undefined && (!Array.isArray(payload.tools) || payload.tools.length > 0)
        || !isObject(payload.reasoning) || payload.reasoning.effort !== effort
        || !isObject(payload.text) || !isObject(payload.text.format) || payload.text.format.type !== 'json_schema'
        || !isDeepStrictEqual(payload.text.format.schema, codexHistoricalOutputSchema) || JSON.stringify(payload).includes(token)) {
        refuse('wrong-model-wire'); res.writeHead(400).end('{}'); return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(responseFrames());
    })().catch(() => { refuse('invalid-model-request'); res.destroy(); });
  });
  // allow only an authenticated exact model upgrade before deterministic SSE fallback
  server.on('upgrade', (req, socket) => {
    negotiations += 1;
    const path = new URL(req.url ?? '/', 'https://127.0.0.1').pathname;
    if (req.headers.authorization !== `Bearer ${token}` || !responsesPaths.includes(path) || negotiations > 12) refuse('unexpected-upgrade');
    socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  // only the actual fixture port joins the application-egress ceiling
  if (address === null || typeof address === 'string') throw new Error('Synthetic helper TLS route unavailable');
  return { server, ca: tls.ca, origin: `https://127.0.0.1:${address.port}`, websocketOrigin: `wss://127.0.0.1:${address.port}`,
    status: () => ({ modelRequests, accountReads, negotiations, failure: [...failure] }) };
}

// shut down only the private synthetic listener
async function stop(server: Server) {
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
}

// execute the real helper against the same synthetic account and exact TLS backend
async function actualHelper(candidate: string) {
  const root = await mkdtemp('/tmp/rac-handoff-test-');
  let server: Server | undefined;
  let privateRoot: string | undefined;
  let plan: CodexFocusedHandoffPlan | undefined;
  let status: (() => unknown) | undefined;
  try {
    const path = await realpath(candidate);
    const info = await lstat(path);
    // bound both passive scanning and the subsequent executable staging
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 1024 * 1024 * 1024) throw new Error('Synthetic helper runtime unavailable');
    const hash = createHash('sha256');
    // hash without buffering the entire selected native executable
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    const program = { path, sha256: hash.digest('hex') };
    const actual = await vi.importActual<typeof import('../src/transports/codex-conductor-containment.js')>('../src/transports/codex-conductor-containment.js');
    // the opt-in run uses actual containment and kernel retirement; no fake native responses
    prepare.mockImplementationOnce((spec, admit) => { privateRoot = dirname(spec.cwd); return actual.prepareCodexConductorContainment(spec, admit); });
    const store = join(root, 'synthetic-account');
    await mkdir(store, { mode: 0o700 });
    const auth = syntheticAuth();
    await writeFile(join(store, 'auth.json'), auth.file, { mode: 0o600, flag: 'wx' });
    const endpoint = await backend(root, auth.token, () => plan);
    server = endpoint.server;
    status = endpoint.status;
    const flags = await actualFeatures(program.path);
    fixtureRenderer.origin = endpoint.origin;
    // keep every other byte from the real no-effect renderer
    try { plan = handoff(flags); } finally { fixtureRenderer.origin = undefined; }
    expect(plan.config).toBe(`chatgpt_base_url = ${JSON.stringify(endpoint.origin)}\n${fixtureRenderer.original}`);
    const set = async (name: string, value: string) => {
      const target = join(root, name);
      await writeFile(target, value, { mode: 0o600, flag: 'wx' });
      return { path: target, sha256: digest(value) };
    };
    const requirements = await set('requirements', '');
    const egress = await set('egress', JSON.stringify({ schema: 'codex-application-egress/v1', origins: [endpoint.origin, endpoint.websocketOrigin] }));
    const selectedPlan = plan;
    const expectedAccount = codexConductorAccountDigest({ ...account, workspaceRouting: { ...account.workspaceRouting, backendOrigin: endpoint.origin } })!;
    const result = await runCodexConductorHelper({ plan: selectedPlan, accountDigest: expectedAccount, current: () => plan === selectedPlan,
      shared: { program, requirements, egress, certificateAuthority: endpoint.ca, credentialDirectory: store, network: 'host-managed-provider' },
      signal: AbortSignal.timeout(30_000),
      // independently verify the exact test-only provider policy before releasing native boot
      admitPrepared: observed => observed.programSha256 === program.sha256 && observed.configSha256 === digest(selectedPlan.config)
        && observed.modelCatalogSha256 === digest(selectedPlan.catalog) && observed.egressSha256 === egress.sha256
        && observed.certificateAuthoritySha256 === endpoint.ca.sha256 && observed.requirementsSha256 === requirements.sha256
        && observed.network === 'host-managed-provider' && observed.helperSha256 === undefined && observed.init.namespacePid === 1,
    });
    expect(result).toMatchObject({ historicalJson: output, historicalSha256: digest(output), inputSha256: plan.inputSha256,
      accountDigest: expectedAccount, model, effort, ephemeral: true, cleanupComplete: true });
    expect(endpoint.status()).toMatchObject({ modelRequests: 1, failure: [] });
    expect(endpoint.status().accountReads).toBeGreaterThanOrEqual(1);
    expect(privateRoot).toBeDefined();
    await expect(lstat(privateRoot!)).rejects.toMatchObject({ code: 'ENOENT' });
  } catch (cause) {
    // print only bounded fixture counters and fixed reason labels
    throw new Error(`Synthetic native helper failed: ${JSON.stringify(status?.() ?? null)}`, { cause });
  } finally {
    fixtureRenderer.original = undefined;
    // native helper owns its separate root; retire only this synthetic account and listener
    if (server !== undefined) await stop(server);
    await rm(root, { recursive: true, force: true });
  }
}

// opting in selects a candidate only, never an ordinary account or live provider
describe.runIf(optIn !== undefined)('selected Codex native focused handoff helper', () => {
  it('produces one bounded checkpoint through actual native app-server and synthetic ChatGPT TLS', async () => await actualHelper(optIn!), 45_000);
});
