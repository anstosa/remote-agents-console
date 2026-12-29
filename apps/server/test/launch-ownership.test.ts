import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Agent } from '../src/domain/models.js';
import { PromptService } from '../src/prompts/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import type { LaunchOwnership } from '../src/transports/transport.js';
import { updateAdvisorPendingLabel } from '../src/update-advisor.js';
import { stated } from './helpers/agent.js';

// replace the process without changing the pane id or socket
it.each(['paste', 'keys', 'close', 'tracked-paste', 'tracked-success'] as const)('launch receipt protects the %s action', async stage => {
  const directory = await mkdtemp(join(tmpdir(), 'rac-launch-ownership-'));
  const socket = { fingerprint: 'socket', path: '/tmp/fixture-socket', device: 1, inode: 1 };
  const original = stated({ id: 'socket:%1', kind: 'claude', home: directory, title: 'Ready', recoveryProcessKey: 'original',
    pane: { paneId: '%1', socketFingerprint: 'socket', sessionId: 'socket:$1' } });
  let agent = original;
  const expectedPane = { socket, paneId: '%1', server: { pid: 10, startTime: '10' }, pane: { pid: 11, startTime: '11' } };
  const ownership: LaunchOwnership = {
    matches: (candidate: Agent) => candidate.recoveryProcessKey === original.recoveryProcessKey,
    current: async () => agent === original,
    pane: expectedPane
  };
  // tmux prepares the action after the service's first verification
  const replace = () => { agent = { ...original, recoveryProcessKey: 'replacement' }; };
  const mutated = vi.fn();
  const unguardedClose = vi.fn(async () => true);
  const tmux = {
    // mirror the adapter boundary and record any command that would reach the pane
    pastePrompt: async (_socket: unknown, _pane: string, _buffer: string, _text: string, authorize?: () => Promise<boolean>, birth?: unknown) => {
      if (stage === 'paste' || stage === 'tracked-paste') replace();
      if (authorize !== undefined && !await authorize()) return false;
      mutated('paste', agent.recoveryProcessKey);
      // the positive path must also send the launch coordinates
      if (stage === 'tracked-success') expect(birth).toBe(expectedPane);
      return true;
    },
    // a replacement after the paste must receive no submit key
    sendKeys: async (_socket: unknown, _pane: string, _keys: unknown, guard?: { authorize: () => Promise<boolean>; launchPane?: unknown }) => {
      expect(guard?.launchPane).toBe(expectedPane);
      if (stage === 'keys') replace();
      if (guard !== undefined && !await guard.authorize()) return false;
      mutated('keys', agent.recoveryProcessKey);
      return true;
    },
    // exact close uses the launch coordinates rather than re-resolving an unguarded pane id
    closeLaunchedPane: async (birth: unknown) => {
      expect(birth).toBe(expectedPane);
      replace();
      return await ownership.current();
    },
    close: unguardedClose
  };
  const discovery = { target: async () => ({ agent, socket }), worktreesNow: () => [] };
  const queue = new QueuedPromptService(join(directory, 'queue.json'));
  const prompts = new PromptService(discovery as never, tmux as never, undefined, queue);
  try {
    // the close branch covers replacement during the actual tmux mutation
    if (stage === 'close') await expect(prompts.closeLaunched(agent.id, ownership)).resolves.toBe(false);
    else if (stage === 'tracked-paste') await expect(prompts.submitTracked(agent.id, 'Review this change.', [], ownership)).resolves.toBeUndefined();
    else if (stage === 'tracked-success') {
      const receipt = await prompts.submitTracked(agent.id, 'Review this change.', [], ownership);
      expect(receipt).toBeDefined();
      expect(prompts.requestStatus(receipt!.requestId)).toMatchObject({ agentId: agent.id, state: 'running', submitted: true });
    }
    else await expect(prompts.submitLaunched(agent.id, 'Review this change.', [], ownership)).resolves.toBe(false);
    expect(mutated.mock.calls).toEqual(stage === 'tracked-success' ? [['paste', 'original'], ['keys', 'original']] : stage === 'keys' ? [['paste', 'original']] : []);
    expect(unguardedClose).not.toHaveBeenCalled();
    // an exact launch failure cannot leave a durable prompt addressed to the replacement
    await expect(prompts.listQueued(agent.id)).resolves.toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// a respawned advisor can still advertise the original pending label
it.each(['paste', 'ready'] as const)('update advisor rejects a replacement before %s', async stage => {
  const targetSha = 'a'.repeat(40);
  const socket = { fingerprint: 'socket', path: '/tmp/fixture-socket', device: 1, inode: 1 };
  const original = stated({ id: 'socket:%1', kind: 'codex', home: '/tmp', title: 'Ready', recoveryProcessKey: 'original',
    pane: { paneId: '%1', socketFingerprint: 'socket', sessionId: 'socket:$1' }, displayLabel: updateAdvisorPendingLabel(targetSha) });
  let agent = original;
  const launchPane = { socket, paneId: '%1', server: { pid: 10, startTime: '10' }, pane: { pid: 11, startTime: '11' } };
  const ownership: LaunchOwnership = {
    matches: candidate => candidate.recoveryProcessKey === original.recoveryProcessKey,
    current: async () => agent.recoveryProcessKey === original.recoveryProcessKey,
    pane: launchPane
  };
  // model the same-id respawn between the transport check and the tmux action
  const replace = () => { agent = { ...agent, recoveryProcessKey: 'replacement' }; };
  const replacementPaste = vi.fn();
  const replacementKey = vi.fn();
  const replacementLabel = vi.fn();
  const tmux = {
    capture: async () => '› Read the fixed range.',
    // the adapter runs its write only if the authority still permits it
    pastePrompt: async (_socket: unknown, _pane: string, _buffer: string, _text: string, authorize?: () => Promise<boolean>) => {
      replace();
      if (authorize !== undefined && !await authorize()) return false;
      replacementPaste();
      return true;
    },
    sendKeys: async () => { replacementKey(); agent = { ...agent, attention: 'working' }; return true; },
    // a marker write uses the same exact pane as the startup prompt
    label: async (_socket: unknown, _pane: string, _label: string, expected?: unknown, authorize?: () => Promise<boolean>) => {
      replace();
      if (expected === launchPane && authorize !== undefined && !await authorize()) return false;
      replacementLabel();
      return true;
    }
  };
  const discovery = { target: async () => ({ agent, socket }), worktreesNow: () => [] };
  const prompts = new PromptService(discovery as never, tmux as never);
  // both advisor actions must carry the receipt to their final transport call
  if (stage === 'paste') await expect(prompts.submitUpdateAdvisor(agent.id, targetSha, 'Read the fixed range.', ownership)).resolves.toBe(false);
  else await expect(prompts.markUpdateAdvisorReady(agent.id, targetSha, ownership)).resolves.toBe(false);
  expect(replacementPaste).not.toHaveBeenCalled();
  expect(replacementKey).not.toHaveBeenCalled();
  expect(replacementLabel).not.toHaveBeenCalled();
});
