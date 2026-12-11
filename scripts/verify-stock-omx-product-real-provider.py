#!/usr/bin/env python3
"""Qualify the actual product question behind the stopped-owner relay gate."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import select
import signal
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
APPROVED = "sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f"
SCHEMA = "rac-stock-omx-product-real-provider/v1"
MAX_FRAME = 16 * 1024
QUESTION_REFUSALS = frozenset({
    "question-count", "question-source", "question-identity", "question-fields", "question-field-identity",
    "question-field-shape", "question-choices", "question-plan-capability", "question-agent-navigation", "question-agent-origin", "question-agent-panel", "question-panel-transcript", "question-manual-input", "question-retained-after-refresh",
    "question-plan-command", "question-prompt", "question-observe", "question-form-visible",
    "question-submit-disabled", "question-radio-unselected", "question-operator-answer", "question-ui-answer",
    "question-turn-settle", "question-transcript",
    "question-panel-multiple", "question-panel-hidden", "question-panel-javascript", "question-panel-dashboard-missing",
    "question-panel-dashboard-http", "question-panel-dashboard-agent-missing", "question-panel-agent-not-rendered",
    "question-dashboard-outage",
    "question-browser-park", "question-resume-panel",
})


# only the fixed extended browser phase categories may cross the private evidence boundary
EXTENDED_REFUSALS = frozenset({
    "ralplan-dashboard",
    "ralplan-initial",
    "ralplan-native-children",
    "ralplan-owner",
    "ralplan-prompt",
    "ralplan-response-size",
    "ralplan-role-inventory",
    "ralplan-role-not-settled",
    "ralplan-turn-settle",
    "ralplan-unreviewed-input",

    "approval-not-observed",
    "approval-not-requested",
    "approval-observe",
    "approval-operator",
    "approval-render",
    "approval-reopen",
    "approval-settle",
    "approval-start",
    "approval-submit",
    "continuity-attachment-prompt",
    "continuity-dashboard",
    "continuity-first-active",
    "continuity-history",
    "continuity-ordered-readback",
    "continuity-queue",
    "continuity-queue-observed",
    "continuity-queue-prompt",
    "continuity-selection",
    "continuity-settlement",
    "continuity-stream",
    "continuity-transcript",
    "workflow-agent-binding",
    "workflow-dashboard",
    "workflow-default-mode",
    "workflow-extra-round",
    "workflow-fence",
    "workflow-initial",
    "workflow-operator",
    "workflow-park",
    "workflow-pending-observer",
    "workflow-prompt",
    "workflow-question-count",
    "workflow-question-default",
    "workflow-question-field",
    "workflow-question-identity",
    "workflow-question-observe",
    "workflow-question-options",
    "workflow-question-restore",
    "workflow-question-source",
    "workflow-question-submit",
    "workflow-question-visible",
    "workflow-response-size",
    "workflow-turn-settle",
})

def load(name, filename):
    """Load one fixed sibling source module."""
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    if spec is None or spec.loader is None:
        raise RuntimeError("product-real-source")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def frame(stream, h1):
    """Bound machine readiness only, never a human response."""
    deadline = time.monotonic() + 300
    raw = bytearray()
    # a partial line cannot bypass the fixed machine readiness deadline
    while b"\n" not in raw:
        remaining = deadline - time.monotonic()
        h1.require(remaining > 0, "product-real-browser-readiness")
        readable, _, _ = select.select([stream], [], [], remaining)
        h1.require(bool(readable), "product-real-browser-readiness")
        chunk = os.read(stream.fileno(), MAX_FRAME + 1 - len(raw))
        h1.require(bool(chunk), "product-real-browser-frame")
        raw.extend(chunk)
        h1.require(len(raw) <= MAX_FRAME, "product-real-browser-frame")
    h1.require(raw.endswith(b"\n") and raw.count(b"\n") == 1, "product-real-browser-frame")
    row = json.loads(raw)
    h1.require(isinstance(row, dict), "product-real-browser-frame")
    # preserve only the fixed browser qualification stage, never assertion or model text
    if row.get("type") == "qualification-refused":
        stage, status = row.get("gate"), row.get("httpStatus")
        h1.require(set(row) <= {"type", "gate", "httpStatus"} and isinstance(stage, str) and stage in QUESTION_REFUSALS | EXTENDED_REFUSALS and (status is None or type(status) is int and 100 <= status <= 599), "product-real-browser-frame")
        raise h1.ProductHarnessFailure("product-real-" + stage + (f":{status}" if status is not None else ""))
    return row


def send(stream, value, h1):
    """Write one exact bounded phase or explicit answer to the fixed child."""
    raw = json.dumps(value, separators=(",", ":")).encode() + b"\n"
    h1.require(len(raw) <= MAX_FRAME, "product-real-browser-frame")
    stream.write(raw)
    stream.flush()


def operator_answer(question, h1, real, stream):
    """Wait indefinitely for an explicit response to the actual native question."""
    h1.require(set(question) == {"type", "questionId", "fieldId", "header", "question", "choices"} and question.get("type") == "operator-input-required", "product-real-question")
    h1.require(question.get("fieldId") == "label" and question.get("header") == "Qualification" and isinstance(question.get("questionId"), str) and 0 < len(question["questionId"]) <= 4096, "product-real-question")
    h1.require(isinstance(question.get("question"), str) and 0 < len(question["question"]) <= 512 and isinstance(question.get("choices"), list) and sorted(question["choices"]) == ["Alpha", "Beta"], "product-real-question")
    real.emit_operator_event({"schema": SCHEMA, **question})
    # eof or malformed input is not approval and cannot create an answer
    line = stream.readline(MAX_FRAME + 1)
    h1.require(0 < len(line) <= MAX_FRAME and line.endswith(b"\n"), "product-real-explicit-answer")
    answer = json.loads(line)
    h1.require(isinstance(answer, dict) and set(answer) == {"questionId", "fieldId", "answer"} and answer.get("questionId") == question["questionId"] and answer.get("fieldId") == question["fieldId"] and answer.get("answer") in question["choices"], "product-real-explicit-answer")
    return answer["answer"]


def owner_record(scope, wrapper, h1, *, retired):
    """Read the exact generated conversation independently of the browser."""
    path = scope.root / "rac/.data/structured/stock-omx-conversations/stock-omx-conversations.json"
    h1.private_file(path)
    store = wrapper.read_limited_json(path, 256 * 1024)
    records = store.get("records")
    h1.require(store.get("schema") == "rac-stock-omx-conversation-store/v1" and isinstance(records, list) and len(records) == 1, "product-real-owner-store")
    record = records[0]
    h1.require(isinstance(record, dict) and record.get("phase") == "committed" and record.get("operation") == "new" and isinstance(record.get("owner"), dict), "product-real-owner-store")
    owner = record["owner"]
    h1.require(isinstance(owner.get("containment"), dict) and isinstance(record.get("launchAttempt"), dict) and isinstance(record.get("containmentDigest"), str), "product-real-contained-owner")
    if retired:
        retirement = record.get("retirement")
        h1.require(isinstance(retirement, dict) and retirement.get("basis") == "graceful-stop-receipt" and retirement.get("threadId") == owner.get("threadId") and retirement.get("ownerId") == owner.get("ownerId") and retirement.get("wrapper") == owner.get("wrapper") and retirement.get("child") == owner.get("child"), "product-real-owner-retirement")
    else:
        h1.require(record.get("retirement") is None, "product-real-owner-store")
    return record


def retained_native_proof(scope, h1, record, browser):
    """Freeze the exact live RAC holder proof before permitting its first real turn."""
    path = scope.root / "rac/.data/structured-agents.json"
    h1.private_file(path)
    h1.require(path.stat().st_size <= 256 * 1024, "product-real-holder-proof")
    records = json.loads(path.read_text())
    h1.require(isinstance(records, list) and len(records) == 1, "product-real-holder-proof")
    agent = records[0]
    owner = record["owner"]
    h1.require(isinstance(agent, dict) and agent.get("id") == browser.get("agentId") and agent.get("conversationId") == owner["threadId"] and agent.get("lifecycle") == "live" and agent.get("kind") == "omx", "product-real-holder-proof")
    holder = agent.get("holder")
    h1.require(isinstance(holder, dict) and holder.get("agentId") == agent["id"] and holder.get("pid") == owner["wrapper"]["pid"] and holder.get("startTime") == owner["wrapper"]["startTime"] and holder.get("stockOmxAttempt") == record["launchAttempt"] and holder.get("stockOmx", {}).get("owner") == owner, "product-real-holder-proof")
    proof = holder.get("nativeProof")
    h1.require(isinstance(proof, dict) and proof.get("kind") == "omx" and isinstance(proof.get("processLaunchGeneration"), str) and isinstance(proof.get("processProofId"), str), "product-real-holder-proof")
    return proof


def require_runtime_dependency(scope, wrapper, h1):
    """Refuse a missing stock lease dependency before browser login or model egress."""
    source = REPO / "scripts/check-stock-omx-qualified-native-runtime.mjs"
    h1.require(source.is_file() and wrapper.path_is_readonly(source), "product-native-runtime-source")
    env = {"HOME": str(scope.subpaths["home"]), "PATH": "/home/ubuntu/n/bin:/usr/bin:/bin",
           "TMPDIR": str(scope.subpaths["tmp"]), "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "OMX_NATIVE_AUTO_FETCH": "0"}
    raw = h1.run_bounded([str(scope.provenance.node_entrypoint), str(source)], cwd=scope.root, env=env,
                         timeout=15.0, gate="product-native-runtime-dependency")
    h1.require(json.loads(raw) == {"schema": "rac-stock-omx-native-runtime-dependency/v1", "nativeRuntimeAvailable": True,
               "approvedAsset": True, "stockResolver": True, "modelRequests": 0, "credentialReads": 0},
               "product-native-runtime-dependency")


def run_browser(scope, paths, h1, wrapper, real, activation, question, auth, boot, expected, hooks, secret, control, scope_digest, extended_modules=None, session_module=None, verify_profile_assets=None):
    """Open model egress only after independently verifying the actual stopped owner."""
    require_runtime_dependency(scope, wrapper, h1)
    browser_source = ("stock-omx-product-session-bootstrap-browser.mjs" if session_module is not None else
                      "stock-omx-product-real-browser.mjs" if extended_modules is None else "stock-omx-product-extended-browser.mjs")
    argv = [str(scope.provenance.node_entrypoint), str(REPO / "apps/web/e2e" / browser_source), "--base-url", boot["baseUrl"], "--password-file", str(boot["credential"]), "--profile-path", str(scope.subpaths["browser"]), "--expected-hooks-file", str(expected)]
    child = subprocess.Popen(argv, cwd=scope.root, env=h1.browser_environment(scope, paths), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, close_fds=True, bufsize=0)
    stderr = wrapper.BoundedCollector(child.stderr)
    try:
        opened = frame(child.stdout, h1)
        h1.require(set(opened) == {"type", "report"} and opened.get("type") == "owner-candidate" and isinstance(opened.get("report"), dict), "product-real-owner-candidate")
        browser = opened["report"]
        h1.require(browser.get("approvedReviewDigest") == APPROVED and browser.get("selectedModel") == "gpt-6.2-sol" and browser.get("deviceNamed") is True and browser.get("bootstrapTranscriptItems") == 1 and isinstance(browser.get("bootstrapTurnId"), str) and browser.get("ordinaryPromptWrites") == 0 and browser.get("trustWrites") == 10 and browser.get("renderedAgentPanel") is True and browser.get("browserParked") is True, "product-real-owner-candidate")
        trust = activation.verify_native_trust(paths.codex_home, hooks, h1)
        trusted_config = h1.sha256_file(paths.codex_home / "config.toml")
        live = activation.verify_live_owner_proof(scope, wrapper, h1, browser)
        record = owner_record(scope, wrapper, h1, retired=False)
        owner = record["owner"]
        h1.require(owner.get("threadId") == live.get("threadId") == browser.get("conversationId") and live.get("ownerReceiptSha256") == h1.digest_json(owner), "product-real-owner-binding")
        native_proof = retained_native_proof(scope, h1, record, browser)
        gate = real.open_model_gate(control, secret, scope_digest, {"threadId": owner["threadId"], "ownerReceiptSha256": live["ownerReceiptSha256"].removeprefix("sha256:")}, APPROVED)
        real.emit_operator_event({"schema": SCHEMA, "type": "owner-gate-opened", "reviewDigest": APPROVED, "nativeStoppedOwnerVerified": True})
        # account routing shares the model host, so authenticate only on this already-proved owner
        authenticated = auth.authenticate_proved_holder(scope, wrapper, h1, real, browser, live["ownerReceiptSha256"], gate, (child, boot["product"]))
        h1.require(h1.sha256_file(paths.codex_home / "config.toml") == trusted_config and activation.verify_native_trust(paths.codex_home, hooks, h1) == trust, "product-real-auth-config-changed")
        current = owner_record(scope, wrapper, h1, retired=False)
        h1.require(current["owner"] == owner and current.get("generation") == record.get("generation") and retained_native_proof(scope, h1, current, browser) == native_proof, "product-real-auth-owner-changed")
        rechecked = activation.verify_live_owner_proof(scope, wrapper, h1, browser)
        h1.require(rechecked.get("ownerReceiptSha256") == live["ownerReceiptSha256"], "product-real-auth-owner-changed")
        real.emit_operator_event({"schema": SCHEMA, "type": "same-holder-authenticated", "nativeStoppedOwnerVerified": True})
        send(child.stdin, {"type": "model-gate-opened", "gateReceiptSha256": gate, "accountAuthenticated": True}, h1)
        # separate login from the fixed test processes without transferring native credentials
        if session_module is not None:
            bootstrap_complete = frame(child.stdout, h1)
            h1.require(set(bootstrap_complete) == {"type", "report"} and bootstrap_complete.get("type") == "session-bootstrap-complete"
                       and isinstance(bootstrap_complete.get("report"), dict), "product-session-bootstrap")
            retained = bootstrap_complete["report"]
            h1.require(retained.get("retainedForControllerRecovery") is True and retained.get("ordinaryPromptWrites") == 0
                       and retained.get("agentId") == browser["agentId"] and retained.get("conversationId") == owner["threadId"]
                       and retained.get("trustWrites") == 10, "product-session-bootstrap")
            child.stdin.close()
            h1.require(child.wait(timeout=30) == 0 and child.stdout.read(1) == b"", "product-session-bootstrap-exit")
            _raw, overflow = stderr.finish()
            h1.require(not overflow, "product-session-bootstrap-diagnostics")
            session_proof = session_module.run_retained_session(scope, paths, h1, wrapper, real, frame, send, load,
                activation, owner_record, retained_native_proof, boot, browser, record, hooks, native_proof, trust, trusted_config, verify_profile_assets)
            h1.require(session_proof.get("closed") is True, "product-session-close")
            final = {"blockedHousekeeping": retained.get("blockedHousekeeping")}
        # retain the existing individual and extended qualification routes
        elif extended_modules is None:
            pending = frame(child.stdout, h1)
            answer = operator_answer(pending, h1, real, sys.stdin.buffer)
            send(child.stdin, {"type": "explicit-operator-answer", "questionId": pending["questionId"], "fieldId": pending["fieldId"], "answer": answer}, h1)
            completed = frame(child.stdout, h1)
            h1.require(set(completed) == {"type", "activation", "question"} and completed.get("type") == "question-complete" and isinstance(completed.get("question"), dict), "product-real-question-completion")
            final = completed["activation"]
            h1.require(isinstance(final, dict) and final.get("agentId") == browser.get("agentId") and final.get("conversationId") == owner["threadId"] and final.get("ordinaryPromptWrites") == 1 and final.get("extraMutationCount") == 3 and final.get("finalAgentCount") == 0 and final.get("closeStatus") == 204, "product-real-close")
        else:
            extended, continuity, approval, workflow, ralplan = extended_modules
            final, extended_proof = extended.perform_extended(
                scope, h1, wrapper, real, frame, send, child, record, hooks, native_proof, continuity, approval, workflow, ralplan)
            h1.require(final.get("agentId") == browser.get("agentId") and final.get("conversationId") == owner["threadId"] and final.get("finalAgentCount") == 0 and final.get("closeStatus") == 204, "product-real-close")
        blocked = final.get("blockedHousekeeping")
        h1.require(isinstance(blocked, dict) and set(blocked) == {"theme", "push-receipts", "notification-dismiss"} and all(type(count) is int and count >= 0 for count in blocked.values()), "product-real-housekeeping-fence")
        if session_module is None:
            child.stdin.close()
            h1.require(child.wait(timeout=30) == 0 and child.stdout.read(1) == b"", "product-real-browser-exit")
            _raw, overflow = stderr.finish()
            h1.require(not overflow, "product-real-browser-diagnostics")
        retired = owner_record(scope, wrapper, h1, retired=True)
        h1.require(retired["owner"] == owner and retired.get("generation") == record.get("generation"), "product-real-owner-retirement")
        h1.require(h1.sha256_file(paths.codex_home / "config.toml") == trusted_config and activation.verify_native_trust(paths.codex_home, hooks, h1) == trust, "product-real-config-changed")
        if session_module is not None:
            phase_proof = session_proof
        elif extended_modules is not None:
            phase_proof = extended_proof
        else:
            # expose the completed rendered and graceful-close checkpoint independently of journal digest verification
            browser_question = completed["question"]
            h1.require(all(browser_question.get(field) is True for field in ("renderedQuestion", "noDefaultChoice", "explicitUiAnswer", "answerReadback")) and browser_question.get("answerSha256") == hashlib.sha256(answer.encode()).hexdigest(), "product-real-question-browser-checkpoint")
            real.emit_operator_event({"schema": SCHEMA, "type": "product-question-ui-completed", "renderedQuestion": True, "explicitUiAnswer": True, "answerReadback": True, "gracefulOwnerRetirement": True})
            proof = question.verify_question_receipt(scope, h1, wrapper, owner, hooks, answer, completed["question"], native_proof, pending["questionId"])
            phase_proof = {"question": proof}
        return {"trustDigest": trust, "ownerReceiptSha256": live["ownerReceiptSha256"], "gateReceiptSha256": gate, "authentication": authenticated, **phase_proof, "blockedBrowserHousekeeping": blocked, "retirementDigest": h1.digest_json(retired["retirement"])}
    finally:
        # settle only the exact private browser group
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()


def run(args):
    """Regenerate the reviewed profile, authenticate privately and qualify the product."""
    activation = load("product_real_activation", "verify-stock-omx-product-activation.py")
    h1 = load("product_real_h1", "verify-stock-omx-product-harness.py")
    bootstrap = load("product_real_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = load("product_real_profile", "verify-stock-omx-product-profile.py")
    real = load("product_real_wire", "verify-stock-omx-real-provider.py")
    auth = load("product_real_auth", "verify-stock-omx-product-auth.py")
    question = load("product_real_question", "verify-stock-omx-product-question.py")
    wrapper = bootstrap.load_wrapper()
    h1.require(args.approved_review_digest == APPROVED and args.fixture_root == str(activation.FIXED_ROOT) and os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1", "product-real-approved-scope")
    scope = wrapper.validate_scope(args)
    activation.require_sources_readonly(h1, wrapper)
    for path in (Path(__file__), REPO / "scripts/verify-stock-omx-product-auth.py", REPO / "scripts/verify-stock-omx-product-question.py", REPO / "apps/web/e2e/stock-omx-product-real-browser.mjs", REPO / "apps/web/e2e/stock-omx-product-question-browser.mjs"):
        h1.require(path.is_file() and wrapper.path_is_readonly(path), "product-real-source")
    # the extended runner is a fixed source-owned route, never an arbitrary browser/plugin name
    extended_modules = None
    if getattr(args, "extended_qualification", False):
        sources = ("extended", "continuity", "approval", "workflow", "ralplan")
        for name in sources:
            source = REPO / f"scripts/verify-stock-omx-product-{name}.py"
            browser_source = REPO / f"apps/web/e2e/stock-omx-product-{name}-browser.mjs"
            h1.require(source.is_file() and wrapper.path_is_readonly(source) and browser_source.is_file() and wrapper.path_is_readonly(browser_source), "product-extended-source")
        extended_modules = tuple(load(f"product_real_{name}", f"verify-stock-omx-product-{name}.py") for name in sources)
    session_module = None
    if getattr(args, "session_qualification", False):
        for relative in ("scripts/verify-stock-omx-product-session.py", "apps/web/e2e/stock-omx-product-session-bootstrap-browser.mjs", "apps/web/e2e/stock-omx-product-session-browser.mjs"):
            source = REPO / relative
            h1.require(source.is_file() and wrapper.path_is_readonly(source), "product-session-source")
        session_module = load("product_real_session", "verify-stock-omx-product-session.py")
    secret = real.read_phase_secret(Path(args.egress_phase_secret_file).absolute())
    control = Path(args.egress_control_socket).absolute()
    real.exact_control_socket(control)
    proxy = real.validate_proxy_url(args.egress_proxy_url)
    scope_digest = hashlib.sha256(scope.receipt_path.read_bytes()).hexdigest()
    home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
    paths = wrapper.CandidatePaths("stock-product-real", home, codex, workspace, state, tmp, None, None, {})
    baseline = bootstrap.private_process_census(wrapper)
    bootstrap.validate_activation_notice(scope, wrapper, APPROVED)
    hooks, expected, _credentials = activation.stage_approved_profile(scope, paths, wrapper, bootstrap, profile, h1)
    build, env = activation.stage_compiled_product(scope, paths, wrapper, h1)
    package = scope.provenance.omx_package_root
    cache = codex / "plugins/cache/oh-my-codex-local/oh-my-codex" / scope.provenance.omx_version
    stopper = scope.root / "rac/scripts/stock-omx-bootstrap-stop.py"
    artifact = json.loads((REPO / "docs/native-omx-stock-product-profile-review.json").read_text())
    assets = artifact["review"]["assets"]
    bundle = profile.plugin_bundle_hash(cache)
    # authentication must not change the approved profile or raw native bundle
    h1.require(profile.profile_assets(scope, paths, wrapper, bootstrap, package / "plugins/oh-my-codex", cache, stopper) == assets, "product-real-profile-before-auth")
    h1.require(bootstrap.validate_review_has_no_credentials(codex) == _credentials, "product-real-profile-fresh")

    def verify_profile_assets():
        """Recheck actual reviewed assets and stock executable identity without reading credential data."""
        h1.require(profile.plugin_bundle_hash(cache) == bundle, "product-real-plugin-write-fence")
        # the only permitted config change is the independently verified exact native trust write
        current = profile.profile_assets(scope, paths, wrapper, bootstrap, package / "plugins/oh-my-codex", cache, stopper)
        h1.require({key: value for key, value in current.items() if key != "config"} == {key: value for key, value in assets.items() if key != "config"}, "product-real-profile-after-auth")
        wrapper.revalidate_source_digests(scope.provenance)

    os.environ["RAC_STOCK_PRODUCT_PROXY"] = proxy
    boot = None
    try:
        boot = activation.boot_product(scope, paths, wrapper, h1, env)
        proof = run_browser(scope, paths, h1, wrapper, real, activation, question, auth, boot, expected, hooks, secret, control, scope_digest, extended_modules, session_module, verify_profile_assets)
        verify_profile_assets()
        cleanup = activation.cleanup_product(scope, wrapper, bootstrap, h1, env, boot, baseline)
        wrapper.revalidate_source_digests(scope.provenance)
        return {"schema": session_module.SCHEMA if session_module is not None else SCHEMA if extended_modules is None else extended_modules[0].SCHEMA, "status": "complete", "reviewDigest": APPROVED, "compiledProduct": True, "provider": "stock-omx", "contained": True, "build": build, **proof, "cleanup": cleanup, "activeBytes": h1.fixture_bytes(scope.root)}
    finally:
        activation.emergency_cleanup(scope, h1, env, boot)


def main():
    """Accept only the fixed supervisor coordinates and approved digest."""
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin", "approved-review-digest", "egress-control-socket", "egress-phase-secret-file", "egress-proxy-url"):
        parser.add_argument(f"--{name}", required=True)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--extended-qualification", action="store_true")
    modes.add_argument("--session-qualification", action="store_true")
    args = parser.parse_args()
    try:
        print(json.dumps(run(args), sort_keys=True), flush=True)
        return 0
    except Exception as error:
        # never print private account, native wire, hook or browser content
        gate = getattr(error, "gate", None)
        print(json.dumps({"schema": SCHEMA, "status": "refused", "gate": gate if isinstance(gate, str) and len(gate) <= 128 else "product-real-gate"}), flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
