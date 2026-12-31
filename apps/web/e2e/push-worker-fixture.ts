import { expect, type CDPSession, type Page } from '@playwright/test';

export const origin = process.env.RAC_PUSH_TEST_ORIGIN ?? 'http://127.0.0.1:4173';
export const harnessPath = '/push-worker-harness';

type WorkerNotification = {
  title: string;
  body: string;
  tag: string;
  timestamp: number;
  requireInteraction: boolean;
  silent: boolean | null;
  data: Record<string, unknown>;
};

// register the shipped worker and return its chromium registration id
export async function registerPushWorker(page: Page, session: CDPSession, harness = { origin, path: harnessPath, title: 'push worker harness' }) {
  let registrationId: string | undefined;
  // retain the matching registration from chromium updates
  session.on('ServiceWorker.workerRegistrationUpdated', event => {
    registrationId = event.registrations.find(registration => registration.scopeURL === `${harness.origin}/` && !registration.isDeleted)?.registrationId ?? registrationId;
  });
  await session.send('ServiceWorker.enable');
  // keep the harness independent from the application backend
  await page.route(`**${harness.path}`, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>${harness.title}</title>` }));
  await page.goto(`${harness.origin}${harness.path}`);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  });
  await expect.poll(() => registrationId).toBeTruthy();
  return registrationId!;
}

// deliver one synthetic push through chromium's worker pipeline
export async function deliverPush(session: CDPSession, registrationId: string, payload: object, page?: Page, workerOrigin = origin) {
  await session.send('ServiceWorker.deliverPushMessage', { origin: workerOrigin, registrationId, data: JSON.stringify(payload) });
  // fence later pushes behind this worker queue position
  if (page !== undefined) await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    // reject a missing active worker explicitly
    if (registration?.active === null || registration?.active === undefined) throw new Error('active service worker unavailable');
    const requestId = `push-fence-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const acknowledgement = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = window.setTimeout(() => {
        channel.port1.close();
        reject(new Error('worker queue fence timed out'));
      }, 15_000);
      channel.port1.onmessage = event => {
        window.clearTimeout(timer);
        channel.port1.close();
        resolve(event.data as Record<string, unknown>);
      };
      registration.active!.postMessage({ protocolVersion: 1, requestId, operation: 'inventory' }, [channel.port2]);
    });
    // require one correlated inventory response
    if (acknowledgement.requestId !== requestId || acknowledgement.outcome !== 'listed') throw new Error('worker queue fence rejected');
  });
}

// inspect notifications retained by the real browser registration
export async function readNotifications(page: Page): Promise<WorkerNotification[]> {
  return await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    // reject a broken harness explicitly
    if (registration === undefined) throw new Error('service worker registration unavailable');
    const notifications = await registration.getNotifications();
    return notifications.map(notification => ({
      title: notification.title,
      body: notification.body,
      tag: notification.tag,
      timestamp: (notification as Notification & { timestamp?: number }).timestamp,
      requireInteraction: notification.requireInteraction,
      silent: notification.silent,
      data: notification.data as Record<string, unknown>
    }));
  });
}
