import { isDeepStrictEqual } from 'node:util';
import type { NativeQuestionProcessCompatibility } from '../agent-compatibility/contracts.js';
import { type NativeAnswerJournal, type NativeAnswerPermissionDecision, type NativeAnswerProcessScope, type NativeAnswerRequestIdentity, type NativeAnswerRequestKind, type NativeAnswerResumeDisposition, type NativeQuestionAnswers } from './native-answer-journal.js';

// the protocol supplies native request identity, never the process proof or operator authority
export type NativeBindingRequest = { kind: 'codex' | 'omx'; questionId: string; threadId: string; turnId: string; itemId: string; method: string; requestId: string | number; questionIds: string[] };

// bind all answer operations to the immutable holder child and launch proof
export function bindNativeAnswerJournal(journal: NativeAnswerJournal, proof: NativeQuestionProcessCompatibility, holder: { pid: number; startTime: string }) {
  // map only the three installed interactive methods to durable request kinds
  const requestKind = (request: NativeBindingRequest): NativeAnswerRequestKind | undefined => request.method === 'item/tool/requestUserInput'
    ? 'question'
    : request.method === 'item/commandExecution/requestApproval' || request.method === 'item/fileChange/requestApproval'
      ? 'permission'
      : undefined;
  // bind the displayed one-shot choice to the durable permission outcome
  const permissionDecision = (answers: NativeQuestionAnswers): NativeAnswerPermissionDecision | undefined => {
    const answer = Object.keys(answers).length === 1 ? answers.decision?.answers[0] : undefined;
    return answer === 'Approve once' ? 'grant' : answer === 'Decline' ? 'deny' : answer === 'Cancel' ? 'cancel' : undefined;
  };
  const identity = (request: NativeBindingRequest): NativeAnswerRequestIdentity => {
    const classified = requestKind(request);
    // never accept a different kind or generic callback using interactive authority
    if (request.kind !== proof.kind || classified === undefined) throw new Error('Native answer identity is unavailable');
    return { kind: proof.kind, requestKind: classified, processLaunchGeneration: proof.processLaunchGeneration, processProof: proof.processProofId, holderChildIdentity: holder, threadId: request.threadId, turnId: request.turnId, method: request.method, requestId: request.requestId, itemId: request.itemId, questionIds: [...request.questionIds] };
  };
  // find only a matching durable operation, including native request identity
  const operation = async (request: NativeBindingRequest) => {
    const exact = identity(request);
    return (await journal.list()).find(candidate => isDeepStrictEqual(candidate.identity, exact));
  };
  // bind resume reconciliation to the same immutable process proof and holder lifetime
  const scope = (threadId: string): NativeAnswerProcessScope => ({ kind: proof.kind, processLaunchGeneration: proof.processLaunchGeneration, processProof: proof.processProofId, holderChildIdentity: holder, threadId });
  return {
    // only a new explicitly accepted operation may write to the upstream process
    async authorizeNativeAnswer(request: NativeBindingRequest, answers: NativeQuestionAnswers, submit: () => void, operator: boolean): Promise<boolean> {
      if (!operator) return false;
      const exact = identity(request);
      const decision = exact.requestKind === 'permission' ? permissionDecision(answers) : undefined;
      // permission callbacks require one explicit reviewed decision
      if (exact.requestKind === 'permission' && decision === undefined) return false;
      const authority = exact.requestKind === 'question'
        ? { kind: 'question' as const, actor: 'operator' as const, answerAuthorized: true as const }
        : { kind: 'permission' as const, actor: 'operator' as const, operatorAuthorized: true, decision: decision as NativeAnswerPermissionDecision };
      const accepted = await journal.accept(exact, answers, authority);
      // a duplicate HTTP submit reports the existing accepted operation without another write
      if (accepted.disposition !== 'submit-once') return accepted.operation.state !== 'unknown';
      const id = accepted.operation.id;
      try {
        submit();
        // resolution may arrive synchronously in a protocol fixture
        const current = await journal.get(id);
        if (current?.state === 'resolved') return true;
        await journal.markSubmitted(id);
        return true;
      } catch {
        // an uncertain write is never retried; retain no answer content
        const current = await journal.get(id);
        if (current?.state === 'resolved') return true;
        if (current?.state === 'accepted' || current?.state === 'submitted') await journal.markUnknown(id);
        return false;
      }
    },
    // only a matching upstream resolution can close an accepted operation
    async onNativeResolution(request: NativeBindingRequest): Promise<void> {
      const current = await operation(request);
      // later exact native resolution may turn a prior unknown outcome into resolved
      if (current?.state === 'accepted' || current?.state === 'submitted' || current?.state === 'unknown') await journal.markResolved(current.id);
    },
    // reconcile one whole authoritative resume snapshot without resending answer content
    async onNativeResume(threadId: string, pending?: NativeBindingRequest, resolvedRequestIds: readonly (string | number)[] = []): Promise<NativeAnswerResumeDisposition> {
      const exact = pending === undefined ? undefined : identity(pending);
      const result = await journal.reconcileResume(scope(threadId), exact, resolvedRequestIds);
      return result.pending;
    },
    // match a late native resolution by exact process, thread and request id
    async onNativeResolutionRequest(threadId: string, requestId: string | number): Promise<boolean> {
      const current = (await journal.list()).find(candidate => candidate.identity.requestId === requestId && candidate.identity.threadId === threadId && candidate.identity.kind === proof.kind && candidate.identity.processLaunchGeneration === proof.processLaunchGeneration && candidate.identity.processProof === proof.processProofId && candidate.identity.holderChildIdentity.pid === holder.pid && candidate.identity.holderChildIdentity.startTime === holder.startTime);
      // unrelated or already-expired resolution notifications grant no state change
      if (current === undefined) return false;
      if (current.state !== 'resolved') await journal.markResolved(current.id);
      return true;
    },
    // retain the narrow legacy replay callback for direct callers
    async onNativeReplay(request: NativeBindingRequest): Promise<boolean> {
      const result = await journal.reconcileResume(scope(request.threadId), identity(request));
      return result.pending === 'unanswered';
    },
    // uncertain resolution may retain metadata, never a replayable answer
    async onNativeLoss(request: NativeBindingRequest): Promise<void> {
      const current = await operation(request);
      if (current?.state === 'accepted' || current?.state === 'submitted') await journal.markUnknown(current.id);
    }
  };
}
