import { isAbsolute, join, normalize } from 'node:path';
import type { NativeQuestionLaunchContext, NativeQuestionProcessCompatibility, NativeQuestionReadiness } from '../agent-compatibility/contracts.js';
import type { ManagedOmxQualification } from '../agent-updates/managed-omx-runtime.js';
import type { NativeLaunchSecurity } from '../launch/options-types.js';
import type { Place } from '../places/places.js';
import type { ModelSetting, StockOmxForkBoundary, StructuredEvent } from './structured.js';
import type { HolderRef, StructuredLaunch, StructuredProcess } from './structured-agents.js';
import { isStockOmxOwnerReceipt, type StockOmxOwnerReceipt } from './stock-omx-owner.js';

// stock owner receipts are independent of the historical patched control-fd protocol
export type StockOmxHolderControl = Readonly<{
  schema: 'rac-stock-omx-holder/v1';
  rootId: string;
  rootPath: string;
  reservationId: string;
  generation: number;
  owner?: StockOmxOwnerReceipt;
}>;

// persisted routing data must still be independently revalidated on every live adoption
export function validStockOmxHolderControl(value: unknown, holder: Pick<HolderRef, 'pid' | 'startTime'>, conversation?: string): value is StockOmxHolderControl {
  const row = value as Partial<StockOmxHolderControl> | null;
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-holder/v1'
      || typeof row.rootId !== 'string' || !/^root-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(row.rootId)
      || typeof row.rootPath !== 'string' || !isAbsolute(row.rootPath) || normalize(row.rootPath) !== row.rootPath || !row.rootPath.endsWith('/' + join('stock-omx-roots', row.rootId))
      || typeof row.reservationId !== 'string' || !/^reservation-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(row.reservationId)
      || !Number.isSafeInteger(row.generation) || Number(row.generation) < 1) return false;
  // only a newly preparing holder may omit its exact native owner receipt
  if (row.owner === undefined) return conversation === undefined;
  return isStockOmxOwnerReceipt(row.owner) && row.owner.wrapper.pid === holder.pid && row.owner.wrapper.startTime === holder.startTime
    && (conversation === undefined || row.owner.threadId === conversation);
}

// the same normalized choice drives launch preflight and the actual stock provider
export type StockOmxLaunchChoice = Readonly<{ model?: ModelSetting; security?: NativeLaunchSecurity; responseOrigin?: string }>;

/** One exact startup recovery outcome, never an instruction to create another native writer. */
export type StockOmxStartupRecovery = Readonly<{
  state: 'committed';
  holder: HolderRef;
  conversation: string;
}> | Readonly<{
  state: 'settled-preparation';
}> | Readonly<{
  state: 'retired-owner';
  conversation: string;
}> | Readonly<{
  state: 'no-effect';
}> | Readonly<{
  state: 'retryable-preparation';
}>;

// these startup outcomes leave no native owner controlled by Close
export type StockOmxStartupCloseResult = Extract<StockOmxStartupRecovery, { state: 'no-effect' | 'settled-preparation' | 'retired-owner' }>;

export type StockOmxStartupIntent = Readonly<{
  schema: 'rac-stock-omx-startup-intent/v1';
  operation: 'new' | 'resume' | 'pending-latest';
  conversation?: string;
}>;

/** The stock provider can be wired only after its real-model and lifecycle qualification. */
export interface StockOmxRuntimeProvider {
  launchContext(cwd: string, choice: StockOmxLaunchChoice): NativeQuestionLaunchContext;
  readiness(context: NativeQuestionLaunchContext): Promise<NativeQuestionReadiness>;
  /** observe candidate plugin, executable and native inventory without admitting a worker */
  qualifyManagedUpdate?(cwd: string, choice: StockOmxLaunchChoice, minimumVersion: string): Promise<ManagedOmxQualification | undefined>;
  /** authorize exact maintained plugin native trust through incumbent direct codex */
  trustManagedUpdate?(cwd: string, choice: StockOmxLaunchChoice, expectedReleaseProgram: string, authorize: () => boolean,
    arm: (selection: Readonly<Record<string, string>>) => Promise<boolean>): Promise<boolean>;
  /** re-admit only the exact qualified candidate without writing hook trust */
  admitManagedUpdate?(place: Place, model: ModelSetting | undefined, security: NativeLaunchSecurity | undefined,
    expected: ManagedOmxQualification): Promise<NativeQuestionProcessCompatibility | undefined>;
  admit(place: Place, model?: ModelSetting, security?: NativeLaunchSecurity): Promise<NativeQuestionProcessCompatibility | undefined>;
  /** Refuse an unowned resume target without retiring or preparing an owner. */
  preflightResume(conversation: string, source?: HolderRef): Promise<void>;
  release(proof: NativeQuestionProcessCompatibility): void;
  start(launch: StructuredLaunch, emit: (event: StructuredEvent) => void): Promise<StructuredProcess | undefined>;
  attach(holder: HolderRef, emit: (event: StructuredEvent) => void, at: { cwd: string; conversation?: string; version?: string; signal?: AbortSignal; guardedColdResume?: true }): Promise<StructuredProcess | undefined>;
  ready(holder: HolderRef, conversation: string, workspace: string): Promise<StockOmxHolderControl | undefined>;
  /** observe the exact committed child without attaching another controller */
  replySourceProcess?(holder: HolderRef, conversation: string, workspace: string): Promise<StockOmxOwnerReceipt['child'] | undefined>;
  recover(holder: HolderRef, workspace: string): Promise<StockOmxStartupRecovery | undefined>;
  recoverIntent(agentId: string, workspace: string, intent: StockOmxStartupIntent): Promise<StockOmxStartupRecovery | undefined>;
  closeIntent(agentId: string, workspace: string, intent: StockOmxStartupIntent): Promise<StockOmxStartupCloseResult | undefined>;
  stop(holder: HolderRef, workspace: string): Promise<void>;
  fork(holder: HolderRef, boundary: StockOmxForkBoundary, place: Place): Promise<string | undefined>;
}
