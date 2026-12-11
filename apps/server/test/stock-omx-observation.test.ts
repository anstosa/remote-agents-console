import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { stockOmxApprovalFilePreview, stockOmxApprovalObservation, stockOmxLifecycleObservation } from '../src/transports/stock-omx-observation.js';

// projected stock lifecycle evidence excludes prompt and command content
const run = { id: 'run', eventName: 'userPromptSubmit', source: 'plugin', handlerType: 'command', executionMode: 'sync', sourcePath: '/private/hooks.json', displayOrder: 3, status: 'completed', command: 'private command', entries: [{ text: 'private prompt' }] };
const notice = { method: 'hook/completed', params: { threadId: 'thread', turnId: 'turn', run } };

test('projects only exact selected synchronous stock plugin hook evidence', () => {
  expect(stockOmxLifecycleObservation(notice, 'thread')).toEqual({
    kind: 'hook', threadId: 'thread', turnId: 'turn', event: 'userPromptSubmit', phase: 'completed', runId: 'run',
    sourcePathDigest: createHash('sha256').update(run.sourcePath).digest('hex'), displayOrder: 3, status: 'completed',
  });
  expect(stockOmxLifecycleObservation(notice, 'other')).toBeUndefined();
  expect(stockOmxLifecycleObservation({ ...notice, params: { ...notice.params, run: { ...run, source: 'user' } } }, 'thread')).toBeUndefined();
  expect(stockOmxLifecycleObservation({ ...notice, params: { ...notice.params, run: { ...run, executionMode: 'async' } } }, 'thread')).toBeUndefined();
  expect(stockOmxLifecycleObservation({ ...notice, method: 'hook/started' }, 'thread')).toBeUndefined();
});

test('retains terminal status without native item or error details', () => {
  expect(stockOmxLifecycleObservation({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null, items: [{ text: 'private' }] } } }, 'thread')).toEqual({ kind: 'turn', threadId: 'thread', turnId: 'turn', status: 'completed', errorAbsent: true });
  expect(stockOmxLifecycleObservation({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'failed', error: { message: 'private' } } } }, 'thread')).toEqual({ kind: 'turn', threadId: 'thread', turnId: 'turn', status: 'failed', errorAbsent: false });
});


// independently bind the exact command request to its visible id, turn, item and private cwd
test('projects a bounded one-shot native command preview only for the selected owner', () => {
  const questionId = 'codex-question-' + 'a'.repeat(32);
  const request = { kind: 'request' as const, id: 9, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread', turnId: 'turn', itemId: 'cmd', startedAtMs: 1, command: 'pwd', cwd: '/private/work' } };
  const receipt = stockOmxApprovalObservation(request, 'thread', questionId);
  expect(receipt).toEqual({ kind: 'approval', threadId: 'thread', turnId: 'turn', itemId: 'cmd', requestId: 9, method: request.method, questionId, preview: { kind: 'command', commandDigest: createHash('sha256').update('pwd').digest('hex'), cwdDigest: createHash('sha256').update('/private/work').digest('hex') } });
  expect(stockOmxApprovalObservation(request, 'other', questionId)).toBeUndefined();
  expect(stockOmxApprovalObservation(request, 'thread', 'invalid')).toBeUndefined();
  expect(stockOmxApprovalObservation({ ...request, params: { ...request.params, cwd: undefined } }, 'thread', questionId)).toBeUndefined();
  expect(stockOmxApprovalObservation({ ...request, params: { ...request.params, networkApprovalContext: {} } }, 'thread', questionId)).toBeUndefined();
});

// a file reason alone cannot qualify an effect; require the correlated native item
test('binds native file change previews to the same thread, turn and item', () => {
  const questionId = 'codex-question-' + 'b'.repeat(32);
  const item = { id: 'edit', type: 'fileChange', status: 'inProgress', changes: [{ path: 'marker.txt', kind: { type: 'add' }, diff: 'marker\n' }] };
  const started = { method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item } };
  const preview = stockOmxApprovalFilePreview(started, 'thread');
  const request = { kind: 'request' as const, id: 10, method: 'item/fileChange/requestApproval', params: { threadId: 'thread', turnId: 'turn', itemId: 'edit', startedAtMs: 2, grantRoot: null } };
  expect(preview).toBeDefined();
  expect(stockOmxApprovalObservation(request, 'thread', questionId)).toBeUndefined();
  expect(stockOmxApprovalObservation(request, 'thread', questionId, { ...preview!, turnId: 'other' })).toBeUndefined();
  expect(stockOmxApprovalObservation(request, 'thread', questionId, preview)).toMatchObject({ kind: 'approval', itemId: 'edit', requestId: 10, questionId, preview: { kind: 'file', changeKind: 'add', pathDigest: createHash('sha256').update('marker.txt').digest('hex'), patchDigest: createHash('sha256').update(item.changes[0]!.diff).digest('hex') } });
  expect(stockOmxApprovalFilePreview({ ...started, params: { ...started.params, item: { ...item, changes: [...item.changes, ...item.changes] } } }, 'thread')).toBeUndefined();
});
