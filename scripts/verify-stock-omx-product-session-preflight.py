#!/usr/bin/env python3
"""No-model preflight of separate browser qualification phases on one retained owner."""
from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
import stat
import subprocess
from pathlib import Path


def load_activation():
    """Load the same private fixture activation entrypoint."""
    path = Path(__file__).with_name("verify-stock-omx-product-activation.py")
    spec = importlib.util.spec_from_file_location("stock_session_preflight_activation", path)
    activation = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = activation
    spec.loader.exec_module(activation)
    return activation


def prove_initial(scope, wrapper, h1, activation, live, real, recovery, candidate):
    """Independently bind the only initial browser owner and its exact product holder."""
    proof = live.verify_candidate(scope, wrapper, h1, activation, candidate)
    record = real.owner_record(scope, wrapper, h1, retired=False)
    agent = recovery.agent_record(scope, h1)
    h1.require(proof["ownerReceiptSha256"] == h1.digest_json(record["owner"]), "session-preflight-owner")
    return {"proof": proof, "record": record, "agent": recovery.exact_holder_selection(agent)}


def verify_retained(scope, wrapper, h1, activation, real, recovery, initial, before):
    """Read actual host/process and private durable product evidence without a new owner."""
    record = real.owner_record(scope, wrapper, h1, retired=False)
    selection = recovery.exact_holder_selection(recovery.agent_record(scope, h1))
    h1.require(record == before["record"] and selection == before["agent"], "session-preflight-owner-changed")
    proof = real.retained_native_proof(scope, h1, record, initial)
    activation.verify_contained_live_owner(scope, h1, Path(record["rootPath"]) / ".omx/state", record["owner"])
    return proof


def verify_inspection(result, terminal, initial, h1):
    """Require an actual retained signed-device inspection, not synthetic or model proof."""
    h1.require(result == {"phase": "inspect", "status": "complete", "safe": True, "effectGateOpened": False}, "session-preflight-inspection")
    h1.require(isinstance(terminal, dict) and terminal.get("mutationCount") == 0 and terminal.get("effectUnknown") is False,
               "session-preflight-inspection-mutation")
    state = terminal.get("state")
    h1.require(isinstance(state, dict) and state.get("agentId") == initial["agentId"] and state.get("conversationId") == initial["conversationId"]
               and state.get("settled") is True and state.get("queuedCount") == 0 and state.get("pendingQuestionCount") == 0
               and state.get("latestSettledId") == initial["bootstrapTurnId"] + ":settled"
               and state.get("latestSettledOutcome") == "done", "session-preflight-inspection-state")


def verify_close(result, terminal, h1):
    """Admit only the exact explicit one-agent close with no ordinary test write."""
    h1.require(result == {"phase": "close", "status": "complete", "safe": True, "effectGateOpened": True}, "session-preflight-close")
    h1.require(isinstance(terminal, dict) and terminal.get("state") == {"closed": True, "agentCount": 0}
               and terminal.get("mutationCount") == terminal.get("closeWrites") == 1
               and terminal.get("effectUnknown") is False and all(terminal.get(key) == 0 for key in
               ("ordinaryPromptWrites", "slashPromptWrites", "questionWrites")), "session-preflight-close-mutation")


def validate_sandbox_result(observed, h1):
    """Admit only the fixed content-free native sandbox result contract."""
    categories = {"exact-pwd", "already-requested", "owner-unavailable", "request-refused", "unsupported",
                  "malformed-response", "process-exit", "output-mismatch", "timeout", "transport",
                  "unexpected-notice", "unexpected-request", "qualification-incomplete"}
    keys = {"status", "category", "exitCode", "expectedOutput", "classification"}
    h1.require(isinstance(observed, dict) and set(observed) <= keys | {"rpcRefusal"}
               and isinstance(observed.get("status"), str) and observed.get("status") in {"passed", "failed"}
               and isinstance(observed.get("category"), str) and observed.get("category") in categories,
               "native-sandbox-preflight-result")
    classification = observed.get("classification")
    if classification is not None:
        categories = {"permissionDenied", "sandboxSetup", "namespaceFailure", "bubblewrapFailure", "missingFile"}
        h1.require(isinstance(classification, dict) and set(classification) == categories
                   and all(type(value) is bool for value in classification.values()), "native-sandbox-preflight-classification")
    if "rpcRefusal" in observed:
        refusal = observed["rpcRefusal"]
        boundaries = {"local-environment-unavailable", "exec-build-failed", "exec-start-failed", "managed-proxy-failed", "invalid-params", "other"}
        flags = {"permissionDenied", "sandboxSetup", "namespaceFailure", "bubblewrapFailure", "missingFile"}
        h1.require(observed["status"] == "failed" and observed["category"] in {"request-refused", "unsupported"}
                   and isinstance(refusal, dict) and set(refusal) in ({"boundary", "classification"}, {"boundary", "classification", "code"})
                   and refusal.get("boundary") in boundaries and isinstance(refusal.get("classification"), dict)
                   and set(refusal["classification"]) == flags and all(type(value) is bool for value in refusal["classification"].values())
                   and ("code" not in refusal or type(refusal["code"]) is int and abs(refusal["code"]) <= 2**53 - 1),
                   "native-sandbox-preflight-rpc-refusal")
    if "exitCode" in observed:
        h1.require(type(observed["exitCode"]) is int and -255 <= observed["exitCode"] <= 255
                   and type(observed.get("expectedOutput")) is bool, "native-sandbox-preflight-exit")
    if observed["status"] == "passed":
        h1.require(set(observed) == keys and observed["category"] == "exact-pwd" and observed["exitCode"] == 0
                   and observed["expectedOutput"] is True and classification is not None and not any(classification.values()),
                   "native-sandbox-preflight-pass")
    else:
        h1.require(observed["category"] != "exact-pwd", "native-sandbox-preflight-failure")
    return observed


def validate_unsandboxed_result(observed, h1):
    """Require independent effective full-access readback in addition to the redacted result."""
    h1.require(isinstance(observed, dict) and observed.get("effectiveSandbox") == "danger-full-access",
               "native-execution-effective-policy")
    validate_sandbox_result({key: value for key, value in observed.items() if key != "effectiveSandbox"}, h1)
    return observed


def mount_execution_allowed(lines, path):
    """Project only whether the deepest exact mount permits normal executable use."""
    matches = []
    for line in lines:
        # mountinfo escapes path delimiters, not permission semantics
        row = line.split()
        if len(row) < 7:
            continue
        coordinate = row[4].replace(r"\040", " ").replace(r"\011", "\t").replace(r"\012", "\n").replace(r"\134", "\\")
        if not coordinate.startswith("/"):
            continue
        mount = Path(coordinate)
        if path == mount or path.is_relative_to(mount):
            matches.append((len(mount.parts), "noexec" not in row[5].split(",")))
    if not matches:
        return None
    depth = max(item[0] for item in matches)
    values = {allowed for size, allowed in matches if size == depth}
    return next(iter(values)) if len(values) == 1 else None


def observe_native_sandbox_assets(scope, wrapper, h1, record):
    """Read only the proved native child's stock helper identity and access metadata."""
    owner = record["owner"]
    child = owner["child"]
    pid = child.get("pid")
    h1.require(type(pid) is int and pid > 1, "native-sandbox-asset-owner")
    process = Path("/proc") / str(pid)
    initial_birth = wrapper.parse_proc_stat((process / "stat").read_text())
    h1.require(str(initial_birth[3]) == child.get("startTime"), "native-sandbox-asset-owner")
    native = scope.provenance.codex_native_realpath
    receipt = {"nativeExecutableMatches": False, "aliasOwnerLockObserved": False}
    # only metadata for the fixed stock paths is read; no process command or environment content is retained
    try:
        executable = (process / "exe").stat()
        target = (process / "root" / str(native).lstrip("/")).stat()
        receipt["nativeExecutableMatches"] = (executable.st_dev, executable.st_ino) == (target.st_dev, target.st_ino)
        receipt["nativeExecuteBits"] = bool(target.st_mode & 0o111)
        mounts = (process / "mountinfo").read_text().splitlines()
        receipt["nativeMountExecAllowed"] = mount_execution_allowed(mounts, native)
        root = scope.subpaths["codexHome"] / "tmp/arg0-linux"
        candidates = []
        if root.is_dir() and root.resolve() == root:
            directories = list(root.iterdir())
            h1.require(len(directories) <= 16, "native-sandbox-alias-bound")
            descriptors = list((process / "fd").iterdir())
            h1.require(len(descriptors) <= 256, "native-sandbox-fd-bound")
            for directory in directories:
                # pinned stock uses owner-private arg0 directories, a .lock fd and native symlinks
                if not directory.name.startswith("codex-arg0") or directory.is_symlink() or not directory.is_dir():
                    continue
                lock = directory / ".lock"
                if not lock.is_file() or lock.is_symlink():
                    continue
                lock_info = lock.stat()
                for descriptor in descriptors:
                    try:
                        fd = descriptor.stat()
                        if (fd.st_dev, fd.st_ino) == (lock_info.st_dev, lock_info.st_ino):
                            candidates.append(directory)
                            break
                    except OSError:
                        continue
            receipt["aliasOwnerLockObserved"] = len(candidates) == 1
        if len(candidates) == 1:
            directory = candidates[0]
            link = directory / "codex-linux-sandbox"
            receipt["aliasPrivateMode"] = stat.S_IMODE(directory.stat().st_mode) == 0o700 and directory.stat().st_uid == child.get("uid")
            receipt["aliasMountExecAllowed"] = mount_execution_allowed(mounts, link)
            receipt["aliasTargetsStockNative"] = link.is_symlink() and link.resolve() == native
        status = (process / "status").read_text().splitlines()
        for name, key in (("NoNewPrivs:", "noNewPrivileges"), ("Seccomp:", "seccompActive")):
            value = next((line[len(name):].strip() for line in status if line.startswith(name)), None)
            receipt[key] = value != "0" if value is not None and value.isdigit() else None
        # retain a classification rather than any host-specific LSM profile name
        try:
            profile = (process / "attr/current").read_text().strip()
            receipt["restrictedLsmProfile"] = profile != "unconfined"
        except OSError:
            receipt["restrictedLsmProfile"] = None
    except OSError:
        receipt["metadataComplete"] = False
    else:
        receipt["metadataComplete"] = True
    h1.require(str(wrapper.parse_proc_stat((process / "stat").read_text())[3]) == child.get("startTime"), "native-sandbox-asset-owner-changed")
    return receipt


def verify_native_sandbox(scope, h1, wrapper, live, boot, initial, before, unsandboxed_execution=False):
    """Request exactly one fixed no-model backend probe on the independently proved stock owner."""
    schema = "rac-stock-omx-product-native-sandbox-preflight/v1"
    request = {"schema": schema, "agentId": initial["agentId"], "threadId": initial["conversationId"],
               "ownerReceiptSha256": before["proof"]["ownerReceiptSha256"]}
    request_path = scope.subpaths["evidence"] / "product-sandbox-probe-request.json"
    result_path = scope.subpaths["evidence"] / "product-sandbox-probe-result.json"
    h1.require(not request_path.exists() and not result_path.exists(), "native-sandbox-preflight-request")
    live.publish_proof(request_path, request)
    result = h1.wait_receipt(result_path, boot["product"], wrapper, 45)
    h1.private_file(result_path)
    h1.require(isinstance(result, dict) and set(result) == {*request, "result"}
               and all(result.get(key) == value for key, value in request.items()), "native-sandbox-preflight-result")
    return (validate_unsandboxed_result if unsandboxed_execution else validate_sandbox_result)(result["result"], h1)


def native_execution_control(scope, paths, wrapper, h1, through_omx=False, pid_isolated=False):
    """Compare the fixed stock command outside the product holder, never as owner proof."""
    env = h1.fixed_environment(scope, paths)
    program = scope.provenance.omx_entrypoint if through_omx else scope.provenance.codex_entrypoint
    prefix = ["--direct"] if through_omx else []
    argv = [str(program), *prefix, "app-server", "--listen", "stdio://", "-c", 'sandbox_mode="danger-full-access"']
    # compare the same documented process-lifetime wrapper without product initialization
    if pid_isolated:
        isolation = ["/usr/bin/bwrap", "--bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "--unshare-pid", "--die-with-parent", "--new-session", "--clearenv"]
        # pass only the same fixed nonsecret environment into this control
        for key, value in sorted(env.items()):
            isolation.extend(["--setenv", key, value])
        argv = [*isolation, "--chdir", str(paths.workspace), "--", "/usr/bin/setsid", *argv]
    process = subprocess.Popen(argv, cwd=paths.workspace, env=env,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               bufsize=0, close_fds=True, start_new_session=True)
    diagnostics = wrapper.BoundedCollector(process.stderr, limit=65536)
    birth = None
    try:
        client = wrapper.StrictJsonlClient(process.stdout.fileno(), process.stdin.write, "fixed-native-execution-control")
        wrapper.initialize_client(client)
        birth = wrapper.read_process_birth(process.pid)
        config = client.request("config/read", {"cwd": str(paths.workspace), "includeLayers": False})
        h1.require(config.get("config", {}).get("sandbox_mode") == "danger-full-access", "native-control-policy")
        response = client.request_raw("command/exec", {"command": ["/usr/bin/pwd"], "cwd": str(paths.workspace),
                                      "outputBytesCap": 4096, "timeoutMs": 10000,
                                      "sandboxPolicy": {"type": "dangerFullAccess"}})
        error = response.get("error")
        # retain only fixed categories without native error contents
        if isinstance(error, dict):
            message = error.get("message")
            message = message if isinstance(message, str) and len(message) <= 4096 else ""
            return {"status": "failed", "boundary": "exec-start-failed" if message.startswith("failed to spawn command:") else "other",
                    "permissionDenied": any(term in message.lower() for term in ("permission denied", "access denied", "operation not permitted")),
                    "code": error.get("code") if type(error.get("code")) is int else None,
                    "effectiveSandbox": "danger-full-access", "threadStartRequests": 0, "modelRequests": 0}
        result = response.get("result")
        passed = isinstance(result, dict) and result.get("exitCode") == 0 and result.get("stdout") == str(paths.workspace) + "\n" and result.get("stderr") == ""
        return {"status": "passed" if passed else "failed", "expectedOutput": passed,
                "effectiveSandbox": "danger-full-access", "threadStartRequests": 0, "modelRequests": 0}
    finally:
        # settle only this private control and its exact owned process group
        if birth is None:
            birth = wrapper.read_process_birth(process.pid)
        wrapper.stop_owned_process(process, birth, "stdio")
        diagnostics.finish()


def run(args, activation, native_sandbox=False, unsandboxed_execution=False):
    """Exercise the real retained-session driver twice, with no external account or model access."""
    h1 = activation.load_script("stock_session_preflight_h1", "verify-stock-omx-product-harness.py")
    bootstrap = activation.load_script("stock_session_preflight_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = activation.load_script("stock_session_preflight_profile", "verify-stock-omx-product-profile.py")
    live = activation.load_script("stock_session_preflight_live", "verify-stock-omx-product-live-owner.py")
    real = activation.load_script("stock_session_preflight_real", "verify-stock-omx-product-real-provider.py")
    recovery = activation.load_script("stock_session_preflight_recovery", "verify-stock-omx-product-recovery.py")
    session = activation.load_script("stock_session_preflight_session", "verify-stock-omx-product-session.py")
    wrapper = bootstrap.load_wrapper()
    h1.require(not (native_sandbox and unsandboxed_execution), "session-preflight-conflicting-modes")
    # the former native sandbox mode cannot qualify the now unsandboxed stock product
    h1.require(not native_sandbox, "native-sandbox-deferred")
    # ensure this distinct execution qualifier is sourced from the immutable checkout
    if unsandboxed_execution:
        h1.require(wrapper.path_is_readonly(Path(__file__).with_name("verify-stock-omx-product-unsandboxed-execution-preflight.py")),
                   "native-execution-source")
    h1.require(args.approved_review_digest == activation.APPROVED_REVIEW_DIGEST and os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1",
               "session-preflight-approval")
    h1.require(os.environ.get("RAC_STOCK_PRODUCT_PROXY") is None, "session-preflight-no-model")
    scope = wrapper.validate_scope(args)
    h1.require(scope.root == activation.FIXED_ROOT and scope.provenance.readonly, "session-preflight-scope")
    activation.require_sources_readonly(h1, wrapper)
    h1.require(wrapper.path_is_readonly(Path(__file__)) and wrapper.path_is_readonly(Path(session.__file__)), "session-preflight-source")
    home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
    paths = wrapper.CandidatePaths("stock-product-activation", home, codex, workspace, state, tmp, None, None, {})
    with activation.qualification_gate(h1, "session-preflight-baseline"):
        baseline = bootstrap.private_process_census(wrapper)
    with activation.qualification_gate(h1, "session-preflight-profile"):
        hooks, expected, credentials = activation.stage_approved_profile(scope, paths, wrapper, bootstrap, profile, h1)
        cache_hooks = next((codex / "plugins/cache/oh-my-codex-local/oh-my-codex").glob("*/hooks/hooks.json"))
        hooks_before = h1.sha256_file(cache_hooks)
        cache = cache_hooks.parent.parent
        bundle_before = profile.plugin_bundle_hash(cache)
    with activation.qualification_gate(h1, "session-preflight-build"):
        build, env = activation.stage_compiled_product(scope, paths, wrapper, h1)
    boot = None
    sandbox_result = None
    execution_control = None
    omx_control = None
    isolated_control = None
    if unsandboxed_execution:
        # only the explicit no-model execution mode may enable the fixed native driver
        os.environ["RAC_STOCK_PRODUCT_SANDBOX_PROBE"] = "1"
    try:
        with activation.qualification_gate(h1, "session-preflight-boot"):
            boot = activation.boot_product(scope, paths, wrapper, h1, env)
        with activation.qualification_gate(h1, "session-preflight-initial"):
            initial, before = recovery.run_browser(scope, paths, wrapper, h1, activation, live, boot, expected, "initial",
                                                   lambda candidate: prove_initial(scope, wrapper, h1, activation, live, real, recovery, candidate))
            h1.require(initial.get("retainedForControllerRecovery") is True and initial.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST
                       and initial.get("ordinaryPromptWrites") == 0 and initial.get("trustWrites") == 10
                       and initial.get("agentId") == before["agent"]["agentId"]
                       and initial.get("conversationId") == before["record"]["threadId"], "session-preflight-initial")
            native_proof = verify_retained(scope, wrapper, h1, activation, real, recovery, initial, before)
            target = {"schema": "rac-stock-omx-product-session-target/v1", "baseUrl": boot["baseUrl"],
                      "agentId": initial["agentId"], "conversationId": initial["conversationId"]}
            live.publish_proof(scope.subpaths["evidence"] / "product-session-target.json", target)
            modules = session.source_modules(real.load, wrapper, h1)
        # execute the fixed command only on the same independently proved stopped owner
        if unsandboxed_execution:
            with activation.qualification_gate(h1, "native-execution-preflight"):
                sandbox_result = verify_native_sandbox(scope, h1, wrapper, live, boot, initial, before, unsandboxed_execution=True)
                h1.require(verify_retained(scope, wrapper, h1, activation, real, recovery, initial, before) == native_proof,
                           "native-execution-preflight-owner")
                # compare stock backend execution only when the product command failed
                if sandbox_result.get("status") != "passed":
                    execution_control = native_execution_control(scope, paths, wrapper, h1)
                    omx_control = native_execution_control(scope, paths, wrapper, h1, through_omx=True)
                    isolated_control = native_execution_control(scope, paths, wrapper, h1, pid_isolated=True)
                    h1.require(verify_retained(scope, wrapper, h1, activation, real, recovery, initial, before) == native_proof,
                               "native-execution-controls-owner")
        # the same actual session supervisor/browser contract runs in two separate processes
        with activation.qualification_gate(h1, "session-preflight-inspect"):
            inspect, observed = session.run_browser_phase(scope, paths, h1, wrapper, real, real.frame, real.send,
                                                          boot, target, "inspect", None, before["record"], hooks, native_proof,
                                                          modules, {}, None)
            verify_inspection(inspect, observed, initial, h1)
            h1.require(verify_retained(scope, wrapper, h1, activation, real, recovery, initial, before) == native_proof,
                       "session-preflight-inspect-owner")
        with activation.qualification_gate(h1, "session-preflight-close"):
            closed, observed_close = session.run_browser_phase(scope, paths, h1, wrapper, real, real.frame, real.send,
                                                              boot, target, "close", None, before["record"], hooks, native_proof,
                                                              modules, {}, None)
            verify_close(closed, observed_close, h1)
        with activation.qualification_gate(h1, "session-preflight-native-trust"):
            trust = activation.verify_native_trust(codex, hooks, h1)
            h1.require(h1.sha256_file(cache_hooks) == hooks_before and profile.plugin_bundle_hash(cache) == bundle_before,
                       "session-preflight-plugin-write-fence")
            h1.require(bootstrap.validate_review_has_no_credentials(codex) == credentials and not (codex / "auth.json").exists(),
                       "session-preflight-credential-fence")
            owner = activation.verify_owner_proof(scope, wrapper, h1, initial)
            h1.require(owner["ownerDigest"] == before["proof"]["ownerReceiptSha256"] and owner["rollout"]["assistantMessages"] == 0,
                       "session-preflight-final-owner")
        with activation.qualification_gate(h1, "session-preflight-cleanup"):
            cleanup = activation.cleanup_product(scope, wrapper, bootstrap, h1, env, boot, baseline)
            h1.require(cleanup["remainingAgentRecords"] == 0 and cleanup["quarantineCount"] == 0, "session-preflight-cleanup")
            wrapper.revalidate_source_digests(scope.provenance)
            active_bytes = h1.fixture_bytes(scope.root)
        return {"schema": "rac-stock-omx-product-unsandboxed-execution-preflight-report/v1" if unsandboxed_execution else "rac-stock-omx-product-session-preflight-report/v1",
                "status": "execution-unavailable" if unsandboxed_execution and sandbox_result.get("status") != "passed" else "complete", "provider": "stock-omx",
                **({"nativeExecution": sandbox_result, "nativeExecutionFeasible": sandbox_result.get("status") == "passed",
                    "toolSandboxEnabled": False, "effectiveSandbox": sandbox_result["effectiveSandbox"],
                    "sameStoppedOwner": True, "standaloneNativeControl": execution_control,
                    "standaloneOmxControl": omx_control, "pidIsolatedNativeControl": isolated_control} if unsandboxed_execution else {}),
                "compiledProduct": True, "contained": True, "approvedReviewDigest": activation.APPROVED_REVIEW_DIGEST,
                "modelRequests": 0, "credentials": credentials,
                "retainedSession": {"sameBrowserDevice": True, "sameAgentThreadAndProcessGeneration": True,
                                    "sameOwnerReceipt": owner["ownerDigest"], "separateBrowserProcesses": 3,
                                    "inspectMutationCount": 0, "closeMutationCount": 1,
                                    "ordinaryPromptAdmissions": 0, "noRepeatedLoginTrustOrLaunch": True},
                "trust": {"writes": 10, "nativeExactReadback": True, "extraTrustedRows": 0, "stateDigest": trust},
                "build": build, "cleanup": cleanup, "activeBytes": active_bytes, "quarantineCount": cleanup["quarantineCount"]}
    finally:
        active_failure = sys.exc_info()[0] is not None
        try:
            activation.emergency_cleanup(scope, h1, env, boot)
        except Exception:
            if not active_failure:
                raise h1.ProductHarnessFailure("session-preflight-emergency-cleanup")


def main():
    """Expose only fixed diagnostics or the independent redacted preflight receipt."""
    try:
        activation = load_activation()
        print(json.dumps(run(activation.parse_args(), activation), sort_keys=True))
        return 0
    except Exception as error:
        gate = getattr(error, "gate", None)
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,100}(?::[0-9]{3})?", gate) is None:
            gate = "private-diagnostic"
        print(f"stock product activation failed: {gate}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
