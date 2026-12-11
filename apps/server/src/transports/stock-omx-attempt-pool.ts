import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { openStockOmxLaunchAttempt, validateStockOmxLaunchAttempt, type StockOmxLaunchAttempt, type StockOmxLaunchAttemptReservation } from './stock-omx-launch-attempt.js';

const generatedAttempt = /^attempt-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const maximumEntries = 4_096;

// prove that no holder descriptor or containment evidence has been published for this armed allocation
export async function isUnissuedStockOmxAttempt(attempt: StockOmxLaunchAttempt): Promise<boolean> {
  if (await validateStockOmxLaunchAttempt(attempt) !== 'armed') return false;
  const inventory = (await readdir(attempt.attemptDirectory)).sort();
  return inventory.join('\0') === ['armed', 'attempt.json', 'controller.lock'].join('\0');
}

// recover only a never-issued attempt matching the exact retained New/Resume/Fork root and RAC agent
export async function findUnissuedStockOmxLaunchAttempt(base: string, reservation: StockOmxLaunchAttemptReservation): Promise<StockOmxLaunchAttempt | undefined> {
  const metadata = await lstat(base);
  // this fixed RAC-owned pool is not the stock OMX runtime or other agents' directories
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o700 || await realpath(base) !== base) throw new Error('stock OMX launch attempt pool is invalid');
  const entries = await readdir(base, { withFileTypes: true });
  // bound private recovery discovery and never remove unknown or partially published entries
  if (entries.length > maximumEntries || entries.some(entry => !entry.isDirectory() || !generatedAttempt.test(entry.name))) throw new Error('stock OMX launch attempt pool is unresolved');
  let selected: StockOmxLaunchAttempt | undefined;
  // only a complete exact durable receipt can select an already allocated attempt
  for (const entry of entries) {
    const path = join(base, entry.name);
    const attempt = await openStockOmxLaunchAttempt(path).catch(() => undefined);
    if (attempt === undefined || attempt.agentId !== reservation.agentId || attempt.endpoint.stateRoot !== reservation.stateRoot || dirname(attempt.endpoint.socket) !== reservation.holderDirectory) continue;
    // any holder descriptor or containment evidence proves this is not an unissued allocation
    if (!await isUnissuedStockOmxAttempt(attempt)) continue;
    if (selected !== undefined) throw new Error('stock OMX unissued launch attempt is ambiguous');
    selected = attempt;
  }
  // never grow the bounded pool after the final available allocation
  if (selected === undefined && entries.length >= maximumEntries) throw new Error('stock OMX launch attempt pool is full');
  // the lifecycle still acquires the exact kernel lease and store claim before using this result
  return selected;
}
