// finish notification settlements and application cleanup before the container stop deadline
export function closeOnTermination(close: () => Promise<void>): () => boolean {
  let stopping = false;

  // give both signal handlers one bounded shutdown path
  const stop = (): void => {
    // ignore repeated signals while a close is already underway
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      console.warn('[server] Shutdown exceeded its deadline.');
      process.exit(1);
    }, 8_000);
    // keep the deadline until every owned close operation has settled
    const finish = (code: number): void => {
      clearTimeout(deadline);
      process.exit(code);
    };
    void close().then(() => finish(0), () => {
      console.warn('[server] Shutdown did not complete.');
      finish(1);
    });
  };

  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // let unfinished startup work recognize that the application is closing
  return () => stopping;
}
