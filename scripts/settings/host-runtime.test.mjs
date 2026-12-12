import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import test, { afterEach } from "node:test";
import { MAX_COMMAND_BYTES, MAX_SOURCE_BYTES } from "./constants.mjs";
import { validateDescriptor } from "./contracts.mjs";
import { safeError } from "./fs.mjs";
import { loadDesiredDescriptor } from "./operations.mjs";
import { prepareHostRuntime, prepareHostRuntimeImage } from "./host-runtime.mjs";

const PREPARE_TIMEOUT_MS = 10 * 60_000;
const temporaryRoots = [];

// remove only fixture roots created by this test process
afterEach(() => {
  // keep cleanup independent of assertion success
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true });
});

// create one minimal preparation descriptor
function fixture() {
  const root = mkdtempSync(resolve(tmpdir(), "rac-pi-update-"));
  temporaryRoots.push(root);
  chmodSync(root, 0o700);
  return {
    root,
    descriptor: {
      kind: "compose",
      hostCheckout: root,
      compose: {
        projectDirectory: root,
        projectName: "rac-test",
        files: [resolve(root, "compose.yaml")],
        envFiles: [resolve(root, ".env")],
        profiles: ["tunnel"],
        options: {}
      }
    }
  };
}

// return one successful bounded command result
function success(stdout = "") {
  return { code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

// return the rendered bridge rooted at the checkout under test
function bridgedModel(root, extra = {}) {
  return JSON.stringify({ services: { "remote-agent-console": { environment: {
    RAC_HOST_TMUX_DIR: "/host-tmux",
    RAC_HOST_REPOSITORY: root
  } } }, ...extra });
}

// skip native installations before reading compose state
test("native installations skip host runtime preparation", async () => {
  const calls = [];
  const result = await prepareHostRuntime({ kind: "systemd", sources: { app: { path: "/missing" } } }, {
    // reject any unexpected subprocess
    runner: async (...args) => {
      calls.push(args);
      return success();
    }
  });
  assert.deepEqual(result, { prepared: false, reason: "native" });
  assert.deepEqual(calls, []);
});

// skip preparation when the rendered compose model has no host socket bridge
test("container-only deployment skips dependency preparation", async () => {
  const current = fixture();
  const calls = [];
  const result = await prepareHostRuntime(current.descriptor, {
    // return one object-shaped container environment
    runner: async (command, args, options) => {
      calls.push({ command, args, options });
      return success(JSON.stringify({ services: { "remote-agent-console": { environment: { RAC_PORT: "3000" } } } }));
    }
  });
  assert.deepEqual(result, { prepared: false, reason: "container-only" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "docker");
  assert.deepEqual(calls[0].args.slice(-3), ["config", "--format", "json"]);
  assert.deepEqual(calls[0].options, { cwd: current.root, maxBytes: MAX_COMMAND_BYTES, timeoutMs: 30_000 });
});

// present but invalid bridge selectors must not masquerade as container-only deployments
test("blank or relative host sockets fail before host preparation", async () => {
  const current = fixture();
  // runtime bridge selectors must be absolute nonblank paths
  for (const socket of ["", "   ", "relative/socket"]) {
    const calls = [];
    await assert.rejects(() => prepareHostRuntime(current.descriptor, {
      // report only the malformed rendered selector
      runner: async (command) => {
        calls.push(command);
        return success(JSON.stringify({ services: { "remote-agent-console": { environment: { RAC_HOST_TMUX_DIR: socket, RAC_HOST_REPOSITORY: current.root } } } }));
      }
    }), { code: "host-bridge-proof-failed" });
    assert.deepEqual(calls, ["docker"]);
  }
});

// compose escapes literal dollar characters in rendered environment values
test("host checkout comparison decodes rendered dollars without changing the selected checkout", async () => {
  const current = fixture();
  current.descriptor.hostCheckout = resolve(current.root, "with$dollar");
  const calls = [];
  await prepareHostRuntime(current.descriptor, {
    // keep the escaped render separate from the actual host command cwd
    runner: async (command, _args, options) => {
      calls.push({ command, cwd: options.cwd });
      return command === "docker" ? success(bridgedModel(current.descriptor.hostCheckout.replaceAll("$", "$$"))) : success();
    }
  });
  assert.deepEqual(calls.slice(1).map(({ cwd }) => cwd), [current.descriptor.hostCheckout, current.descriptor.hostCheckout]);
});

// candidate proof must not use inputs edited during host preparation
test("deployment input drift prevents a disposable preflight from starting", async () => {
  const current = fixture();
  const calls = [];
  let checks = 0;
  await assert.rejects(() => prepareHostRuntimeImage(current.descriptor, {
    // the source proof changes only after the host build
    verifyDeploymentInputs: () => {
      checks += 1;
      // refuse the second authority check immediately before compose run
      if (checks === 2) throw safeError("compose-dependency-conflict");
    },
    // emulate successful image preparation without running any real command
    runner: async (command, args) => {
      calls.push(args);
      return command === "docker" ? success(bridgedModel(current.root)) : success();
    }
  }), { code: "compose-dependency-conflict" });
  assert.equal(calls.some(args => args.includes("run")), false);
  assert.equal(checks, 2);
});

// do not write to the host checkout without proof of the bridge's selected path
test("bridged deployments reject a missing or different host checkout", async () => {
  const current = fixture();
  // cover an absent, relative, and other absolute repository
  for (const repository of [undefined, "relative/path", resolve(current.root, "other")]) {
    const commands = [];
    await assert.rejects(() => prepareHostRuntime(current.descriptor, {
      // supply only the rendered graph
      runner: async (command) => {
        commands.push(command);
        return success(bridgedModel(repository));
      }
    }), { code: "host-bridge-checkout-mismatch" });
    assert.deepEqual(commands, ["docker"]);
  }
});

// install and build the exact bridged checkout in order
test("bridged compose installs dependencies before building the server", async () => {
  const current = fixture();
  const calls = [];
  const result = await prepareHostRuntime(current.descriptor, {
    // record the fixed command sequence
    runner: async (command, args, options) => {
      calls.push({ command, args, options });
      return command === "docker"
        ? success(bridgedModel(current.root))
        : success();
    }
  });
  assert.deepEqual(result, { prepared: true });
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [
    ["docker", [
      "compose",
      "--project-directory", current.root,
      "--project-name", "rac-test",
      "--env-file", resolve(current.root, ".env"),
      "--profile", "tunnel",
      "-f", resolve(current.root, "compose.yaml"),
      "config", "--format", "json"
    ]],
    ["pnpm", ["install", "--frozen-lockfile"]],
    ["pnpm", ["--filter", "@rac/server", "build"]]
  ]);
  assert.deepEqual(calls.slice(1).map(({ options: { env: _env, ...bounded } }) => bounded), [
    { cwd: current.root, maxBytes: MAX_SOURCE_BYTES, timeoutMs: PREPARE_TIMEOUT_MS },
    { cwd: current.root, maxBytes: MAX_SOURCE_BYTES, timeoutMs: PREPARE_TIMEOUT_MS }
  ]);
  // inspect only the public executable selector rather than private environment values
  for (const { options } of calls.slice(1)) assert.equal(options.env.PATH.split(delimiter)[0], dirname(process.execPath));
});

// the installed helper runs by absolute node path with a restricted manager environment
test("host preparation finds sibling package tools under a systemd-style path", async () => {
  const current = fixture();
  const previous = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  try {
    await prepareHostRuntime(current.descriptor, {
      // verify both dependency and build processes retain the trusted node directory
      runner: async (command, _args, options) => {
        // model rendering still runs through the original docker selector
        if (command === "docker") return success(bridgedModel(current.root));
        assert.equal(options.env.PATH, `${dirname(process.execPath)}${delimiter}/usr/bin:/bin`);
        return success();
      }
    });
  } finally {
    // preserve the caller's original environment even on assertion failure
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

// absent manager paths must not introduce a writable current-directory tool selector
test("host preparation omits an empty path component when PATH is unset", async () => {
  const current = fixture();
  const previous = process.env.PATH;
  delete process.env.PATH;
  try {
    await prepareHostRuntime(current.descriptor, {
      // inspect only the fixed executable search path
      runner: async (command, _args, options) => {
        // compose rendering precedes host process selection
        if (command === "docker") return success(bridgedModel(current.root));
        assert.equal(options.env.PATH, dirname(process.execPath));
        return success();
      }
    });
  } finally {
    // preserve the originally absent environment value as well
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

// keep every stage cancellable by the owning deployment
test("host runtime preparation forwards the deployment abort signal", async () => {
  const current = fixture();
  const signal = new AbortController().signal;
  const signals = [];
  await prepareHostRuntime(current.descriptor, {
    signal,
    // capture the signal on all bounded calls
    runner: async (command, _args, options) => {
      signals.push(options.signal);
      return command === "docker" ? success(bridgedModel(current.root)) : success();
    }
  });
  assert.deepEqual(signals, [signal, signal, signal]);
});

// fail closed when Compose cannot prove an object-shaped environment
test("malformed or failed Compose rendering fails closed", async () => {
  const cases = [
    success("{"),
    success(JSON.stringify([])),
    success(JSON.stringify({ services: [] })),
    success(JSON.stringify({ services: {} })),
    success(JSON.stringify({ services: { "remote-agent-console": { environment: [] } } })),
    success(JSON.stringify({ services: { "remote-agent-console": { environment: { RAC_HOST_TMUX_DIR: 3 } } } })),
    { code: 1, stdout: Buffer.from("private"), stderr: Buffer.from("secret") }
  ];
  // reject each unproven rendered model
  for (const rendered of cases) {
    const current = fixture();
    let calls = 0;
    await assert.rejects(() => prepareHostRuntime(current.descriptor, {
      // expose only the selected test result
      runner: async () => {
        calls += 1;
        return rendered;
      }
    }), (error) => {
      assert.equal(error.code, "host-bridge-proof-failed");
      assert.deepEqual(Object.keys(error), ["code"]);
      return true;
    });
    assert.equal(calls, 1);
  }
});

// rendered Compose graphs share the authoritative deployment reader limit
test("rendered Compose graphs above the source-file limit still prepare safely", async () => {
  const current = fixture();
  const model = bridgedModel(current.root, { metadata: "x".repeat(MAX_SOURCE_BYTES + 1) });
  assert.ok(Buffer.byteLength(model) > MAX_SOURCE_BYTES);
  assert.ok(Buffer.byteLength(model) < MAX_COMMAND_BYTES);
  let renders = 0;
  const result = await prepareHostRuntime(current.descriptor, {
    // prove the effective render receives the same bounded capacity as deployment
    runner: async (command, _args, options) => {
      // supply a valid graph without running Docker or installing dependencies
      if (command === "docker") {
        renders += 1;
        assert.equal(options.maxBytes, MAX_COMMAND_BYTES);
        return success(model);
      }
      return success();
    }
  });
  assert.deepEqual(result, { prepared: true });
  assert.equal(renders, 1);
});

// preserve bounded runner failures without attempting installation
test("Compose render limits stop before host preparation", async () => {
  // cover output and duration limits from the bounded runner
  for (const code of ["command-output-too-large", "command-timeout"]) {
    const current = fixture();
    let calls = 0;
    await assert.rejects(() => prepareHostRuntime(current.descriptor, {
      // reject the initial rendered model command
      runner: async () => {
        calls += 1;
        throw safeError(code);
      }
    }), { code });
    assert.equal(calls, 1);
  }
});

// stop before build when install fails or times out
test("install failure prevents the server build", async () => {
  // cover nonzero and bounded-runner timeout failures
  for (const failure of [success(), safeError("command-timeout")]) {
    const current = fixture();
    const calls = [];
    await assert.rejects(() => prepareHostRuntime(current.descriptor, {
      // fail only the dependency installation
      runner: async (command, args) => {
        calls.push([command, args]);
        // allow the bridge proof
        if (command === "docker") {
          return success(bridgedModel(current.root));
        }
        // emulate a bounded timeout
        if (failure instanceof Error) {
          throw failure;
        }
        return { ...failure, code: 1 };
      }
    }), failure instanceof Error ? { code: "command-timeout" } : { code: "host-dependency-install-failed" });
    assert.equal(calls.length, 2);
  }
});

// report a build-specific safe failure after installation succeeds
test("server build failure is reported safely", async () => {
  const current = fixture();
  const calls = [];
  await assert.rejects(() => prepareHostRuntime(current.descriptor, {
    // fail only the final build command
    runner: async (command, args) => {
      calls.push([command, args]);
      // allow the bridge proof
      if (command === "docker") {
        return success(bridgedModel(current.root));
      }
      return { ...success(), code: calls.length === 3 ? 1 : 0 };
    }
  }), { code: "host-server-build-failed" });
  assert.equal(calls.length, 3);
});

// prepare from the pending descriptor selected by shared authority
test("desired descriptor selection prepares the validated pending graph", async () => {
  const current = validatedDescriptorFixture();
  const desiredApp = resolve(current.root, "desired-app.json");
  writeFileSync(desiredApp, '{"adapters":{"pi":{}}}\n', { mode: 0o600 });
  const desired = {
    ...current.authority,
    generation: 2,
    sources: {
      app: { path: desiredApp, serverPath: desiredApp, kind: "json", apply: "rac-restart" }
    }
  };
  writeFileSync(resolve(current.controlRoot, "desired-installation.json"), `${JSON.stringify(desired)}\n`, { mode: 0o600 });
  const selected = loadDesiredDescriptor(current.descriptor);
  assert.equal(selected.generation, 2);
  assert.equal(selected.sources.app.path, desiredApp);
  const calls = [];
  const result = await prepareHostRuntime(selected, {
    // prove that the desired compose graph reaches host preparation
    runner: async (command, args) => {
      calls.push([command, args]);
      // return the required rendered bridge proof
      if (command === "docker") {
        return success(bridgedModel(current.root));
      }
      return success();
    }
  });
  assert.deepEqual(result, { prepared: true });
  assert.deepEqual(calls.map(([command]) => command), ["docker", "pnpm", "pnpm"]);
});

// create one descriptor accepted by the shared loader
function validatedDescriptorFixture() {
  const root = mkdtempSync(resolve(tmpdir(), "rac-pi-desired-"));
  temporaryRoots.push(root);
  chmodSync(root, 0o700);
  const controlRoot = resolve(root, "control");
  mkdirSync(controlRoot, { mode: 0o700 });
  const app = resolve(root, "app.json");
  writeFileSync(app, "{}\n", { mode: 0o600 });
  const compose = resolve(root, "compose.yaml");
  const environment = resolve(root, ".env");
  writeFileSync(compose, "services: {}\n", { mode: 0o600 });
  writeFileSync(environment, "RAC_PORT=3000\n", { mode: 0o600 });
  const authority = {
    version: 1,
    installationId: "pi-update-test-0001",
    generation: 1,
    uid: process.getuid(),
    gid: process.getgid(),
    kind: "compose",
    hostControlRoot: controlRoot,
    hostCheckout: root,
    serverCheckout: root,
    allowedRoots: [root],
    sources: {
      app: { path: app, serverPath: app, kind: "json", apply: "rac-restart" }
    },
    compose: {
      projectDirectory: root,
      projectName: "rac-pi-desired",
      files: [compose],
      envFiles: [environment],
      profiles: [],
      options: {}
    }
  };
  const descriptorPath = resolve(controlRoot, "installation.json");
  writeFileSync(descriptorPath, `${JSON.stringify(authority)}\n`, { mode: 0o600 });
  return { root, controlRoot, authority, descriptor: validateDescriptor(authority, descriptorPath) };
}
