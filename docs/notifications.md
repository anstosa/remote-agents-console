# Notification delivery

**Settings → Notifications** selects one server-wide channel. Choose **Browser
push** to enroll each receiving browser or **Join** to send directly to the
individual devices listed in Settings. Save changes, then restart RAC to apply
them. **Send test notification** uses the channel and connection currently active
on the server.

## Browser push

Select **Enable alerts** on each receiving browser. Mobile browsers require a tap
to grant permission. On iOS 16.4 or later, install RAC on the Home Screen and open
it from there before enabling alerts. Server alerts can arrive while RAC is closed.
Existing subscriptions continue receiving ordinary alerts after an upgrade.
Ordered update alerts become eligible after the active service worker confirms
support during enrollment.

After upgrading, reload existing RAC tabs so the page can confirm its session
before changing the tray. Until the browser activates the current service worker,
an older worker can apply committed receipts to exact alerts it already shows.
That worker cannot recheck the page session before the queued operation runs or
remember the committed acknowledgement when the tray is empty. Late alerts may
appear in the meantime.

When upgrading a stopped v1 tmux writer, its process-local recovery salt and
original session binding are unavailable. Focusing the current pane cannot
automatically attach unmatched historical alerts, even if that process is still
running. RAC can apply acknowledgements already recorded and recover exact Join
records through their original targets. Unmatched history remains visible until
RAC has positive evidence to retire it.

## Join

In **Join connection**, enter the API key from your Join account and add each
individual device ID that should receive RAC alerts. **Notification group** is
an optional display label in Join and defaults to `RAC`. The device ID list
controls delivery. Save and restart RAC, then test from Settings.

An existing Apprise configuration shows **Disabled** after upgrading. To migrate,
choose Browser push and enroll the receiving browsers, or choose Join and enter
the key and device IDs directly. Saving the new selection removes the old Apprise
connection from the structured settings. Delivery resumes through the new channel
after restart. A binary downgrade of retained Davo data to a build without
channel metadata is outside the supported persistence contract.

Each Join alert uses the configured public RAC origin for its click target, the
status badge at `/notification-badge.png`, and the configured server artwork at
`/favicon.png`. The PNG falls back to the built-in terminal artwork when a named
icon is missing. Receiving devices need to reach the icon URLs without a RAC
browser session. Tapping the alert opens its corresponding RAC destination.

When RAC requests dismissal through Join, it replaces the original notification
ID with a notification that requests a 1 ms display time. The replacement may
appear briefly, even when the original has already disappeared. Join confirms
request acceptance. Device-level removal can vary, and RAC has no device receipt
for it. **Notification history** shows available recovery actions by record. A
retry uses the original Join connection and recipient set when that connection
is available.
