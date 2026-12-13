import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MaintenanceGate } from '../src/maintenance/gate.js';

const roots: string[] = [];
const controller = 'controller-private-session';
const settledProofDigest = createHash('sha256').update('settled').digest('hex');
const holderProofDigest = createHash('sha256').update('holders').digest('hex');
const deploymentProofDigest = createHash('sha256').update('deployment').digest('hex');
const queued = [
  { scope: 'agent:first', promptId: 'prompt000001' },
  { scope: 'agent:second', promptId: 'prompt000002' },
] as const;

/** create one isolated durable gate */
async function fixture(): Promise<{ file: string; gate: MaintenanceGate }> {
  const root = await mkdtemp(join(tmpdir(), 'rac-maintenance-gate-'));
  roots.push(root);
  const file = join(root, 'state', 'gate.json');
  return { file, gate: await MaintenanceGate.load(file) };
}

/** require one successful result in test setup */
function success<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result.ok).toBe(true);
  return result as Extract<T, { ok: true }>;
}

afterEach(async () => {
  // remove only test-owned temporary roots
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('maintenance gate', () => {
  // only a live exact frozen dispatch receipt may admit its nested reset effect
  it('admits nested reset work from an exact dispatch without trusting copied or released receipts', async () => {
    const { gate } = await fixture();
    const draining = success(await gate.beginDrain(controller));
    expect(gate.enterDispatch(queued[0]).ok).toBe(false);
    success(await gate.freezeQueue(draining.epoch, controller, () => queued));
    const receipt = success(gate.enterDispatch(queued[0]));
    // an exact dispatch can retain the nested launch admission needed by stock owner replacement
    const nested = async () => {
      expect(gate.snapshot()).toMatchObject({ activeDispatches: 1, activeAdmissions: 1 });
      return await gate.withAdmission(async () => 'reset');
    };
    expect(await gate.withDispatchAdmission({ ...receipt }, queued[0], nested)).toMatchObject({ ok: false });
    expect(await gate.withDispatchAdmission(receipt, queued[1], nested)).toMatchObject({ ok: false });
    expect(await gate.withDispatchAdmission(receipt, queued[0], nested)).toEqual({ ok: true, value: { ok: true, value: 'reset' } });
    expect(gate.snapshot()).toMatchObject({ activeDispatches: 1, activeAdmissions: 0 });
    receipt.release();
    expect(await gate.withDispatchAdmission(receipt, queued[0], nested)).toMatchObject({ ok: false });
    expect(gate.snapshot()).toMatchObject({ activeDispatches: 0, activeAdmissions: 0 });
  });

  // the first boot creates a strict private open record
  it('persists strict versioned open state with exact lease release', async () => {
    const { file, gate } = await fixture();
    expect(gate.snapshot()).toMatchObject({ version: 1, phase: 'open', revision: 0, activeAdmissions: 0, activeDispatches: 0, activeSettlements: 0 });
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, phase: 'open', revision: 0 });

    const admission = success(gate.enterAdmission());
    const settlement = success(gate.enterSettlement());
    expect(gate.enterDispatch({ scope: 'agent:first', promptId: 'short' })).toEqual({ ok: false, reason: 'maintenance_queue_invalid' });
    expect(gate.snapshot()).toMatchObject({ activeAdmissions: 1, activeSettlements: 1 });
    expect(admission.release()).toBe(true);
    expect(admission.release()).toBe(false);
    expect(settlement.release()).toBe(true);
    expect(gate.snapshot()).toMatchObject({ activeAdmissions: 0, activeSettlements: 0 });
  });

  // nested work reuses only its live admission and detached work must reacquire
  it('reuses one active admission context without leaking it to detached work', async () => {
    const { gate } = await fixture();
    let releaseLingering: (() => void) | undefined;
    const lingeringTrigger = new Promise<void>(resolve => { releaseLingering = resolve; });
    let releaseDetached: (() => void) | undefined;
    const detachedTrigger = new Promise<void>(resolve => { releaseDetached = resolve; });
    let lingering: Promise<unknown> | undefined;
    let detached: Promise<unknown> | undefined;
    const outer = success(await gate.withAdmission(async () => {
      expect(gate.snapshot().activeAdmissions).toBe(1);
      const begun = success(await gate.beginDrain(controller));
      const nested = success(await gate.withAdmission(() => 'nested-result'));
      lingering = gate.withAdmission(async () => {
        await lingeringTrigger;
        return 'lingering-result';
      });
      detached = (async () => {
        await detachedTrigger;
        return await gate.withAdmission(() => 'detached-result');
      })();
      return { epoch: begun.epoch, nested: nested.value };
    }));
    expect(outer.value.nested).toBe('nested-result');
    expect(gate.snapshot().activeAdmissions).toBe(1);
    expect(await gate.freezeQueue(outer.value.epoch, controller, () => queued)).toEqual({ ok: false, reason: 'maintenance_leases_active' });
    releaseLingering?.();
    expect(await lingering).toEqual({ ok: true, value: 'lingering-result' });
    expect(gate.snapshot().activeAdmissions).toBe(0);
    releaseDetached?.();
    expect(await detached).toEqual({ ok: false, reason: 'maintenance_draining' });
    expect(success(await gate.freezeQueue(outer.value.epoch, controller, () => queued)).queueDigest).toMatch(/^[a-f0-9]{64}$/u);
  });

  // the scoped lease cannot become an admission or escape its owner effect
  it('exposes only the current compound settlement to its awaited effects', async () => {
    const { gate } = await fixture();
    const { gate: other } = await fixture();
    const begun = success(await gate.beginDrain(controller));
    let release!: () => void;
    let detached: Promise<boolean> | undefined;
    const pending = new Promise<void>(resolve => { release = resolve; });
    try {
      expect(await gate.withSettlement(async () => {
        expect(gate.hasSettlement()).toBe(true);
        expect(other.hasSettlement()).toBe(false);
        expect(gate.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_draining' });
        // detached continuations cannot reuse the lease after the owning effect returns
        detached = pending.then(() => gate.hasSettlement());
        return await gate.freezeQueue(begun.epoch, controller, () => []);
      })).toEqual({ ok: true, value: { ok: false, reason: 'maintenance_leases_active' } });
      expect(gate.hasSettlement()).toBe(false);
      release();
      await expect(detached).resolves.toBe(false);
      expect(gate.snapshot().activeSettlements).toBe(0);
      await expect(gate.withSettlement(async () => { throw new Error('settlement failure'); })).rejects.toThrow('settlement failure');
      expect(gate.snapshot().activeSettlements).toBe(0);
    } finally { release(); }
  });

  // trusted readers execute only after leases settle while fresh leases are fenced
  it('samples queue and close proof inside the transition fence', async () => {
    const { gate } = await fixture();
    const begun = success(await gate.beginDrain(controller));
    const frozen = success(await gate.freezeQueue(begun.epoch, controller, async () => {
      expect(gate.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_transitioning' });
      expect(gate.enterSettlement()).toEqual({ ok: false, reason: 'maintenance_transitioning' });
      await Promise.resolve();
      return queued;
    }));
    expect(frozen.queueDigest).toMatch(/^[a-f0-9]{64}$/u);
    const closed = success(await gate.close(begun.epoch, controller, async () => {
      expect(gate.enterDispatch(queued[0])).toEqual({ ok: false, reason: 'maintenance_transitioning' });
      await Promise.resolve();
      return { settledProofDigest, holderProofDigest };
    }));
    expect(closed.closeReceipt).toMatch(/^[A-Za-z0-9_-]{32}$/u);
  });

  // drain freezes only after every pre-existing effect settles
  it('blocks drift then permits only the frozen queue during drain', async () => {
    const { gate } = await fixture();
    const admission = success(gate.enterAdmission());
    const beginning = gate.beginDrain(controller);
    expect(gate.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_transitioning' });
    const begun = success(await beginning);
    expect(gate.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_draining' });
    expect(gate.enterDispatch(queued[0])).toEqual({ ok: false, reason: 'maintenance_queue_freeze_pending' });
    expect(await gate.freezeQueue(begun.epoch, controller, () => queued)).toEqual({ ok: false, reason: 'maintenance_leases_active' });
    expect(admission.release()).toBe(true);

    const settlement = success(gate.enterSettlement());
    expect(await gate.freezeQueue(begun.epoch, controller, () => queued)).toEqual({ ok: false, reason: 'maintenance_leases_active' });
    expect(settlement.release()).toBe(true);
    const frozen = success(await gate.freezeQueue(begun.epoch, controller, () => [...queued].reverse()));
    expect(frozen.queueDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(gate.enterDispatch({ scope: 'agent:first', promptId: 'prompt999999' })).toEqual({ ok: false, reason: 'maintenance_queue_not_frozen' });

    const dispatch = success(gate.enterDispatch(queued[0]));
    expect(gate.enterDispatch(queued[0])).toEqual({ ok: false, reason: 'maintenance_dispatch_busy' });
    expect(await gate.close(begun.epoch, controller, () => ({ settledProofDigest, holderProofDigest }))).toEqual({ ok: false, reason: 'maintenance_leases_active' });
    expect(dispatch.release()).toBe(true);
    const closed = success(await gate.close(begun.epoch, controller, () => ({ settledProofDigest, holderProofDigest })));
    expect(closed.closeReceipt).toMatch(/^[A-Za-z0-9_-]{32}$/u);
    expect(gate.enterDispatch(queued[1])).toEqual({ ok: false, reason: 'maintenance_closed' });
    expect(gate.enterSettlement()).toEqual({ ok: false, reason: 'maintenance_closed' });
  });

  // malformed or duplicate queue evidence never becomes a frozen allowlist
  it('rejects duplicate and noncanonical queue identities', async () => {
    const { gate } = await fixture();
    const begun = success(await gate.beginDrain(controller));
    expect(await gate.freezeQueue(begun.epoch, controller, () => [queued[0], queued[0]])).toEqual({ ok: false, reason: 'maintenance_queue_invalid' });
    expect(await gate.freezeQueue(begun.epoch, controller, () => [{ scope: 'agent:first', promptId: 'short' }])).toEqual({ ok: false, reason: 'maintenance_queue_invalid' });
    expect(success(await gate.freezeQueue(begun.epoch, controller, () => queued)).queueDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(await gate.freezeQueue(begun.epoch, controller, () => [queued[0]])).toEqual({ ok: false, reason: 'maintenance_queue_already_frozen' });
  });

  // epoch and controller mismatches cannot change a live drain
  it('rejects stale epochs and changed controllers', async () => {
    const { gate } = await fixture();
    const begun = success(await gate.beginDrain(controller));
    expect(await gate.freezeQueue('stale-epoch', controller, () => queued)).toEqual({ ok: false, reason: 'maintenance_epoch_stale' });
    expect(await gate.freezeQueue(begun.epoch, 'another-controller', () => queued)).toEqual({ ok: false, reason: 'maintenance_controller_changed' });
    expect(await gate.abortDrain('stale-epoch', controller)).toEqual({ ok: false, reason: 'maintenance_epoch_stale' });
    const settlement = success(gate.enterSettlement());
    expect(await gate.abortDrain(begun.epoch, controller)).toEqual({ ok: false, reason: 'maintenance_leases_active' });
    expect(settlement.release()).toBe(true);
    expect(await gate.abortDrain(begun.epoch, controller)).toEqual({ ok: true });
    const replacement = success(await gate.beginDrain(controller));
    expect(replacement.epoch).not.toBe(begun.epoch);
    expect(await gate.freezeQueue(begun.epoch, controller, () => queued)).toEqual({ ok: false, reason: 'maintenance_epoch_stale' });
  });

  // a closed epoch survives restart until its exact verified receipt releases it
  it('loads closed state across restart and distinguishes verified release from abort', async () => {
    const { file, gate } = await fixture();
    const begun = success(await gate.beginDrain(controller));
    success(await gate.freezeQueue(begun.epoch, controller, () => queued));
    const closed = success(await gate.close(begun.epoch, controller, () => ({ settledProofDigest, holderProofDigest })));
    expect(await gate.abortDrain(begun.epoch, controller)).toEqual({ ok: false, reason: 'maintenance_closed' });

    const restarted = await MaintenanceGate.load(file);
    expect(restarted.snapshot()).toMatchObject({ phase: 'closed', epoch: begun.epoch });
    expect(restarted.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_closed' });
    expect(await restarted.releaseClosed(begun.epoch, controller, () => ({ closeReceipt: 'x'.repeat(32), settledProofDigest, holderProofDigest, deploymentProofDigest }))).toEqual({ ok: false, reason: 'maintenance_receipt_stale' });
    expect(await restarted.releaseClosed(begun.epoch, controller, () => ({ closeReceipt: closed.closeReceipt, settledProofDigest, holderProofDigest: createHash('sha256').update('changed').digest('hex'), deploymentProofDigest }))).toEqual({ ok: false, reason: 'maintenance_receipt_stale' });
    expect(await restarted.releaseClosed(begun.epoch, controller, async () => {
      expect(restarted.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_transitioning' });
      return { closeReceipt: closed.closeReceipt, settledProofDigest, holderProofDigest, deploymentProofDigest };
    })).toEqual({ ok: true });
    expect((await MaintenanceGate.load(file)).snapshot().phase).toBe('open');
    expect(await readFile(file, 'utf8')).not.toContain(controller);
  });

  // pre-replacement abort is distinct and requires a trusted negative inventory proof
  it('aborts a closed epoch only when replacement is proven not to have begun', async () => {
    const { gate } = await fixture();
    const begun = success(await gate.beginDrain(controller));
    success(await gate.freezeQueue(begun.epoch, controller, () => queued));
    const closed = success(await gate.close(begun.epoch, controller, () => ({ settledProofDigest, holderProofDigest })));
    expect(await gate.abortClosedBeforeReplacement(begun.epoch, controller, 'x'.repeat(32), async () => true)).toEqual({ ok: false, reason: 'maintenance_receipt_stale' });
    expect(await gate.abortClosedBeforeReplacement(begun.epoch, controller, closed.closeReceipt, async () => false)).toEqual({ ok: false, reason: 'maintenance_replacement_detected' });
    expect(gate.snapshot().phase).toBe('closed');
    expect(await gate.abortClosedBeforeReplacement(begun.epoch, controller, closed.closeReceipt, async () => {
      expect(gate.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_transitioning' });
      return true;
    })).toEqual({ ok: true });
    expect(gate.snapshot().phase).toBe('open');
  });

  // corrupt evidence stays in place and authorizes nothing
  it('fails closed on corrupt or unknown persisted state without replacement', async () => {
    const { file } = await fixture();
    const corrupt = '{"version":2,"phase":"open","revision":0,"private":"sentinel"}\n';
    await writeFile(file, corrupt, { mode: 0o600 });
    const gate = await MaintenanceGate.load(file);
    expect(gate.snapshot()).toMatchObject({ phase: 'closed', reason: 'maintenance_state_unavailable' });
    expect(gate.enterAdmission()).toEqual({ ok: false, reason: 'maintenance_state_unavailable' });
    expect(await gate.beginDrain(controller)).toEqual({ ok: false, reason: 'maintenance_state_unavailable' });
    expect(await readFile(file, 'utf8')).toBe(corrupt);
  });

  // permissive or unreadable paths cannot silently become open
  it('fails closed on an insecure state file', async () => {
    const { file } = await fixture();
    await chmod(file, 0o644);
    const gate = await MaintenanceGate.load(file);
    expect(gate.snapshot()).toMatchObject({ phase: 'closed', reason: 'maintenance_state_unavailable' });
    expect(gate.enterDispatch()).toEqual({ ok: false, reason: 'maintenance_state_unavailable' });
    expect((await lstat(file)).mode & 0o777).toBe(0o644);
  });
});
