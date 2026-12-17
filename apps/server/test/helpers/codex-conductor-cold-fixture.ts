import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CodexCompactionDirectory, CodexCompactionScope } from '../../src/transports/codex-conductor-compaction.js';

export const threadId = '019ff1a2-b3c4-7d5e-8f60-112233445566';
const restoreGeneration = '22222222-0000-4000-8000-000000000002';
const pastGeneration = '22222222-0000-4000-8000-000000000001';
const operationId = '11111111-0000-4000-8000-000000000001';
export const relative = 'sessions/2026/08/11/rollout-2026-08-11T18-42-07-' + threadId + '.jsonl';

// digest only exact fixture bytes
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const previous = { holderId: 'fixture-predecessor', generation: 'retired', controllerEpoch: 2 };
export const checkpoint = JSON.stringify({ version: 1, standingDecisions: [], openQuestions: [], currentWork: ['retained work'], nextSteps: [],
  promises: [], watchIds: [], workerIds: [] });

// obtain real private inode coordinates for each copy root
async function root(path: string) {
  await mkdir(path, { mode: 0o700 });
  const file = await lstat(path, { bigint: true });
  return { path, device: String(file.dev), inode: String(file.ino), uid: Number(file.uid) };
}

// build a complete inactive checkpoint and matching private native history
export async function coldFixture(fixtures: string[], overrides?: { cwd: string; scope: CodexCompactionScope;
  empty?: true; target: { home: CodexCompactionDirectory; compaction: CodexCompactionDirectory } }) {
  const base = await mkdtemp('/tmp/rac-cold-handoff-');
  fixtures.push(base);
  const source = { home: await root(join(base, 'source-home')), compaction: await root(join(base, 'source-compaction')) };
  const target = overrides?.target ?? { home: await root(join(base, 'target-home')), compaction: await root(join(base, 'target-compaction')) };
  const cwd = overrides?.cwd ?? join(base, 'workspace');
  const scope = overrides?.scope ?? { threadId, accountDigest: sha('fixture-account'), ownerAgentId: 'fixture-agent', placeId: 'fixture-place', model: 'fixture-model', effort: 'medium' };
  const before = { cursor: 3, revision: 1, historyDigest: sha('before'), lastTurnId: 'prior-turn' };
  const after = { cursor: 10, revision: 2, historyDigest: sha('after'), lastTurnId: 'compact-turn' };
  const requestId = 'rac-conductor-2-4';
  const request = { id: requestId, digest: sha(JSON.stringify({ id: requestId, method: 'thread/compact/start', params: { threadId } })) };
  const sourceHistory = { historyDigest: before.historyDigest, inputDigest: sha('focused input'), focusDigest: null, previousCheckpointDigest: null };
  const contextRequest = { operationId, holder: previous, threadId, requestDigest: request.digest, compactTurnId: 'compact-turn',
    windowId: 'applied-window', nativeRequestId: 2, sourceId: 'rac.console' };
  const retained = { operationId, holder: previous, before, source: sourceHistory, phase: 'applied', request, checkpoint, checkpointDigest: sha(checkpoint),
    restoreGeneration: pastGeneration, contextRequest,
    observedApplied: { ...contextRequest, frontier: { ...after, cursor: 8 }, generation: pastGeneration, historicalDigest: sha(checkpoint), liveDigest: sha('old-live') },
    completion: { operationId, holder: previous, before, threadId, requestDigest: request.digest, after,
      compactionItemId: 'compact-item', compactTurnId: 'compact-turn', terminal: 'completed', qualifiedGeneration: pastGeneration, windowId: 'applied-window' } };
  const document = { version: 1, scope, revision: overrides?.empty ? 0 : 7, active: null,
    retained: overrides?.empty ? null : retained, retired: null };
  const journal = JSON.stringify(document);
  await writeFile(join(source.compaction.path, 'compaction.json'), journal, { mode: 0o600 });
  const name = join(source.home.path, relative);
  const rollout = JSON.stringify({ timestamp: '2026-08-11', type: 'session_meta', payload: { id: threadId, cwd, model_provider: 'openai' } }) + '\n'
    + JSON.stringify({ timestamp: '2026-08-11', type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'unchanged transcript' }] } }) + '\n';
  await mkdir(dirname(name), { mode: 0o700, recursive: true });
  await writeFile(name, rollout, { mode: 0o600 });
  await writeFile(join(source.home.path, 'auth.json'), 'must never be copied', { mode: 0o600 });
  let authorised = true;
  const current = () => authorised;
  const expected = { ...scope, cwd, current };
  const input = { ...expected, source, target, restoreGeneration, journalSha256: sha(journal),
    prior: { allocationId: '2'.repeat(32), holderId: previous.holderId, generation: previous.generation, epoch: previous.controllerEpoch,
      descriptorSha256: sha('old descriptor'), activationSha256: sha('old activation'), retirementSha256: sha('observed retirement') } };
  return { input, expected, source, target, document, journal, rollout, name, revoke() { authorised = false; } };
}
