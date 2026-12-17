const waiterLimit = 64;

export type CodexConductorActorScheduleLease = Readonly<{
  /** scheduling only; the caller must still prove actual effect authority */
  current(): boolean;
  release(): void;
}>;
export type CodexConductorActorSchedule = Readonly<{
  acquire(): Promise<CodexConductorActorScheduleLease | undefined>;
  run<T>(task: (lease: CodexConductorActorScheduleLease) => T | Promise<T>): Promise<T | undefined>;
  close(): void;
}>;

/** serialize one physical parent actor port without restarting or retiring native work */
export function openCodexConductorActorSchedule(options: Readonly<{ current(): boolean }>): CodexConductorActorSchedule {
  const waiting: Array<(lease: CodexConductorActorScheduleLease | undefined) => void> = [];
  let active: CodexConductorActorScheduleLease | undefined;
  let closed = false;

  // a stale owner never lends its later queue position to another native generation
  const current = (): boolean => {
    try { return !closed && options.current() === true; }
    catch { return false; }
  };

  // hand off to just the oldest actual caller after the previous local lease ends
  const drain = (): void => {
    // cancel waiting calls when the owning controller no longer exists
    if (!current()) {
      for (const finish of waiting.splice(0)) finish(undefined);
      return;
    }
    // the outstanding transport operation keeps its exact local scheduling slot
    if (active !== undefined) return;
    const finish = waiting.shift();
    if (finish === undefined) return;
    const lease: CodexConductorActorScheduleLease = Object.freeze({
      // leasing the local port does not grant a native request
      current: () => active === lease && current(),
      // a late release cannot discard a successor's scheduling lease
      release() {
        if (active !== lease) return;
        active = undefined;
        drain();
      },
    });
    active = lease;
    finish(lease);
  };

  // bound queued callers independently of the one active exchange
  const acquire = async (): Promise<CodexConductorActorScheduleLease | undefined> => {
    if (!current() || waiting.length >= waiterLimit) return undefined;
    return await new Promise(resolve => { waiting.push(resolve); drain(); });
  };

  return Object.freeze({
    acquire,
    // a watch returning from a stale local exchange cannot disclose its result
    async run<T>(task: (lease: CodexConductorActorScheduleLease) => T | Promise<T>) {
      const lease = await acquire();
      // close can revoke a granted slot before its async consumer runs
      if (lease === undefined) return undefined;
      try {
        if (!lease.current()) return undefined;
        const result = await task(lease);
        return lease.current() ? result : undefined;
      } finally { lease.release(); }
    },
    // revoke only this parent scheduler; never claim native work stopped
    close() {
      closed = true;
      active = undefined;
      drain();
    },
  });
}
