import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PromptHistoryService } from '../src/prompt-history/service.js';

describe('PromptHistoryService', () => {
  it('persists newest-first prompt history independently for each worktree', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-prompt-history-'));
    const file = join(directory, 'history.json');
    try {
      const service = new PromptHistoryService(file);
      await service.record('worktree:cora', 'First prompt');
      await service.record('worktree:cora', 'Second prompt');
      await service.record('worktree:owen', 'Other prompt');

      await expect(new PromptHistoryService(file).list('worktree:cora')).resolves.toMatchObject([
        { text: 'Second prompt' },
        { text: 'First prompt' }
      ]);
      await expect(new PromptHistoryService(file).list('worktree:owen')).resolves.toMatchObject([{ text: 'Other prompt' }]);
      expect(JSON.parse(await readFile(file, 'utf8'))).toHaveProperty('worktree:cora');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  // persist completed answers with their prompts
  it('records and reloads the final assistant answer for a prompt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-prompt-answer-'));
    const file = join(directory, 'history.json');
    try {
      const service = new PromptHistoryService(file);
      const promptId = 'queued-identity';
      const entry = await service.record('worktree:cora', 'Explain the change', {}, undefined, promptId);
      expect(entry?.id).not.toBe(promptId);

      await expect(service.recordAnswer('worktree:cora', entry!.id, 'The change is complete.')).resolves.toMatchObject({
        id: entry!.id,
        promptId,
        answer: 'The change is complete.'
      });
      await expect(new PromptHistoryService(file).list('worktree:cora')).resolves.toMatchObject([{
        id: entry!.id,
        promptId,
        text: 'Explain the change',
        answer: 'The change is complete.'
      }]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('clears a whole scope when its Worktree is removed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-clear-prompt-history-'));
    const file = join(directory, 'history.json');
    try {
      const service = new PromptHistoryService(file);
      await service.record('worktree:cora', 'keep me');
      await service.record('worktree:dana', 'drop me');
      await service.clearScope('worktree:dana');
      expect(await service.list('worktree:dana')).toEqual([]);
      await expect(new PromptHistoryService(file).list('worktree:cora')).resolves.toHaveLength(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('rejects invalid records and invalid persisted history', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-invalid-prompt-history-'));
    const file = join(directory, 'history.json');
    try {
      const service = new PromptHistoryService(file);
      await expect(service.record('worktree:cora', '')).resolves.toBeUndefined();
      await expect(service.record('worktree:cora', 'Valid text', {}, undefined, 'invalid/receipt')).resolves.toBeUndefined();
      await expect(service.recordAnswer('worktree:cora', 'missing-entry', 'Answer')).resolves.toBeUndefined();
      await writeFile(file, JSON.stringify({ 'worktree:cora': [{ id: 'bad', text: 'Prompt', createdAt: 'not-a-date' }] }));
      await expect(service.list('worktree:cora')).rejects.toThrow('invalid prompt history file');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('lists only the 50 most recent prompts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-prompt-history-limit-'));
    const file = join(directory, 'history.json');
    try {
      const service = new PromptHistoryService(file);
      for (let index = 1; index <= 55; index += 1) await service.record('worktree:cora', `Prompt ${index}`);

      const history = await service.list('worktree:cora');
      expect(history).toHaveLength(50);
      expect(history?.at(0)?.text).toBe('Prompt 55');
      expect(history?.at(-1)?.text).toBe('Prompt 6');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  // protect exact acceptance through capacity pressure, restart, and terminal publication
  it('reserves guarded history independently of presentation eviction', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-protected-prompt-history-'));
    const file = join(directory, 'history.json');
    const scope = 'agent:guarded';
    const promptId = 'guarded-prompt-one';
    const pressure = 'agent:pressure';
    try {
      const history = new PromptHistoryService(file);
      const reserved = (await history.record(scope, 'Exact prompt', { from: 'sender' }, undefined, promptId, true, 'selected-owner', undefined, true))!;
      expect(reserved.guarded).toBe('reserved');
      await expect(history.list(scope)).resolves.toEqual([]);
      await expect(history.findOwnedEntry(scope, promptId)).resolves.toBeUndefined();
      const stored = JSON.parse(await readFile(file, 'utf8'));
      stored[pressure] = Array.from({ length: 156 }, (_, index) => ({ id: `PressureRow_${String(index).padStart(12, '0')}`,
        text: 'x'.repeat(64_000), createdAt: new Date(index + 1).toISOString() }));
      await writeFile(file, JSON.stringify(stored));
      await history.record(pressure, 'A new presentation row');
      const reopened = new PromptHistoryService(file);
      // reveal only the exact acceptance and reuse its original pre-wire identity
      await expect(reopened.record(scope, 'Exact prompt', { from: 'sender' }, undefined, promptId, true, 'selected-owner'))
        .resolves.toMatchObject({ id: reserved.id, guarded: 'delivered' });
      const answer = 'y'.repeat(64_000);
      await expect(reopened.recordOwnedTerminal(scope, reserved.id, promptId, 'completed', answer)).resolves.toMatchObject({ answer, guarded: 'delivered' });
      await expect(reopened.proveSettled(scope)).resolves.toBeUndefined();
      await reopened.releaseOwned(scope, reserved.id, promptId);
      await expect(reopened.proveSettled(scope)).resolves.toEqual(expect.any(Function));
      await expect(reopened.list(scope)).resolves.toMatchObject([{ id: reserved.id, promptId, answer }]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  // full recovery capacity cannot evict active owners to admit another send
  it('refuses a guarded pre-wire reservation beyond terminal receipt capacity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-protected-history-capacity-'));
    const file = join(directory, 'history.json');
    const scope = 'agent:guarded';
    try {
      const rows = Array.from({ length: 156 }, (_, index) => ({ id: `HistoryRow_${String(index).padStart(12, '0')}`, promptId: `PromptRow_${String(index).padStart(12, '0')}`,
        text: 'x', exactTerminal: true, guarded: 'delivered', createdAt: new Date(index + 1).toISOString() }));
      const prior = JSON.stringify({ [scope]: rows });
      await writeFile(file, prior);
      const history = new PromptHistoryService(file);
      await expect(history.record(scope, 'Never sent', {}, undefined, 'too-many-prompts', true, undefined, undefined, true))
        .rejects.toThrow('protected history text capacity reached');
      expect(await readFile(file, 'utf8')).toBe(prior);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
