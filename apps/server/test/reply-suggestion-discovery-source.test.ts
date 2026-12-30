import { describe, expect, it, vi } from 'vitest';
import { adapterFor } from '../src/adapters/registry.js';
import * as codexConversations from '../src/adapters/codex-conversations.js';
import { DiscoveryService } from '../src/discovery/service.js';
import { screensaverPreviewIdentity } from '../src/screensaver/identity.js';
import { paneLister, socketFinder } from './helpers/discovery-stubs.js';

describe('DiscoveryService reply source targets', () => {
  // the preview fallback must not impersonate a session hook
  it('discovers writer-bound previews only when enabled and invalidates them on writer replacement', async () => {
    const first = '0198c777-7777-7777-8777-777777777777';
    const second = '0198c666-6666-7666-8666-666666666666';
    const processes = { recognizeAgent: vi.fn(async () => ({ kind: 'omx' as const, pid: 456, startTime: '100', wrapped: false })) };
    const pane = { paneId: '%1', sessionId: '$0', pid: 123, path: '/tmp', title: 'Working', reportedSession: undefined as string | undefined };
    const writer = vi.spyOn(codexConversations, 'codexWriterConversationId').mockResolvedValue(first);
    const owns = vi.spyOn(codexConversations, 'codexProcessOwnsConversation').mockResolvedValue(true);
    const service = new DiscoveryService(socketFinder(), paneLister([pane]) as never, processes);
    try {
      const [disabled] = await service.refresh(true);
      expect(disabled?.previewConversationId).toBeUndefined();
      expect(writer).not.toHaveBeenCalled();
      // destructive restart may use a writer proof without enabling previews
      await expect(service.restartConversationId(disabled!.id)).resolves.toBe(first);
      expect(writer).toHaveBeenLastCalledWith(456);

      service.enableScreensaverPreviews();
      const [agent] = await service.refresh(true);
      expect(agent?.conversationId).toBeUndefined();
      expect(agent?.previewConversationId).toBe(first);
      expect(writer).toHaveBeenCalledWith(456);
      const proof = service.replySuggestionTarget(agent!.id)!;
      await expect(service.previewConversationOwned(proof)).resolves.toBe(true);
      expect(owns).toHaveBeenCalledWith(456, first);

      writer.mockResolvedValue(second);
      const [changed] = await service.refresh(true);
      expect(screensaverPreviewIdentity(changed!, 'output')).not.toBe(screensaverPreviewIdentity(agent!, 'output'));
      await expect(service.previewConversationOwned(proof)).resolves.toBe(false);

      pane.reportedSession = first;
      writer.mockClear();
      const [reported] = await service.refresh(true);
      expect(reported?.conversationId).toBe(first);
      expect(reported?.previewConversationId).toBeUndefined();
      expect(writer).not.toHaveBeenCalled();
    } finally {
      writer.mockRestore();
      owns.mockRestore();
    }
  });

  it('publishes stable atomic identities and rejects recognized PID reuse', async () => {
    let process = { kind: 'codex' as const, pid: 456, startTime: '100', wrapped: false };
    const processes = { recognizeAgent: vi.fn(async () => ({ ...process })) };
    const tmux = paneLister([{
      paneId: '%1', sessionId: '$0', pid: 123, path: '/tmp', title: 'Ready',
      reportedAttention: 'finished', reportedSession: '11111111-2222-4333-8444-555555555555'
    }]);
    const service = new DiscoveryService(socketFinder(), tmux as never, processes);
    const invalidate = vi.fn();
    service.useReplySuggestions({ invalidate } as never);
    const [agent] = await service.refresh(true);
    const first = service.replySuggestionTarget(agent!.id)!;
    expect(first).toMatchObject({ panePid: 123, process: { pid: 456, startTime: '100' }, kind: 'codex' });

    await service.refresh(true);
    expect(service.replySuggestionTarget(agent!.id)!.generation).toBe(first.generation);
    await expect(service.validateReplySuggestionTarget(first)).resolves.toBe(true);

    expect(invalidate).not.toHaveBeenCalled();

    process = { ...process, startTime: '101' };
    await service.refresh(true);
    const replaced = service.replySuggestionTarget(agent!.id)!;
    expect(replaced.generation).toBeGreaterThan(first.generation);
    await expect(service.validateReplySuggestionTarget(first)).resolves.toBe(false);
    await expect(service.validateReplySuggestionTarget(replaced)).resolves.toBe(true);
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(agent!.id);
    // removal retires the same physical pane without resurrecting its old generation
    tmux.listPanes = async () => [];
    await service.refresh(true);
    expect(service.replySuggestionTarget(agent!.id)).toBeUndefined();
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('keeps dashboard recognition while omitting an unproved process lifetime', async () => {
    const processes = { recognizeAgent: async (pid: number) => ({ kind: 'claude' as const, pid, wrapped: false }) };
    const service = new DiscoveryService(socketFinder(), paneLister([{
      paneId: '%2', sessionId: '$0', pid: 222, path: '/tmp', title: 'Ready', reportedAttention: 'finished'
    }]) as never, processes);
    const [agent] = await service.refresh(true);
    expect(agent?.kind).toBe('claude');
    expect(service.replySuggestionTarget(agent!.id)).toBeUndefined();
  });

  it('requires the replacement Claude process to report its own conversation', async () => {
    const firstSession = '11111111-2222-4333-8444-555555555555';
    const secondSession = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    let process = { kind: 'claude' as const, pid: 456, startTime: '100', wrapped: false };
    const processes = { recognizeAgent: vi.fn(async () => ({ ...process })) };
    const pane = {
      paneId: '%4', sessionId: '$0', pid: 123, path: '/tmp', title: 'Ready',
      reportedAttention: 'finished', reportedSession: firstSession,
      reportedSessionProcesses: `${firstSession}|456:100` as string | undefined
    };
    const service = new DiscoveryService(socketFinder(), paneLister([pane]) as never, processes);
    const [agent] = await service.refresh(true);
    const original = service.replySuggestionTarget(agent!.id)!;
    await expect(service.previewConversationOwned(original)).resolves.toBe(true);
    await expect(service.restartConversationId(agent!.id)).resolves.toBe(firstSession);

    // a session-only update cannot reuse ancestry reported for another session
    pane.reportedSession = secondSession;
    await service.refresh(true);
    await expect(service.previewConversationOwned(service.replySuggestionTarget(agent!.id)!)).resolves.toBe(false);

    // absent proof remains unavailable even while the process stays live
    pane.reportedSessionProcesses = undefined;
    await service.refresh(true);
    await expect(service.previewConversationOwned(service.replySuggestionTarget(agent!.id)!)).resolves.toBe(false);

    // a retained report from the previous process cannot authorize the replacement
    process = { ...process, pid: 789, startTime: '200' };
    await service.refresh(true);
    const mixed = service.replySuggestionTarget(agent!.id)!;
    await expect(service.previewConversationOwned(mixed)).resolves.toBe(false);
    await expect(service.restartConversationId(agent!.id)).resolves.toBeUndefined();

    // a hook report from the replacement establishes its exact lifetime
    pane.reportedSessionProcesses = `${secondSession}|789:200`;
    await service.refresh(true);
    await expect(service.previewConversationOwned(service.replySuggestionTarget(agent!.id)!)).resolves.toBe(true);
    await expect(service.restartConversationId(agent!.id)).resolves.toBe(secondSession);
  });

  // observe idle responses without exposing an unavailable source or changing question badges
  it.each([
    { message: 'Should I deploy now?', question: true },
    { message: 'The local test is complete.', question: undefined }
  ])('publishes tmux keys and completed suggestions for "$message"', async ({ message, question }) => {
    const latestMessage = vi.spyOn(adapterFor('codex')!.conversations!, 'latestMessage').mockResolvedValue(message);
    const pane = {
      paneId: '%3', sessionId: '$0', pid: 333, path: '/tmp', title: 'Ready', reportedAttention: 'finished', reviewRun: 'smoke'
    };
    const service = new DiscoveryService(socketFinder(), paneLister([pane]) as never, { recognizeAgent: async (pid: number) => ({ kind: 'codex' as const, pid, startTime: '300', wrapped: false }) });
    const ready = { sourceKey: 'source-key', suggestions: [{ label: 'Run test', text: 'Run the local test.' }] };
    const suggestions = {
      prepare: vi.fn(async (): Promise<string | undefined> => ready.sourceKey).mockResolvedValueOnce(undefined),
      completed: vi.fn((): typeof ready | undefined => ready).mockReturnValueOnce(undefined),
      invalidate: vi.fn(),
      refresh: vi.fn()
    };
    service.useReplySuggestions(suggestions as never);
    try {
      const [unavailable] = (await service.dashboard(false, true)).agents;
      expect(suggestions.prepare).toHaveBeenCalledTimes(1);
      expect(unavailable).not.toHaveProperty('messageReplySuggestionKey');
      expect(unavailable?.hasMessageQuestion).toBe(question);

      const [pending] = (await service.dashboard(false, true)).agents;
      expect(pending).toMatchObject({ messageReplySuggestionKey: ready.sourceKey });
      expect(pending).not.toHaveProperty('messageReplySuggestions');

      const [agent] = (await service.dashboard(false, true)).agents;
      expect(agent).toMatchObject({ messageReplySuggestionKey: ready.sourceKey, messageReplySuggestions: ready });
      expect(agent?.hasMessageQuestion).toBe(question);
      expect(suggestions.prepare).toHaveBeenCalledWith(agent!.id);

      pane.reportedAttention = 'working';
      const [working] = (await service.dashboard(false, true)).agents;
      expect(working).toMatchObject({ attention: 'working' });
      expect(working).not.toHaveProperty('messageReplySuggestions');
      expect(suggestions.prepare).toHaveBeenCalledTimes(3);
    } finally {
      latestMessage.mockRestore();
    }
  });
});

// old rows cannot borrow replacement suggestions at either asynchronous lookup boundary
describe('captured tmux reply generations', () => {
  it.each(['before', 'during'] as const)('omits a same-pane replacement observed %s suggestion lookup', async timing => {
    let process = { kind: 'codex' as const, pid: 456, startTime: '100', wrapped: false };
    const pane = { paneId: '%1', sessionId: '$0', pid: 123, path: '/tmp', title: 'previous', reportedAttention: 'finished', reportedSession: 'previous', reviewRun: 'smoke' };
    const discovery = new DiscoveryService(socketFinder(), paneLister([pane]) as never, { recognizeAgent: async () => ({ ...process }) });
    const answer = Promise.withResolvers<string | undefined>();
    const prepared = Promise.withResolvers<string>();
    const lookup = Promise.withResolvers<void>();
    const ready = { sourceKey: 'replacement-key', suggestions: [{ label: 'Current reply', text: 'Use the replacement response.' }] };
    const suggestions = {
      // pause source lookup separately from the preceding dashboard enrichment
      prepare: vi.fn(async () => { lookup.resolve(); return await prepared.promise; }),
      completed: vi.fn(() => ready), invalidate: vi.fn(), refresh: vi.fn()
    };
    discovery.useReplySuggestions(suggestions as never);
    // an independent agent holds enrichment after the native response was captured
    discovery.useStructuredAgents({
      agents: async () => [{ id: 'held', kind: 'pi', transport: 'structured', panel: 'transcript', home: '/tmp', title: 'held', attention: 'finished', structured: { lifecycle: 'live', revision: 1 } }],
      onChange: () => undefined,
      turns: { latestAnswer: async () => await answer.promise },
      hasMessageResponse: () => false
    });
    const latest = vi.spyOn(adapterFor('codex')!.conversations!, 'latestMessage').mockResolvedValue('The response is ready.');
    const older = discovery.dashboard(false, true);
    try {
      await vi.waitFor(() => expect(latest).toHaveBeenCalled());
      // the during case reaches the key lookup before replacement is observed
      if (timing === 'during') { answer.resolve(undefined); await lookup.promise; }
      process = { ...process, startTime: '101' };
      pane.title = 'replacement';
      pane.reportedSession = 'replacement';
      await discovery.refresh(true);
      answer.resolve(undefined);
      prepared.resolve(ready.sourceKey);
      const previous = (await older).agents.find(agent => agent.transport === 'tmux');
      expect(previous?.title).toBe('previous');
      expect(previous).not.toHaveProperty('messageReplySuggestionKey');
      expect(previous).not.toHaveProperty('messageReplySuggestions');
      expect(suggestions.prepare).toHaveBeenCalledTimes(timing === 'during' ? 1 : 0);
      await vi.waitFor(async () => {
        const current = (await discovery.dashboard(false, true)).agents.find(agent => agent.transport === 'tmux');
        expect(current).toMatchObject({ title: 'replacement', messageReplySuggestionKey: ready.sourceKey, messageReplySuggestions: ready });
      });
    } finally {
      answer.resolve(undefined);
      prepared.resolve(ready.sourceKey);
      latest.mockRestore();
    }
  });
});
