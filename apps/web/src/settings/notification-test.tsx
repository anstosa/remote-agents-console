import { useRef, useState } from 'react';
import type { SettingsRequest } from './contracts.js';

// allow the bounded server send to finish before the page gives up
const testResponseDeadlineMs = 15_000;

// test the effective server channel without submitting draft configuration
export function NotificationTest({ request, disabled }: { request: SettingsRequest; disabled: boolean }) {
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ error: boolean; message: string }>();

  // guard rapid clicks before the pending render and never retry automatically
  const send = async () => {
    // only one explicit user action owns this request
    if (sending.current || disabled) return;
    sending.current = true;
    setPending(true);
    setResult(undefined);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), testResponseDeadlineMs);
    try {
      const response = await request('/api/notifications/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: controller.signal });
      const payload: unknown = await response.json().catch(() => undefined);
      const value = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : undefined;
      const channel = value?.channel === 'apprise' ? 'Apprise' : value?.channel === 'browser' ? 'browser push' : undefined;
      // provider acceptance does not promise receipt on a particular device
      if (response.ok && value?.outcome === 'accepted' && channel !== undefined) {
        setResult({ error: false, message: `Test notification accepted by ${channel}. Check your notifications.` });
      } else if (value?.outcome === 'ambiguous') {
        setResult({ error: true, message: 'Delivery could not be confirmed. Check your notifications before sending another test.' });
      } else if (response.status === 429) {
        setResult({ error: true, message: 'Too many test notifications. Wait a moment before trying again.' });
      } else if (response.status === 401 || response.status === 403 || response.status === 423) {
        setResult({ error: true, message: 'Sign in and take control from this browser to send a test notification.' });
      } else if (value?.outcome === 'not-sent' || value?.error === 'notification_channel_unavailable' || value?.error === 'invalid_notification_test') {
        setResult({ error: true, message: 'No test notification was sent. Check the active channel’s configuration or browser enrollment.' });
      } else {
        // malformed or gateway responses cannot establish that nothing was sent
        setResult({ error: true, message: 'Delivery could not be confirmed. Check your notifications before sending another test.' });
      }
    } catch {
      // a lost response may follow an accepted notification
      setResult({ error: true, message: 'Delivery could not be confirmed. Check your notifications before sending another test.' });
    } finally {
      window.clearTimeout(timer);
      sending.current = false;
      setPending(false);
    }
  };

  return <div className="settings-schema-section">
    <div className="settings-inline-actions"><button type="button" disabled={disabled || pending} aria-busy={pending || undefined} onClick={() => { /* send only from an explicit button action */ void send(); }}>{pending ? 'Sending…' : 'Send test notification'}</button></div>
    <p className="settings-preference-description">Uses the active channel. Save and restart RAC before testing changed settings.</p>
    {result !== undefined && <p role={result.error ? 'alert' : 'status'}>{result.message}</p>}
  </div>;
}
