import { createHmac, timingSafeEqual } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { readBounded, writePrivate } from '../settings/files.js';
import type { NativeQuestionKind } from '../agent-compatibility/contracts.js';
import type { HolderRef, HolderWindows } from './structured-agents.js';
import { isObject } from './structured.js';

type CanaryHolder = { id: string; kind: NativeQuestionKind; holder: HolderRef };

// an interrupted diagnostic may be retired only through its exact authenticated holder record
export class NativeCanaryHolderJournal {
  private readonly file: string;

  // the key is server-derived and never written to the canary receipt
  constructor(directory: string, private readonly key: Uint8Array) { this.file = join(directory, 'canary-holder.json'); }

  // persist before any thread or question can be started
  async retain(value: CanaryHolder): Promise<void> {
    if (!this.valid(value)) throw new Error('Invalid native canary holder');
    await writePrivate(this.file, JSON.stringify({ value, mac: this.mac(value) }));
  }

  // remove the exact receipt only after its holder has been retired
  async clear(): Promise<void> { await rm(this.file, { force: true }); }

  // no recovered diagnostic ever guesses an answer or creates a compatibility proof
  async retire(windows: HolderWindows): Promise<Pick<CanaryHolder, 'id' | 'kind'> | undefined> {
    const raw = await readBounded(this.file, true, true, 16_384);
    if (raw === undefined) return undefined;
    const document: unknown = JSON.parse(raw);
    if (!isObject(document) || !this.valid(document.value) || typeof document.mac !== 'string' || !/^[a-f0-9]{64}$/u.test(document.mac) || !timingSafeEqual(Buffer.from(document.mac, 'hex'), Buffer.from(this.mac(document.value), 'hex'))) throw new Error('Invalid native canary holder receipt');
    const { id, kind, holder } = document.value;
    // the window implementation independently verifies the exact holder tag before closing
    await windows.closeHolder(holder);
    await this.clear();
    return { id, kind };
  }

  // accept only a server-minted canary id bound to a single exact holder
  private valid(value: unknown): value is CanaryHolder {
    if (!isObject(value) || typeof value.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(value.id) || value.kind !== 'codex' && value.kind !== 'omx' || !isObject(value.holder)) return false;
    const holder = value.holder;
    return holder.agentId === `canary-${value.id}` && typeof holder.pane === 'string' && /^%\d+$/u.test(holder.pane) && typeof holder.socket === 'string' && isAbsolute(holder.socket) && (holder.tmuxSocket === undefined || typeof holder.tmuxSocket === 'string' && isAbsolute(holder.tmuxSocket)) && (holder.host === undefined || holder.host === true);
  }

  // authenticate the entire private holder record
  private mac(value: CanaryHolder): string { return createHmac('sha256', this.key).update(JSON.stringify(value)).digest('hex'); }
}
