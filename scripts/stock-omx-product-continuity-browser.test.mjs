// exercise the fixed two-prompt fence and ordered transcript contract offline
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { continuityMutationFence, continuityTranscript, actualContinuityAnswers } from '../apps/web/e2e/stock-omx-product-continuity-browser.mjs';

const agent = '11111111-1111-4111-8111-111111111111';
const path = `/api/agents/${agent}/prompt`;
const turnA = '22222222-2222-7222-8222-222222222222';
const turnB = '33333333-3333-7333-8333-333333333333';
const staged = '/tmp/s-fixture/rac/node_modules/.remote-agent-console/attachments/abcdefghijklmnop/qualification-marker.txt';

// prove no unauthenticated, stale, edited or foreign mutation is admitted by this phase fence
test('only the two locally generated exact request bodies pass once and in order', () => {
  const fence = continuityMutationFence(agent);
  const post = (body, target = path, method = 'POST') => fence.permit({ method, path: target, body });
  assert.equal(post({ prompt: 'arbitrary' }), false);
  assert.throws(() => fence.stageQueued());
  const first = fence.stageFirst();
  const markerBytes = Buffer.from(first.attachments[0].data, 'base64');
  assert.match(markerBytes.toString(), /^[0-9a-f]{32}\n$/u);
  assert.equal(createHash('sha256').update(markerBytes).digest('hex'), fence.attachmentSha256());
  assert.equal(first.prompt.includes(markerBytes.toString().trim()), false);
  assert.equal(post({ ...first, attachments: [] }), false);
  assert.equal(post({ ...first, attachments: [{ ...first.attachments[0], data: 'YQ==' }] }), false);
  assert.equal(post({ ...first, extra: true }), false);
  assert.equal(post(first, '/api/agents/foreign/prompt'), false);
  assert.equal(post(first, path, 'PUT'), false);
  assert(post(JSON.parse(JSON.stringify(first))));
  assert.equal(post(first), false);
  const queued = fence.stageQueued();
  assert.equal(post({ ...queued, attachments: first.attachments }), false);
  assert.equal(post({ ...queued, prompt: first.prompt }), false);
  assert.equal(queued.prompt.includes(markerBytes.toString().trim()), false);
  assert(post(JSON.parse(JSON.stringify(queued))));
  assert.equal(post(queued), false);
  assert(fence.completed());
});

// produce inert transcript evidence with exact canonical client and native turn identities
function fixture() {
  const fence = continuityMutationFence(agent);
  const first = fence.stageFirst();
  assert(fence.permit({ method: 'POST', path, body: first }));
  const second = fence.stageQueued();
  const answers = fence.expectedAnswers();
  const items = [
    { id: 'bootstrap', kind: 'settled', outcome: 'cancelled' },
    { id: '44444444-4444-4444-8444-444444444444', kind: 'message', role: 'user', text: `${first.prompt}\n\nAttached files:\n@${staged}` },
    { id: 'tool', kind: 'tool', state: 'done' },
    { id: 'answer-a', kind: 'message', role: 'assistant', text: answers[0] },
    { id: `${turnA}:settled`, kind: 'settled', outcome: 'done' },
    { id: '55555555-5555-4555-8555-555555555555', kind: 'message', role: 'user', text: second.prompt, queued: true },
    { id: 'answer-b', kind: 'message', role: 'assistant', text: answers[1] },
    { id: `${turnB}:settled`, kind: 'settled', outcome: 'done' },
  ];
  return { items, answers };
}

// attach proof to the exact settled native sections; reordering, duplicate delivery and second tool reads fail
test('transcript proof requires one delivery and one exact readback in each ordered native turn', () => {
  const { items, answers } = fixture();
  const result = continuityTranscript(items, ['bootstrap'], answers);
  assert.equal(result.attachedPath, staged);
  assert.deepEqual(result.turns.map(turn => turn.turnId), [turnA, turnB]);
  const negatives = [
    rows => rows.splice(1, 0, rows[1]),
    rows => rows.splice(4, 0, rows.splice(5, 1)[0]),
    rows => { rows[1].text = rows[1].text.replace('/rac/', '/foreign/'); },
    rows => { rows[3].text = 'invented answer'; },
    rows => { rows[4].outcome = 'failed'; },
    rows => { rows[7].id = rows[4].id; },
    rows => rows.splice(6, 0, { id: 'new-read', kind: 'tool', state: 'done' }),
    rows => rows.splice(0, 1),
  ];
  // each negative destroys one required observation instead of simulating a runtime success
  for (const mutate of negatives) {
    const bad = structuredClone(items);
    mutate(bad);
    assert.throws(() => continuityTranscript(bad, ['bootstrap'], answers));
  }
});


// accept the bounded deterministic suffix without relaxing the actual attachment readback
test('recognizes one exact marker and a bounded deterministic streaming response', () => {
  const { items, answers } = fixture();
  const marker = answers[1];
  items[3].text = '\n' + [marker, ...Array(24).fill('qualification stream check')].join('\n') + '\n';
  const actual = actualContinuityAnswers(items, ['bootstrap'], marker);
  assert.equal(actual.streamLines, 24);
  assert.equal(actual.answers[0], items[3].text.trim());
  assert.deepEqual(continuityTranscript(items, ['bootstrap'], actual.answers).turns.map(turn => turn.turnId), [turnA, turnB]);
  assert.throws(() => actualContinuityAnswers(items, ['bootstrap'], 'another marker'));
  items[3].text = [marker, ...Array(23).fill('qualification stream check')].join('\n');
  assert.throws(() => actualContinuityAnswers(items, ['bootstrap'], marker));
});
