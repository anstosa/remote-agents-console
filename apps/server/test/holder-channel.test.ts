import { getEventListeners, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as drain, setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectHolder } from '../src/transports/structured.js';
import { holderProcesses, type HolderWindows } from '../src/transports/structured-agents.js';

const hello = '{"holder":1,"pid":42,"startTime":"99","from":3,"dropped":0}\n';
const fixtures: Array<() => Promise<void>> = [];

// release only sockets and directories made by these tests
afterEach(async () => {
  // close any fixture left open by a failed assertion
  for (const close of fixtures.splice(0)) await close();
});

// fake the holder at the real unix socket boundary
async function serve(accept: (socket: Socket) => void): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rac-holder-channel-'));
  const path = join(root, 'sock');
  const sockets = new Set<Socket>();
  // track both silent and responsive peers for cleanup
  const server = createServer(socket => {
    sockets.add(socket);
    // forget only the socket that actually closed
    socket.once('close', () => sockets.delete(socket));
    accept(socket);
  });
  // end the fake server without leaking control over a hung client
  fixtures.push(async () => {
    // destroy only fixture socket peers
    for (const socket of sockets) socket.destroy();
    // wait until the fixture pathname is no longer in use
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, 'listening');
  return path;
}

describe('holder channel', () => {
  // a silent peer cannot consume the entire reconnect action
  it('closes a stalled handshake and retries on a fresh socket', async () => {
    let attempts = 0;
    const stalledClosed = vi.fn();
    // wait for the real cursor request before accepting a good handshake
    const path = await serve(socket => {
      // leave the first connection silent until the console detaches
      if (++attempts === 1) {
        socket.resume();
        socket.once('close', stalledClosed);
        return;
      }
      // respond only on the second socket
      socket.once('data', () => socket.write(hello));
    });
    const result = await Promise.race([
      connectHolder(path, { from: 3, attempts: 2, intervalMs: 25, timeoutMs: 100 }),
      delay(600, 'stalled')
    ]);
    expect(result).toMatchObject({ hello: { holder: 1, pid: 42, startTime: '99', from: 3, dropped: 0 } });
    expect(stalledClosed).toHaveBeenCalledOnce();
    // the successfully adopted client detaches without touching the holder
    if (typeof result === 'object') result.channel.close();
  });

  // proof verification may finish after the socket has already closed
  it('delivers early lines and reports a close to each late subscriber', async () => {
    const controller = new AbortController();
    let endPeer!: () => void;
    // child replay can arrive before a protocol client is ready
    const path = await serve(socket => {
      // detach the peer only after the test subscribes to closure
      endPeer = () => socket.end();
      // let the cursor request arrive before sending replay
      socket.once('data', () => socket.write(`${hello}first\nsecond\n`));
    });
    const result = await connectHolder(path, { from: 3, attempts: 1, signal: controller.signal });
    expect(result).toBeDefined();
    // wait for the client close event rather than a guessed delay
    const ended = new Promise<void>(resolve => result!.channel.onClose(resolve));
    endPeer();
    await ended;
    const line = vi.fn();
    const closed = vi.fn();
    const alsoClosed = vi.fn();
    result!.channel.onLine(line);
    result!.channel.onClose(closed);
    result!.channel.onClose(alsoClosed);
    result!.channel.close();
    expect(line.mock.calls).toEqual([['first'], ['second']]);
    expect(closed).toHaveBeenCalledOnce();
    expect(alsoClosed).toHaveBeenCalledOnce();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // the real socket holds a large replay until verified subscription
  it('backpressures stock replay after hello and delivers every frame in order', async () => {
    const frames = Array.from({ length: 8_192 }, (_, index) => `${index}:${'x'.repeat(384)}`);
    let markDrained!: () => void;
    const peerDrained = new Promise<void>(resolve => { markDrained = resolve; });
    const path = await serve(socket => {
      // send the hello and replay together without waiting for application proof
      socket.once('data', () => socket.write(`${hello}${frames.join('\n')}\n`, markDrained));
    });
    const connected = await connectHolder(path, { from: 3, attempts: 1, pauseUntilSubscribed: true });
    expect(connected?.hello).toMatchObject({ pid: 42, startTime: '99', from: 3 });
    await expect(Promise.race([peerDrained, delay(40, 'backpressured')])).resolves.toBe('backpressured');
    const received: string[] = [];
    const complete = new Promise<void>(resolve => connected!.channel.onLine(line => {
      received.push(line);
      // observe the final frame through the actual paused socket
      if (received.length === frames.length) resolve();
    }));
    await expect(Promise.race([complete, delay(1000, 'stalled')])).resolves.toBeUndefined();
    expect(received).toEqual(frames);
    await peerDrained;
    connected!.channel.close();
  });

  // a failed proof must release the paused holder without consuming its replay
  it.each(['close', 'abort'] as const)('releases unsubscribed stock replay on %s', async scenario => {
    const controller = new AbortController();
    const path = await serve(socket => {
      // keep data queued behind the validated hello
      socket.once('data', () => socket.write(`${hello}withheld\n`));
    });
    const connected = await connectHolder(path, { attempts: 1, signal: controller.signal, pauseUntilSubscribed: true });
    expect(connected).toBeDefined();
    const closed = new Promise<void>(resolve => connected!.channel.onClose(resolve));
    // terminate the candidate without installing a line subscriber
    if (scenario === 'abort') controller.abort();
    else connected!.channel.close();
    await expect(Promise.race([closed, delay(400, 'stalled')])).resolves.toBeUndefined();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // a later frame cannot redeem a malformed hello in the same read
  it('refuses the whole socket on an invalid first frame', async () => {
    // send a valid-looking hello only after the invalid frame
    const path = await serve(socket => {
      // respond to the cursor in one write
      socket.once('data', () => socket.end(`{}\n${hello}`));
    });
    await expect(connectHolder(path, { from: 3, attempts: 1 })).resolves.toBeUndefined();
  });

  // pre-cancelled recovery must not open an old writer
  it('does not connect when the signal is already aborted', async () => {
    const accepted = vi.fn();
    // answer promptly if a socket is incorrectly opened
    const path = await serve(socket => {
      accepted();
      // respond only to a cursor request
      socket.once('data', () => socket.write(hello));
    });
    await expect(connectHolder(path, { attempts: 1, signal: AbortSignal.abort() })).resolves.toBeUndefined();
    expect(accepted).not.toHaveBeenCalled();
  });

  // cancelling during proof must detach even before hello arrives
  it('aborts a silent hello and releases the socket and abort listener', async () => {
    const controller = new AbortController();
    let accept!: (socket: Socket) => void;
    // observe the first accepted socket before sending cancellation
    const peer = new Promise<Socket>(resolve => { accept = resolve; });
    const path = await serve(accept);
    const connected = connectHolder(path, { attempts: 1, timeoutMs: 2_000, signal: controller.signal });
    const socket = await peer;
    const closed = once(socket, 'close');
    socket.resume();
    controller.abort();
    await expect(Promise.race([connected, delay(400, 'stalled')])).resolves.toBeUndefined();
    await closed;
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // ownership can time out after hello but before provisional adoption
  it('closes a returned channel when the provisional signal is aborted', async () => {
    const controller = new AbortController();
    // hold an otherwise healthy channel open
    const path = await serve(socket => {
      // send the valid hello after reading the cursor
      socket.once('data', () => socket.write(hello));
    });
    const connected = await connectHolder(path, { attempts: 1, signal: controller.signal });
    expect(connected).toBeDefined();
    // a real channel close must notify the protocol client
    const closed = new Promise<void>(resolve => connected!.channel.onClose(resolve));
    controller.abort();
    await expect(Promise.race([closed, delay(400, 'stalled')])).resolves.toBeUndefined();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // an obsolete attempt must not wake up and displace a newer writer
  it('cancels the retry delay and never dials a second socket', async () => {
    const controller = new AbortController();
    const intervalMs = 300;
    let settleFirst!: () => void;
    // detect when the first peer has finished closing
    const firstClosed = new Promise<void>(resolve => { settleFirst = resolve; });
    let attempts = 0;
    // keep the server available to detect any late retry
    const path = await serve(socket => {
      // force the first attempt into its retry interval
      if (++attempts === 1) {
        socket.once('close', settleFirst);
        // reject the first cursor request with an invalid hello
        socket.once('data', () => socket.end('{}\n'));
        return;
      }
      // allow an incorrectly retried attempt to report in
      socket.once('data', () => socket.write(hello));
    });
    const connected = connectHolder(path, { attempts: 2, intervalMs, signal: controller.signal });
    await firstClosed;
    await drain();
    controller.abort();
    await expect(Promise.race([connected, delay(150, 'stalled')])).resolves.toBeUndefined();
    await delay(intervalMs + 20);
    expect(attempts).toBe(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // a late liveness result alone cannot grant a cancelled retry writer authority
  it('does not dial when an exact holder liveness check completes after cancellation', async () => {
    const controller = new AbortController();
    const accepted = vi.fn();
    // answer a stale dial to expose the side effect separately from its returned result
    const path = await serve(socket => {
      accepted();
      // prove the socket handshake would have completed
      socket.once('data', () => socket.write(hello));
    });
    let checked!: () => void;
    let report!: (running: boolean) => void;
    // pause only the fake liveness probe
    const checking = new Promise<void>(resolve => { checked = resolve; });
    // deliver a late positive result after cancellation
    const running = new Promise<boolean>(resolve => { report = resolve; });
    const windows: HolderWindows = {
      // opening a new pane is outside the attach contract
      openHolderWindow: async () => undefined,
      // the socket is the only side effect being observed
      captureHolder: async () => undefined,
      // hold the lookup until the old attach context has expired
      holderRunning: async () => { checked(); return await running; },
      // cancellation never closes a pane
      closeHolder: async () => {}
    };
    const attached = holderProcesses(windows, {}).attach({ agentId: 'native', pane: '%1', socket: path }, 'codex', vi.fn(), { cwd: '/work', conversation: 'thread', signal: controller.signal });
    await checking;
    controller.abort();
    report(true);
    await expect(attached).resolves.toBeUndefined();
    expect(accepted).not.toHaveBeenCalled();
  });
});
