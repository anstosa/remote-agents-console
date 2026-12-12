import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { readRequest } from "./contracts.mjs";
import { processOperation } from "./operations.mjs";
import { processClaim, removeObsoleteOperationArtifacts } from "./queue.mjs";
import { composePrefix } from "./validate.mjs";

const OLD_BOOT = "old_boot_nonce_00000001";
const FRESH_BOOT = "fresh_boot_nonce_000001";
const OLD_CONTAINER = "a".repeat(64);
const FRESH_CONTAINER = "b".repeat(64);

// create all helper-owned directories used by power processing
function createControlDirectories(controlRoot) {
  // create every queue and replay directory with private permissions
  for (const name of ["claimed", "journal", "queued", "recovery", "staging", "status"]) {
    mkdirSync(resolve(controlRoot, name), { recursive: true, mode: 0o700 });
  }
}

// build one private compose graph accepted by the production validator
function composeFixture() {
  const root = mkdtempSync(resolve(tmpdir(), "rac-server-power-compose-"));
  chmodSync(root, 0o700);
  const controlRoot = resolve(root, "control");
  const app = resolve(root, "app.json");
  const env = resolve(root, ".env");
  const compose = resolve(root, "compose.yaml");
  createControlDirectories(controlRoot);
  writeFileSync(app, "{}\n", { mode: 0o600 });
  writeFileSync(env, "RAC_PASSWORD_HASH='$argon2id$fixture'\nRAC_SESSION_SECRET=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n", { mode: 0o600 });
  writeFileSync(compose, "services: {}\n", { mode: 0o600 });
  const descriptor = {
    version: 1,
    installationId: "server_power_fixture_01",
    generation: 1,
    uid: process.getuid(),
    gid: process.getgid(),
    kind: "compose",
    hostControlRoot: controlRoot,
    controlRoot,
    hostCheckout: root,
    serverCheckout: "/workspace",
    allowedRoots: [root],
    sources: {
      app: { path: app, serverPath: "/workspace/app.json", kind: "json", apply: "rac-restart" },
      env: { path: env, kind: "env", apply: "rac-restart" },
      compose: { path: compose, kind: "compose", apply: "rac-restart" }
    },
    compose: { projectDirectory: root, projectName: "rac", files: [compose], envFiles: [env], profiles: [] }
  };
  const model = {
    services: {
      "remote-agent-console": {
        healthcheck: { test: ["CMD", "true"] },
        environment: {
          RAC_CONFIG: "/workspace/app.json",
          RAC_CONFIG_WRITE_PATH: "/workspace/app.json",
          RAC_SERVER_CHECKOUT: "/workspace",
          RAC_PASSWORD_HASH: "$argon2id$fixture",
          RAC_SESSION_SECRET: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        },
        env_file: [env],
        volumes: [
          { source: root, target: "/workspace", read_only: false },
          { source: controlRoot, target: "/run/rac-settings-control", read_only: false }
        ]
      }
    }
  };
  return { root, descriptor, model, compose, containerId: OLD_CONTAINER };
}

// build one private native descriptor for fixed unit assertions
function nativeFixture() {
  const root = mkdtempSync(resolve(tmpdir(), "rac-server-power-native-"));
  chmodSync(root, 0o700);
  const controlRoot = resolve(root, "control");
  createControlDirectories(controlRoot);
  return {
    root,
    descriptor: {
      controlRoot,
      generation: 1,
      kind: "systemd",
      native: { unit: "remote-agent-console.service" }
    }
  };
}

// emulate compose model reads while delegating lifecycle commands
async function validatedRunner(fixture, action, command, args, options) {
  // return the fixed private model for validator reads
  if (args.includes("config")) {
    return { ...commandSuccess(), stdout: args.includes("--format") ? Buffer.from(JSON.stringify(fixture.model)) : Buffer.alloc(0) };
  }
  // return the current exact Compose service identity for boundary proof
  if (args.includes("ps") && args.includes("-q")) {
    return commandSuccess(Buffer.from(`${fixture.containerId}\n`));
  }
  return await action(command, args, options);
}

// return one successful bounded command result
function commandSuccess(stdout = Buffer.alloc(0)) {
  return { code: 0, stdout, stderr: Buffer.alloc(0) };
}

// create one strict power request
function powerRequest(kind, id) {
  return { version: 1, id, kind, generation: 1 };
}

// write one boot attestation for power proof
function writeBoot(descriptor, bootNonce, generation = descriptor.generation) {
  writeFileSync(resolve(descriptor.controlRoot, "boot.json"), `${JSON.stringify({
    version: 1,
    generation,
    bootNonce,
    listen: { host: "127.0.0.1", port: 3000 },
    createdAt: new Date().toISOString()
  })}\n`, { mode: 0o600 });
}

// return one deterministic clock that advances without sleeping
function advancingClock() {
  let now = 0;
  let timer = 0;
  return {
    now: () => now,
    setTimer: (callback, delay) => {
      now += Math.max(1, delay);
      queueMicrotask(callback);
      timer += 1;
      return timer;
    },
    clearTimer: () => {}
  };
}

// return bounded power proof options
function proofOptions(overrides = {}) {
  return {
    healthTimeoutMs: 5,
    proofClock: advancingClock(),
    powerHealthProbe: async () => true,
    ...overrides
  };
}

// read one request journal
function readJournal(descriptor, id) {
  return JSON.parse(readFileSync(resolve(descriptor.controlRoot, "journal", `${id}.json`), "utf8"));
}

// write one request for strict parser coverage
function requestFile(request) {
  const root = mkdtempSync(resolve(tmpdir(), "rac-server-power-request-"));
  const path = resolve(root, `${request.id}.json`);
  writeFileSync(path, JSON.stringify(request));
  return { root, path };
}

test("server power requests reject every control extension", () => {
  const descriptor = { generation: 1 };
  // cover both fixed operations
  for (const kind of ["server-restart", "server-rebuild"]) {
    const valid = powerRequest(kind, `${kind.replace("-", "_")}_request_0001`);
    const fixture = requestFile(valid);
    try {
      assert.deepEqual(readRequest(fixture.path, descriptor), valid);
      // reject settings selectors, arbitrary commands and nested options
      for (const changed of [
        { ...valid, targets: ["rac"] },
        { ...valid, sources: [] },
        { ...valid, command: "docker compose down" },
        { ...valid, options: { pull: true } }
      ]) {
        writeFileSync(fixture.path, JSON.stringify(changed));
        assert.throws(() => readRequest(fixture.path, descriptor), { code: "invalid-request" });
      }
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("compose server restart runs only the fixed no-dependency restart", async () => {
  const fixture = composeFixture();
  const { descriptor } = fixture;
  const request = powerRequest("server-restart", "server_restart_order_001");
  const calls = [];
  const phases = [];
  writeBoot(descriptor, OLD_BOOT);
  // publish the replacement boot from the fixed lifecycle command
  const action = async (command, args, options) => {
    calls.push({ command, args, options });
    writeBoot(descriptor, FRESH_BOOT);
    return commandSuccess();
  };
  try {
    assert.deepEqual(await processOperation(descriptor, request, proofOptions({
      runner: (...args) => validatedRunner(fixture, action, ...args),
      onPhase: phase => phases.push(phase)
    })), {});
    assert.deepEqual(phases, ["restarting"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "docker");
    assert.deepEqual(calls[0].args, [...composePrefix(descriptor.compose), "restart", "--no-deps", "remote-agent-console"]);
    assert.equal(calls[0].options.cwd, descriptor.compose.projectDirectory);
    assert.equal(readJournal(descriptor, request.id).phase, "complete");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("compose server rebuild builds before a fixed no-dependency replacement", async () => {
  const fixture = composeFixture();
  const { descriptor } = fixture;
  const request = powerRequest("server-rebuild", "server_rebuild_order_001");
  const calls = [];
  const phases = [];
  writeBoot(descriptor, OLD_BOOT);
  // record both ordered subprocesses and attest only the replacement
  const action = async (command, args) => {
    calls.push({ command, args });
    // only the replacement command creates a new process boot
    if (args.includes("up")) {
      fixture.containerId = FRESH_CONTAINER;
      writeBoot(descriptor, FRESH_BOOT);
    }
    return commandSuccess();
  };
  try {
    assert.deepEqual(await processOperation(descriptor, request, proofOptions({
      runner: (...args) => validatedRunner(fixture, action, ...args),
      onPhase: phase => phases.push(phase)
    })), {});
    const prefix = composePrefix(descriptor.compose);
    assert.deepEqual(phases, ["building", "restarting"]);
    assert.deepEqual(calls, [
      { command: "docker", args: [...prefix, "build", "remote-agent-console"] },
      { command: "docker", args: [...prefix, "up", "-d", "--no-build", "--pull", "never", "--wait", "--force-recreate", "--no-deps", "remote-agent-console"] }
    ]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

// bridged native deployments must prove the candidate before crossing the restart boundary
test("omx-only rebuild prepares and verifies host helpers before replacement", async () => {
  const fixture = composeFixture();
  fixture.model.services["remote-agent-console"].environment.RAC_HOST_TMUX_DIR = "/host-tmux";
  fixture.model.services["remote-agent-console"].environment.RAC_HOST_REPOSITORY = fixture.root;
  writeFileSync(fixture.descriptor.sources.app.path, '{"adapters":{"omx":{}}}\n', { mode: 0o600 });
  const calls = [];
  writeBoot(fixture.descriptor, OLD_BOOT);
  // attest only the actual replacement command
  const action = async (command, args) => {
    calls.push({ command, args });
    // a one-off preflight never starts the console service
    if (args.includes("up")) {
      fixture.containerId = FRESH_CONTAINER;
      writeBoot(fixture.descriptor, FRESH_BOOT);
    }
    return commandSuccess();
  };
  try {
    await processOperation(fixture.descriptor, powerRequest("server-rebuild", "native_helpers_rebuild_001"), proofOptions({
      runner: (...args) => validatedRunner(fixture, action, ...args)
    }));
    assert.deepEqual(calls.map(({ command, args }) => command === "pnpm" ? args[0] : args.includes("run") ? "preflight" : args.includes("build") ? "image" : "replace"), ["image", "install", "--filter", "preflight", "replace"]);
    const check = calls[3].args;
    assert.equal(check.includes("--rm"), true);
    assert.equal(check.includes("--no-deps"), true);
    assert.equal(check.at(-1), "/app/server/dist/commands/host-runtime-check.js");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

// a mismatched candidate must leave the current container and replay boundary untouched
test("host helper preflight failure refuses rebuild replacement", async () => {
  const fixture = composeFixture();
  fixture.model.services["remote-agent-console"].environment.RAC_HOST_TMUX_DIR = "/host-tmux";
  fixture.model.services["remote-agent-console"].environment.RAC_HOST_REPOSITORY = fixture.root;
  const request = powerRequest("server-rebuild", "native_helpers_failure_001");
  const calls = [];
  // fail only the disposable candidate proof
  const action = async (_command, args) => {
    calls.push(args);
    return { ...commandSuccess(), code: args.includes("run") ? 1 : 0 };
  };
  try {
    await assert.rejects(() => processOperation(fixture.descriptor, request, {
      runner: (...args) => validatedRunner(fixture, action, ...args)
    }), { code: "host-runtime-preflight-failed" });
    assert.equal(calls.some(args => args.includes("run")), true);
    assert.equal(calls.some(args => args.includes("up")), false);
    assert.equal(existsSync(resolve(fixture.descriptor.controlRoot, "journal", `${request.id}.json`)), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("compose server rebuild refuses dependency drift before replacement", async () => {
  const fixture = composeFixture();
  const request = powerRequest("server-rebuild", "server_rebuild_drift_001");
  const calls = [];
  // change a validated input only after the build succeeds
  const action = async (_command, args) => {
    calls.push(args);
    writeFileSync(fixture.compose, "services: {}\n# changed during build\n", { mode: 0o600 });
    return commandSuccess();
  };
  try {
    await assert.rejects(() => processOperation(fixture.descriptor, request, {
      runner: (...args) => validatedRunner(fixture, action, ...args)
    }), { code: "compose-dependency-conflict" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].includes("build"), true);
    assert.equal(existsSync(resolve(fixture.descriptor.controlRoot, "journal", `${request.id}.json`)), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

// recheck deployment authority after the host compiler before exposing mounts to a candidate
test("bridged rebuild rejects preparation-time graph edits before one-off verification", async () => {
  const fixture = composeFixture();
  fixture.model.services["remote-agent-console"].environment.RAC_HOST_TMUX_DIR = "/host-tmux";
  fixture.model.services["remote-agent-console"].environment.RAC_HOST_REPOSITORY = fixture.root;
  const calls = [];
  // emulate a manual compose edit while the host build is in flight
  const action = async (command, args) => {
    calls.push(args);
    // the image remains built but its mounting authority is now obsolete
    if (command === "pnpm" && args.includes("build")) writeFileSync(fixture.compose, "services: {}\n# changed during host build\n", { mode: 0o600 });
    return commandSuccess();
  };
  try {
    await assert.rejects(() => processOperation(fixture.descriptor, powerRequest("server-rebuild", "native_helpers_drift_001"), {
      runner: (...args) => validatedRunner(fixture, action, ...args)
    }), { code: "compose-dependency-conflict" });
    assert.equal(calls.some(args => args.includes("run") || args.includes("up")), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("claimed server rebuild failures distinguish build from restart", async () => {
  // retain queue-level coverage for both fixed command failures
  for (const scenario of [
    { failureCall: 1, phase: "building", error: "server-rebuild-failed", throws: false },
    { failureCall: 2, phase: "restarting", error: "operation-failed", throws: true }
  ]) {
    const fixture = composeFixture();
    const { descriptor } = fixture;
    const id = `server_rebuild_failure_${scenario.failureCall}_001`;
    const claimed = resolve(descriptor.controlRoot, "claimed", `${id}.json`);
    writeFileSync(claimed, `${JSON.stringify(powerRequest("server-rebuild", id))}\n`, { mode: 0o600 });
    let calls = 0;
    // fail at the selected fixed command boundary
    const action = async () => {
      calls += 1;
      // exercise both exit failures and runner exceptions
      if (scenario.throws && calls === scenario.failureCall) throw new Error("private runner failure");
      return { ...commandSuccess(), code: calls === scenario.failureCall ? 1 : 0 };
    };
    try {
      await processClaim(claimed, descriptor, { runner: (...args) => validatedRunner(fixture, action, ...args) });
      const status = JSON.parse(readFileSync(resolve(descriptor.controlRoot, "status", `${id}.json`), "utf8"));
      assert.equal(status.state, "failed");
      assert.equal(status.phase, scenario.phase);
      assert.equal(status.error, scenario.error);
      assert.equal(calls, scenario.failureCall);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("native server power requires active unit and fresh healthy boot", async () => {
  const fixture = nativeFixture();
  const { descriptor } = fixture;
  const request = powerRequest("server-restart", "native_server_restart_001");
  const calls = [];
  writeBoot(descriptor, OLD_BOOT);
  // emulate the selected user unit lifecycle
  const runner = async (command, args) => {
    calls.push({ command, args });
    // publish the replacement process boot on restart only
    if (args.includes("restart")) writeBoot(descriptor, FRESH_BOOT);
    return commandSuccess();
  };
  try {
    assert.deepEqual(await processOperation(descriptor, request, proofOptions({ runner })), {});
    assert.deepEqual(calls, [
      { command: "systemctl", args: ["--user", "restart", "remote-agent-console.service"] },
      { command: "systemctl", args: ["--user", "is-active", "--quiet", "remote-agent-console.service"] }
    ]);
    await assert.rejects(() => processOperation(descriptor, powerRequest("server-rebuild", "native_server_rebuild_001"), { runner }), { code: "server-rebuild-unavailable" });
    assert.equal(calls.length, 2);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("server power rejects stale and unhealthy replacement boots", async () => {
  // cover absence of a new nonce and failure of local health independently
  for (const scenario of [
    { name: "stale", publish: false, healthy: true, expectedHealthCalls: 0 },
    { name: "unhealthy", publish: true, healthy: false, expectedHealthCalls: 1 }
  ]) {
    const fixture = composeFixture();
    const { descriptor } = fixture;
    const request = powerRequest("server-restart", `server_restart_${scenario.name}_001`);
    let healthCalls = 0;
    let lifecycleCalls = 0;
    writeBoot(descriptor, OLD_BOOT);
    // optionally publish a fresh boot while returning command success
    const action = async () => {
      lifecycleCalls += 1;
      // distinguish stale attestation from failed health
      if (scenario.publish) writeBoot(descriptor, FRESH_BOOT);
      return commandSuccess();
    };
    try {
      await assert.rejects(() => processOperation(descriptor, request, proofOptions({
        runner: (...args) => validatedRunner(fixture, action, ...args),
        powerHealthProbe: async () => { healthCalls += 1; return scenario.healthy; }
      })), { code: "health-proof-failed" });
      assert.equal(lifecycleCalls, 1);
      assert.equal(healthCalls, scenario.expectedHealthCalls);
      assert.equal(readJournal(descriptor, request.id).phase, "rolled-back");
      await assert.rejects(() => processOperation(descriptor, request, proofOptions({
        runner: async () => { throw new Error("must not retry"); }
      })), { code: "server-power-failed" });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("interrupted restart, rebuild and native commands reconcile without repeating disruption", async () => {
  // cover every supported lifecycle command shape
  for (const scenario of [
    { name: "restart", kind: "server-restart", factory: composeFixture, expectedCalls: 1 },
    { name: "rebuild", kind: "server-rebuild", factory: composeFixture, expectedCalls: 2 },
    { name: "native", kind: "server-restart", factory: nativeFixture, expectedCalls: 1 }
  ]) {
    const fixture = scenario.factory();
    const { descriptor } = fixture;
    const request = powerRequest(scenario.kind, `server_power_replay_${scenario.name}_001`);
    const calls = [];
    writeBoot(descriptor, OLD_BOOT);
    // publish the boot before simulating helper termination after the command
    const action = async (command, args) => {
      calls.push({ command, args });
      // only lifecycle replacement commands publish a boot
      if (args.includes("restart") || args.includes("up")) {
        if (args.includes("up")) fixture.containerId = FRESH_CONTAINER;
        writeBoot(descriptor, FRESH_BOOT);
      }
      return commandSuccess();
    };
    const runner = descriptor.kind === "compose"
      ? (...args) => validatedRunner(fixture, action, ...args)
      : action;
    try {
      await assert.rejects(() => processOperation(descriptor, request, proofOptions({
        runner,
        afterServerPowerCommand: () => { throw new Error("simulated helper death"); }
      })), /simulated helper death/);
      assert.equal(readJournal(descriptor, request.id).phase, "restarting");
      assert.equal(calls.length, scenario.expectedCalls);
      assert.deepEqual(await processOperation(descriptor, request, proofOptions({ runner })), {});
      assert.equal(calls.length, scenario.expectedCalls + (descriptor.kind === "systemd" ? 1 : 0));
      assert.equal(readJournal(descriptor, request.id).phase, "complete");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("replayed rebuild rejects a fresh boot in the unreplaced container", async () => {
  const fixture = composeFixture();
  const { descriptor } = fixture;
  const request = powerRequest("server-rebuild", "server_rebuild_wrong_container_001");
  const calls = [];
  writeBoot(descriptor, OLD_BOOT);
  // publish a fresh nonce without the required rebuild container transition
  const action = async (command, args) => {
    calls.push({ command, args });
    // simulate an unrelated restart of the old container after the rebuild command
    if (args.includes("up")) writeBoot(descriptor, FRESH_BOOT);
    return commandSuccess();
  };
  const runner = (...args) => validatedRunner(fixture, action, ...args);
  try {
    await assert.rejects(() => processOperation(descriptor, request, proofOptions({
      runner,
      afterServerPowerCommand: () => { throw new Error("simulated helper death"); }
    })), /simulated helper death/);
    assert.equal(calls.length, 2);
    await assert.rejects(() => processOperation(descriptor, request, proofOptions({ runner })), { code: "health-proof-failed" });
    assert.equal(calls.length, 2);
    assert.equal(readJournal(descriptor, request.id).phase, "rolled-back");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("ambiguous post-boundary replay fails closed without invoking the command", async () => {
  const fixture = composeFixture();
  const { descriptor } = fixture;
  const request = powerRequest("server-restart", "server_restart_boundary_001");
  let lifecycleCalls = 0;
  writeBoot(descriptor, OLD_BOOT);
  try {
    await assert.rejects(() => processOperation(descriptor, request, proofOptions({
      runner: (...args) => validatedRunner(fixture, async () => { lifecycleCalls += 1; return commandSuccess(); }, ...args),
      afterServerPowerBoundary: () => { throw new Error("simulated boundary death"); }
    })), /simulated boundary death/);
    assert.equal(lifecycleCalls, 0);
    assert.equal(readJournal(descriptor, request.id).phase, "restarting");
    await assert.rejects(() => processOperation(descriptor, request, proofOptions({
      runner: (...args) => validatedRunner(fixture, async () => { lifecycleCalls += 1; return commandSuccess(); }, ...args)
    })), { code: "health-proof-failed" });
    assert.equal(lifecycleCalls, 0);
    assert.equal(readJournal(descriptor, request.id).phase, "rolled-back");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("power proof accepts an authorized desired generation without promoting metadata", async () => {
  const fixture = composeFixture();
  const { descriptor } = fixture;
  const request = powerRequest("server-restart", "server_restart_desired_001");
  const { controlRoot: _controlRoot, ...active } = descriptor;
  const desired = { ...active, generation: 2 };
  const metadata = new Map([
    ["installation.json", `${JSON.stringify(active, null, 2)}\n`],
    ["desired-installation.json", `${JSON.stringify(desired, null, 2)}\n`],
    ["effective.json", "effective sentinel\n"],
    ["pending.json", "pending sentinel\n"]
  ]);
  // publish every sentinel before the power operation
  for (const [name, value] of metadata) writeFileSync(resolve(descriptor.controlRoot, name), value, { mode: 0o600 });
  writeBoot(descriptor, OLD_BOOT);
  let provedGeneration;
  // attest the desired generation selected by server boot
  const action = async () => { writeBoot(descriptor, FRESH_BOOT, 2); return commandSuccess(); };
  try {
    assert.deepEqual(await processOperation(descriptor, request, proofOptions({
      runner: (...args) => validatedRunner(fixture, action, ...args),
      powerHealthProbe: async (authority) => { provedGeneration = authority.generation; return true; }
    })), {});
    assert.equal(provedGeneration, 2);
    // power work must not promote settings or clear pending state
    for (const [name, value] of metadata) assert.equal(readFileSync(resolve(descriptor.controlRoot, name), "utf8"), value);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("claimed power publishes its exact pointer before status or lifecycle work", async () => {
  const fixture = composeFixture();
  const { descriptor } = fixture;
  const id = "server_rebuild_claim_0001";
  const pointer = { id, kind: "server-rebuild", state: "queued" };
  const claimed = resolve(descriptor.controlRoot, "claimed", `${id}.json`);
  writeFileSync(resolve(descriptor.controlRoot, "latest.json"), "settings sentinel\n", { mode: 0o600 });
  writeFileSync(claimed, `${JSON.stringify(powerRequest("server-rebuild", id))}\n`, { mode: 0o600 });
  writeBoot(descriptor, OLD_BOOT);
  const seen = [];
  // inspect the durable pointer and running phase from each fixed command
  const action = async (_command, args) => {
    assert.deepEqual(JSON.parse(readFileSync(resolve(descriptor.controlRoot, "latest-power.json"), "utf8")), pointer);
    seen.push(JSON.parse(readFileSync(resolve(descriptor.controlRoot, "status", `${id}.json`), "utf8")).phase);
    // attest only the service replacement
    if (args.includes("up")) {
      fixture.containerId = FRESH_CONTAINER;
      writeBoot(descriptor, FRESH_BOOT);
    }
    return commandSuccess();
  };
  try {
    await processClaim(claimed, descriptor, proofOptions({
      runner: (...args) => validatedRunner(fixture, action, ...args),
      afterPowerPointer: () => {
        assert.deepEqual(JSON.parse(readFileSync(resolve(descriptor.controlRoot, "latest-power.json"), "utf8")), pointer);
        assert.equal(existsSync(resolve(descriptor.controlRoot, "status", `${id}.json`)), false);
      }
    }));
    const status = JSON.parse(readFileSync(resolve(descriptor.controlRoot, "status", `${id}.json`), "utf8"));
    assert.deepEqual(seen, ["building", "restarting"]);
    assert.equal(status.state, "complete");
    assert.equal(status.phase, undefined);
    assert.deepEqual(Object.keys(status.privateRecord), ["requestDigest"]);
    assert.equal(readFileSync(resolve(descriptor.controlRoot, "latest.json"), "utf8"), "settings sentinel\n");
    assert.deepEqual(JSON.parse(readFileSync(resolve(descriptor.controlRoot, "latest-power.json"), "utf8")), pointer);
    assert.equal(readJournal(descriptor, id).phase, "complete");
    // retain the terminal evidence while its dedicated pointer references it
    removeObsoleteOperationArtifacts(descriptor, { maxTerminal: 0, maxAgeMs: 0, now: Date.now() + 1_000 });
    assert.equal(existsSync(resolve(descriptor.controlRoot, "status", `${id}.json`)), true);
    assert.equal(existsSync(resolve(descriptor.controlRoot, "journal", `${id}.json`)), true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
