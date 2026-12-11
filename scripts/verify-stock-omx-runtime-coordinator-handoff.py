#!/usr/bin/env python3
"""Handoff only disposable test coordinators without replacing their authenticated native owner."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import select
import signal
import sys
import time
from pathlib import Path


def proc_fields(pid):
    """Read only one already selected process birth and kernel state."""
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()


def validate_prior_coordinator(scope, h1, recovery, args):
    """The retired process must be the exact idle test coordinator, never an agent or controller."""
    pid = args.prior_coordinator_pid
    observed = recovery.proc_stat(pid, h1)
    h1.require(observed["birth"] == args.prior_coordinator_birth, "runtime-handoff-prior-birth")
    recovery.verify_proc_scope(pid, scope, h1)
    expected = ("/usr/bin/python3", "-B", str(Path(__file__).with_name("verify-stock-omx-product-recovered-session.py")),
        "--fixture-root", str(scope.root), "--scope-receipt", str(scope.receipt_path),
        "--omx-bin", str(scope.provenance.omx_entrypoint), "--codex-bin", str(scope.provenance.codex_entrypoint),
        "--controller-pid", str(args.controller_pid), "--controller-birth", args.controller_birth,
        "--supervisor-pid", str(args.supervisor_pid), "--supervisor-birth", str(args.supervisor_birth), "--resume-recovered")
    h1.require(recovery.proc_argv(pid, h1) == expected
               and Path(os.readlink(f"/proc/{pid}/exe")) == Path("/usr/bin/python3").resolve(strict=True)
               and Path(f"/proc/{pid}/task/{pid}/children").read_text().strip() == "",
               "runtime-handoff-prior-coordinator")
    fifo = scope.subpaths["answers"] / "retained-recovered-input.fifo"
    meta = fifo.lstat()
    descriptors = list(Path(f"/proc/{pid}/fd").iterdir())
    h1.require(len(descriptors) <= 64, "runtime-handoff-prior-descriptors")
    held = False
    # descriptor metadata proves the selected source process owns this exact test input channel
    for descriptor in descriptors:
        try:
            current = descriptor.stat()
        except FileNotFoundError:
            continue
        held = held or (current.st_dev, current.st_ino) == (meta.st_dev, meta.st_ino)
    h1.require(held and recovery.proc_stat(pid, h1) == observed, "runtime-handoff-prior-input")


def transfer_coordinators(scope, h1, recovery, args, verify_unchanged):
    """Freeze the original keeper and retire only its idle replacement test reader."""
    validate_prior_coordinator(scope, h1, recovery, args)
    before = verify_unchanged()
    supervisor_fd = os.pidfd_open(args.supervisor_pid)
    prior_fd = None
    try:
        prior_fd = os.pidfd_open(args.prior_coordinator_pid)
        h1.require(proc_fields(args.supervisor_pid)[19] == str(args.supervisor_birth), "runtime-handoff-supervisor-birth")
        validate_prior_coordinator(scope, h1, recovery, args)
        h1.require(verify_unchanged() == before, "runtime-handoff-frontier-drift")
        signal.pidfd_send_signal(supervisor_fd, signal.SIGSTOP)
        deadline = time.monotonic() + 3
        # this machine stop check never waits on or resolves an operator question
        while time.monotonic() < deadline and proc_fields(args.supervisor_pid)[0] != "T":
            time.sleep(0.02)
        state = proc_fields(args.supervisor_pid)
        h1.require(state[0] == "T" and state[19] == str(args.supervisor_birth), "runtime-handoff-supervisor-stop")
        validate_prior_coordinator(scope, h1, recovery, args)
        signal.pidfd_send_signal(prior_fd, signal.SIGTERM)
        poll = select.poll()
        poll.register(prior_fd, select.POLLIN)
        h1.require(bool(poll.poll(int(h1.PRODUCT_STOP_SECONDS * 1000))), "runtime-handoff-prior-stop")
        h1.require(verify_unchanged() == before, "runtime-handoff-owner-changed")
        state = proc_fields(args.supervisor_pid)
        h1.require(state[0] == "T" and state[19] == str(args.supervisor_birth), "runtime-handoff-supervisor-changed")
        fifo = scope.subpaths["answers"] / "retained-recovered-input.fifo"
        fd = os.open(fifo, os.O_RDWR | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(fd)
        return before
    finally:
        # releasing pidfds never resumes, kills or signals the native holder or application
        if prior_fd is not None:
            os.close(prior_fd)
        os.close(supervisor_fd)


def main():
    """Prove exact cancellation and approved dependency before a one-time test-control handoff."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("runtime_handoff_wire", Path(__file__).with_name("verify-stock-omx-product-real-provider.py"))
    wire = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wire)
    load = wire.load
    h1 = load("runtime_handoff_h1", "verify-stock-omx-product-harness.py")
    bootstrap = load("runtime_handoff_bootstrap", "verify-stock-omx-bootstrap.py")
    activation = load("runtime_handoff_activation", "verify-stock-omx-product-activation.py")
    recovery = load("runtime_handoff_recovery", "verify-stock-omx-product-retained-recovery.py")
    qualifier = load("runtime_handoff_qualifier", "verify-stock-omx-product-runtime-requalification.py")
    approval = load("runtime_handoff_approval", "verify-stock-omx-product-approval.py")
    parser = argparse.ArgumentParser(description=__doc__)
    # no caller command, signal, path selector or native-holder identity is accepted
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin", "controller-birth", "prior-coordinator-birth"):
        parser.add_argument("--" + name, required=True)
    for name in ("supervisor-pid", "supervisor-birth", "controller-pid", "prior-coordinator-pid"):
        parser.add_argument("--" + name, required=True, type=int)
    args = parser.parse_args()
    wrapper = bootstrap.load_wrapper()
    try:
        scope = wrapper.validate_retained_scope(args, args.supervisor_pid, args.supervisor_birth)
        h1.require(scope.root == activation.FIXED_ROOT and wrapper.path_is_readonly(Path(__file__)), "runtime-handoff-scope")
        home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("runtime-coordinator-handoff", home, codex, workspace, state, tmp, None, None, {})
        capture = recovery.capture_recovered(scope, paths, wrapper, h1, args.controller_pid, args.controller_birth)
        recovery.verify_supervisor(args.supervisor_pid, scope, h1, capture["env"]["RAC_STOCK_PRODUCT_PROXY"])
        target = capture["target"]
        record = wire.owner_record(scope, wrapper, h1, retired=False)
        proof = wire.retained_native_proof(scope, h1, record, target)
        output = scope.subpaths["evidence"] / "product-runtime-repair-handoff.json"
        h1.require(not output.exists() and not output.is_symlink(), "runtime-handoff-receipt-fresh")

        def verify_unchanged():
            """Every signal preserves the exact native owner, approved bytes and settled effect frontier."""
            wrapper.retained_admission_time(args, scope.receipt, args.supervisor_pid, args.supervisor_birth)
            current = wire.owner_record(scope, wrapper, h1, retired=False)
            h1.require(current == record and wire.retained_native_proof(scope, h1, current, target) == proof, "runtime-handoff-native-owner")
            activation.verify_contained_live_owner(scope, h1, Path(record["rootPath"]) / ".omx/state", record["owner"])
            staged = qualifier.receipt(scope, h1, "product-native-runtime-staged.json")
            qualifier.verify_stage(scope, h1, target, staged)
            cancelled = qualifier.receipt(scope, h1, "product-runtime-repair-cancelled.json")
            initial = qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 65536)
            recovered = qualifier.stable_file(scope.subpaths["evidence"] / "product-lifecycle-recover.jsonl", h1, 65536)
            frontier = qualifier.validate_cancellation_frontier(h1, scope, target,
                capture["recoveryReceipt"]["cancelled"]["turnId"], cancelled, initial, recovered, approval.operation_ids(scope, h1, wrapper))
            qualifier.verify_old_claim(scope, h1, target)
            old = qualifier.stable_file(scope.subpaths["evidence"] / qualifier.OLD_CLAIM_NAME, h1, 4096)
            h1.require(recovery.listener_open(capture["baseUrl"]), "runtime-handoff-controller-live")
            h1.fixture_bytes(scope.root)
            return {"frontier": frontier, "oldClaimSha256": qualifier.sha256(old), "proof": proof}

        stable = transfer_coordinators(scope, h1, recovery, args, verify_unchanged)
        result = {"schema": "rac-stock-omx-product-runtime-repair-handoff/v1", "nonce": scope.nonce,
            "agentId": target["agentId"], "conversationId": target["conversationId"], "turnId": qualifier.CANCELLED_TURN,
            "supervisor": {"pid": args.supervisor_pid, "birth": str(args.supervisor_birth), "state": "T"},
            "priorCoordinator": {"pid": args.prior_coordinator_pid, "birth": args.prior_coordinator_birth, "exitObserved": True},
            "controller": {"pid": args.controller_pid, "birth": args.controller_birth}, "oldClaimSha256": stable["oldClaimSha256"]}
        fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as handle:
            json.dump(result, handle)
            handle.flush()
            os.fsync(handle.fileno())
        print(json.dumps({"type": "runtime-coordinator-handoff-complete", "sameNativeOwner": True,
                          "sameController": True, "sameLogin": True, "oldClaimsPreserved": True}), flush=True)
        return 0
    except Exception as error:
        # never signal a broader scope or hide a partially completed handoff behind automatic cleanup
        gate = getattr(error, "gate", "runtime-handoff-private-diagnostic")
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,120}", gate) is None:
            gate = "runtime-handoff-private-diagnostic"
        print(json.dumps({"type": "runtime-coordinator-handoff-refused", "gate": gate}), flush=True)
        return 1


# imports remain side-effect free for process-identity unit tests
if __name__ == "__main__":
    raise SystemExit(main())
