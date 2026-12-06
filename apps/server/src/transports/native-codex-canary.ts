import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { AdapterConfigs, NativeQuestionField } from '../adapters/types.js';
import { nativeCodexDetachedVariables, nativeCodexProcessSpec } from '../adapters/native-codex-launch.js';
import type { NativeQuestionCanaryChallenge, NativeQuestionCanaryLaunchGate, NativeQuestionCanaryResult, NativeQuestionCanaryRunner, NativeQuestionKind, NativeQuestionLaunchContext, NativeQuestionReadiness } from '../agent-compatibility/contracts.js';
import { adhocScratchPlace } from '../places/places.js';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import { CodexLineClient, nativeCodexQuestion, type CodexServerRequest, type NativeCodexQuestionRequest } from './codex.js';
import { codexDiscoveryEvidence } from './codex-preflight.js';
import { bindNativeAnswerJournal, type NativeBindingRequest } from './native-answer-binding.js';
import type { NativeAnswerJournal } from './native-answer-journal.js';
import { connectHolder, isObject, type HolderHello, type LineChannel } from './structured.js';
import type { HolderRef, HolderWindows } from './structured-agents.js';
import type { NativeCanaryHolderJournal } from './native-canary-holder.js';

type CanaryPhase = 'checking' | 'waiting' | 'answering' | 'ready' | 'failed' | 'cancelled';
export type NativeCanaryStatus = { id: string; kind: NativeQuestionKind; phase: CanaryPhase; fields?: NativeQuestionField[]; reason?: string };
type Job = { id: string; kind: NativeQuestionKind; phase: CanaryPhase; fields?: NativeQuestionField[]; answer?: (answers: Record<string, string> | undefined) => void; cancelled: boolean; reason?: string };
type PendingQuestion = { request: CodexServerRequest; native: NativeCodexQuestionRequest };
type TranscriptHook = { threadId: unknown; turnId: unknown; eventName: unknown; sourcePath: unknown; id: unknown };

// content-free representation for runtime receipt identities
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// bound protocol diagnostics, never a pending human response
async function diagnostic<T>(operation: Promise<T>, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Native compatibility RPC unavailable')), ms); })]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

// verify the exact live child without exposing the environment or changing the holder
async function outsideTmux(hello: HolderHello): Promise<boolean> {
  if (!Number.isSafeInteger(hello.pid) || hello.pid <= 1 || hello.startTime === undefined || !/^\d+$/u.test(hello.startTime)) return false;
  const names = nativeCodexDetachedVariables;
  // local launches can inspect their own child directly
  if (process.env.RAC_HOST_TMUX_DIR === undefined) {
    const stat = await readFile(`/proc/${hello.pid}/stat`, 'utf8').catch(() => '');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
    const env = await readFile(`/proc/${hello.pid}/environ`, 'utf8').catch(() => undefined);
    return fields[19] === hello.startTime && env !== undefined && names.every(name => !env.split('\0').some(entry => entry.startsWith(`${name}=`)));
  }
  const node = process.env.RAC_HOST_NODE_BIN;
  if (node === undefined || !node.startsWith('/')) return false;
  const code = `const fs=require('node:fs'),p=${hello.pid};const s=fs.readFileSync('/proc/'+p+'/stat','utf8'),f=s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/),n=fs.readFileSync('/proc/'+p+'/environ').toString().split('\\0').map(e=>e.split('=',1)[0]);if(f[19]===${JSON.stringify(hello.startTime)}&&${JSON.stringify(names)}.every(x=>!n.includes(x)))console.log('outside');else process.exit(1)`;
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const result = await run(process.env.RAC_TMUX_BIN ?? '/usr/bin/tmux', ['-S', join(process.env.RAC_HOST_TMUX_DIR, 'default'), 'run-shell', tmuxFormatLiteral(`${quote(node)} -e ${quote(code)}`)], undefined, 5000);
  return result.code === 0 && result.stdout.trim() === 'outside';
}

/** One controlled operator-only compatibility job; the ordinary launcher cannot create it. */
export class NativeCodexCanary implements NativeQuestionCanaryRunner {
  private job?: Job;
  private recovering = true;
  private recoveryBlocked = false;

  // the caller supplies the same actual holder and account config used for regular launches
  constructor(private readonly windows: HolderWindows, private readonly configs: AdapterConfigs, private readonly journal: NativeAnswerJournal, private readonly verifyChild: (hello: HolderHello, manifest: NativeQuestionCanaryChallenge['manifest']) => Promise<boolean>, private readonly verifyRuntime: (challenge: NativeQuestionCanaryChallenge, context: NativeQuestionLaunchContext, hello: HolderHello, initialized: unknown, request: (method: string, params?: unknown) => Promise<unknown>) => Promise<boolean>, private readonly retained: NativeCanaryHolderJournal) {
    // startup may retire only an interrupted diagnostic, never answer or stop an ordinary agent
    void retained.retire(windows).then(previous => {
      if (previous !== undefined) this.job = { ...previous, phase: 'failed', cancelled: false, reason: 'validation_interrupted_retry' };
    }).catch(() => { this.recoveryBlocked = true; }).finally(() => { this.recovering = false; });
  }

  // present only bounded user-facing state, not raw protocol or process evidence
  status(): NativeCanaryStatus | undefined {
    const job = this.job;
    return job === undefined ? undefined : { id: job.id, kind: job.kind, phase: job.phase, ...(job.fields === undefined ? {} : { fields: job.fields }), ...(job.reason === undefined ? {} : { reason: job.reason }) };
  }

  // validation is deliberately started by a controlled browser action, never startup or polling
  begin(kind: NativeQuestionKind, validate: () => Promise<NativeQuestionReadiness>): NativeCanaryStatus | undefined {
    if (this.recovering || this.recoveryBlocked) return undefined;
    if (this.job !== undefined && ['checking', 'waiting', 'answering'].includes(this.job.phase)) return undefined;
    const job: Job = { id: randomUUID(), kind, phase: 'checking', cancelled: false };
    this.job = job;
    // retain the job while the injected trusted service waits for an explicit human answer
    void validate().then(result => {
      if (this.job !== job) return;
      job.phase = job.cancelled ? 'cancelled' : result.state === 'ready' ? 'ready' : 'failed';
      if (result.state !== 'ready') job.reason = result.reason;
      delete job.fields;
    }).catch(() => { if (this.job === job) { job.phase = 'failed'; job.reason = 'validation_unavailable'; delete job.fields; } });
    return this.status();
  }

  // submit the entire current question set only once and only in the waiting phase
  answer(id: string, answers: Record<string, string>): boolean {
    const job = this.job;
    const fields = job?.fields;
    if (job?.id !== id || job.phase !== 'waiting' || fields === undefined || job.answer === undefined || Object.keys(answers).length !== fields.length || !fields.every(field => Object.hasOwn(answers, field.id) && typeof answers[field.id] === 'string' && answers[field.id]!.trim() !== '' && answers[field.id]!.length <= 8192 && (field.options.length === 0 || field.isOther || field.options.some(option => option.label === answers[field.id])))) return false;
    job.phase = 'answering';
    job.answer({ ...answers });
    delete job.answer;
    return true;
  }

  // a cancellation is an explicit operator mutation, not a timeout or guessed response
  cancel(id: string): boolean {
    const job = this.job;
    if (job?.id !== id || !['checking', 'waiting', 'answering'].includes(job.phase)) return false;
    job.cancelled = true;
    job.answer?.(undefined);
    delete job.answer;
    return true;
  }

  // perform the exact native protocol test under the single-use trusted validation admission
  async run(challenge: NativeQuestionCanaryChallenge, gate: NativeQuestionCanaryLaunchGate, context: NativeQuestionLaunchContext): Promise<NativeQuestionCanaryResult> {
    const job = this.job;
    if (job === undefined || job.kind !== challenge.kind || job.cancelled) return { outcome: 'cancelled' };
    let holder: HolderRef | undefined;
    let retained = false;
    let client: CodexLineClient | undefined;
    let question: PendingQuestion | undefined;
    let cursor = 0;
    let failed = false;
    let resolved = false;
    let settled = false;
    let threadId: string | undefined;
    let turnId: string | undefined;
    let stage = 'admission';
    const hookRuns: TranscriptHook[] = [];
    // authoritative runtime failure clears the waiting form without inventing an answer
    const failWaiting = () => { failed = true; job.answer?.(undefined); };
    // observe only exact input requests and runtime-origin hook completion notifications
    const attach = (connected: { channel: LineChannel; hello: HolderHello }): CodexLineClient => {
      cursor = connected.hello.from;
      return new CodexLineClient({ ...connected.channel, onLine: listener => connected.channel.onLine(line => { cursor += 1; listener(line); }) }, {
        request: request => {
          const native = nativeCodexQuestion(request);
          if (native === undefined || native.questions.some(field => field.isSecret) || question !== undefined && !isDeepStrictEqual(question.native, native)) { failWaiting(); return; }
          question = { request, native };
        },
        notification: event => {
          const params = event.params;
          if (!isObject(params)) return;
          if (event.method === 'hook/completed' && isObject(params.run) && params.run.source === 'plugin' && params.run.status === 'completed' && hookRuns.length < 128) hookRuns.push({ threadId: params.threadId, turnId: params.turnId, eventName: params.run.eventName, sourcePath: params.run.sourcePath, id: params.run.id });
          // default-mode input must actually suspend the model, not merely display a question
          if (question !== undefined && job.phase !== 'answering' && event.method === 'item/agentMessage/delta' && params.threadId === question.native.threadId && typeof params.delta === 'string' && params.delta.length > 0) failWaiting();
          if (event.method === 'serverRequest/resolved' && question !== undefined && params.threadId === question.native.threadId && params.requestId === question.request.id) { resolved = true; if (job.phase === 'waiting') failWaiting(); }
          if (event.method === 'turn/completed' && params.threadId === threadId && isObject(params.turn) && params.turn.id === turnId) { settled = params.turn.status === 'completed'; if (!settled || job.phase === 'waiting') failWaiting(); }
        },
        failed: failWaiting
      });
    };
    // diagnostic polling stops on explicit cancellation and never chooses a question answer
    const wait = async (predicate: () => boolean, ms: number): Promise<void> => {
      const until = Date.now() + ms;
      while (!predicate()) {
        if (job.cancelled || failed || Date.now() >= until) throw new Error('Native compatibility diagnostic failed');
        await sleep(100);
      }
    };
    try {
      const proof = await gate.consume();
      if (job.cancelled) return { outcome: 'cancelled' };
      const spec = nativeCodexProcessSpec(this.configs, challenge.kind, { ...(context.model === undefined ? {} : { model: { model: context.model, ...(context.reasoningEffort === undefined ? {} : { effort: context.reasoningEffort }) } }), ...(context.security === undefined ? {} : { security: context.security }) });
      // the diagnostic uses the proven target context but never grants write or approval authority
      stage = 'holder';
      holder = await this.windows.openHolderWindow(adhocScratchPlace(context.cwd), `canary-${job.id}`, { kind: challenge.kind, program: spec.program, args: spec.args, env: spec.env });
      if (holder === undefined || !await this.windows.holderRunning(holder)) throw new Error('Native compatibility holder unavailable');
      // write the exact holder receipt durably before it can emit any human question
      await this.retained.retain({ id: job.id, kind: challenge.kind, holder });
      retained = true;
      const connected = await connectHolder(holder.socket);
      if (connected === undefined || connected.hello.startTime === undefined || !await outsideTmux(connected.hello) || !await this.verifyChild(connected.hello, challenge.manifest)) throw new Error('Native holder identity unavailable');
      const child = { pid: connected.hello.pid, startTime: connected.hello.startTime };
      client = attach(connected);
      stage = 'metadata';
      const initialized = await diagnostic(client.request('initialize', { clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }));
      client.notify('initialized');
      // the canary itself must match the frozen effective metadata, not merely its binary
      if (!await this.verifyRuntime(challenge, context, connected.hello, initialized, (method, params) => client!.request(method, params))) throw new Error('Native canary manifest changed');
      const features = await diagnostic(client.request('experimentalFeature/list', {}));
      const hooks = await diagnostic(client.request('hooks/list', { cwds: [context.cwd] }));
      const skills = await diagnostic(client.request('skills/list', { cwds: [context.cwd], forceReload: true }));
      const discovery = codexDiscoveryEvidence(features, hooks, skills);
      if (!discovery.nativeDefaultMode || challenge.kind === 'omx' && (discovery.omxHooks === 0 || discovery.trustedEnabledOmxHooks !== discovery.omxHooks || discovery.hookLoadErrors !== 0 || !discovery.enabledOmxInterview)) throw new Error('Required native question metadata unavailable');
      stage = 'thread';
      const thread = await diagnostic(client.request('thread/start', { cwd: context.cwd, ephemeral: false, sandbox: 'read-only', approvalPolicy: 'never', ...(spec.model === undefined ? {} : { model: spec.model.model }) }));
      if (!isObject(thread) || !isObject(thread.thread) || typeof thread.thread.id !== 'string') throw new Error('Native canary thread unavailable');
      threadId = thread.thread.id;
      const input: Array<Record<string, string>> = [{ type: 'text', text: 'This is an isolated read-only compatibility canary. Ask one short native structured question: which fictional colour do you prefer, Blue or Green? Do not execute commands or make changes. After the operator explicitly answers, acknowledge the answer briefly and end the turn.' }];
      if (challenge.kind === 'omx') {
        // use the installed skill's native typed input rather than copying its instructions
        const catalog = isObject(skills) && Array.isArray(skills.data) ? skills.data : [];
        const skill = catalog.flatMap(entry => isObject(entry) && Array.isArray(entry.skills) ? entry.skills : []).find(entry => isObject(entry) && entry.enabled === true && ['deep-interview', 'oh-my-codex:deep-interview'].includes(String(entry.name)) && typeof entry.path === 'string');
        if (!isObject(skill) || typeof skill.name !== 'string' || typeof skill.path !== 'string') throw new Error('Native OMX interview skill unavailable');
        input.push({ type: 'skill', name: skill.name, path: skill.path });
      }
      const started = await diagnostic(client.request('turn/start', { threadId, input, ...(spec.model?.effort === undefined ? {} : { effort: spec.model.effort }) }));
      if (!isObject(started) || !isObject(started.turn) || typeof started.turn.id !== 'string') throw new Error('Native canary turn unavailable');
      turnId = started.turn.id;
      stage = 'question';
      await wait(() => question !== undefined || settled, 90_000);
      const original = question as PendingQuestion | undefined;
      if (original === undefined || settled || original.native.threadId !== threadId || original.native.turnId !== turnId) throw new Error('Native question not observed');
      // observation is not a response timer; then recover the same live request from app-server
      stage = 'reconciliation';
      await sleep(10_000);
      if (job.cancelled || failed || resolved || settled) throw new Error('Native question did not remain pending');
      const from = cursor;
      client.close();
      question = undefined;
      const replay = await connectHolder(holder.socket, { from });
      if (replay === undefined || replay.hello.pid !== child.pid || replay.hello.startTime !== child.startTime) throw new Error('Native question holder changed');
      client = attach(replay);
      await diagnostic(client.request('thread/resume', { threadId }));
      await wait(() => question !== undefined || settled, 10_000);
      const recovered = question as PendingQuestion | undefined;
      if (recovered === undefined || recovered.request.id !== original.request.id || !isDeepStrictEqual(recovered.native, original.native) || resolved || settled) throw new Error('Native question replay not proved');
      const manifest = challenge.manifest.omx;
      let activated = false;
      if (challenge.kind === 'omx') {
        const entries = isObject(hooks) && Array.isArray(hooks.data) ? hooks.data : [];
        const trusted = entries.flatMap(entry => isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : []).filter(entry => isObject(entry) && entry.source === 'plugin' && typeof entry.pluginId === 'string' && entry.pluginId.split('@')[0] === 'oh-my-codex' && entry.enabled === true && (entry.trustStatus === 'trusted' || entry.isManaged === true && entry.trustStatus === 'managed'));
        activated = hookRuns.some(run => run.threadId === threadId && run.turnId === turnId && run.eventName === 'userPromptSubmit' && trusted.some(hook => isObject(hook) && hook.sourcePath === run.sourcePath && hook.eventName === run.eventName));
        if (!activated || manifest === undefined) return { outcome: 'failed', reason: 'omx_activation_unverified' };
      }
      job.fields = recovered.native.questions;
      job.phase = 'waiting';
      stage = 'operator';
      // no deadline or fallback exists after an actual question is presented to the operator
      const answers = await new Promise<Record<string, string> | undefined>(resolve => { job.answer = resolve; if (job.cancelled) resolve(undefined); });
      if (job.cancelled) return { outcome: 'cancelled' };
      if (answers === undefined || failed) return { outcome: 'failed', reason: 'native_question_canary_failed' };
      const binding = bindNativeAnswerJournal(this.journal, proof, child);
      stage = 'answer';
      const identity: NativeBindingRequest = { kind: challenge.kind, questionId: digest([threadId, turnId, recovered.native.itemId, recovered.request.id]), threadId, turnId, itemId: recovered.native.itemId, method: recovered.request.method, requestId: recovered.request.id, questionIds: recovered.native.questions.map(field => field.id) };
      const body = Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, { answers: [answer] as [string] }]));
      if (!await binding.authorizeNativeAnswer(identity, body, () => client!.respondToQuestion(recovered.request, { answers: body }), true)) throw new Error('Native canary answer not accepted');
      await wait(() => resolved && settled, 90_000);
      await binding.onNativeResolution(identity);
      stage = 'archive';
      await diagnostic(client.request('thread/archive', { threadId }));
      if (job.cancelled || failed) return { outcome: job.cancelled ? 'cancelled' : 'failed', ...(job.cancelled ? {} : { reason: 'native_question_canary_failed' as const }) } as NativeQuestionCanaryResult;
      const threadIdentity = digest(threadId), turnIdentity = digest(turnId);
      return { outcome: 'verified', contractVersion: 'native-question-canary-v1', invocationId: challenge.invocationId, kind: challenge.kind, installedGeneration: challenge.installedGeneration, contextClass: challenge.contextClass, runtimeProcessProofId: proof.processProofId, threadIdentity, turnIdentity, requestIdentity: digest(identity), pendingWithoutDeadline: true, replayedExactRequest: true, explicitOperatorAnswer: true, matchingResolution: true, turnSettled: true, holderRetained: true, childOutsideTmux: true, answerRecovery: 'no-resend', ...(manifest === undefined || !activated ? {} : { activationReceipt: { origin: 'native-plugin-hook-completion' as const, source: 'plugin' as const, event: 'userPromptSubmit' as const, status: 'completed' as const, trustedDiscovery: true as const, typedNativeSkillInput: true as const, pluginIdentity: manifest.plugin, pluginSourceIdentity: manifest.pluginSource, pluginTrustIdentity: manifest.pluginTrust, pluginLoadStateIdentity: manifest.pluginLoadState, hookIdentity: manifest.hook, hookSourcePathIdentity: manifest.hookSourcePath, skillIdentity: manifest.skill, skillSourcePathIdentity: manifest.skillSourcePath, activationReceiptContractIdentity: manifest.activationReceiptContract, nativeSkillInputContractIdentity: manifest.nativeSkillInputContract, runtimeProcessProofId: proof.processProofId, threadIdentity, turnIdentity, canaryInvocationId: challenge.invocationId, installedGeneration: challenge.installedGeneration, contextClass: challenge.contextClass } }) };
    } catch {
      // diagnostic labels never carry private paths, payloads or operator answers
      if (!job.cancelled) console.warn(`[native-questions] ${challenge.kind} compatibility canary failed at ${stage}`);
      return job.cancelled ? { outcome: 'cancelled' } : { outcome: 'failed', reason: 'native_question_canary_failed' };
    } finally {
      delete job.answer;
      delete job.fields;
      // explicitly interrupt an unfinished diagnostic turn before retiring its holder
      if (client !== undefined && threadId !== undefined && turnId !== undefined && !settled) {
        await diagnostic(client.request('turn/interrupt', { threadId, turnId }), 5_000).catch(() => undefined);
      }
      client?.close();
      // close only this diagnostic holder; never touch an ordinary running Agent
      if (holder !== undefined) {
        try {
          await this.windows.closeHolder(holder);
          if (retained) await this.retained.clear();
        } catch (error) {
          // never overwrite a surviving diagnostic's retirement authority
          this.recoveryBlocked = true;
          throw error;
        }
      }
    }
  }
}
