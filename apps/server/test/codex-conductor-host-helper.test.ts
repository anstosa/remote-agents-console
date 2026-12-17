import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CodexConductorSidecarMainRead, CodexConductorSidecarMainSnapshot } from '../src/transports/codex-conductor-holder-control.js';
import { correlateCodexConductorHostHelperHistory, publishCodexConductorHostHelperRequest, readCodexConductorHostHelperReceipt,
  type CodexConductorHostHelperRequest } from '../src/transports/codex-conductor-host-helper.js';
import { codexConductorHistoricalSource } from '../src/transports/codex-conductor-history.js';
import type { CodexConductorHostSidecarStore } from '../src/transports/codex-conductor-host-sidecars.js';

const owned: string[] = [];
const digest = 'a'.repeat(64);
const threadId = 'helper-fixture-thread';
const holder = { holderId: 'helper-fixture-holder', generation: 'fixture-generation', controllerEpoch: 3 };

// clean only the exact private directories each scenario creates
afterEach(async () => {
  for (const path of owned.splice(0)) await rm(path, { recursive: true, force: true });
});

// build an actual private inode, with no production credentials or authority
async function storeFixture(): Promise<CodexConductorHostSidecarStore> {
  const path = await mkdtemp('/tmp/rac-helper-artifact-');
  owned.push(path);
  const st = await lstat(path, { bigint: true });
  return { directory: { path, uid: Number(st.uid), device: String(st.dev), inode: String(st.ino) }, key: randomBytes(32),
    scope: { instanceId: 'fixture', ownerAgentId: 'fixture-owner', placeId: 'fixture:/demo', projectId: 'fixture-project',
      holderId: holder.holderId, generation: holder.generation, descriptorSha256: digest, evidenceSha256: digest,
      policySha256: digest, accountDigest: digest, catalogSha256: digest, selectionSha256: digest, selection: { method: 'thread/start' } } };
}

// represent a bounded copy of the data that actual HolderControl correlates
function read(method: string, sequence: number, params: Record<string, unknown>, result: unknown): CodexConductorSidecarMainRead {
  return { method, sequence, params, result, epoch: holder.controllerEpoch, requestSha256: digest, resultSha256: digest };
}

// select one complete read chain, including genuinely omitted candidate types
function historyFixture(): { body: CodexConductorHostHelperRequest; snapshot: CodexConductorSidecarMainSnapshot } {
  const body = { operationId: randomUUID(), threadId, epoch: holder.controllerEpoch, from: 8, cut: 22, operatorFocus: 'fixture focus' };
  const params = { threadId, limit: 32, sortDirection: 'desc', itemsView: 'full' };
  const first = { id: 'turn-1', status: 'completed', items: [{ id: 'one', type: 'userMessage', content: [{ type: 'text', text: 'report text' }] },
    { id: 'hidden', type: 'reasoning', content: ['private native reasoning'] }] };
  const second = { id: 'turn-2', status: 'interrupted', items: [{ id: 'two', type: 'agentMessage', phase: 'final_answer', text: 'visible answer' }] };
  const snapshot = { threadId, frontier: body.cut, terminalTurnId: second.id, reads: [
    read('thread/read', 10, { threadId, includeTurns: false }, { thread: { id: threadId } }),
    read('thread/turns/list', 13, params, { data: [second], nextCursor: 'page-two' }),
    read('thread/turns/list', 18, { ...params, cursor: 'page-two' }, { data: [first], nextCursor: null }),
    read('thread/contextRefresh/readback', 22, { threadId }, { status: 'available' }),
  ] };
  return { body, snapshot };
}

// a correctly sequenced private history may project visible report and assistant data only
it('correlates complete native pages to the exact selected Main cut', () => {
  const { body, snapshot } = historyFixture();
  const correlated = correlateCodexConductorHostHelperHistory(body, snapshot);
  expect(correlated).toMatchObject({ lastTurnId: 'turn-2', cached: { status: 'available' } });
  expect(correlated?.olderHistoryOmitted).toBeUndefined();
  const source = codexConductorHistoricalSource({ turns: correlated?.turns, previousCheckpoint: null, operatorFocus: 'fixture focus' });
  expect(source.input).toMatchObject({ omittedBefore: 1, records: [
    { turnId: 'turn-1', kind: 'report', text: 'report text' },
    { turnId: 'turn-2', kind: 'assistant-message', text: 'visible answer' },
  ] });
  expect(JSON.stringify(source.input)).not.toContain('private native reasoning');
});

// only a genuine capped read chain can commit to a history tail rather than a complete prefix
it('binds the exact newest 256 turns and carries a prior checkpoint without guessing omitted counts', () => {
  const { body, snapshot } = historyFixture();
  const params = { threadId, limit: 32, sortDirection: 'desc', itemsView: 'full' };
  const turns = Array.from({ length: 300 }, (_, index) => ({ id: `turn-${300 - index}`, status: 'completed', items: [
    { id: 'assistant', type: 'agentMessage', phase: 'final_answer', text: `answer for turn ${300 - index}` },
  ] }));
  const pages = Array.from({ length: 8 }, (_, page) => read('thread/turns/list', 13 + page,
    { ...params, ...(page === 0 ? {} : { cursor: `older-${page}` }) }, {
      data: turns.slice(page * 32, (page + 1) * 32), nextCursor: `older-${page + 1}`,
    }));
  const last = { ...snapshot, terminalTurnId: turns[0]!.id, reads: [snapshot.reads[0]!, ...pages, snapshot.reads.at(-1)!] };
  const tail = correlateCodexConductorHostHelperHistory(body, last);
  expect(tail).toMatchObject({ lastTurnId: 'turn-300', olderHistoryOmitted: true });
  expect(tail?.turns).toEqual(turns.slice(0, 256).reverse());
  const previousCheckpoint = JSON.stringify({ version: 1, standingDecisions: ['older standing decision'], openQuestions: [],
    currentWork: [], nextSteps: [], promises: [], watchIds: [], workerIds: [] });
  const history = codexConductorHistoricalSource({ ...tail!, previousCheckpoint });
  const complete = codexConductorHistoricalSource({ turns: tail?.turns, previousCheckpoint });
  expect(history.input).toMatchObject({ previousCheckpoint, olderHistoryOmitted: true, omittedBefore: 0 });
  expect(history.historyDigest).not.toBe(complete.historyDigest);
  expect(history.inputDigest).not.toBe(complete.inputDigest);
  expect(history.input.records[0]?.text).toBe('answer for turn 45');
  expect(history.input.records.at(-1)?.text).toBe('answer for turn 300');
});

// partial and unrelated metadata never counts as an empty or completed Main history
it('refuses omitted pages, reordered cut, cursor loops, foreign thread and old epochs', () => {
  const { body, snapshot } = historyFixture();
  const [selected, first, second, cached] = snapshot.reads;
  const rejects = [
    { ...snapshot, threadId: 'other-thread' },
    { ...snapshot, frontier: 23 },
    { ...snapshot, terminalTurnId: 'stale-turn' },
    { ...snapshot, reads: [selected!, first!, cached!] },
    { ...snapshot, reads: [selected!, second!, first!, cached!] },
    { ...snapshot, reads: [selected!, { ...first!, params: { ...first!.params, sortDirection: 'asc' } }, second!, cached!] },
    { ...snapshot, reads: [selected!, { ...first!, result: { data: [{ id: 'turn-2', status: 'inProgress', items: [] }], nextCursor: 'page-two' } }, second!, cached!] },
    { ...snapshot, reads: [selected!, first!, { ...second!, result: { data: [], nextCursor: 'page-two' } }, cached!] },
    { ...snapshot, reads: [selected!, first!, { ...second!, epoch: 2 }, cached!] },
    { ...snapshot, reads: [selected!, first!, second!, { ...cached!, params: { threadId: 'foreign' } }] },
    { ...snapshot, reads: [selected!, first!, second!, { ...cached!, sequence: 21 }] },
    { ...snapshot, reads: [selected!, first!, second!, { ...cached!, method: 'account/read' }] },
  ];
  for (const source of rejects) expect(correlateCodexConductorHostHelperHistory(body, source)).toBeUndefined();
});

// private requests are write-once even after evidence has been misplaced or replaced
it('publishes a bounded selector under the actual directory and refuses duplicate or malformed requests', async () => {
  const store = await storeFixture();
  const { body } = historyFixture();
  const request = publishCodexConductorHostHelperRequest(store, body);
  expect(request).toBe(createHash('sha256').update(JSON.stringify(body)).digest('hex'));
  const file = join(store.directory.path, `helper-request-${request}.json`);
  expect((await lstat(file)).mode & 0o7777).toBe(0o600);
  const data = JSON.parse(await readFile(file, 'utf8'));
  expect(data).toEqual({ row: body, mac: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  expect(publishCodexConductorHostHelperRequest(store, body)).toBeUndefined();
  expect(publishCodexConductorHostHelperRequest(store, { ...body, cut: body.from })).toBeUndefined();
  expect(publishCodexConductorHostHelperRequest(store, { ...body, operationId: '../../other' })).toBeUndefined();
  expect(publishCodexConductorHostHelperRequest(store, { ...body, operatorFocus: '🙂'.repeat(2049) })).toBeUndefined();
  expect(publishCodexConductorHostHelperRequest(store, { ...body, argv: ['not part of request'] } as typeof body)).toBeUndefined();
  const original = `${store.directory.path}.retained`;
  await rename(store.directory.path, original);
  owned.push(original);
  expect(publishCodexConductorHostHelperRequest(store, { ...body, from: body.from - 1 })).toBeUndefined();
});

// public digest agreement or a row claiming cleanup never substitutes for the actual host writer
it('does not accept missing or forged ready/no-effect evidence', async () => {
  const store = await storeFixture();
  const { body } = historyFixture();
  const request = publishCodexConductorHostHelperRequest(store, body)!;
  const row = { kind: 'no-main-effect', operationId: body.operationId, requestSha256: request, threadId, holder,
    before: { revision: 7, cursor: body.cut, historyDigest: digest, lastTurnId: 'turn-2' },
    helperRetiredSha256: digest, requestDigest: null, neverReleased: true };
  const receipt = createHash('sha256').update(JSON.stringify(row)).digest('hex');
  expect(readCodexConductorHostHelperReceipt(store, request, receipt)).toBeUndefined();
  await writeFile(join(store.directory.path, `helper-no-effect-${request}.json`), JSON.stringify({ row, mac: digest }) + '\n', { mode: 0o600 });
  expect(readCodexConductorHostHelperReceipt(store, request, receipt)).toBeUndefined();
  expect(readCodexConductorHostHelperReceipt(store, '../../foreign', receipt)).toBeUndefined();
});

// a fixture HMAC demonstrates exact artifact ownership without asserting any real process retirement
it('pins authenticated receipt bytes to inode, store scope and expected digest', async () => {
  const store = await storeFixture();
  const { body } = historyFixture();
  const selector = publishCodexConductorHostHelperRequest(store, body)!;
  const path = join(store.directory.path, `helper-no-effect-${selector}.json`);
  const row = { kind: 'no-main-effect', operationId: body.operationId, requestSha256: selector, threadId, holder,
    before: { revision: 7, cursor: body.cut, historyDigest: digest, lastTurnId: 'turn-2' },
    helperRetiredSha256: digest, requestDigest: null, neverReleased: true };
  const expected = createHash('sha256').update(JSON.stringify(row)).digest('hex');
  await writeFile(path, '{}', { mode: 0o600 });
  const st = await lstat(path, { bigint: true });
  const mac = createHmac('sha256', store.key).update('rac-conductor/private-helper/no-effect/v1\0')
    .update(JSON.stringify([store.directory, store.scope, String(st.dev), String(st.ino), row])).digest('hex');
  const bytes = JSON.stringify({ row, mac }) + '\n';
  await writeFile(path, bytes);
  expect(readCodexConductorHostHelperReceipt(store, selector, expected)).toEqual(row);
  expect(readCodexConductorHostHelperReceipt(store, selector, digest)).toBeUndefined();
  expect(readCodexConductorHostHelperReceipt({ ...store, key: randomBytes(32) }, selector, expected)).toBeUndefined();
  expect(readCodexConductorHostHelperReceipt({ ...store, scope: { ...store.scope, ownerAgentId: 'foreign' } }, selector, expected)).toBeUndefined();
  await rename(path, `${path}.retained`);
  await writeFile(path, bytes, { mode: 0o600 });
  expect(readCodexConductorHostHelperReceipt(store, selector, expected)).toBeUndefined();
});
