import { z } from 'zod';
import { nativeOmxOwnerProofSchema, nativeOmxPublicOwnerProofSchema, nativeOmxCloseReceiptSchema, type NativeOmxOwnerProof, type NativeOmxPublicOwnerProof, type NativeOmxReconnectOwner, type NativeOmxReconnectProofStager } from './native-omx-control.js';
import { NativeOmxOwnerStore, type NativeOmxOwnerDirectoryIdentity } from './native-omx-owner-store.js';

const identifier = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/u);
const sequence = z.number().int().safe().positive();
const retainedOwner = z.object({
  proof: nativeOmxOwnerProofSchema, selectedThreadId: identifier.optional(), lastSequence: sequence,
}).strict();
// capability-free final cleanup evidence survives an interrupted generic holder close
const terminalOwner = z.object({
  version: z.literal(1), state: z.literal('terminal'), launchId: identifier, ownerInstanceId: identifier,
  supervisor: nativeOmxPublicOwnerProofSchema.shape.launcher, selectedThreadId: identifier.optional(),
  lastSequence: sequence, publicProof: nativeOmxPublicOwnerProofSchema, close: nativeOmxCloseReceiptSchema,
}).strict();
export type NativeOmxTerminalOwner = Readonly<z.infer<typeof terminalOwner>>;
const durableRecord = z.discriminatedUnion('state', [
  z.object({ version: z.literal(1), state: z.literal('retained'), owner: retainedOwner }).strict(),
  z.object({ version: z.literal(1), state: z.literal('pending-reconnect'),
    retained: retainedOwner.extend({ selectedThreadId: identifier }),
    provisional: retainedOwner.extend({ selectedThreadId: identifier }),
    controllerActivation: identifier,
  }).strict(),
  terminalOwner,
]);
export type NativeOmxDurableOwnerRecord = Readonly<z.infer<typeof durableRecord>>;

// compare exact proof fields without relying on object property order or serializing to diagnostics
function sameProof(left: NativeOmxOwnerProof, right: NativeOmxOwnerProof, capability = true): boolean {
  return left.contract === right.contract && left.bindingId === right.bindingId
    && left.bindingGeneration === right.bindingGeneration && left.rootId === right.rootId
    && left.ownerInstanceId === right.ownerInstanceId && left.canonicalCwd === right.canonicalCwd
    && left.canonicalCodexHome === right.canonicalCodexHome && left.rendezvousPath === right.rendezvousPath
    && left.pluginDistributionDigest === right.pluginDistributionDigest
    && left.launcher.pid === right.launcher.pid && left.launcher.startTime === right.launcher.startTime
    && left.appServer.pid === right.appServer.pid && left.appServer.startTime === right.appServer.startTime
    && left.appServer.executableDigest === right.appServer.executableDigest
    && (!capability || left.reconnectCapability === right.reconnectCapability);
}

// validate the complete record and the relationship between old and rotated proofs
function parseRecord(value: unknown): NativeOmxDurableOwnerRecord {
  const parsed = durableRecord.safeParse(value);
  // keep private schema errors content-free
  if (!parsed.success) throw new Error('native OMX durable owner record invalid');
  const record = parsed.data;
  // staged authorities must belong to one immutable owner and selected native thread
  if (record.state === 'pending-reconnect'
    && (!sameProof(record.retained.proof, record.provisional.proof, false)
      || record.retained.proof.reconnectCapability === record.provisional.proof.reconnectCapability
      || record.retained.selectedThreadId !== record.provisional.selectedThreadId
      || record.retained.lastSequence >= record.provisional.lastSequence)) {
    throw new Error('native OMX durable owner rotation invalid');
  }
  // terminal receipts bind the exact owner and authoritative complete cleanup
  if (record.state === 'terminal' && (record.ownerInstanceId !== record.publicProof.ownerInstanceId
    || record.supervisor.pid !== record.publicProof.launcher.pid || record.supervisor.startTime !== record.publicProof.launcher.startTime
    || record.close.bindingId !== record.publicProof.bindingId || record.close.bindingGeneration !== record.publicProof.bindingGeneration
    || record.close.rootId !== record.publicProof.rootId || record.close.mode !== 'terminate'
    || record.close.binding !== 'finalized' || record.close.appServer !== 'exited' || !record.close.stateFlushed)) {
    throw new Error('native OMX durable terminal receipt invalid');
  }
  return record;
}

// enumerate only the exact previously retained capability choices for private recovery
function recoveryOwners(record: NativeOmxDurableOwnerRecord): readonly NativeOmxReconnectOwner[] {
  // a finalized record carries no reconnect capability
  if (record.state === 'terminal') return [];
  // a pre-ready record has no selected thread or reconnect authority
  if (record.state === 'retained') {
    const { proof, lastSequence, selectedThreadId } = record.owner;
    return selectedThreadId === undefined ? [] : [{ proof, lastSequence, selectedThreadId }];
  }
  // try neither automatically; a recovery adapter must obtain authoritative broker confirmation
  return [record.provisional, record.retained];
}

// bind durable capability transitions to one verified private directory and owner
export class NativeOmxDurableOwner {
  private constructor(private readonly store: NativeOmxOwnerStore, private record?: NativeOmxDurableOwnerRecord) {}

  // a fresh controller must not adopt an already published owner
  static fresh(store: NativeOmxOwnerStore): NativeOmxDurableOwner {
    // only an empty exact store can initialize a fresh lifecycle
    if (store.hasRecord()) throw new Error('native OMX owner already retained');
    return new NativeOmxDurableOwner(store);
  }

  // reopen an independently retained directory only with current actual owner verification
  static async recover(expected: NativeOmxOwnerDirectoryIdentity, verify: (owner: Readonly<{ proof: NativeOmxPublicOwnerProof; selectedThreadId: string; lastSequence: number }>) => Promise<boolean>): Promise<NativeOmxDurableOwner> {
    let observed: NativeOmxDurableOwnerRecord | undefined;
    const store = await NativeOmxOwnerStore.recover(expected, async value => {
      const record = parseRecord(value);
      const candidates = recoveryOwners(record);
      // each candidate has the same public proof; no capability is granted by readback alone
      if (candidates.length === 0) return false;
      const candidate = candidates[0]!;
      const { reconnectCapability: _privateCapability, ...proof } = candidate.proof;
      if (!await verify({ proof, selectedThreadId: candidate.selectedThreadId, lastSequence: candidate.lastSequence })) return false;
      observed = record;
      return true;
    });
    // recover never creates a record or selects a new owner
    if (observed === undefined) throw new Error('native OMX recovered owner unproved');
    return new NativeOmxDurableOwner(store, observed);
  }

  // expose only the confidential candidates to the exact recovery controller
  reconnectOwners(): readonly NativeOmxReconnectOwner[] {
    return this.record === undefined ? [] : recoveryOwners(structuredClone(this.record));
  }

  // commit one prepared/ready proof or one authoritative controllerAttached barrier
  async persist(proof: NativeOmxOwnerProof, selectedThreadId: string | undefined, lastSequence: number): Promise<void> {
    const next = parseRecord({ version: 1, state: 'retained', owner: { proof, ...(selectedThreadId === undefined ? {} : { selectedThreadId }), lastSequence } });
    const current = this.record;
    // fresh owners and ready advancement keep one exact immutable proof
    if (current === undefined) {
      // the first persisted owner is prepared, not a fabricated selected thread
      if (selectedThreadId !== undefined || lastSequence !== 1) throw new Error('native OMX owner selection unproved');
    } else if (current.state === 'retained') {
      // ordinary receipts advance only the same proof and never clear or replace an established thread
      if (!sameProof(current.owner.proof, proof) || lastSequence <= current.owner.lastSequence
        || current.owner.selectedThreadId !== undefined && selectedThreadId !== current.owner.selectedThreadId) {
        throw new Error('native OMX retained owner changed');
      }
    } else if (current.state === 'pending-reconnect') {
      // a rotated capability becomes committed only after actual controllerAttached
      if (!sameProof(current.provisional.proof, proof) || selectedThreadId !== current.provisional.selectedThreadId
        || lastSequence <= current.provisional.lastSequence) throw new Error('native OMX reconnect commit unproved');
    } else throw new Error('native OMX terminal owner cannot be reopened');
    await this.store.persist(next);
    this.record = next;
  }

  // retain only a capability-free, authoritative terminal receipt before holder cleanup
  async persistTerminal(input: Omit<NativeOmxTerminalOwner, 'version' | 'state'>): Promise<void> {
    const next = parseRecord({ version: 1, state: 'terminal', ...input });
    const current = this.record;
    // only a proved retained controller may replace its own private authority with final evidence
    if (next.state !== 'terminal' || current?.state !== 'retained') throw new Error('native OMX terminal owner unproved');
    const { reconnectCapability: _privateCapability, ...publicProof } = current.owner.proof;
    // final evidence cannot select another owner, selected thread, or earlier lifecycle
    if (JSON.stringify(nativeOmxPublicOwnerProofSchema.parse(publicProof)) !== JSON.stringify(next.publicProof)
      || current.owner.selectedThreadId !== next.selectedThreadId || next.lastSequence < current.owner.lastSequence) {
      throw new Error('native OMX terminal owner changed');
    }
    await this.store.persist(next);
    this.record = next;
  }

  // durably stage both exact capabilities before a controller may acknowledge activation
  async stage(input: Parameters<NativeOmxReconnectProofStager>[0]): Promise<void> {
    const current = this.record;
    // recovery proof must be one of the actually retained candidates
    const candidates = current === undefined ? [] : recoveryOwners(current);
    const retained = candidates.find(candidate => sameProof(candidate.proof, input.retainedProof)
      && candidate.lastSequence === input.retainedLastSequence && candidate.selectedThreadId === input.selectedThreadId);
    const previousSequence = current?.state === 'pending-reconnect' ? current.provisional.lastSequence : input.retainedLastSequence;
    // no stale stage may overwrite a later disclosed capability
    if (retained === undefined || input.provisionalSequence <= previousSequence) throw new Error('native OMX reconnect stage owner changed');
    const next = parseRecord({ version: 1, state: 'pending-reconnect', retained,
      provisional: { proof: input.provisionalProof, lastSequence: input.provisionalSequence, selectedThreadId: input.selectedThreadId },
      controllerActivation: input.controllerActivation,
    });
    await this.store.persist(next);
    this.record = next;
  }
}


// read a capability-free terminal record only from its independently retained exact directory
export async function readNativeOmxTerminalOwner(expected: NativeOmxOwnerDirectoryIdentity, verify: (record: NativeOmxTerminalOwner) => boolean): Promise<NativeOmxTerminalOwner | undefined> {
  let terminal: NativeOmxTerminalOwner | undefined;
  try {
    await NativeOmxOwnerStore.recover(expected, async value => {
      const parsed = parseRecord(value);
      // no private retained or provisional record can substitute for a terminal receipt
      if (parsed.state !== 'terminal' || !verify(parsed)) return false;
      terminal = parsed;
      return true;
    });
    return terminal;
  } catch {
    return undefined;
  }
}


// retire only the already finalized exact record after its generic holder has been closed
export async function retireNativeOmxTerminalOwner(expected: NativeOmxOwnerDirectoryIdentity, verify: (record: NativeOmxTerminalOwner) => boolean, staleSocket?: Readonly<{ device: bigint; inode: bigint }>): Promise<void> {
  // use the same exact and capability-free predicate for recovery and removal
  const matches = (value: unknown): boolean => {
    const record = parseRecord(value);
    return record.state === 'terminal' && verify(record);
  };
  const store = await NativeOmxOwnerStore.recover(expected, async value => matches(value));
  await store.retire(matches, staleSocket);
}
