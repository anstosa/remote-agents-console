import { expect, test } from '@playwright/test';
import { deliverPush, harnessPath, origin, readNotifications, registerPushWorker } from './push-worker-fixture.js';

// use full chromium so headless notification permissions remain available
test.use({ channel: 'chromium' });

// create one strict provider payload
function strictEvent(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    eventId: 'event-a',
    eventEpoch: '11111111-1111-4111-8111-111111111111',
    eventSequence: 1,
    entityId: 'agent:agent-a',
    generatedAt: Date.now() - 60_000,
    kind: 'question',
    agentId: 'agent-a',
    tag: 'agent-status-agent-a',
    displayTag: 'rac-v1-agent-status-agent-a',
    url: '/#agent=agent-a',
    worktreeId: 'shared-worktree',
    title: 'Question in Remote Agents',
    body: 'Choose a deployment target?',
    ...overrides
  };
}

// exercise closed-window delivery and strict freshness in chromium
test('retains strict current and compatibility notifications while the app is closed', async ({ context, page }) => {
  test.setTimeout(60_000);
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await registerPushWorker(page, session);
  const eventA = strictEvent();

  await page.goto('about:blank');
  expect(context.pages().filter(candidate => candidate.url().startsWith(origin))).toHaveLength(0);
  await deliverPush(session, registrationId, eventA);

  await page.goto(`${origin}${harnessPath}`);
  await expect.poll(async () => await readNotifications(page)).toEqual([expect.objectContaining({
    title: eventA.title,
    body: eventA.body,
    tag: eventA.displayTag,
    timestamp: eventA.generatedAt,
    requireInteraction: true,
    data: expect.objectContaining({
      eventId: eventA.eventId,
      eventEpoch: eventA.eventEpoch,
      eventSequence: eventA.eventSequence,
      tag: eventA.tag,
      logicalTag: eventA.tag,
      displayTag: eventA.displayTag,
      url: '/#worktree=shared-worktree'
    })
  })]);

  await deliverPush(session, registrationId, eventA, page);
  await expect.poll(async () => (await readNotifications(page)).filter(notification => notification.tag === eventA.displayTag)).toHaveLength(1);

  const sibling = strictEvent({
    eventId: 'event-sibling',
    entityId: 'agent:agent-sibling',
    agentId: 'agent-sibling',
    tag: 'agent-status-agent-sibling',
    displayTag: 'rac-v1-agent-status-agent-sibling',
    url: '/#agent=agent-sibling',
    title: 'Sibling question',
    body: 'Sibling needs input'
  });
  await deliverPush(session, registrationId, sibling, page);
  await expect.poll(async () => (await readNotifications(page)).filter(notification => notification.tag.startsWith('rac-v1-agent-status-'))).toHaveLength(2);

  const eventB = strictEvent({ eventId: 'event-b', eventSequence: 2, kind: 'finished', title: 'Done working', body: 'Ready for a new prompt' });
  await deliverPush(session, registrationId, eventB, page);
  await expect.poll(async () => (await readNotifications(page)).find(notification => notification.tag === eventA.displayTag)?.data).toEqual(expect.objectContaining({ eventId: 'event-b', eventSequence: 2 }));

  await deliverPush(session, registrationId, eventA, page);
  await expect.poll(async () => (await readNotifications(page)).filter(notification => notification.tag.startsWith('rac-v1-compat-'))).toHaveLength(1);
  const afterDelayed = await readNotifications(page);
  expect(afterDelayed.find(notification => notification.tag === eventA.displayTag)?.data).toEqual(expect.objectContaining({ eventId: 'event-b', eventSequence: 2 }));
  expect(afterDelayed.find(notification => notification.tag.startsWith('rac-v1-compat-'))).toEqual(expect.objectContaining({
    silent: true,
    data: expect.objectContaining({ eventId: 'event-a', eventSequence: 1 })
  }));

  await deliverPush(session, registrationId, strictEvent({ eventId: 'event-conflict', eventSequence: 2, title: 'Conflicting event' }), page);
  await deliverPush(session, registrationId, strictEvent({ eventId: 'event-new-epoch', eventEpoch: '22222222-2222-4222-8222-222222222222', title: 'New epoch event' }), page);
  await expect.poll(async () => (await readNotifications(page)).filter(notification => notification.tag.startsWith('rac-v1-compat-'))).toHaveLength(3);

  await deliverPush(session, registrationId, { title: 'Legacy alert', body: 'Still visible', tag: 'rac-update', kind: 'system', url: '/#server-update' }, page);
  await expect.poll(async () => (await readNotifications(page)).some(notification => notification.tag === 'rac-update')).toBe(true);
  expect((await readNotifications(page)).find(notification => notification.tag === eventA.displayTag)?.data).toEqual(expect.objectContaining({ eventId: 'event-b' }));

  // retain distinct incomplete future alerts without replacing strict current
  await deliverPush(session, registrationId, { schemaVersion: 2, title: 'Future alert one', body: 'First identityless alert', tag: eventA.displayTag }, page);
  await deliverPush(session, registrationId, { schemaVersion: 2, title: 'Future alert two', body: 'Second identityless alert', tag: eventA.displayTag }, page);
  await expect.poll(async () => (await readNotifications(page)).filter(notification => notification.title.startsWith('Future alert'))).toEqual([
    expect.objectContaining({ title: 'Future alert one', tag: '', silent: true }),
    expect.objectContaining({ title: 'Future alert two', tag: '', silent: true })
  ]);
  expect((await readNotifications(page)).find(notification => notification.tag === eventA.displayTag)?.data).toEqual(expect.objectContaining({ eventId: 'event-b' }));
  await session.detach();
});
