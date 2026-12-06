import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeAnswerJournal } from '../src/transports/native-answer-journal.js';
import { bindNativeAnswerJournal, type NativeBindingRequest } from '../src/transports/native-answer-binding.js';

const roots: string[] = [];
// each test owns a private temporary journal
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const proof = { kind: 'codex' as const, processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_0123456789abcdef01234567', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() };
const request: NativeBindingRequest = { kind: 'codex', questionId: 'native-question', threadId: 'thread-a', turnId: 'turn-a', itemId: 'item-a', method: 'item/tool/requestUserInput', requestId: 1, questionIds: ['answer'] };
const answers = { answer: { answers: ['fixture'] as [string] } };
const approval: NativeBindingRequest = { ...request, questionId: 'native-approval', itemId: 'command-a', method: 'item/commandExecution/requestApproval', requestId: 2, questionIds: ['decision'] };

// use the same durable journal across reconstructed client bindings
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'rac-native-answer-binding-'));
  roots.push(root);
  const journal = new NativeAnswerJournal(root);
  return { journal, binding: bindNativeAnswerJournal(journal, proof, { pid: 123, startTime: '456' }) };
}

describe('native answer binding', () => {
  it('accepts once, waits for exact resolution and never grants a non-operator answer', async () => {
    const { journal, binding } = await fixture();
    const submit = vi.fn();
    expect(await binding.authorizeNativeAnswer(request, answers, submit, false)).toBe(false);
    expect(await binding.authorizeNativeAnswer(request, answers, submit, true)).toBe(true);
    expect(await binding.authorizeNativeAnswer(request, answers, submit, true)).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
    expect((await journal.list())[0]?.state).toBe('submitted');
    await binding.onNativeResolution({ ...request, turnId: 'wrong-turn' });
    expect((await journal.list())[0]?.state).toBe('submitted');
    await binding.onNativeResolution(request);
    expect((await journal.list())[0]?.state).toBe('resolved');
  });

  // permission authority is explicit, one-shot, and bound to the exact native callback
  it('authorizes one command decision once and rejects unauthorized or mismatched approval', async () => {
    const { journal, binding } = await fixture();
    const submit = vi.fn();
    const grant = { decision: { answers: ['Approve once'] as [string] } };
    expect(await binding.authorizeNativeAnswer(approval, grant, submit, false)).toBe(false);
    expect(await binding.authorizeNativeAnswer(approval, { decision: { answers: ['acceptForSession'] } }, submit, true)).toBe(false);
    expect(await binding.authorizeNativeAnswer(approval, grant, submit, true)).toBe(true);
    expect(await binding.authorizeNativeAnswer(approval, grant, submit, true)).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
    expect((await journal.list())[0]).toMatchObject({ state: 'submitted', permissionDecision: 'grant', identity: { requestKind: 'permission', method: 'item/commandExecution/requestApproval' } });

    await binding.onNativeResolution({ ...approval, itemId: 'other-command' });
    expect((await journal.list())[0]?.state).toBe('submitted');
    await binding.onNativeResolution(approval);
    expect((await journal.list())[0]?.state).toBe('resolved');
  });

  // decline and cancel remain explicit permission outcomes rather than synthetic refusals
  it.each([
    ['Decline', 'deny'],
    ['Cancel', 'cancel']
  ] as const)('records explicit %s permission decisions', async (choice, decision) => {
    const { journal, binding } = await fixture();
    const exact = { ...approval, requestId: choice, itemId: `command-${choice}` };
    await binding.authorizeNativeAnswer(exact, { decision: { answers: [choice] } }, vi.fn(), true);
    expect((await journal.list())[0]).toMatchObject({ permissionDecision: decision, identity: { requestKind: 'permission' } });
  });

  // an accepted operation is never resent just because the upstream request reappears
  it('marks a recovered uncertain answer unknown while leaving unanswered requests eligible', async () => {
    const { journal, binding } = await fixture();
    const submit = vi.fn();
    expect(await binding.onNativeReplay(request)).toBe(true);
    await binding.authorizeNativeAnswer(request, answers, submit, true);
    const reattached = bindNativeAnswerJournal(journal, proof, { pid: 123, startTime: '456' });
    expect(await reattached.onNativeReplay(request)).toBe(false);
    expect((await journal.list())[0]?.state).toBe('unknown');
    expect(await reattached.authorizeNativeAnswer(request, answers, submit, true)).toBe(false);
    expect(submit).toHaveBeenCalledOnce();
  });

  // an exact replay after a submitted answer becomes unknown without another write
  it('reconciles missing callbacks from the authoritative resume snapshot', async () => {
    const { journal, binding } = await fixture();
    const submit = vi.fn();
    await binding.authorizeNativeAnswer(request, answers, submit, true);

    await expect(binding.onNativeResume('thread-a', request)).resolves.toBe('unknown');
    expect((await journal.list())[0]?.state).toBe('unknown');
    await binding.onNativeResolution(request);
    expect((await journal.list())[0]?.state).toBe('resolved');
  });

  // absence without a matching resolved event is ambiguous and forbids retry
  it('marks a submitted operation unknown when resume has no native request', async () => {
    const { journal, binding } = await fixture();
    await binding.authorizeNativeAnswer(request, answers, vi.fn(), true);

    await expect(binding.onNativeResume('thread-a')).resolves.toBe('unknown');
    expect((await journal.list())[0]?.state).toBe('unknown');
    await expect(binding.onNativeResolutionRequest('thread-a', request.requestId)).resolves.toBe(true);
    expect((await journal.list())[0]?.state).toBe('resolved');
  });

  // a replayed exact resolved notification closes the journal without ambiguity
  it('uses matching replayed resolution evidence during resume', async () => {
    const { journal, binding } = await fixture();
    await binding.authorizeNativeAnswer(request, answers, vi.fn(), true);

    await expect(binding.onNativeResume('thread-a', undefined, [request.requestId])).resolves.toBe('none');
    expect((await journal.list())[0]?.state).toBe('resolved');
  });

  // a replacement process cannot settle work owned by the old holder lifetime
  it('does not reconcile an operation through a different holder lifetime', async () => {
    const { journal, binding } = await fixture();
    await binding.authorizeNativeAnswer(request, answers, vi.fn(), true);
    const replacement = bindNativeAnswerJournal(journal, proof, { pid: 124, startTime: '789' });

    await expect(replacement.onNativeResume('thread-a')).resolves.toBe('none');
    expect((await journal.list())[0]?.state).toBe('submitted');
  });
});
