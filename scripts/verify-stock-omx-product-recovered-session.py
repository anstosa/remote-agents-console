#!/usr/bin/env python3
"""Continue one explicitly authorized retained test after exact cancellation and controller recovery."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import stat
from pathlib import Path


def verify_cancel(h1, target, before, after, browser, journal_before, journal_after):
    """Independently prove the interrupted native turn and absence of question answers."""
    h1.require(isinstance(browser, dict) and browser.get("schema") == "rac-stock-omx-product-cancel-browser/v1"
               and all(browser.get(key) == target[key] for key in ("agentId", "conversationId"))
               and browser.get("outcome") == "cancelled" and browser.get("cancelStatus") in (200, 204)
               and browser.get("cancelWrites") == 1 and browser.get("questionWrites") == 0
               and browser.get("promptWrites") == 0
               and all(browser.get(key) is True for key in ("sameBrowserDevice", "pendingQuestionsCleared", "queueEmpty", "nativeInterrupted")),
               "retained-cancel-browser")
    completed = {row.get("turnId") for row in before if row.get("kind") == "turn"}
    pending = {row.get("turnId") for row in before if row.get("kind") == "hook"
               and row.get("event") == "userPromptSubmit" and row.get("phase") == "completed"
               and row.get("threadId") == target["conversationId"] and row.get("turnId") not in completed}
    turn = browser.get("turnId")
    h1.require(pending == {turn} and isinstance(turn, str)
               and re.fullmatch(r"[a-f0-9-]{36}", turn) is not None
               and after[:len(before)] == before and journal_after == journal_before,
               "retained-cancel-native-binding")
    terminal = [row for row in after[len(before):] if row.get("kind") == "turn"]
    h1.require(len(terminal) == 1 and terminal[0].get("threadId") == target["conversationId"]
               and terminal[0].get("turnId") == turn and terminal[0].get("status") == "interrupted",
               "retained-cancel-native-terminal")
    return {"agentId": target["agentId"], "conversationId": target["conversationId"], "turnId": turn,
            "verified": True, "settled": True, "outcome": "cancelled"}


def retained_input(scope, h1):
    """Keep one exact private question channel alive across operator writer disconnects."""
    fifo = scope.subpaths["answers"] / "retained-recovered-input.fifo"
    meta = fifo.lstat()
    h1.require(stat.S_ISFIFO(meta.st_mode) and meta.st_uid == os.getuid() and meta.st_nlink == 1
               and meta.st_mode & 0o077 == 0 and fifo.resolve(strict=True) == fifo, "retained-session-input")
    fd = os.open(fifo, os.O_RDWR | os.O_NOFOLLOW)
    opened = os.fstat(fd)
    # the open file must still be the exact frozen named pipe, never a replacement
    if (opened.st_dev, opened.st_ino) != (meta.st_dev, meta.st_ino):
        os.close(fd)
        h1.require(False, "retained-session-input-race")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        h1.require(False, "retained-session-coordinator-live")
    return os.fdopen(fd, "r")


def reconnect_admission(scope, h1, wrapper, approval, target, capture):
    """Allow only the observed post-EOF reconnect before any recovered test effects."""
    receipt = capture["recoveryReceipt"]
    cancelled = receipt["cancelled"]
    rows = approval.read_trace(scope, h1, "initial")
    terminal = [row for row in rows if row.get("kind") == "turn" and row.get("turnId") == cancelled["turnId"]]
    trace = scope.subpaths["evidence"] / "product-lifecycle-recover.jsonl"
    h1.private_file(trace)
    h1.require(trace.stat().st_size == 0 and trace.read_bytes() == b"", "retained-session-recovered-effects")
    claim = scope.subpaths["evidence"] / "retained-coordinator-claimed.json"
    h1.require(not claim.exists() and not claim.is_symlink(), "retained-session-coordinator-claimed")
    h1.require(len(terminal) == 1 and terminal[0].get("status") == "interrupted"
               and terminal[0].get("threadId") == target["conversationId"]
               and any(row.get("kind") == "hook" and row.get("phase") == "completed"
                       and row.get("event") == "userPromptSubmit" and row.get("turnId") == cancelled["turnId"] for row in rows)
               and not approval.operation_ids(scope, h1, wrapper), "retained-session-cancelled-recovery")
    return receipt


def claim_coordinator(scope, h1, target):
    """Consume the single recovery admission without permitting quarantine resets or replay."""
    claim = scope.subpaths["evidence"] / "retained-coordinator-claimed.json"
    h1.require(claim.parent.resolve(strict=True) == claim.parent, "retained-session-coordinator-claim")
    fd = os.open(claim, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as output:
        json.dump({"schema": "rac-retained-coordinator-claim/v1", "nonce": scope.nonce,
                   "agentId": target["agentId"], "conversationId": target["conversationId"]}, output)
        output.flush()
        os.fsync(output.fileno())


def main():
    """Recover only the original admitted owner, retaining all unknown-result evidence."""
    import importlib.util
    import sys
    spec = importlib.util.spec_from_file_location("retained_recovered_wire", Path(__file__).with_name("verify-stock-omx-product-real-provider.py"))
    wire = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wire)
    load = wire.load
    h1 = load("retained_recovered_h1", "verify-stock-omx-product-harness.py")
    activation = load("retained_recovered_activation", "verify-stock-omx-product-activation.py")
    bootstrap = load("retained_recovered_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = load("retained_recovered_profile", "verify-stock-omx-product-profile.py")
    auth = load("retained_recovered_auth", "verify-stock-omx-product-auth.py")
    real = load("retained_recovered_real", "verify-stock-omx-real-provider.py")
    recovery = load("retained_recovered_controller", "verify-stock-omx-product-retained-recovery.py")
    session = load("retained_recovered_session", "verify-stock-omx-product-session.py")
    approval = load("retained_recovered_approval", "verify-stock-omx-product-approval.py")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--resume-recovered", action="store_true")
    # only existing exact fixture and process identities may enter this recovery path
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin", "controller-birth"):
        parser.add_argument("--" + name, required=True)
    for name in ("supervisor-pid", "supervisor-birth", "controller-pid"):
        parser.add_argument("--" + name, type=int, required=True)
    args = parser.parse_args()
    wrapper = bootstrap.load_wrapper()
    capture = None
    try:
        scope = wrapper.validate_retained_scope(args, args.supervisor_pid, args.supervisor_birth)
        h1.require(scope.root == activation.FIXED_ROOT and scope.provenance.readonly, "retained-session-scope")
        # both executable recovery seams must remain inside the read-only source mount
        for source in (Path(__file__), Path(__file__).resolve().parents[1] / "apps/web/e2e/stock-omx-product-cancel-browser.mjs"):
            h1.require(source.is_file() and wrapper.path_is_readonly(source), "retained-session-readonly-source")
        coordinator_input = retained_input(scope, h1)
        home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("stock-product-retained-recovery", home, codex, workspace, state, tmp, None, None, {})
        # a coordinator reconnect cannot cancel or restart an already recovered controller again
        if args.resume_recovered:
            capture = recovery.capture_recovered(scope, paths, wrapper, h1, args.controller_pid, args.controller_birth)
        else:
            capture = recovery.capture_controller(scope, paths, wrapper, h1, args.controller_pid, args.controller_birth)
            h1.require(capture["controllerParentPid"] == args.supervisor_pid
                       and capture["controllerParentBirth"] == str(args.supervisor_birth), "retained-session-supervisor")
        recovery.verify_supervisor(args.supervisor_pid, scope, h1, capture["env"]["RAC_STOCK_PRODUCT_PROXY"])
        browser_path = recovery.proc_coordinates(args.supervisor_pid, ("PLAYWRIGHT_BROWSERS_PATH",), h1)["PLAYWRIGHT_BROWSERS_PATH"]
        h1.require(Path(browser_path).is_dir() and wrapper.path_is_readonly(Path(browser_path)), "retained-session-browser-runtime")
        os.environ["PLAYWRIGHT_BROWSERS_PATH"] = browser_path
        h1.browser_environment(scope, paths)
        target = capture["target"]
        expected = scope.subpaths["evidence"] / "product-activation-expected-hooks.json"
        h1.private_file(expected)
        reviewed = wrapper.read_limited_json(expected)
        hooks = reviewed["hooks"]
        h1.require(reviewed.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST and len(hooks) == 10,
                   "retained-session-hook-review")
        record = wire.owner_record(scope, wrapper, h1, retired=False)
        proof = wire.retained_native_proof(scope, h1, record, target)
        trust = activation.verify_native_trust(codex, hooks, h1)
        config = h1.sha256_file(codex / "config.toml")
        cache = codex / "plugins/cache/oh-my-codex-local/oh-my-codex" / scope.provenance.omx_version
        bundle = profile.plugin_bundle_hash(cache)
        artifact = json.loads((Path(__file__).resolve().parents[1] / "docs/native-omx-stock-product-profile-review.json").read_text())
        assets = artifact["review"]["assets"]
        h1.require(bootstrap.review_digest(artifact["review"]) == activation.APPROVED_REVIEW_DIGEST == artifact["reviewDigest"]
                   and profile.portable_hook_review(hooks, bundle) == artifact["review"]["hooks"],
                   "retained-session-immutable-review")
        auth.verify_result(auth.read_frame(scope.subpaths["evidence"] / "product-auth-result.json", wrapper, h1), target["conversationId"], h1)

        def verify_assets():
            """Recheck unchanged native bytes and hooks without opening the login credential."""
            h1.require(profile.plugin_bundle_hash(cache) == bundle and h1.sha256_file(codex / "config.toml") == config
                       and activation.verify_native_trust(codex, hooks, h1) == trust, "retained-session-assets")
            current = profile.profile_assets(scope, paths, wrapper, bootstrap,
                scope.provenance.omx_package_root / "plugins/oh-my-codex", cache,
                scope.root / "rac/scripts/stock-omx-bootstrap-stop.py")
            h1.require({key: value for key, value in current.items() if key != "config"}
                       == {key: value for key, value in assets.items() if key != "config"},
                       "retained-session-approved-assets")
            wrapper.revalidate_source_digests(scope.provenance)

        def verify_owner():
            """Bind every recovery effect to the same original live native birth and trust."""
            wrapper.retained_admission_time(args, scope.receipt, args.supervisor_pid, args.supervisor_birth)
            current = wire.owner_record(scope, wrapper, h1, retired=False)
            native = wire.retained_native_proof(scope, h1, current, target)
            h1.require(current == record and native == proof, "retained-session-owner-changed")
            activation.verify_contained_live_owner(scope, h1, Path(record["rootPath"]) / ".omx/state", record["owner"])
            verify_assets()
            h1.require(session.journal_settled(scope, h1, wrapper, record["owner"], proof), "retained-session-journal")
            return {"owner": current["owner"], "generation": current["generation"], "proof": native}

        verify_owner()
        # read-only checks must include the same one-time reconnect admission as the effect path
        if args.resume_recovered:
            receipt = reconnect_admission(scope, h1, wrapper, approval, target, capture)
        # read-only readiness may be checked without admitting the authorized cancellation
        if args.check_only:
            real.emit_operator_event({"type": "retained-recovery-check-passed", "sameOwner": True,
                                      "approvedProfileUnchanged": True, "mutations": 0})
            coordinator_input.close()
            return 0
        if args.resume_recovered:
            boot = {"ready": capture["ready"], "baseUrl": capture["baseUrl"], "credential": capture["credential"]}
            real.emit_operator_event({"type": "retained-coordinator-reconnected", "sameNativeOwner": True,
                                      "sameLoginInPlace": True, "cancelWrites": 0, "controllerRestarts": 0})
        else:
            before = approval.read_trace(scope, h1, "initial")
            journal = approval.operation_ids(scope, h1, wrapper)
            # cancellation is the one explicitly authorized mutation before the controller is replaced
            raw = h1.run_bounded([str(scope.provenance.node_entrypoint), str(Path(__file__).resolve().parents[1] / "apps/web/e2e/stock-omx-product-cancel-browser.mjs"),
                                  "--base-url", capture["baseUrl"], "--profile-path", str(scope.subpaths["browser"])],
                                 cwd=scope.root, env=h1.browser_environment(scope, paths), timeout=120.0, gate="retained-session-cancel")
            cancelled = verify_cancel(h1, target, before, approval.read_trace(scope, h1, "initial"), json.loads(raw),
                                      journal, approval.operation_ids(scope, h1, wrapper))
            real.emit_operator_event({"type": "retained-turn-cancelled", "sameOwner": True, "questionAnswers": 0})
            recovery.stop_controller(scope, wrapper, h1, capture, cancelled, verify_owner)
            build = recovery.rebuild_server(scope, paths, wrapper, h1, capture)
            boot = recovery.boot_recovered(scope, paths, wrapper, h1, capture, verify_owner)
            # archive, never erase, the old coordinator target and its quarantined test result
            former = scope.subpaths["evidence"] / "product-session-target-initial.json"
            h1.require(not former.exists() and not former.is_symlink(), "retained-session-target-archive")
            (scope.subpaths["evidence"] / "product-session-target.json").rename(former)
            receipt = {"schema": "rac-stock-omx-product-retained-controller-recovery/v1", "cancelled": cancelled,
                       "sameNativeOwner": True, "sameLoginInPlace": True, "credentialsCopied": False,
                       "build": build, "originalFailureNotReclassified": True}
            bootstrap.private_write(scope.subpaths["evidence"] / "product-retained-recovery.json", json.dumps(receipt).encode())
            real.emit_operator_event({"type": "retained-controller-recovered", **receipt})
        # keep the fixed task input channel alive without treating a disconnected writer as an answer
        claim_coordinator(scope, h1, target)
        sys.stdin = coordinator_input
        completed = session.run_retained_session(scope, paths, h1, wrapper, real, wire.frame, wire.send, load,
            activation, wire.owner_record, wire.retained_native_proof, boot, target, record, hooks, proof, trust, config, verify_assets,
            allowed_phases=frozenset({"inspect", "deep-interview", "ralplan-advisory", "close"}), existing_target=args.resume_recovered)
        h1.require(completed.get("closed") is True, "retained-session-close")
        if args.resume_recovered:
            def verify_final():
                """A recovered controller can close only after exact native retirement and empty inventory."""
                retired = wire.owner_record(scope, wrapper, h1, retired=True)
                h1.require(retired["owner"] == record["owner"], "retained-session-retired-owner")
                agents = scope.root / "rac/.data/structured-agents.json"
                h1.private_file(agents)
                h1.require(wrapper.read_limited_json(agents) == [], "retained-session-final-inventory")
                return {"owner": retired["owner"], "retirement": retired["retirement"]}
            closed = recovery.stop_recovered(scope, wrapper, h1, capture, verify_final)
        else:
            closed = h1.stop_product(boot["product"], scope.subpaths["evidence"] / "product-closed-recover.json", wrapper, boot["ready"])
            boot["productLog"].close()
        real.emit_operator_event({"type": "recovered-session-complete", "qualification": completed,
                                  "controllerClosed": closed.get("closed") is True, "activeBytes": h1.fixture_bytes(scope.root)})
        return 0
    except Exception as error:
        # a recovery refusal preserves all native state; only fixed gate names leave the fixture
        gate = getattr(error, "gate", None)
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,120}", gate) is None:
            gate = "retained-session-private-diagnostic"
        real.emit_operator_event({"type": "retained-session-refused", "gate": gate,
                                  "nativeOwnerPreserved": None, "automaticCleanup": False})
        return 1


# imports are side-effect free for offline proof tests
if __name__ == "__main__":
    raise SystemExit(main())
