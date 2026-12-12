import { MAX_COMMAND_BYTES, MAX_SOURCE_BYTES } from "./constants.mjs";
import { runBounded } from "./command.mjs";
import { safeError } from "./fs.mjs";
import { composePrefix, renderedEnvironmentValue } from "./validate.mjs";
import { delimiter, dirname, isAbsolute } from "node:path";

const HOST_PREPARE_TIMEOUT_MS = 10 * 60_000;
const COMPOSE_RENDER_TIMEOUT_MS = 30_000;

// prove the built image against the prepared host before replacing any service
export async function prepareHostRuntimeImage(descriptor, options = {}) {
  options.verifyDeploymentInputs?.();
  const prepared = await prepareHostRuntime(descriptor, options);
  // container-only and native installations have no host runtime to compare
  if (!prepared.prepared) return;
  options.verifyDeploymentInputs?.();
  const result = await (options.runner ?? runBounded)("docker", [
    ...composePrefix(descriptor.compose), "run", "--rm", "--no-deps", "-T", "--pull", "never",
    "--entrypoint", "node", "remote-agent-console", "/app/server/dist/commands/host-runtime-check.js"
  ], {
    cwd: descriptor.compose.projectDirectory,
    maxBytes: MAX_SOURCE_BYTES,
    timeoutMs: COMPOSE_RENDER_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal })
  });
  // a candidate mismatch cannot cross the service replacement boundary
  if (result.code !== 0) throw safeError("host-runtime-preflight-failed");
}

// build the shared server helpers for any bridged compose deployment
export async function prepareHostRuntime(descriptor, options = {}) {
  // skip native installations before reading compose state
  if (descriptor.kind !== "compose") {
    return { prepared: false, reason: "native" };
  }
  const runner = options.runner ?? runBounded;
  const cancellation = options.signal === undefined ? {} : { signal: options.signal };
  const render = await runner("docker", [...composePrefix(descriptor.compose), "config", "--format", "json"], {
    cwd: descriptor.compose.projectDirectory,
    maxBytes: MAX_COMMAND_BYTES,
    timeoutMs: COMPOSE_RENDER_TIMEOUT_MS,
    ...cancellation
  });
  // keep compose output private on proof failure
  if (render.code !== 0) {
    throw safeError("host-bridge-proof-failed");
  }
  // skip container-only deployments without reading adapter settings
  if (!renderedHostBridge(render.stdout, descriptor.hostCheckout)) {
    return { prepared: false, reason: "container-only" };
  }
  const preparation = {
    cwd: descriptor.hostCheckout,
    maxBytes: MAX_SOURCE_BYTES,
    timeoutMs: options.timeoutMs ?? HOST_PREPARE_TIMEOUT_MS,
    // prefer installed tools without adding an implicit current-directory search
    env: { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) },
    ...cancellation
  };
  await requirePreparationSuccess(runner("pnpm", ["install", "--frozen-lockfile"], preparation), "host-dependency-install-failed");
  await requirePreparationSuccess(runner("pnpm", ["--filter", "@rac/server", "build"], preparation), "host-server-build-failed");
  return { prepared: true };
}

// prove the rendered bridge uses the checkout this operation owns
function renderedHostBridge(stdout, hostCheckout) {
  let model;
  try {
    model = JSON.parse(stdout.toString("utf8"));
  } catch {
    throw safeError("host-bridge-proof-failed");
  }
  // require the rendered console service before inspecting its environment
  if (!model || typeof model !== "object" || Array.isArray(model) || !model.services || typeof model.services !== "object" || Array.isArray(model.services)) {
    throw safeError("host-bridge-proof-failed");
  }
  const service = model.services["remote-agent-console"];
  // require an object-shaped rendered console service
  if (!service || typeof service !== "object" || Array.isArray(service)) {
    throw safeError("host-bridge-proof-failed");
  }
  const environment = service.environment;
  // skip services with no environment
  if (environment === undefined || environment === null) {
    return false;
  }
  // reject compose list syntax and scalar environment values
  if (typeof environment !== "object" || Array.isArray(environment)) {
    throw safeError("host-bridge-proof-failed");
  }
  const socketDirectory = renderedEnvironmentValue(environment.RAC_HOST_TMUX_DIR);
  // skip missing host socket selectors
  if (socketDirectory === undefined || socketDirectory === null) {
    return false;
  }
  // reject nonstring rendered bridge selectors
  if (typeof socketDirectory !== "string") {
    throw safeError("host-bridge-proof-failed");
  }
  // an explicitly configured bridge must satisfy the runtime path contract
  if (socketDirectory.trim() === "" || !isAbsolute(socketDirectory)) throw safeError("host-bridge-proof-failed");
  // never prepare a checkout other than the one used by the bridge
  const repository = renderedEnvironmentValue(environment.RAC_HOST_REPOSITORY);
  if (typeof repository !== "string" || repository.trim() !== hostCheckout) {
    throw safeError("host-bridge-checkout-mismatch");
  }
  return true;
}

// map private command details to one safe stage error
async function requirePreparationSuccess(command, errorCode) {
  const result = await command;
  // reject every nonzero preparation command
  if (result.code !== 0) {
    throw safeError(errorCode);
  }
}
