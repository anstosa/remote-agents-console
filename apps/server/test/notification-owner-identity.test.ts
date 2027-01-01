import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { notificationOwner, type Agent } from '../src/domain/models.js';
import { createAgentNotificationEvent } from '../src/notification-events.js';
import { NotificationLifecycle } from '../src/notification-lifecycle.js';
import { codexConductorHolderRefSchema, codexConductorStartupSchema, type CodexConductorRoleProvider } from '../src/transports/codex-conductor-provider-contract.js';
import { StructuredAgents, type StructuredProcesses, type StructuredRecord } from '../src/transports/structured-agents.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';

const roots: string[] = [];
const stores: NotificationLifecycle[] = [];
const model = { model: 'openai/fixture' };
const thread = 'fixture-thread';

// isolate each durable holder record and its notification receipts
async function stateFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rac-notification-owner-'));
  roots.push(root);
  return join(root, 'agents.json');
}

// exercise a real projected agent against the committed notification store
function ledger(agent: Agent): { lifecycle: NotificationLifecycle; receipt: NonNullable<ReturnType<NotificationLifecycle['frontier']>> } {
  const lifecycle = new NotificationLifecycle(null);
  stores.push(lifecycle);
  lifecycle.observe([agent]);
  const event = lifecycle.reserve(agent, createAgentNotificationEvent({ agentId: agent.id, eventId: 'observed-event', eventEpoch: 'fixture-event-epoch', eventSequence: 1, generatedAt: 100, kind: 'question', url: '/#agent=fixture' }));
  expect(event?.cursor).toBeDefined();
  return { lifecycle, receipt: event!.cursor! };
}

// project a protected holder with independent durable allocation and native birth
function protectedRecord(number: number): StructuredRecord {
  const id = 'fixture-conductor';
  const placeId = 'fixture:/protected';
  const birth = { pid: 1000 + number, startTime: String(100 + number), bootId: '01234567-0000-0000-0000-000000000001' };
  const allocationId = String(number).repeat(32);
  const allocationPath = `/fixture/${allocationId}`;
  const holder = {
    schema: codexConductorHolderRefSchema, agentId: id, placeId, attemptId: `attempt-${number}`, holderId: `holder-${number}`, generation: `generation-${number}`,
    allocation: { id: allocationId, path: allocationPath, uid: 1000, device: '1', inode: String(number) },
    endpoint: { path: `${allocationPath}/controller.sock`, device: '1', inode: String(number + 10) }, host: birth, native: { ...birth, pid: birth.pid + 100 },
    descriptorSha256: '1'.repeat(64), evidenceSha256: '2'.repeat(64), selectionSha256: '3'.repeat(64), read: 0
  } as const;
  return { id, placeId, kind: 'codex', role: 'conductor', home: '/fixture', sandboxed: false, origin: 'operator', lifecycle: 'live', launchedAt: 100,
    conversationId: thread, processGeneration: number, model, holder,
    codexConductorIntent: { schema: codexConductorStartupSchema, attemptId: holder.attemptId, selection: { kind: 'resume', threadId: thread },
      binding: { holderId: holder.holderId, generation: holder.generation, descriptorSha256: holder.descriptorSha256, allocationId: holder.allocation.id } }
  };
}

// close only the test-owned ledgers and temp records
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// run real reattachment through synthetic holder transport and keep notification authority on that birth
it('shares the protected holder frontier after controller reattach and isolates a durable successor', async () => {
  const file = await stateFile();
  const original = protectedRecord(1);
  await writeFile(file, JSON.stringify([original]));
  const connection = { close: vi.fn(), consoleAccess: vi.fn(async () => true) } as unknown as StructuredConnection;
  const attach: CodexConductorRoleProvider['attach'] = async ({ scope }, emit) => {
    emit({ type: 'conversation', id: thread });
    emit({ type: 'history', conversationId: thread, items: [] });
    emit({ type: 'model', current: model });
    return { holder: { ...scope.holder, read: 20 }, connection };
  };
  const recover: CodexConductorRoleProvider['recover'] = async scope => ({ state: 'same-live', holder: scope.holder!, conversation: thread });
  const native = { attach: vi.fn(attach), recover: vi.fn(recover) };
  const processes = { codexConductor: native } as unknown as StructuredProcesses;
  const controller = new StructuredAgents(processes, { file });
  const before = (await controller.agent(original.id))!;
  const { lifecycle, receipt } = ledger(before);

  await controller.reattach();
  // finish replay persistence before replacing the fixture's retained record
  await controller.saved();
  const reattached = (await controller.agent(original.id))!;
  expect(native.attach).toHaveBeenCalledOnce();
  expect(reattached.structured?.lifecycle).toBe('live');
  expect(reattached.recoveryProcessKey).not.toBe(before.recoveryProcessKey);
  expect(reattached[notificationOwner]).toEqual(before[notificationOwner]);
  expect(JSON.stringify({ ...reattached })).not.toContain(reattached[notificationOwner]!.key);
  lifecycle.observe([reattached]);
  expect(lifecycle.frontier(reattached)).toEqual(receipt);

  const successor = protectedRecord(2);
  await writeFile(file, JSON.stringify([successor]));
  const loaded = (await new StructuredAgents(processes, { file }).agent(original.id))!;
  expect(loaded[notificationOwner]?.key).not.toBe(reattached[notificationOwner]?.key);
  lifecycle.observe([loaded]);
  expect(lifecycle.acknowledge(loaded, receipt)).toBe(false);
  expect(lifecycle.health().entries).toContainEqual(expect.objectContaining({ id: `scope:${receipt.scopeId}`, retired: true }));
});

// advance a real projected conversation without changing the selected process identity
it('keeps the same frontier through an in-process conversation reset', async () => {
  const file = await stateFile();
  const original: StructuredRecord = { id: 'fixture-agent', placeId: 'fixture:/ordinary', home: '/fixture', kind: 'pi', sandboxed: false, origin: 'operator', lifecycle: 'live', launchedAt: 100,
    conversationId: thread, processGeneration: 1, holder: { agentId: 'fixture-agent', socket: '/fixture/ordinary.sock', pane: '%11', pid: 2000, startTime: '300' } };
  await writeFile(file, JSON.stringify([original]));
  let publish: ((event: StructuredEvent) => void) | undefined;
  const connection = { close: vi.fn(), consoleAccess: vi.fn(async () => true) } as unknown as StructuredConnection;
  const attach: StructuredProcesses['attach'] = async (holder, _kind, emit) => {
    publish = emit;
    return { holder: { ...holder, read: 20 }, connection };
  };
  const controller = new StructuredAgents({ attach } as StructuredProcesses, { file });
  await controller.reattach();
  const agent = (await controller.agent(original.id))!;
  const { lifecycle, receipt } = ledger(agent);
  expect(publish).toBeDefined();
  publish!({ type: 'conversation', id: 'fixture-reset' });
  // settle the queued reset write before deleting its fixture directory
  await controller.saved();
  const reset = (await controller.agent(original.id))!;
  expect(reset.conversationId).toBe('fixture-reset');
  expect(reset[notificationOwner]).toEqual(agent[notificationOwner]);
  lifecycle.observe([reset]);
  expect(lifecycle.acknowledge(reset, receipt)).toBe(true);
});
