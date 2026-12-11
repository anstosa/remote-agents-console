import { Socket } from 'node:net';

const digest = `sha256:${'a'.repeat(64)}`;
const capability = 'private_capability_0123456789abcdef';
const control = new Socket({ fd: 3, readable: true, writable: true });
let launch;
let reconnect;
let sequence = 0;
let controlPending = '';
let rpcPending = '';

// write one exact private lifecycle receipt
const receipt = value => { control.write(`${JSON.stringify({ ...value, sequence: ++sequence })}\n`); };

// derive the one private proof after receiving the launch request
const proof = () => ({
  contract: 'omx.native-app-server/v1',
  bindingId: reconnect?.bindingId ?? 'binding-fixture',
  bindingGeneration: 1,
  rootId: reconnect?.expected.rootId ?? 'root-fixture',
  ownerInstanceId: launch?.ownerInstanceId ?? 'rac-fixture',
  canonicalCwd: launch?.cwd ?? process.env.FIXTURE_RECONNECT_CWD,
  canonicalCodexHome: launch?.profile.codexHome ?? process.env.FIXTURE_RECONNECT_CODEX_HOME,
  launcher: reconnect?.expected.launcher ?? { pid: process.pid, startTime: 'supervisor-birth' },
  appServer: reconnect === undefined
    ? { pid: process.pid + 1, startTime: 'app-server-birth', executableDigest: 'b'.repeat(64) }
    : { ...reconnect.expected.appServer, executableDigest: 'b'.repeat(64) },
  pluginDistributionDigest: digest,
  reconnectCapability: capability,
  rendezvousPath: reconnect?.expected.rendezvousPath ?? `${launch.cwd}/fixture-rendezvous.sock`,
});

// split one LF-framed stream and dispatch each JSON object
const lines = (pending, chunk, accept) => {
  pending += chunk;
  let newline = pending.indexOf('\n');
  // consume every complete frame
  while (newline >= 0) {
    const line = pending.slice(0, newline);
    pending = pending.slice(newline + 1);
    accept(JSON.parse(line));
    newline = pending.indexOf('\n');
  }
  return pending;
};

control.setEncoding('utf8');
// losing the private owner channel ends this disposable supervisor without a signal
control.once('end', () => process.exit(0));
control.once('close', () => process.exit(0));
control.on('data', chunk => {
  controlPending = lines(controlPending, chunk, message => {
    // reconnect requests either prove the retained authority or return one typed refusal
    if (message.contract === 'omx.native-app-server/v1' && message.expected !== undefined) {
      reconnect = message;
      if (message.reconnectCapability.startsWith('provisional_')) {
        sequence = 99;
        receipt({
          type: 'failed',
          failure: {
            contract: 'omx.native-app-server/v1', code: 'reconnect_authority_invalid', message: 'reconnect_authority_invalid',
            lastProvenStage: 'ready', childExisted: true, bindingCleaned: false, childCleaned: false,
            recoveryBindingId: message.bindingId,
          },
        });
        setTimeout(() => process.exit(1), 20);
        return;
      }
      sequence = 100;
      receipt({
        type: 'ready', proof: proof(), threadId: message.expected.threadId,
        hook: { event: 'SessionStart', distributionDigest: digest, trust: 'trusted' },
        controllerActivation: 'controller_activation_0123456789abcdef',
      });
      return;
    }
    // the first fd3 frame is the exact fresh launch request
    if (message.contract === 'omx.native-app-server/v1' && message.launchId !== undefined) {
      launch = message;
      receipt({ type: 'prepared', proof: proof() });
      return;
    }
    // exact host acknowledgement commits the provisional reconnect proof
    if (message.type === 'activateController') {
      process.stdout.write(`${JSON.stringify({ method: 'fixture/replayed', params: { order: 1 } })}\n`);
      receipt({ type: 'controllerAttached', proof: proof() });
      return;
    }
    // the fixture implements only authoritative termination
    if (message.mode === 'terminate') {
      receipt({ type: 'stopping', proof: proof(), reason: message.reason });
      receipt({
        type: 'finalized',
        proof: proof(),
        close: {
          bindingId: 'binding-fixture', bindingGeneration: 1, rootId: 'root-fixture', mode: 'terminate',
          appServer: 'exited', binding: 'finalized', sessionEndObserved: true, stateFlushed: true, releasedAt: Date.now(),
        },
      });
      setTimeout(() => process.exit(0), 20);
    }
    // detach proves the retained holder without finalization
    if (message.mode === 'detach') {
      receipt({ type: 'disconnected', proof: proof(), reconnectable: true });
      receipt({
        type: 'closeResult',
        proof: proof(),
        close: {
          bindingId: 'binding-fixture', bindingGeneration: 1, rootId: 'root-fixture', mode: 'detach',
          appServer: 'running', binding: 'reconnectable', sessionEndObserved: false, stateFlushed: false, releasedAt: Date.now(),
        },
      });
      setTimeout(() => process.exit(0), 100);
    }
  });
});

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  rpcPending = lines(rpcPending, chunk, message => {
    // initialization advances the private receipt before its public response
    if (message.method === 'initialize') {
      receipt({ type: 'initialized', proof: proof(), protocolVersion: 'fixture-v1' });
      process.stdout.write(`${JSON.stringify({ id: message.id, result: { userAgent: 'fixture' } })}\n`);
      return;
    }
    // expose only selected test environment keys
    if (message.method === 'test/environment') {
      process.stdout.write(`${JSON.stringify({ id: message.id, result: {
        NODE_OPTIONS: process.env.NODE_OPTIONS, NODE_PATH: process.env.NODE_PATH, LD_PRELOAD: process.env.LD_PRELOAD,
        OMX_ROOT: process.env.OMX_ROOT, CODEX_HOME: process.env.CODEX_HOME, AUTH_TOKEN: process.env.AUTH_TOKEN,
        HOME: process.env.HOME, PATH: process.env.PATH, SHELL: process.env.SHELL,
      } })}\n`);
      return;
    }
    // emit an existing notification before the delayed selection response
    if (message.method === 'thread/start') {
      // an upstream SessionStart refusal may prove cleanup and exit without a close receipt
      if (message.params.fixtureFailure === 'session-start') {
        receipt({
          type: 'failed',
          failure: {
            contract: 'omx.native-app-server/v1', launchId: launch.launchId, ownerInstanceId: launch.ownerInstanceId,
            code: 'session_start_prepare_unproved', message: 'session_start_prepare_unproved', lastProvenStage: 'initialized',
            childExisted: true, bindingCleaned: true, childCleaned: true, recoveryBindingId: 'binding-fixture',
          },
        });
        setTimeout(() => process.exit(1), 20);
        return;
      }
      process.stdout.write(`${JSON.stringify({ method: 'fixture/notification', params: { retained: true } })}\n`);
      process.stdout.write(`${JSON.stringify({ id: message.id, result: { thread: { id: 'thread-fixture' } } })}\n`);
      setTimeout(() => receipt({
        type: 'ready', proof: proof(), threadId: 'thread-fixture',
        hook: { event: 'SessionStart', distributionDigest: digest, trust: 'trusted' },
      }), 20);
      return;
    }
    // exact same-thread replay proves the retained cwd without another ready receipt
    if (message.method === 'thread/resume') {
      process.stdout.write(`${JSON.stringify({
        id: message.id,
        result: { thread: { id: message.params.threadId }, cwd: proof().canonicalCwd },
      })}\n`);
      return;
    }
    // one prompt is refused before activation to exercise exact cancellation
    if (message.method === 'turn/start' && message.params.clientUserMessageId === 'client-refused') {
      process.stdout.write(`${JSON.stringify({ id: message.id, error: { code: -32000, message: 'fixture refusal' } })}\n`);
      return;
    }
    // a postactivation refusal is an authority contradiction
    if (message.method === 'turn/start' && message.params.clientUserMessageId === 'client-contradicted') {
      receipt({
        type: 'promptActivated', proof: proof(), threadId: 'thread-fixture', turnId: 'turn-contradicted',
        clientUserMessageId: message.params.clientUserMessageId,
        hook: { event: 'UserPromptSubmit', distributionDigest: digest, trust: 'trusted' },
      });
      setTimeout(() => process.stdout.write(`${JSON.stringify({ id: message.id, error: { code: -32000, message: 'late refusal' } })}\n`), 20);
      return;
    }
    // successful prompts expose the actual turn before private activation
    if (message.method === 'turn/start') {
      process.stdout.write(`${JSON.stringify({ id: message.id, result: { turn: { id: 'turn-fixture' } } })}\n`);
      setTimeout(() => receipt({
        type: 'promptActivated', proof: proof(), threadId: 'thread-fixture', turnId: 'turn-fixture',
        clientUserMessageId: message.params.clientUserMessageId,
        hook: { event: 'UserPromptSubmit', distributionDigest: digest, trust: 'trusted' },
      }), 20);
      return;
    }
    process.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
  });
});
