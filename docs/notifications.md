# Notification delivery

Settings → Notifications selects one server-wide delivery channel: browser push
or an external Apprise API. Apprise settings reference a configuration key whose
destinations are managed in that service. Connection changes take effect after
restarting RAC. **Send test notification** uses the active channel.

RAC sends Apprise the notification title and plain message text, plus these
template values:

| Name | Value |
| --- | --- |
| `icon_url` | The generic RAC status badge, `/notification-badge.png` |
| `large_icon_url` | A PNG of the configured server artwork, `/favicon.png` |
| `target_url` | The notification's destination on this RAC server |

All three URLs use the configured public origin. The destination is carried
separately from the message text. For Join, configure the saved Apprise template
to map `icon_url` to `smallicon`, `large_icon_url` to `icon`, and `target_url` to
`url`. Join opens that URL when the notification is tapped. A template that
does not map `target_url` will not provide that click action.

Use named YAML settings for these form fields (`-smallicon`, `-icon`, and
`-url`) so URL fragments and query delimiters stay inside the field values.
Keep the configured Join query fields, including `-apikey` and the device
destination, in that same settings group: named query settings replace the
URL's query-field group rather than merging into it. Preserve field casing.

The PNG endpoint follows the selected server SVG artwork and uses the built-in
terminal artwork when a named icon is missing. Icon URLs must be reachable by
the receiving device without a RAC browser session.

After an upgrade, existing browser subscriptions continue receiving ordinary
alerts. Ordered update alerts become eligible after the active worker confirms
support during enrollment. When Apprise is active, older open pages must reload
before checking update availability or starting and polling guided reviews; their
workspace and unsaved drafts stay mounted until they choose to reload.

Channel switches and restarts use the current build. Binary downgrade of retained
Davo data to a build without channel metadata is outside this change's supported
persistence contract.
