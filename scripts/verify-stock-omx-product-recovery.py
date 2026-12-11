#!/usr/bin/env python3
"""Prove actual controller recovery of a single contained stock OMX holder without model access."""
from __future__ import annotations

import importlib.util
import json
import os
import re
import signal
import subprocess
import sys
import threading
from pathlib import Path
from urllib.parse import urlsplit

REPO = Path(__file__).resolve().parents[1]


def agent_record(scope, h1):
    """Read only one private persisted agent record without modifying its state."""
    path = scope.root / "rac/.data/structured-agents.json"
    h1.private_file(path)
    h1.require(path.stat().st_size <= 256 * 1024, "recovery-agent-record")
    rows = json.loads(path.read_text())
    h1.require(isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict), "recovery-agent-record")
    return rows[0]


def exact_holder_selection(agent):
    """Compare immutable holder identity separately from its evolving replay cursor."""
    holder = agent["holder"]
    return {"agentId": agent["id"], "conversationId": agent["conversationId"], "processGeneration": agent["processGeneration"],
            "holder": {key: value for key, value in holder.items() if key not in ("read",)}}


def run_browser(scope, paths, wrapper, h1, activation, live, boot, expected, phase, verify):
    """Run one fixed bounded browser and independently verify its parked checkpoint."""
    driver = REPO / "apps/web/e2e/stock-omx-product-recovery-browser.mjs"
    h1.require(wrapper.path_is_readonly(driver) and wrapper.path_is_readonly(Path(__file__)), "recovery-scope")
    step = "initial" if phase == "initial" else "reattached"
    candidate = scope.subpaths["evidence"] / f"product-recovery-{step}-candidate.json"
    proof = scope.subpaths["evidence"] / f"product-recovery-{step}-proof.json"
    h1.require(not candidate.exists() and not proof.exists(), "recovery-checkpoint")
    stop = threading.Event()
    results = []
    failures = []

    def supervise():
        """Freeze native state before unblocking the browser's next effect."""
        while not stop.is_set():
            if candidate.exists():
                try:
                    results.append(verify(candidate))
                    live.publish_proof(proof, {"schema": "rac-stock-omx-product-recovery-proof/v1", "step": step, "verified": True})
                except Exception as error:
                    failures.append(error if isinstance(error, h1.ProductHarnessFailure) else h1.ProductHarnessFailure(f"recovery-{step}-checkpoint"))
                return
            stop.wait(0.1)

    supervisor = threading.Thread(target=supervise, name=f"private-recovery-{step}")
    supervisor.start()
    argv = [str(scope.provenance.node_entrypoint), str(driver), "--base-url", boot["baseUrl"], "--password-file", str(boot["credential"]), "--profile-path", str(scope.subpaths["browser"]), "--expected-hooks-file", str(expected), "--phase", phase]
    try:
        child = subprocess.Popen(argv, cwd=scope.root, env=h1.browser_environment(scope, paths), stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, close_fds=True)
        try:
            stdout, stderr = child.communicate(timeout=120.0)
        except subprocess.TimeoutExpired as error:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            raise h1.ProductHarnessFailure(f"recovery-{step}-browser-timeout") from error
        h1.require(len(stdout) <= h1.OUTPUT_LIMIT_BYTES and len(stderr) <= h1.OUTPUT_LIMIT_BYTES, "recovery-browser-output")
        if child.returncode != 0:
            if failures:
                raise failures[0]
            diagnostic = re.search(rb"^stock product activation browser failed: ([a-z0-9_-]{1,80}(?::[0-9]{3})?)$", stderr, re.MULTILINE) if phase == "initial" else re.search(rb"^stock product recovery browser failed: ([a-z-]{1,64})$", stderr, re.MULTILINE)
            stage = f"-{diagnostic.group(1).decode('ascii')}" if diagnostic is not None else ""
            raise h1.ProductHarnessFailure(f"recovery-{step}{stage}")
    finally:
        stop.set()
        supervisor.join()
    h1.require(len(results) == 1 and not failures, "recovery-checkpoint")
    return json.loads(stdout), results[0]


def stop_controller(scope, wrapper, h1, boot):
    """Gracefully stop only the allocated controller while retaining its live owner."""
    product = boot["product"]
    h1.require(product.poll() is None, "recovery-controller-live")
    product.terminate()
    try:
        product.wait(timeout=h1.PRODUCT_STOP_SECONDS)
    except subprocess.TimeoutExpired as error:
        os.killpg(product.pid, signal.SIGKILL)
        product.wait()
        raise h1.ProductHarnessFailure("recovery-controller-stop") from error
    receipt = scope.subpaths["evidence"] / "product-closed-initial.json"
    h1.private_file(receipt)
    closed = wrapper.read_limited_json(receipt)
    h1.require(product.returncode == 0 and closed.get("schema") == h1.CLOSED_SCHEMA and closed.get("closed") is True and closed.get("remainingAgentRecords") == 1 and closed.get("qualificationCleanupComplete") is False, "recovery-controller-stop")
    h1.require(all(closed.get(key) == boot["ready"].get(key) for key in ("instanceId", "bootId", "nonce")) and h1.listener_closed(boot["baseUrl"]), "recovery-controller-receipt")
    boot["productLog"].close()
    # preserve the bounded old log in the same private scope, with no replacement
    log = scope.subpaths["logs"] / "product-harness.log"
    former = scope.subpaths["logs"] / "product-harness-initial.log"
    h1.require(not former.exists(), "recovery-controller-log")
    log.rename(former)
    return closed


def boot_recovered(scope, paths, wrapper, h1, boot):
    """Start the genuine product recover entrypoint and validate its distinct ready receipt."""
    initial = boot["ready"]
    env = {**h1.product_environment(scope, paths), "RAC_STOCK_PRODUCT_BOOT_MODE": "recover"}
    process, log = h1.start_product(scope, env)
    boot.update({"product": process, "productLog": log, "closed": None})
    path = scope.subpaths["evidence"] / "product-ready-recover.json"
    ready = h1.wait_receipt(path, process, wrapper, h1.PRODUCT_START_SECONDS)
    stable = ("schema", "nonce", "bindHost", "provider", "providerSelected", "compiledCheckout", "tmuxSocket", "workspace", "home", "codexHome", "credentialFile", "trustCommittedByHarness", "modelRequestIssuedByHarness", "operatorRoutes", "qualification", "namespaces")
    h1.require(all(ready.get(key) == initial.get(key) for key in stable), "recovery-controller-ready")
    h1.require(ready.get("bootMode") == "recover" and ready.get("persistedAgentCount") == 1, "recovery-controller-ready")
    h1.require(isinstance(ready.get("instanceId"), str) and re.fullmatch(r"[0-9a-f-]{36}", ready["instanceId"]) is not None and ready["instanceId"] != initial["instanceId"], "recovery-controller-identity")
    h1.require(isinstance(ready.get("bootId"), str) and re.fullmatch(r"[a-f0-9]{32}", ready["bootId"]) is not None and ready["bootId"] != initial["bootId"], "recovery-controller-identity")
    origin = ready.get("baseUrl")
    parsed = urlsplit(origin) if isinstance(origin, str) else None
    h1.require(parsed is not None and parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == ready.get("port") and parsed.path == "" and not parsed.query and not parsed.fragment and origin != initial["baseUrl"], "recovery-controller-origin")
    h1.private_file(boot["credential"])
    boot.update({"ready": ready, "baseUrl": origin})
    return ready


def main():
    """Regenerate only the reviewed private profile; prove actual same-holder recovery."""
    spec = importlib.util.spec_from_file_location("stock_product_recovery_activation", Path(__file__).with_name("verify-stock-omx-product-activation.py"))
    activation = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = activation
    spec.loader.exec_module(activation)
    h1 = activation.load_script("stock_product_recovery_h1", "verify-stock-omx-product-harness.py")
    bootstrap = activation.load_script("stock_product_recovery_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = activation.load_script("stock_product_recovery_profile", "verify-stock-omx-product-profile.py")
    live = activation.load_script("stock_product_recovery_live", "verify-stock-omx-product-live-owner.py")
    real = activation.load_script("stock_product_recovery_real", "verify-stock-omx-product-real-provider.py")
    wrapper = bootstrap.load_wrapper()
    boot = None
    try:
        args = activation.parse_args()
        h1.require(args.approved_review_digest == activation.APPROVED_REVIEW_DIGEST and os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1", "recovery-approval")
        scope = wrapper.validate_scope(args)
        h1.require(scope.root == activation.FIXED_ROOT and scope.provenance.readonly, "recovery-scope")
        activation.require_sources_readonly(h1, wrapper)
        home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("stock-product-activation", home, codex, workspace, state, tmp, None, None, {})
        with activation.qualification_gate(h1, "recovery-baseline"):
            baseline = bootstrap.private_process_census(wrapper)
        with activation.qualification_gate(h1, "recovery-profile"):
            hooks, expected, credentials = activation.stage_approved_profile(scope, paths, wrapper, bootstrap, profile, h1)
            cache_hooks = next((codex / "plugins/cache/oh-my-codex-local/oh-my-codex").glob("*/hooks/hooks.json"))
            hooks_before = h1.sha256_file(cache_hooks)
            cache = cache_hooks.parent.parent
            bundle_before = profile.plugin_bundle_hash(cache)
        with activation.qualification_gate(h1, "recovery-product-build"):
            build, env = activation.stage_compiled_product(scope, paths, wrapper, h1)
        try:
            with activation.qualification_gate(h1, "recovery-initial-boot"):
                boot = activation.boot_product(scope, paths, wrapper, h1, env)

            def verify_initial(candidate):
                """Capture the actual initial owner and immutable product holder identity."""
                h1.private_file(candidate)
                h1.require(wrapper.read_limited_json(candidate, 16 * 1024).get("typedWorkflowCommands") is True, "recovery-initial-typed-workflows")
                proof = live.verify_candidate(scope, wrapper, h1, activation, candidate)
                record = real.owner_record(scope, wrapper, h1, retired=False)
                agent = agent_record(scope, h1)
                h1.require(proof["ownerReceiptSha256"] == h1.digest_json(record["owner"]), "recovery-initial-proof")
                return {"proof": proof, "record": record, "agent": exact_holder_selection(agent)}

            with activation.qualification_gate(h1, "recovery-initial-browser"):
                initial, before = run_browser(scope, paths, wrapper, h1, activation, live, boot, expected, "initial", verify_initial)
                h1.require(initial.get("retainedForControllerRecovery") is True and initial.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST and initial.get("ordinaryPromptWrites") == 0 and initial.get("trustWrites") == 10, "recovery-initial-browser")
                h1.require(initial.get("agentId") == before["agent"]["agentId"] and initial.get("conversationId") == before["record"]["threadId"], "recovery-initial-browser")
            with activation.qualification_gate(h1, "recovery-controller-stop"):
                stop_controller(scope, wrapper, h1, boot)
                h1.require(real.owner_record(scope, wrapper, h1, retired=False) == before["record"] and exact_holder_selection(agent_record(scope, h1)) == before["agent"], "recovery-owner-after-controller-stop")
                activation.verify_contained_live_owner(scope, h1, Path(before["record"]["rootPath"]) / ".omx/state", before["record"]["owner"])
            with activation.qualification_gate(h1, "recovery-controller-start"):
                boot_recovered(scope, paths, wrapper, h1, boot)
                live.publish_proof(scope.subpaths["evidence"] / "product-recovery-target.json", {"schema": "rac-stock-omx-product-recovery-target/v1", "baseUrl": boot["baseUrl"], "agentId": initial["agentId"], "conversationId": initial["conversationId"]})

            def verify_reattached(candidate):
                """Prove the exact same native birth and holder generation after actual reattach."""
                h1.private_file(candidate)
                report = wrapper.read_limited_json(candidate, 16 * 1024)
                h1.require(report.get("agentId") == initial["agentId"] and report.get("conversationId") == initial["conversationId"] and report.get("settledTurnId") == initial["bootstrapTurnId"] and report.get("reconnectWrites") in (0, 1) and report.get("typedWorkflowCommands") is True, "recovery-reattached-browser")
                proof = activation.verify_live_owner_proof(scope, wrapper, h1, initial)
                record = real.owner_record(scope, wrapper, h1, retired=False)
                agent = agent_record(scope, h1)
                h1.require(record == before["record"] and exact_holder_selection(agent) == before["agent"] and agent.get("lifecycle") == "live", "recovery-holder-changed")
                real.retained_native_proof(scope, h1, record, initial)
                h1.require(proof.get("ownerReceiptSha256") == before["proof"]["ownerReceiptSha256"], "recovery-owner-changed")
                return report

            with activation.qualification_gate(h1, "recovery-reattached-browser"):
                recovered, confirmed = run_browser(scope, paths, wrapper, h1, activation, live, boot, expected, "recover", verify_reattached)
                h1.require(recovered.get("schema") == "rac-stock-omx-product-recovery-browser/v1" and recovered.get("typedWorkflowCommands") is True and recovered.get("sameDevice") is True and recovered.get("sameAgent") is True and recovered.get("sameConversation") is True and recovered.get("renderedAgentPanel") is True and recovered.get("finalAgentCount") == 0 and recovered.get("closeStatus") == 204 and recovered.get("reconnectWrites") == confirmed.get("reconnectWrites"), "recovery-browser-report")
            with activation.qualification_gate(h1, "recovery-native-trust"):
                trust = activation.verify_native_trust(codex, hooks, h1)
                h1.require(h1.sha256_file(cache_hooks) == hooks_before and profile.plugin_bundle_hash(cache) == bundle_before, "recovery-plugin-write-fence")
                h1.require(bootstrap.validate_review_has_no_credentials(codex) == credentials and not (codex / "auth.json").exists(), "recovery-credential-fence")
                owner = activation.verify_owner_proof(scope, wrapper, h1, initial)
                h1.require(owner["ownerDigest"] == before["proof"]["ownerReceiptSha256"], "recovery-final-owner")
            with activation.qualification_gate(h1, "recovery-cleanup"):
                closed = h1.stop_product(boot["product"], scope.subpaths["evidence"] / "product-closed-recover.json", wrapper, boot["ready"])
                boot["closed"] = closed
                boot["tmuxClosed"] = h1.stop_tmux(scope, boot["tmuxIdentity"], env)
                h1.require(h1.listener_closed(boot["baseUrl"]), "recovery-listener-stop")
                quarantine = h1.quarantine_count(scope)
                remaining = bootstrap.verify_private_process_cleanup(wrapper, baseline)
                h1.require(remaining == 0, "recovery-process-cleanup")
                wrapper.revalidate_source_digests(scope.provenance)
                active_bytes = h1.fixture_bytes(scope.root)
            receipt = {"schema": "rac-stock-omx-product-recovery-report/v1", "status": "complete", "provider": "stock-omx", "compiledProduct": True, "contained": True,
                       "approvedReviewDigest": activation.APPROVED_REVIEW_DIGEST, "modelRequests": 0, "credentials": credentials,
                       "controllerRecovery": {"oldControllerGracefullyStopped": True, "ownerSurvivedControllerExit": True, "newControllerBooted": True, "typedWorkflowCommandsPreserved": True, "sameOwnerReceipt": owner["ownerDigest"], "sameAgentThreadAndProcessGeneration": True, "sameBrowserDevice": True, "renderedAgentPanel": True, "operatorReconnectWrites": confirmed["reconnectWrites"], "ordinaryPromptAdmissions": 0},
                       "trust": {"writes": 10, "nativeExactReadback": True, "extraTrustedRows": 0, "stateDigest": trust}, "build": build,
                       "cleanup": {"listenerClosed": True, "tmuxClosed": boot["tmuxClosed"], "productClosedReceipt": closed.get("closed") is True, "remainingAgentRecords": closed.get("remainingAgentRecords"), "remainingPrivatePostBaselineProcesses": remaining, "quarantineCount": quarantine}, "activeBytes": active_bytes, "quarantineCount": quarantine}
        finally:
            active_failure = sys.exc_info()[0] is not None
            try:
                activation.emergency_cleanup(scope, h1, env, boot)
            except Exception:
                # preserve the first bounded diagnostic; the outer namespace owns disposal
                if not active_failure:
                    raise h1.ProductHarnessFailure("recovery-emergency-cleanup")
        print(json.dumps(receipt, sort_keys=True))
        return 0
    except Exception as error:
        # only fixed content-free gate names cross the private fixture boundary
        gate = getattr(error, "gate", None)
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,100}(?::[0-9]{3})?", gate) is None:
            gate = "private-diagnostic"
        print(f"stock product activation failed: {gate}", file=sys.stderr)
        return 1


# run only as the exact isolated recovery product entrypoint
if __name__ == "__main__":
    raise SystemExit(main())
