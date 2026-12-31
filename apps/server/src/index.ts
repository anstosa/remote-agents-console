import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { acquireConfig, migrationErrorLines } from './migrations/boot.js';
import { retireBookmarks } from './conversations/retire-bookmarks.js';
import { formatSavedPromptsToNotes, migrateSavedPromptsToNotes } from './migrations/saved-prompts-to-notes.js';
import { buildApp } from './app.js';
import { ControlService } from './auth/control.js';
import { WorktreeNoteService } from './notes/service.js';
import { DiscoveryService } from './discovery/service.js';
import { TmuxCommandRegistry } from './tmux/command-registry.js';
import { TmuxAdapter } from './tmux/adapter.js';
import { PushService } from './push-service.js';
import { NotificationDelivery } from './notification-delivery.js';
import { closeOnTermination } from './shutdown.js';
import { AgentNotificationCoordinator } from './notifications.js';
import { dashboardFingerprint, DashboardUpdates, type DashboardPayload } from './dashboard/updates.js';
import { CleanupService } from './cleanup/service.js';
import { CleanupMonitor } from './cleanup/monitor.js';
import { WorktreeLaunchStore } from './worktrees/store.js';
import { WorktreeManagementService } from './worktrees/management.js';
import { PullRequestSwitchService } from './pull-requests/switch-service.js';
import { GithubService } from './github/service.js';
import { serverCheckout } from './workspaces/server-checkout.js';
import type { Project } from './domain/models.js';
import { attestBoot, bootInstallation } from './settings/boot.js';
import type { ConfigSourceMigration } from './migrations/runner.js';

// use the fixed installer identity for native environment sources
const settingsInstallation = await bootInstallation().catch(() => { process.stderr.write('Settings host capability unavailable; configuration remains read-only.\n'); return undefined; });
const envFile = settingsInstallation?.sources.env?.serverPath ?? new URL('../../../.env', import.meta.url);
// retain inherited environment precedence during bootstrap
if (existsSync(envFile)) process.loadEnvFile(envFile);
let applicationContent = '';
let applicationMigration: ConfigSourceMigration | undefined;

// migrate a legacy config in place, then validate; surface every content or writability
// problem as `Configuration invalid:` lines and exit, never an unhandled-rejection trace
// preserve the exact consumed source and any completed config-only migration
const config = await acquireConfig(process.env, undefined, (content, migration) => { applicationContent = content; applicationMigration = migration; }).catch((error: unknown) => {
  for (const message of migrationErrorLines(error)) process.stderr.write(`Configuration invalid: ${message}\n`);
  process.exit(1);
});
// retire any pre-existing Bookmark store once: log each saved bookmark and set the file aside
// (Conversations replace bookmarks; ADR 0007). A missing file is a no-op, so this fires once.
await retireBookmarks();
// dashboard commands share a quiet connection independently of browser viewers
const tmux = new TmuxAdapter(new TmuxCommandRegistry()); const worktreeStore = new WorktreeLaunchStore(); const github: GithubService = new GithubService({ projects: (): readonly Project[] => discovery.projectsNow(), worktrees: () => discovery.worktreesNow(), seenFile: join(serverCheckout(), '.data/github-seen.json') }); const discovery = new DiscoveryService(undefined, tmux, undefined, github, config.adapters, config.projects, worktreeStore, undefined, config.scratchDirectory, config.launchHome); const push = new PushService(); const prSwitch = new PullRequestSwitchService(config, discovery, github); const worktreeManagement = new WorktreeManagementService(() => discovery.projectsNow(), undefined, github, prSwitch); const cleanup = new CleanupService(discovery, undefined, tmux, undefined, worktreeManagement);
const dashboardPollMs = config.pollIntervalMs;
const notificationDelivery = new NotificationDelivery(config.notifications, config.publicOrigin, push);
// prepare the signing identity only when browser delivery is active
await notificationDelivery.initializeBrowser();
const notifications = new AgentNotificationCoordinator(notification => notificationDelivery.notify(notification).then(() => undefined), Math.max(2_000, dashboardPollMs * 2));
const dashboardUpdates = new DashboardUpdates<DashboardPayload>(dashboardFingerprint, {
  thresholdMs: dashboardPollMs,
  // record only slow loader operations with one private correlation id
  record: (stage, observation) => { void push.diagnostics.record(stage, { eventId: observation.operationId, status: observation.status }, observation.at).catch(() => undefined); }
});
// carry any legacy saved prompts into Notes before the app builds, then hand buildApp the same
// notes service; the source file is moved aside so a second boot is a no-op. This must run AFTER
// acquireConfig (above), which re-keys a legacy saved-prompts file onto `<projectId>:<realpath>`
// wire ids — otherwise projectIdOf would read a legacy key and skip every prompt as unconfigured.
const notes = new WorktreeNoteService();
const savedPromptsLines = formatSavedPromptsToNotes(await migrateSavedPromptsToNotes({ projectIds: config.projects.map(project => project.id), notes }));
if (savedPromptsLines.length > 0) { process.stderr.write('Saved prompts migration:\n'); for (const line of savedPromptsLines) process.stderr.write(`  ${line}\n`); }
// preserve the last controller while every new process starts disconnected
const control = await ControlService.persisted();
// stock OMX preview retains contained launch and native admission requirements
const app = await buildApp(config, { control, tmux, discovery, push, notificationDelivery, notifications, cleanup, dashboardUpdates, worktreeStore, worktreeManagement, prSwitch, notes, github, enableStockOmx: process.env.RAC_ENABLE_STOCK_OMX === '1', dashboardTimingFile: join(serverCheckout(), '.data/dashboard-timing.jsonl') });
// publish evidence before serving health without a host queue dependency
await attestBoot(settingsInstallation, config, applicationContent, undefined, applicationMigration);
// recover durable installation fences before reattach or any background producer can start
await app.agentAutomation.initialize();
// honor the configured cadence while overlapping refreshes coalesce
const dashboardTimer = setInterval(() => void dashboardUpdates.refresh('poll').catch(() => {}), dashboardPollMs);
const cleanupMonitor = new CleanupMonitor(cleanup, dashboardUpdates);
app.addHook('onClose', async () => { clearInterval(dashboardTimer); cleanupMonitor.stop(); notifications.stop(); });
// fence both notification owners before fastify starts draining connections
const stopping = closeOnTermination(async () => {
  notificationDelivery.close();
  const results = await Promise.allSettled([app.updateNotifications.close(), app.close()]);
  // one failing close hook cannot preempt notification settlement
  if (results.some(result => result.status === 'rejected')) throw new Error('console shutdown failed');
});
void dashboardUpdates.refresh('boot').catch(() => {});
cleanupMonitor.start();
// reconnect to the structured Agents' holders, which replay what this console has not read, before
// the scheduler judges a Run by its Agent (for at most 10 s: a holder that never answers holds up nothing)
const reattached = app.structuredAgents.reattach().catch(error => { console.error('[structured] reattach failed:', error); });
await Promise.race([reattached, new Promise(resolve => setTimeout(resolve, 10_000).unref())]);
// a signal received while reattaching prevents any later admission
if (!stopping()) {
  app.agentAutomation.start();
  app.updateNotifications.start();
  app.scheduler.start();
  await app.listen(config.listen).catch(error => {
    // startup failures still surface when no shutdown has been requested
    if (!stopping()) throw error;
  });
  // rearm dependent jobs only while the application remains open
  void reattached.then(async () => {
    // a signal may have arrived after the reattach deadline
    if (!stopping()) await app.conductor.start();
  }).catch(error => { console.error('[conductor] could not start:', error); });
  // watch windows also depend on a running application
  void reattached.then(async () => {
    // a retired application cannot start another watch window
    if (!stopping()) await app.watches.start();
  }).catch(error => { console.error('[watches] could not start:', error); });
}
