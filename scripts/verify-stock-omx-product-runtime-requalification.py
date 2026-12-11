#!/usr/bin/env python3
"""Admit one fresh disposable test series after independently proved runtime repair."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import stat
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
# this is an approved qualification asset and turn, not an installed version ceiling
RUNTIME_SHA256 = "05cc2f60c381644827517c9e25947205b9aec95e860160e5c28a03c200b2eefa"
RUNTIME_BYTES = 1_469_128
CANCELLED_TURN = "01a262a1-98bd-77a2-99e4-984af3f0c8dc"
RUNTIME_PATH = "home/.cache/oh-my-codex/native/0.22.42/linux-x64/omx-runtime/omx-runtime"
CANCEL_SCHEMA = "rac-stock-omx-product-runtime-repair-cancellation/v1"
STAGE_SCHEMA = "rac-stock-omx-product-native-runtime-stage/v1"
HANDOFF_SCHEMA = "rac-stock-omx-product-runtime-repair-handoff/v1"
HANDOFF_NAME = "product-runtime-repair-handoff.json"
FIFO_NAME = "retained-runtime-repair-input.fifo"
LEGACY_FIFO_NAME = "retained-recovered-input.fifo"
CLAIM_NAME = "retained-runtime-repair-coordinator-claimed.json"
OLD_CLAIM_NAME = "retained-coordinator-claimed.json"


def sha256(raw):
    """Fingerprint bounded evidence without publishing its contents."""
    return hashlib.sha256(raw).hexdigest()


def stable_file(path, h1, limit, *, executable=False):
    """Read one canonical owned regular file without following a replaced leaf."""
    meta = path.lstat()
    # executable assets may have stock read permissions but never shared write permissions
    mode_ok = (meta.st_mode & 0o022 == 0 and meta.st_mode & stat.S_IXUSR != 0) if executable else meta.st_mode & 0o177 == 0
    h1.require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1 and meta.st_uid == os.getuid()
               and mode_ok and meta.st_size <= limit and path.resolve(strict=True) == path,
               "runtime-repair-private-file")

    def same(value):
        """Bind the bytes to the metadata frozen before opening."""
        fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")
        return all(getattr(meta, name) == getattr(value, name) for name in fields)

    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        h1.require(same(os.fstat(source.fileno())), "runtime-repair-file-race")
        raw = source.read(limit + 1)
        h1.require(len(raw) == meta.st_size and len(raw) <= limit and same(os.fstat(source.fileno()))
                   and same(path.lstat()) and path.resolve(strict=True) == path, "runtime-repair-file-race")
    return raw


def receipt(scope, h1, name, limit=64 * 1024):
    """Decode a fixed small private receipt as an object."""
    value = json.loads(stable_file(scope.subpaths["evidence"] / name, h1, limit))
    h1.require(isinstance(value, dict), "runtime-repair-receipt-shape")
    return value


def trace_rows(raw, h1):
    """Decode the content-free lifecycle records without merging controller files."""
    h1.require(raw.endswith(b"\n"), "runtime-repair-trace-boundary")
    rows = [json.loads(line) for line in raw.splitlines()]
    h1.require(len(rows) <= 256 and all(isinstance(row, dict) for row in rows), "runtime-repair-trace-shape")
    return rows


def validate_cancellation_frontier(h1, scope, target, prior_turn, cancelled, initial, recovered, journal):
    """Account for the exact formerly unknown effect before admitting any new turns."""
    keys = {"schema", "nonce", "agentId", "conversationId", "turnId", "cancelled", "initialTraceSha256",
            "recoveredBeforeSha256", "recoveredBeforeBytes", "recoveredAfterSha256", "journalBefore", "journalAfter"}
    h1.require(isinstance(cancelled, dict) and set(cancelled) == keys and cancelled.get("schema") == CANCEL_SCHEMA
               and cancelled.get("nonce") == scope.nonce and cancelled.get("agentId") == target["agentId"]
               and cancelled.get("conversationId") == target["conversationId"] and cancelled.get("turnId") == CANCELLED_TURN
               and cancelled.get("cancelled") == {"agentId": target["agentId"], "conversationId": target["conversationId"],
                    "turnId": CANCELLED_TURN, "verified": True, "settled": True, "outcome": "cancelled"},
               "runtime-repair-cancellation-receipt")
    h1.require(cancelled["journalBefore"] == cancelled["journalAfter"] == journal == [], "runtime-repair-question-journal")
    offset = cancelled["recoveredBeforeBytes"]
    h1.require(type(offset) is int and 0 < offset < len(recovered)
               and sha256(initial) == cancelled["initialTraceSha256"]
               and sha256(recovered[:offset]) == cancelled["recoveredBeforeSha256"]
               and sha256(recovered) == cancelled["recoveredAfterSha256"], "runtime-repair-trace-drift")
    old_rows = trace_rows(initial, h1)
    before = trace_rows(recovered[:offset], h1)
    after = trace_rows(recovered[offset:], h1)
    thread = target["conversationId"]
    # the first controller's final native interruption is distinct from the new recovery turn
    old_terminals = [row.get("turnId") for row in old_rows if row.get("kind") == "turn"]
    h1.require(prior_turn != CANCELLED_TURN and old_rows[-1].get("kind") == "turn"
               and old_rows[-1].get("turnId") == prior_turn and old_rows[-1].get("status") == "interrupted"
               and len(set(old_terminals)) == len(old_terminals)
               and all(row.get("threadId") == thread and isinstance(row.get("turnId"), str)
                       and row["turnId"] != CANCELLED_TURN and row["turnId"] in old_terminals for row in old_rows),
               "runtime-repair-original-trace")
    # the second controller admitted only the freshly authorized failed interview turn
    h1.require(len(before) == 2 and all(row.get("kind") == "hook" and row.get("event") == "userPromptSubmit"
               and row.get("threadId") == thread and row.get("turnId") == CANCELLED_TURN for row in before),
               "runtime-repair-pending-hook")
    started, completed = before
    h1.require(started.get("phase") == "started" and started.get("status") == "running"
               and completed.get("phase") == "completed" and completed.get("status") == "completed"
               and isinstance(started.get("runId"), str) and bool(started["runId"])
               and started["runId"] == completed.get("runId")
               and isinstance(started.get("sourcePathDigest"), str) and re.fullmatch(r"[a-f0-9]{64}", started["sourcePathDigest"]) is not None
               and started["sourcePathDigest"] == completed.get("sourcePathDigest")
               and type(started.get("displayOrder")) is int and started["displayOrder"] >= 0
               and started["displayOrder"] == completed.get("displayOrder"), "runtime-repair-hook-identity")
    # only the exact turn's stop lifecycle may follow cancellation; no subsequent invocation is admitted
    terminals = [row for row in after if row.get("kind") == "turn"]
    h1.require(len(terminals) == 1 and after[-1] == terminals[0] and terminals[0].get("status") == "interrupted"
               and all(row.get("threadId") == thread and row.get("turnId") == CANCELLED_TURN and
                       (row.get("kind") == "turn" or (row.get("kind") == "hook" and row.get("event") == "stop")) for row in after),
               "runtime-repair-interruption")
    return {"initialTraceSha256": sha256(initial), "recoveredAfterSha256": sha256(recovered), "turnId": CANCELLED_TURN}


def verify_stage(scope, h1, target, staged):
    """Verify the exact separately approved stock dependency and its checksum sidecar."""
    keys = {"schema", "nonce", "agentId", "conversationId", "sha256", "bytes", "relativePath", "verifiedResolver",
            "schemaProbePassed", "leaseProbePassed", "stockPublisher"}
    h1.require(isinstance(staged, dict) and set(staged) == keys and staged.get("schema") == STAGE_SCHEMA
               and staged.get("nonce") == scope.nonce and staged.get("agentId") == target["agentId"]
               and staged.get("conversationId") == target["conversationId"] and staged.get("sha256") == RUNTIME_SHA256
               and type(staged.get("bytes")) is int and staged["bytes"] == RUNTIME_BYTES
               and staged.get("relativePath") == RUNTIME_PATH
               and all(staged.get(key) is True for key in ("verifiedResolver", "schemaProbePassed", "leaseProbePassed", "stockPublisher")),
               "runtime-repair-stage-receipt")
    binary = scope.root / staged["relativePath"]
    # check the actual staged dependency again instead of relying on a prior successful command
    raw = stable_file(binary, h1, RUNTIME_BYTES, executable=True)
    sidecar = stable_file(binary.with_name(binary.name + ".sha256"), h1, 65)
    h1.require(len(raw) == RUNTIME_BYTES and sha256(raw) == RUNTIME_SHA256
               and sidecar == RUNTIME_SHA256.encode("ascii") + b"\n", "runtime-repair-stock-runtime")
    # never admit a partial publication that retained its approved input or scratch lease root
    for name in ("native-runtime-approved-input", "native-runtime-lease-preflight"):
        path = scope.subpaths["tmp"] / name
        h1.require(not os.path.lexists(path), "runtime-repair-stage-cleanup")
    return staged


def verify_old_claim(scope, h1, target):
    """Preserve the old coordinator's claim and require a distinct recorded repair."""
    old = receipt(scope, h1, OLD_CLAIM_NAME, 4096)
    h1.require(old == {"schema": "rac-retained-coordinator-claim/v1", "nonce": scope.nonce,
                       "agentId": target["agentId"], "conversationId": target["conversationId"]}, "runtime-repair-old-claim")
    return old


def process_observation(pid, h1):
    """Read the selected kernel process birth and state without signaling it."""
    h1.require(type(pid) is int and pid > 1, "runtime-repair-handoff-pid")
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
    except FileNotFoundError:
        # a retired process may no longer have a proc directory
        return None
    close = raw.rfind(")")
    fields = raw[close + 2:].split()
    h1.require(raw.startswith(f"{pid} (") and close > 0 and len(fields) >= 20
               and fields[19].isdecimal() and int(fields[19]) > 0, "runtime-repair-handoff-process-stat")
    return {"birth": fields[19], "state": fields[0]}


def verify_handoff(scope, h1, args, target, handoff, old_claim_sha):
    """Reprove exclusive coordinator authority while leaving all original claims intact."""
    h1.require(isinstance(handoff, dict) and set(handoff) == {"schema", "nonce", "agentId", "conversationId", "turnId",
               "supervisor", "priorCoordinator", "controller", "oldClaimSha256"}
               and handoff.get("schema") == HANDOFF_SCHEMA and handoff.get("nonce") == scope.nonce
               and handoff.get("agentId") == target["agentId"] and handoff.get("conversationId") == target["conversationId"]
               and handoff.get("turnId") == CANCELLED_TURN and handoff.get("oldClaimSha256") == old_claim_sha,
               "runtime-repair-handoff-receipt")
    supervisor = {"pid": args.supervisor_pid, "birth": str(args.supervisor_birth), "state": "T"}
    controller = {"pid": args.controller_pid, "birth": args.controller_birth}
    prior = handoff.get("priorCoordinator")
    h1.require(handoff.get("supervisor") == supervisor and handoff.get("controller") == controller
               and isinstance(prior, dict) and set(prior) == {"pid", "birth", "exitObserved"}
               and type(prior.get("pid")) is int and prior["pid"] > 1
               and len({prior["pid"], supervisor["pid"], controller["pid"]}) == 3
               and isinstance(prior.get("birth"), str) and prior["birth"].isdecimal() and int(prior["birth"]) > 0
               and prior.get("exitObserved") is True, "runtime-repair-handoff-identities")
    stopped = {"birth": supervisor["birth"], "state": "T"}
    h1.require(process_observation(supervisor["pid"], h1) == stopped, "runtime-repair-supervisor-not-parked")
    former = process_observation(prior["pid"], h1)
    h1.require(former is None or former["birth"] != prior["birth"] or former["state"] in {"Z", "X"},
               "runtime-repair-prior-coordinator-live")
    # a later resume of the old keeper must not silently regain a second command channel
    h1.require(process_observation(supervisor["pid"], h1) == stopped, "runtime-repair-supervisor-not-parked")


def verify_fifo_identity(scope, h1, stream, name):
    """Keep both already locked channels bound to their canonical private inode."""
    path = scope.subpaths["answers"] / name
    opened = os.fstat(stream.fileno())
    current = path.lstat()
    h1.require(stat.S_ISFIFO(opened.st_mode) and (opened.st_dev, opened.st_ino) == (current.st_dev, current.st_ino)
               and stat.S_ISFIFO(current.st_mode) and current.st_uid == os.getuid() and current.st_nlink == 1
               and current.st_mode & 0o077 == 0 and path.resolve(strict=True) == path, "runtime-repair-input-replaced")


def repair_input(scope, h1):
    """Hold a new task-private input channel; silence or disconnect cannot answer a question."""
    fifo = scope.subpaths["answers"] / FIFO_NAME
    meta = fifo.lstat()
    h1.require(stat.S_ISFIFO(meta.st_mode) and meta.st_uid == os.getuid() and meta.st_nlink == 1
               and meta.st_mode & 0o077 == 0 and fifo.resolve(strict=True) == fifo, "runtime-repair-input")
    fd = os.open(fifo, os.O_RDWR | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        h1.require((opened.st_dev, opened.st_ino) == (meta.st_dev, meta.st_ino)
                   and stat.S_ISFIFO(opened.st_mode) and opened.st_uid == os.getuid() and opened.st_mode & 0o077 == 0,
                   "runtime-repair-input-race")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except Exception:
        os.close(fd)
        raise
    return os.fdopen(fd, "r")


def claim_path(scope, h1):
    """A prior repair attempt cannot recreate its phase budget or quarantine state."""
    path = scope.subpaths["evidence"] / CLAIM_NAME
    h1.require(path.parent.resolve(strict=True) == path.parent and not path.exists() and not path.is_symlink(),
               "runtime-repair-claimed")
    return path


def claim_repair(scope, h1, target, frontier, stage):
    """Consume the one-time authorized repair after native and UI settlement."""
    path = claim_path(scope, h1)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as output:
        json.dump({"schema": "rac-stock-omx-product-runtime-repair-claim/v1", "nonce": scope.nonce,
                   "agentId": target["agentId"], "conversationId": target["conversationId"],
                   "frontier": frontier, "runtimeSha256": stage["sha256"], "oldClaimsPreserved": True}, output)
        output.flush()
        os.fsync(output.fileno())
    # ensure the new claim survives restart of the repair coordinator
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def verify_inspection(h1, session, target, result, terminal):
    """Independently prove the last native interruption reached a settled product state."""
    h1.require(result == {"phase": "inspect", "status": "complete", "safe": True, "effectGateOpened": False}
               and isinstance(terminal, dict) and terminal.get("mutationCount") == 0
               and terminal.get("effectUnknown") is False, "runtime-repair-inspection")
    state = terminal.get("state")
    h1.require(session.safe_state(state, target["agentId"], target["conversationId"])
               and state.get("latestSettledId") == CANCELLED_TURN + ":settled"
               and state.get("latestSettledOutcome") == "cancelled", "runtime-repair-settlement")


def main():
    """Attach a single new coordinator without replacing an owner or replaying a cancelled prompt."""
    spec = importlib.util.spec_from_file_location("runtime_repair_wire", REPO / "scripts/verify-stock-omx-product-real-provider.py")
    wire = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wire)
    load = wire.load
    h1 = load("runtime_repair_h1", "verify-stock-omx-product-harness.py")
    activation = load("runtime_repair_activation", "verify-stock-omx-product-activation.py")
    bootstrap = load("runtime_repair_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = load("runtime_repair_profile", "verify-stock-omx-product-profile.py")
    auth = load("runtime_repair_auth", "verify-stock-omx-product-auth.py")
    real = load("runtime_repair_real", "verify-stock-omx-real-provider.py")
    recovery = load("runtime_repair_controller", "verify-stock-omx-product-retained-recovery.py")
    recovered = load("runtime_repair_previous", "verify-stock-omx-product-recovered-session.py")
    session = load("runtime_repair_session", "verify-stock-omx-product-session.py")
    approval = load("runtime_repair_approval", "verify-stock-omx-product-approval.py")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true")
    # only the previously admitted exact fixture and controller process coordinates can be supplied
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin", "controller-birth"):
        parser.add_argument("--" + name, required=True)
    for name in ("supervisor-pid", "supervisor-birth", "controller-pid"):
        parser.add_argument("--" + name, type=int, required=True)
    args = parser.parse_args()
    wrapper = bootstrap.load_wrapper()
    coordinator_input = legacy_input = None
    try:
        scope = wrapper.validate_retained_scope(args, args.supervisor_pid, args.supervisor_birth)
        h1.require(scope.root == activation.FIXED_ROOT and scope.provenance.readonly, "runtime-repair-scope")
        h1.require(wrapper.path_is_readonly(Path(__file__)), "runtime-repair-readonly-source")
        # exclude both earlier coordinator readers before taking the new operator input channel
        legacy_input = recovered.retained_input(scope, h1)
        coordinator_input = repair_input(scope, h1)
        claim_path(scope, h1)
        home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("stock-product-runtime-repair", home, codex, workspace, state, tmp, None, None, {})
        capture = recovery.capture_recovered(scope, paths, wrapper, h1, args.controller_pid, args.controller_birth)
        target = capture["target"]
        recovery.verify_supervisor(args.supervisor_pid, scope, h1, capture["env"]["RAC_STOCK_PRODUCT_PROXY"])
        browser_path = recovery.proc_coordinates(args.supervisor_pid, ("PLAYWRIGHT_BROWSERS_PATH",), h1)["PLAYWRIGHT_BROWSERS_PATH"]
        h1.require(Path(browser_path).is_dir() and wrapper.path_is_readonly(Path(browser_path)), "runtime-repair-browser-runtime")
        os.environ["PLAYWRIGHT_BROWSERS_PATH"] = browser_path
        h1.browser_environment(scope, paths)
        reviewed = receipt(scope, h1, "product-activation-expected-hooks.json")
        hooks = reviewed["hooks"]
        h1.require(reviewed.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST and len(hooks) == 10,
                   "runtime-repair-hook-review")
        record = wire.owner_record(scope, wrapper, h1, retired=False)
        proof = wire.retained_native_proof(scope, h1, record, target)
        trust = activation.verify_native_trust(codex, hooks, h1)
        config = h1.sha256_file(codex / "config.toml")
        cache = codex / "plugins/cache/oh-my-codex-local/oh-my-codex" / scope.provenance.omx_version
        bundle = profile.plugin_bundle_hash(cache)
        artifact = json.loads((REPO / "docs/native-omx-stock-product-profile-review.json").read_text())
        assets = artifact["review"]["assets"]
        h1.require(bootstrap.review_digest(artifact["review"]) == activation.APPROVED_REVIEW_DIGEST == artifact["reviewDigest"]
                   and profile.portable_hook_review(hooks, bundle) == artifact["review"]["hooks"], "runtime-repair-immutable-review")
        auth.verify_result(auth.read_frame(scope.subpaths["evidence"] / "product-auth-result.json", wrapper, h1), target["conversationId"], h1)
        old_claim = verify_old_claim(scope, h1, target)
        old_claim_sha = sha256(stable_file(scope.subpaths["evidence"] / OLD_CLAIM_NAME, h1, 4096))
        handoff = receipt(scope, h1, HANDOFF_NAME)
        cancelled = receipt(scope, h1, "product-runtime-repair-cancelled.json")
        staged = receipt(scope, h1, "product-native-runtime-staged.json")

        def verify_assets():
            """Preserve the original reviewed closure and rehash the separately approved runtime."""
            verify_fifo_identity(scope, h1, legacy_input, LEGACY_FIFO_NAME)
            verify_fifo_identity(scope, h1, coordinator_input, FIFO_NAME)
            verify_handoff(scope, h1, args, target, handoff, old_claim_sha)
            wrapper.retained_admission_time(args, scope.receipt, args.supervisor_pid, args.supervisor_birth)
            recovery.verify_supervisor(args.supervisor_pid, scope, h1, capture["env"]["RAC_STOCK_PRODUCT_PROXY"])
            _observed, observed_env = recovery.controller_environment(scope, paths, h1, args.controller_pid, args.controller_birth, recovered=True)
            h1.require(observed_env == capture["env"], "runtime-repair-controller-drift")
            h1.require(profile.plugin_bundle_hash(cache) == bundle and h1.sha256_file(codex / "config.toml") == config
                       and activation.verify_native_trust(codex, hooks, h1) == trust, "runtime-repair-assets")
            current = profile.profile_assets(scope, paths, wrapper, bootstrap,
                scope.provenance.omx_package_root / "plugins/oh-my-codex", cache,
                scope.root / "rac/scripts/stock-omx-bootstrap-stop.py")
            h1.require({key: value for key, value in current.items() if key != "config"}
                       == {key: value for key, value in assets.items() if key != "config"}, "runtime-repair-approved-assets")
            h1.require(verify_old_claim(scope, h1, target) == old_claim
                       and sha256(stable_file(scope.subpaths["evidence"] / OLD_CLAIM_NAME, h1, 4096)) == old_claim_sha
                       and receipt(scope, h1, HANDOFF_NAME) == handoff
                       and receipt(scope, h1, "product-runtime-repair-cancelled.json") == cancelled
                       and receipt(scope, h1, "product-native-runtime-staged.json") == staged, "runtime-repair-receipt-drift")
            verify_stage(scope, h1, target, staged)
            wrapper.revalidate_source_digests(scope.provenance)

        def verify_owner():
            """Revalidate the retained native owner before browser inspection and fresh admission."""
            current = wire.owner_record(scope, wrapper, h1, retired=False)
            native = wire.retained_native_proof(scope, h1, current, target)
            h1.require(current == record and native == proof, "runtime-repair-owner-changed")
            activation.verify_contained_live_owner(scope, h1, Path(record["rootPath"]) / ".omx/state", record["owner"])
            verify_assets()
            h1.require(session.journal_settled(scope, h1, wrapper, record["owner"], proof), "runtime-repair-journal")
            h1.fixture_bytes(scope.root)
            return True

        def verify_frontier():
            """Read both physical traces as-is and refuse any event after the cancelled test."""
            initial = stable_file(scope.subpaths["evidence"] / "product-lifecycle-initial.jsonl", h1, 64 * 1024)
            recovered = stable_file(scope.subpaths["evidence"] / "product-lifecycle-recover.jsonl", h1, 64 * 1024)
            return validate_cancellation_frontier(h1, scope, target, capture["recoveryReceipt"]["cancelled"]["turnId"], cancelled,
                initial, recovered, approval.operation_ids(scope, h1, wrapper))

        verify_owner()
        frontier = verify_frontier()
        # use the actual stock read-only resolver again in its closed fixture environment
        wire.require_runtime_dependency(scope, wrapper, h1)
        boot = {"ready": capture["ready"], "baseUrl": capture["baseUrl"], "credential": capture["credential"]}
        modules = session.source_modules(load, wrapper, h1)
        # inspect through the original signed browser without accepting any model or question action
        result, terminal = session.run_browser_phase(scope, paths, h1, wrapper, real, wire.frame, wire.send, boot, target,
            "inspect", None, record, hooks, proof, modules, {}, None, verify_owner)
        verify_inspection(h1, session, target, result, terminal)
        verify_owner()
        h1.require(verify_frontier() == frontier, "runtime-repair-inspect-frontier")
        wire.require_runtime_dependency(scope, wrapper, h1)
        # check-only never consumes the separate repair claim or admits a phase menu
        if args.check_only:
            real.emit_operator_event({"type": "runtime-repair-check-passed", "sameOwner": True, "approvedProfileUnchanged": True,
                                      "nativeRuntimeVerified": True, "cancelledTurnSettled": True, "mutations": 0})
            return 0
        claim_repair(scope, h1, target, frontier, staged)
        real.emit_operator_event({"type": "runtime-repair-requalification-admitted", "sameNativeOwner": True, "sameLoginInPlace": True,
                                  "oldClaimsPreserved": True, "cancelWrites": 0, "controllerRestarts": 0, "nativeRuntimeVerified": True})
        sys.stdin = coordinator_input
        completed = session.run_retained_session(scope, paths, h1, wrapper, real, wire.frame, wire.send, load,
            activation, wire.owner_record, wire.retained_native_proof, boot, target, record, hooks, proof, trust, config, verify_assets,
            allowed_phases=frozenset({"inspect", "deep-interview", "ralplan-advisory", "close"}), existing_target=True)
        h1.require(completed.get("closed") is True, "runtime-repair-close")

        def verify_final():
            """Retire only the existing controller after the exact native owner has gone."""
            verify_fifo_identity(scope, h1, legacy_input, LEGACY_FIFO_NAME)
            verify_fifo_identity(scope, h1, coordinator_input, FIFO_NAME)
            verify_handoff(scope, h1, args, target, handoff, old_claim_sha)
            retired = wire.owner_record(scope, wrapper, h1, retired=True)
            h1.require(retired["owner"] == record["owner"], "runtime-repair-retired-owner")
            agents = scope.root / "rac/.data/structured-agents.json"
            h1.require(json.loads(stable_file(agents, h1, 256 * 1024)) == [], "runtime-repair-final-inventory")
            return {"owner": retired["owner"], "retirement": retired["retirement"]}

        closed = recovery.stop_recovered(scope, wrapper, h1, capture, verify_final)
        real.emit_operator_event({"type": "runtime-repair-session-complete", "qualification": completed,
                                  "controllerClosed": closed.get("closed") is True, "activeBytes": h1.fixture_bytes(scope.root)})
        return 0
    except Exception as error:
        # only bounded fixed diagnostics escape a failed proof; never clean up the retained owner on refusal
        gate = getattr(error, "gate", None)
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,120}", gate) is None:
            gate = "runtime-repair-private-diagnostic"
        real.emit_operator_event({"type": "runtime-repair-session-refused", "gate": gate,
                                  "nativeOwnerPreserved": None, "automaticCleanup": False})
        return 1
    finally:
        # close only this coordinator's descriptors and leave both old claims intact
        if coordinator_input is not None:
            coordinator_input.close()
        if legacy_input is not None:
            legacy_input.close()


# imports are side-effect free for the offline proof tests
if __name__ == "__main__":
    raise SystemExit(main())
