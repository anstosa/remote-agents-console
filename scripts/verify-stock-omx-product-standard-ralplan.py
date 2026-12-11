#!/usr/bin/env python3
"""Qualify one real standalone stock consensus planning turn without executing its handoff."""
from __future__ import annotations

import argparse
import contextlib
from datetime import datetime
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import select
import signal
import sqlite3
import stat
import subprocess
import time

REPO = Path(__file__).resolve().parents[1]
AGENT = "c74896e9-ba09-47ee-9f4c-f49edec45c69"
THREAD = "01a263ab-4dc1-7781-8f28-bf2b986e9707"
OWNER = "omx-1796968499694-brrs76"
NONCE = "cf8e35ce66e6bb905f6f367a1bc130c1"
PRIOR_PID, PRIOR_BIRTH = 6326, "1504265"
CONTROLLER_PID, CONTROLLER_BIRTH = 411, "1138001"
KEEPER_PID, KEEPER_BIRTH = 246, 1135297
ADVISORY_TURN = "01a263e3-fa54-7ff0-b936-52eba2b265cd"
COMPLETED_STANDARD_TURN = "01a2658f-7a36-7ea2-8ffc-4a9ab06f0f1d"
OLD_CHILDREN = {"planner": "01a263e4-3350-75c2-801d-fa25abf54b4e",
                "architect": "01a263e5-73c6-7f62-aeea-d0155ef9edfe",
                "critic": "01a263e6-32ac-7db1-b3ac-2b7f51905f87"}
ROLES = ("planner", "architect", "critic")
OLD_MODE_SHA = "a7d3cb26fa5bb0ee6cc6aeb46ecf3499b37a1afba9a37de1cad52ae267179c24"
OLD_TRACKER_SHA = "04358342c18dcf2c72864a6be0a7c6536d54eae3e0b92c508a5b650e4026ebdb"
OLD_ARTIFACTS = {
    "prd": "ebd2685cbb4640ac8aaf770d5ac2b051bc8773135900ab9d051399343460667a",
    "test-spec": "39530d78855d4fc1d38597fed90471568efa6083784a2c2c292aad4faf59bddc",
    "architect-review": "d46e9a9ad38ba444cc2f0ad78e399138576a9a005436f7ebbdda455a16c10983",
    "critic-review": "a16a720a33c91f0f20a3dbd78c43f151478327f8534dc144764a91f2cc17f418",
}
CLAIM = "product-standard-ralplan-claimed.json"
ADMISSION = "product-standard-ralplan-admission.json"
COMPLETE = "product-standard-ralplan-complete.json"
CLOSE = "product-standard-ralplan-close-handoff.json"
FAILURE = "product-standard-ralplan-refused.json"
ARCHIVE_MODE = "product-standard-ralplan-prior-advisory-mode.json"
ARCHIVE_TRACKER = "product-standard-ralplan-prior-advisory-tracker.json"
RECOVERY_CLAIM = "product-standard-ralplan-preprompt-recovery-claimed.json"
RECOVERY_FAILURE = "product-standard-ralplan-preprompt-recovery-refused.json"
NEW_NAMES = (CLAIM, ADMISSION, COMPLETE, CLOSE, FAILURE, ARCHIVE_MODE, ARCHIVE_TRACKER, RECOVERY_CLAIM, RECOVERY_FAILURE)
RECOVERY_PRIOR_PINS = {
    CLAIM: (1487, "1ebb48e7a652b4fd76c41ea83feaa5e532e91f7fa2c58030e82ecd77fd2937ae"),
    FAILURE: (332, "1f989f82a62aa039330fee8a45d0292c77a854304501852faa245e7de4fcecbc"),
    ARCHIVE_MODE: (7145, OLD_MODE_SHA),
    ARCHIVE_TRACKER: (2652, OLD_TRACKER_SHA),
}
COMPLETED_RECEIPT_PINS = {
    RECOVERY_CLAIM: (3133, "998285fd06d19c9925bdfb76fe90269def377000e357e6a85ca8e95a2dd96ac1"),
    RECOVERY_FAILURE: (353, "bec96b657f6f890bafc91437b33a8c154c76a8c30f1996e02d6fe5318169d02a"),
    ADMISSION: (3113, "3dcbf415f3d4c9f383adf92e2cc2bdf50873a5af18a9fc6137e74eee3d0160ac"),
}
COMPLETED_MODE_PIN = (6604, "612331356ba75a477430e7296407d7433ccdead04e92c25b3c55879f00d2f988")
COMPLETED_TRACKER_PIN = (5827, "3e42e0f9ed3991eacfda8001e16930e9661f4886949640fadc01240470b5541b")
COMPLETED_ROOT_PIN = (855161, "168c9b2309c42e5ec7967b10a5cc2a7c4e4e3129a75af92a8e3e4e58b8046407")
COMPLETED_TRACE_PIN = (5214, "a45d9c21c412a1fd41e281c51aee2c1b586fd220be7fb3c465dbec1933a2228a")
PRIOR_ROOT_PIN = (689570, "a10f59bf218acb63bb85765a1db84fa56011b87f8bbb51ef98571707c37e7e83")
COMPLETED_ARTIFACT_PINS = {
    "prd": (3208, "548f6387b3b20475dcada394b39fe8d9851cd1b5c249c7cd513c5ec26a46e6ef"),
    "test-spec": (1523, "673faaf76e7ef5cab2bebeb321b11d7cde2ca52b0e04b67555eac92e9fcad2a9"),
    "architect-review": (2717, "3d9adc4328f05999eac452198b385efab169bfe5cc3e3a53309499794c10f780"),
    "critic-review": (2488, "bdcfd7b219663e0de106dfdbeef8d2369c487f38f259b26f81408fa737e42ad6"),
}
RECOVERY_PRIOR = {"pid": PRIOR_PID, "birth": PRIOR_BIRTH, "parent": 6324, "fifos": {
    "retained-completed-interview-input.fifo": [114, 8973],
    "retained-pending-interview-input.fifo": [114, 5731],
    "retained-pending-interview-pressure-input.fifo": [114, 7343],
}}
OLD_FIFOS = ("retained-pending-interview-input.fifo", "retained-pending-interview-pressure-input.fifo",
             "retained-completed-interview-input.fifo")
OLD_PROOF = "product-completed-interview-complete.json"
OLD_EVENTS = "product-completed-interview-events.jsonl"
PROMPT = ("$ralplan Plan only the accepted private qualification-marker-native-runtime task from "
          ".omx/specs/deep-interview-qualification-marker-native-runtime.md with the genuine operator choices Alpha and Exact. "
          "Run the stock standalone standard noninteractive consensus planning workflow, not Advisory or interactive mode. "
          "Use actual native agent_type routing for a dedicated planner, then await the architect review, then await the critic review, "
          "following the real installed stock revision and quality gates. Write distinct private planning artifacts "
          ".omx/plans/prd-qualification-marker-standard.md, .omx/plans/test-spec-qualification-marker-standard.md, "
          ".omx/plans/architect-review-qualification-marker-standard.md and .omx/plans/critic-review-qualification-marker-standard.md. "
          "Persist genuine stock consensus lifecycle and terminal planning state; stock handoff metadata may be recorded, "
          "but return the final reviewed plan to the operator without starting any follow-up workflow or execution. "
          "Do not invoke any goal creation, implement the plan, write qualification.txt, or fabricate evidence. "
          "If native role routing is unavailable, follow stock preflight refusal.")
MACHINE_SECONDS = 1800


# return a fixed relative artifact name
def plan_path(kind, old=False):
    slug = "qualification-marker-native-runtime" if old else "qualification-marker-standard"
    # the earlier advisory used stock iteration-suffixed reviewer filenames
    if old and kind in ("architect-review", "critic-review"):
        return f".omx/plans/{kind.removesuffix('-review')}-{slug}-i1.md"
    return f".omx/plans/{kind}-{slug}.md"


# reject drift or caller-selected process identities
def validate_coordinates(args, scope, h1):
    h1.require(scope.nonce == NONCE and scope.root == Path("/tmp/s-000000000001")
               and (args.prior_coordinator_pid, args.prior_coordinator_birth) == (PRIOR_PID, PRIOR_BIRTH)
               and (args.controller_pid, args.controller_birth) == (CONTROLLER_PID, CONTROLLER_BIRTH)
               and (args.supervisor_pid, args.supervisor_birth) == (KEEPER_PID, KEEPER_BIRTH),
               "standard-ralplan-fixed-coordinates")


# no one-use evidence can be replaced or replayed
def unused(scope, h1, resume=False, completed=False):
    root = scope.subpaths["evidence"]
    # the distinct recovery is restricted to the one pinned pre-admission refusal
    absent = (COMPLETE, CLOSE) if completed else ((ADMISSION, COMPLETE, CLOSE, RECOVERY_CLAIM, RECOVERY_FAILURE) if resume else NEW_NAMES)
    h1.require(not (resume and completed) and all(not os.path.lexists(root / name) for name in absent), "standard-ralplan-already-claimed")
    if resume or completed:
        required = {*RECOVERY_PRIOR_PINS, *COMPLETED_RECEIPT_PINS} if completed else set(RECOVERY_PRIOR_PINS)
        h1.require(all(os.path.lexists(root / name) for name in required), "standard-ralplan-recovery-prerequisite")


# require a private fifo identity without creating or replacing it
def fifo_identity(path, h1):
    meta = path.lstat()
    h1.require(path.resolve(strict=True) == path and stat.S_ISFIFO(meta.st_mode)
               and meta.st_uid == os.getuid() and meta.st_nlink == 1 and stat.S_IMODE(meta.st_mode) == 0o600,
               "standard-ralplan-fifo")
    return meta.st_dev, meta.st_ino


# bind the opened fifo to the selected existing leaf
def fifo_fd(path, identity, h1):
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        meta = os.fstat(fd)
        h1.require((meta.st_dev, meta.st_ino) == identity == fifo_identity(path, h1), "standard-ralplan-fifo-race")
        return fd
    except BaseException:
        os.close(fd)
        raise


# prove the exact idle old test coordinator and its exclusive input locks
def prior_coordinator(scope, h1, recovery, args):
    pid = args.prior_coordinator_pid
    recovery.verify_proc_scope(pid, scope, h1)
    observed = recovery.proc_stat(pid, h1)
    expected = ("/usr/bin/python3", "-B", str(REPO / "scripts/verify-stock-omx-product-pending-interview.py"),
                "--fixture-root", str(scope.root), "--scope-receipt", str(scope.receipt_path),
                "--omx-bin", str(scope.provenance.omx_entrypoint), "--codex-bin", str(scope.provenance.codex_entrypoint),
                "--controller-pid", str(args.controller_pid), "--controller-birth", args.controller_birth,
                "--supervisor-pid", str(args.supervisor_pid), "--supervisor-birth", str(args.supervisor_birth),
                "--qualify-completed-turn")
    proc = Path(f"/proc/{pid}")
    fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    h1.require(observed["birth"] == args.prior_coordinator_birth == fields[19] and fields[0] == "S"
               and recovery.proc_argv(pid, h1) == expected
               and Path(os.readlink(proc / "exe")) == Path("/usr/bin/python3").resolve(strict=True)
               and (proc / "task" / str(pid) / "children").read_text().strip() == "",
               "standard-ralplan-prior-coordinator")
    descriptors = list((proc / "fd").iterdir())
    h1.require(len(descriptors) <= 64, "standard-ralplan-prior-descriptors")
    identities = {}
    # each old fifo must still be held and exclusively locked
    for name in OLD_FIFOS:
        path = scope.subpaths["answers"] / name
        identity = fifo_identity(path, h1)
        held = []
        # only the same exact fifo inode counts
        for descriptor in descriptors:
            try:
                meta = descriptor.stat()
            except FileNotFoundError:
                continue
            if (meta.st_dev, meta.st_ino) == identity:
                held.append(descriptor.name)
        h1.require(held, "standard-ralplan-prior-fifo-holder")
        fd = fifo_fd(path, identity, h1)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                h1.require(False, "standard-ralplan-prior-fifo-unlocked")
        finally:
            os.close(fd)
        identities[name] = identity
    h1.require(recovery.proc_stat(pid, h1) == observed
               and (proc / "task" / str(pid) / "children").read_text().strip() == "",
               "standard-ralplan-prior-race")
    return {"pid": pid, "birth": observed["birth"], "parent": observed["parent"], "fifos": identities}


# read the exact consumed pre-admission attempt without trusting caller-provided receipts
def recovery_receipts(scope, h1, workflow):
    root = scope.subpaths["evidence"]
    raw = {name: pinned(root / name, size, digest, scope, h1, workflow)
           for name, (size, digest) in RECOVERY_PRIOR_PINS.items()}
    claim, refusal = json.loads(raw[CLAIM]), json.loads(raw[FAILURE])
    h1.require(claim.get("schema") == "rac-stock-omx-product-standard-ralplan-claim/v1"
               and claim.get("nonce") == NONCE and claim.get("agentId") == AGENT and claim.get("conversationId") == THREAD
               and claim.get("priorCoordinator") == RECOVERY_PRIOR and claim.get("planOnly") is True
               and claim.get("promptSha256") == workflow.digest(PROMPT.encode())
               and refusal == {"schema": "rac-stock-omx-product-standard-ralplan-refusal/v1", "nonce": NONCE,
                                "agentId": AGENT, "conversationId": THREAD, "gate": "standard-ralplan-browser-ready",
                                "automaticCleanup": False, "oneUseClaimConsumed": True, "priorFailurePreserved": True},
               "standard-ralplan-recovery-original-attempt")
    return raw, claim


# recover only the exact post-model refusal, not a reusable model admission
def completed_receipts(scope, h1, workflow):
    root = scope.subpaths["evidence"]
    raw = {name: pinned(root / name, size, digest, scope, h1, workflow)
           for name, (size, digest) in COMPLETED_RECEIPT_PINS.items()}
    refusal = json.loads(raw[RECOVERY_FAILURE])
    h1.require(refusal == {"schema": "rac-stock-omx-product-standard-ralplan-preprompt-recovery-refusal/v1",
                           "nonce": NONCE, "agentId": AGENT, "conversationId": THREAD,
                           "gate": "standard-ralplan-hook-activation", "automaticCleanup": False,
                           "oneUseClaimConsumed": True, "priorFailurePreserved": True},
               "standard-ralplan-completed-original-refusal")
    return raw


# the actual historic pre-prompt admission supplies history, never fabricated completion transport evidence
def completed_admission(raw, identity, frozen, session, h1, workflow):
    recovery_claim, admission = json.loads(raw[RECOVERY_CLAIM]), json.loads(raw[ADMISSION])
    preflight = recovery_claim.get("readOnlyBrowserReady")
    browser_ready(preflight, session, h1)
    prompt_sha = workflow.digest(PROMPT.encode())
    expected_recovery = {"schema": "rac-stock-omx-product-standard-ralplan-preprompt-recovery-claim/v1", **identity,
        "priorFrontier": frozen, "promptSha256": prompt_sha, "priorClaimSha256": RECOVERY_PRIOR_PINS[CLAIM][1],
        "priorRefusalSha256": RECOVERY_PRIOR_PINS[FAILURE][1], "noPriorAdmission": True, "priorPromptAckSent": False,
        "readOnlyBrowserReady": preflight, "planOnly": True}
    h1.require(recovery_claim == expected_recovery, "standard-ralplan-completed-recovery-claim")
    ready = admission.get("browserReady")
    browser_ready(ready, session, h1)
    expected_admission = {"schema": "rac-stock-omx-product-standard-ralplan-admission/v1", **identity,
        "browserReady": ready, "priorFrontier": frozen, "exactPromptSha256": prompt_sha, "priorCoordinatorExitObserved": True,
        "legacyFifoLocksHeld": True, "priorAdvisoryRawModeAndTrackerArchived": True, "planOnly": True, "prepromptRecovery": True,
        "recoveryClaimSha256": workflow.digest(raw[RECOVERY_CLAIM])}
    h1.require(admission == expected_admission and ready == preflight, "standard-ralplan-completed-admission")
    return ready


# ensure the original coordinator birth has exited; never signal a recycled pid
def retired_coordinator(scope, h1, qualifier):
    observation = qualifier.process_observation(PRIOR_PID, h1)
    h1.require(observation is None or observation["birth"] != PRIOR_BIRTH or observation["state"] in {"Z", "X"},
               "standard-ralplan-recovery-prior-live")
    # reprove every historical fifo inode bound into the original claim
    for name, identity in RECOVERY_PRIOR["fifos"].items():
        h1.require(fifo_identity(scope.subpaths["answers"] / name, h1) == tuple(identity), "standard-ralplan-recovery-fifo")


# lock every retired input channel before the read-only preflight; no signal is sent
def lock_retired_coordinator(scope, h1, qualifier, stack):
    retired_coordinator(scope, h1, qualifier)
    locks = {}
    # keep the exact old exclusive locks through the resumed model gate and terminal proof
    for name, identity in RECOVERY_PRIOR["fifos"].items():
        descriptor = fifo_fd(scope.subpaths["answers"] / name, tuple(identity), h1)
        stack.callback(os.close, descriptor)
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        locks[name] = descriptor
    retired_coordinator(scope, h1, qualifier)
    return locks


# already-held descriptors must remain bound to the original locked channel inodes
def verify_recovery_locks(scope, h1, qualifier, locks):
    retired_coordinator(scope, h1, qualifier)
    h1.require(set(locks) == set(RECOVERY_PRIOR["fifos"]), "standard-ralplan-recovery-fifos")
    # do not reopen or replace old channels after obtaining ownership
    for name, descriptor in locks.items():
        meta = os.fstat(descriptor)
        h1.require((meta.st_dev, meta.st_ino) == tuple(RECOVERY_PRIOR["fifos"][name]), "standard-ralplan-recovery-fifo-drift")


# compare the complete reconstructed frontier and binding against the original one-use claim
def verify_recovery_claim(original, expected, h1):
    h1.require(original == json.loads(json.dumps(expected)), "standard-ralplan-recovery-frontier")


# transfer only the already selected idle coordinator; retain legacy locks until exit
def handoff(scope, h1, recovery, args, prior, verify_frontier, frozen, stack):
    fd = os.pidfd_open(args.prior_coordinator_pid)
    try:
        h1.require(prior_coordinator(scope, h1, recovery, args) == prior, "standard-ralplan-prior-drift")
        h1.require(verify_frontier() == frozen, "standard-ralplan-pre-handoff-drift")
        h1.require(prior_coordinator(scope, h1, recovery, args) == prior, "standard-ralplan-prior-drift")
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        h1.require(bool(poll.poll(int(h1.PRODUCT_STOP_SECONDS * 1000))), "standard-ralplan-prior-exit")
        # hold every consumed input channel against a competing retired-coordinator restart
        for name, identity in prior["fifos"].items():
            lock_fd = fifo_fd(scope.subpaths["answers"] / name, identity, h1)
            stack.callback(os.close, lock_fd)
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        h1.require(verify_frontier() == frozen, "standard-ralplan-post-handoff-drift")
    finally:
        # never send a signal to the original keeper, app, or native agent
        os.close(fd)


# parse only exact native event payloads
def events(rows, kind):
    return [(index, row["payload"], row.get("timestamp")) for index, row in enumerate(rows)
            if row.get("type") == "event_msg" and isinstance(row.get("payload"), dict)
            and row["payload"].get("type") == kind]


# compare native utc timestamps instead of inferring order from persisted plan records
def timestamp(value, h1):
    h1.require(isinstance(value, str) and value.endswith("Z"), "standard-ralplan-time")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


# enumerate actual native tool calls from a single bounded rollout
def tool_calls(rows):
    return [(index, row["payload"], row.get("timestamp")) for index, row in enumerate(rows)
            if row.get("type") == "response_item" and isinstance(row.get("payload"), dict)
            and row["payload"].get("type") in ("function_call", "custom_tool_call")]


# disallow execution lanes, goal tools, and obvious goal workflow shell mutations
def no_execution_tools(rows, h1):
    calls = tool_calls(rows)
    # inspect actual invocations only, never mistake planned steps in text for execution
    for _, call, _ in calls:
        name = call.get("name", "")
        h1.require(isinstance(name, str) and not re.search(
            r"(?:^|[._])(?:create_goal|update_goal|set_goal|clear_goal|thread_goal_set|thread_goal_clear|"
            r"request_user_input|threadGoalSet|threadGoalClear|createGoal|updateGoal)(?:$|[._])", name), "standard-ralplan-unapproved-tool")
        if name == "spawn_agent":
            args = json.loads(call.get("arguments", ""))
            h1.require(args.get("agent_type") in ROLES, "standard-ralplan-unapproved-role")
        command = ""
        # actual code-mode calls can invoke nested shell or goal tools
        if call.get("type") == "custom_tool_call":
            command = call.get("input", "")
        elif name in ("exec", "exec_command", "shell", "shell_command"):
            args = json.loads(call.get("arguments", ""))
            command = args.get("cmd", args.get("command", args.get("code", "")))
        # a direct workflow state call must not start another mode either
        if "state_write" in name and call.get("type") == "function_call":
            command = call.get("arguments", "")
        h1.require(isinstance(command, str) and not re.search(
            r"\bomx\s+(?:ultragoal|autopilot|team|goal)\b|\bcodex\s+goal\b|"
            r"\b(?:create_goal|update_goal|set_goal|clear_goal|thread_goal_set|thread_goal_clear)\s*\(|"
            r"""["']mode["']\s*:\s*["'](?:ultragoal|autopilot|team)["']""", command),
            "standard-ralplan-unapproved-command")
    return [call.get("name") for _, call, _ in calls]


# prove one fresh root turn and its actual typed prompt plus hook activation
def root_turn(rows, owner, skill_path, h1, workflow):
    starts, ends = events(rows, "task_started"), events(rows, "task_complete")
    h1.require(len(starts) == len(ends) == 1 and starts[0][0] < ends[0][0]
               and not events(rows, "turn_aborted") and not events(rows, "task_aborted"), "standard-ralplan-root-turn")
    turn = starts[0][1].get("turn_id")
    h1.require(isinstance(turn, str) and re.fullmatch(workflow.UUID, turn) and turn != ADVISORY_TURN
               and ends[0][1].get("turn_id") == ends[0][1].get("root_turn_id") == turn
               and ends[0][1].get("error") is None and text_bound(ends[0][1].get("last_agent_message")),
               "standard-ralplan-root-terminal")
    inputs = [row[1]["item"].get("content") for row in events(rows, "item_completed")
              if isinstance(row[1].get("item"), dict) and row[1]["item"].get("type") == "UserMessage"]
    h1.require(len(inputs) == 1 and isinstance(inputs[0], list) and len(inputs[0]) == 2, "standard-ralplan-typed-input")
    skill, authored = inputs[0]
    h1.require(skill.get("type") == "skill" and skill.get("name") == "oh-my-codex:ralplan"
               and skill.get("path") == str(skill_path) and authored.get("type") == "text" and authored.get("text") == PROMPT,
               "standard-ralplan-typed-input")
    activation = []
    # require actual hook supplied developer text in this new native turn
    for row in rows:
        message = row.get("payload")
        if row.get("type") != "response_item" or not isinstance(message, dict) or message.get("type") != "message":
            continue
        if message.get("role") == "developer":
            content = "\n".join(part.get("text", "") for part in message.get("content", []) if isinstance(part, dict))
            if ('OMX native UserPromptSubmit detected workflow keyword "$ralplan" -> ralplan.' in content
                    and f".omx/state/sessions/{owner['ownerId']}/ralplan-state.json" in content):
                activation.append(workflow.digest(content.encode()))
    # the native rollout can persist typed skill input without persisting hook additionalContext
    # actual reviewed UserPromptSubmit and Stop trace evidence is required separately
    h1.require(len(activation) <= 1, "standard-ralplan-hook-activation")
    no_execution_tools(rows, h1)
    return turn, activation[0] if activation else None


# identify non-root task events; direct parent history only carries root tasks
def child_owned_event(event):
    own, root = event.get("turn_id"), event.get("root_turn_id")
    return isinstance(own, str) and isinstance(root, str) and own != root


# require actual independent native child identity and its one owned terminal turn
def child_proof(rows, thread, role, turn, workspace, h1, workflow):
    meta = rows[0].get("payload")
    h1.require(rows[0].get("type") == "session_meta" and isinstance(meta, dict)
               and meta.get("id") == thread and meta.get("cwd") == str(workspace)
               and meta.get("forked_from_id") in (None, THREAD), "standard-ralplan-child-meta")
    spawn = meta.get("source", {}).get("subagent", {}).get("thread_spawn")
    h1.require(isinstance(spawn, dict) and spawn.get("parent_thread_id") == THREAD and spawn.get("depth") == 1
               and spawn.get("agent_role") == role, "standard-ralplan-native-role")
    # the child rollout inherits parent's old turns and current root start; those are not child executions
    starts = [row for row in events(rows, "task_started") if child_owned_event(row[1])]
    finishes = [row for row in events(rows, "task_complete") if child_owned_event(row[1])]
    h1.require(len(starts) == len(finishes) == 1 and starts[0][0] < finishes[0][0],
               "standard-ralplan-native-child-terminal")
    own = starts[0][1].get("turn_id")
    h1.require(re.fullmatch(workflow.UUID, own) and starts[0][1].get("root_turn_id") == turn
               and finishes[0][1].get("turn_id") == own and finishes[0][1].get("root_turn_id") == turn
               and finishes[0][1].get("error") is None, "standard-ralplan-native-child-terminal")
    # no other task boundary or abort may occur in the actual child suffix
    suffix = rows[starts[0][0]:]
    h1.require(len(events(suffix, "task_started")) == len(events(suffix, "task_complete")) == 1
               and not events(suffix, "task_aborted") and not events(suffix, "turn_aborted")
               and not tool_calls(rows[finishes[0][0] + 1:]), "standard-ralplan-native-child-terminal")
    # an earlier inherited root abort is not an abort of the selected child
    h1.require(not any(child_owned_event(row[1]) for kind in ("task_aborted", "turn_aborted") for row in events(rows, kind)),
               "standard-ralplan-native-child-terminal")
    final = finishes[0][1].get("last_agent_message")
    h1.require(text_bound(final), "standard-ralplan-child-output")
    names = no_execution_tools(suffix, h1)
    h1.require("spawn_agent" not in names, "standard-ralplan-unexpected-nested-child")
    return {"start": timestamp(starts[0][2], h1), "finish": timestamp(finishes[0][2], h1),
            "final": final, "rolloutSha256": workflow.digest(workflow.exact_json(rows))}


# prove native role calls happened in order and weren't just local labels
def validate_role_sequence(root, children, child_rows, turn, workspace, h1, workflow, ralplan):
    h1.require(ralplan.role_sequence(root, h1) == children and set(children) == set(ROLES)
               and len(set(children.values())) == 3 and not set(children.values()) & set(OLD_CHILDREN.values()),
               "standard-ralplan-native-role-count")
    receipts = {}
    last_finish = None
    # independently bind every native role event to its real child turn and ordered completion
    for role in ROLES:
        proof = child_proof(child_rows[role], children[role], role, turn, workspace, h1, workflow)
        h1.require((last_finish is None or last_finish <= proof["start"]) and proof["start"] <= proof["finish"],
                   "standard-ralplan-native-role-sequence")
        last_finish = proof["finish"]
        receipts[role] = proof
    return receipts


# verify local stock consensus, never claim strict advisory host verification
def verify_mode(mode, owner, turn, paths, children, tracker, h1):
    gate = mode.get("ralplan_consensus_gate")
    handoff_record = mode.get("ralplan_execution_handoff")
    history = mode.get("review_history")
    h1.require(mode.get("mode") == "ralplan" and mode.get("workflow_variant", "standard") == "standard"
               and mode.get("active") is False and mode.get("current_phase") == mode.get("status", "complete") == "complete"
               and mode.get("planning_complete") is True and mode.get("session_id") == owner["ownerId"]
               and mode.get("iteration") == 1 and not {"host_verified", "execution_handoff_authorized", "advisory_generation_id"} & set(mode)
               and isinstance(gate, dict) and gate.get("complete") is True
               and isinstance(handoff_record, dict) and handoff_record.get("authorized") is True
               and handoff_record.get("source") == "user" and handoff_record.get("session_id") == owner["ownerId"]
               and handoff_record.get("review_cycle") == 1,
               "standard-ralplan-local-consensus")
    h1.require(mode.get("turn_id", turn) == turn and mode.get("thread_id", owner["threadId"]) == owner["threadId"]
               and gate.get("sequence") == ["architect-review", "critic-review"]
               and gate.get("required_review_roles") == ["architect", "critic"]
               and gate.get("blocked_reason") is None
               and ("latest_plan_path" not in mode or Path(mode["latest_plan_path"]) in (Path(paths["prd"]), Path(plan_path("prd")))),
               "standard-ralplan-gate")
    completed = timestamp(mode.get("completed_at"), h1)
    h1.require(timestamp(handoff_record.get("authorized_at"), h1) <= completed
               and isinstance(handoff_record.get("reason"), str) and handoff_record["reason"],
               "standard-ralplan-handoff-metadata")
    # the shell start lane need not duplicate the direct runtime's entire history object
    iteration = None
    if history is not None:
        h1.require(isinstance(history, list) and len(history) == 1, "standard-ralplan-history")
        iteration = history[0]
        draft = iteration.get("draft")
        h1.require(iteration.get("iteration") == 1 and isinstance(draft, dict)
                   and draft.get("thread_id") == children["planner"] and draft.get("agent_role") == "planner"
                   and Path(draft.get("planPath", "")) in (Path(paths["prd"]), Path(plan_path("prd"))),
                   "standard-ralplan-draft")
    session = tracker.get("sessions", {}).get(owner["ownerId"], {})
    threads = session.get("threads", {})
    # standard local consensus requires independently completed native reviewers
    for index, role in enumerate(("architect", "critic"), 1):
        review = gate.get(f"ralplan_{role}_review")
        h1.require(isinstance(review, dict) and gate.get(f"{role}_review", review) == review
                   and review.get("review_cycle") == 1 and review.get("sequence_index") == index
                   and review.get("session_id") == owner["ownerId"], "standard-ralplan-review-gate")
        historic = iteration.get(f"{role}_review") if iteration is not None else review
        h1.require(isinstance(historic, dict), "standard-ralplan-review-history")
        # artifact content is independently bound to native child output even if the shell lane omits a path
        for evidence in (review, historic):
            h1.require(evidence.get("agent_role") == role and evidence.get("thread_id") == children[role]
                       and evidence.get("provenance_kind") == "native_subagent" and evidence.get("verdict") == "approve"
                       and ("artifact_path" not in evidence or Path(evidence["artifact_path"]) in
                            (Path(paths[f"{role}-review"]), Path(plan_path(f"{role}-review")))),
                       "standard-ralplan-review-evidence")
        tracked = threads.get(children[role], {})
        h1.require((tracked.get("role") or tracked.get("mode")) == role and tracked.get("kind") == "subagent"
                   and timestamp(tracked.get("completed_at"), h1) <= completed, "standard-ralplan-local-tracker")
    gates = gate.get("qualityGateResults", {})
    h1.require(isinstance(gates, dict) and not any(result.get("verdict") in ("reject", "iterate")
                                                for result in gates.values()), "standard-ralplan-quality-gates")


# reject a replayed or incorrectly settled browser receipt
def browser_ready(row, session, h1):
    keys = {"type", "agentId", "conversationId", "state", "userIds", "nativeChildren", "children",
            "mutationCount", "renderedAgentPanel", "mutationFenceClean", "publicChildInventoryComplete",
            "childInventoryCounts", "missingPublicRoleCounts"}
    h1.require(set(row) == keys and row.get("type") == "standard-ralplan-ready" and row.get("agentId") == AGENT
               and row.get("conversationId") == THREAD and session.safe_state(row.get("state"), AGENT, THREAD)
               and row.get("mutationCount") == 0 and row.get("renderedAgentPanel") is True
               and row.get("mutationFenceClean") is True, "standard-ralplan-browser-ready")
    state = row["state"]
    state_keys = {"agentId", "conversationId", "attention", "settled", "queuedCount", "pendingQuestionCount",
                  "hasVisibleQuestion", "manualInputOnly", "preparing", "reconnect", "latestSettledId", "latestSettledOutcome"}
    h1.require(set(state) == state_keys and state["latestSettledId"] == ADVISORY_TURN + ":settled"
               and state["latestSettledOutcome"] == "done", "standard-ralplan-browser-prior-terminal")
    h1.require(isinstance(row.get("userIds"), list) and 0 < len(row["userIds"]) <= 2000
               and all(isinstance(user, str) and 0 < len(user) <= 128 for user in row["userIds"])
               and len(row["userIds"]) == len(set(row["userIds"])), "standard-ralplan-browser-users")
    children = child_inventory(row.get("nativeChildren"), h1)
    h1.require(children == {thread: role for role, thread in OLD_CHILDREN.items()}, "standard-ralplan-browser-prior-children")
    public_children(row, children, h1)


# bind native direct child identities from the browser's separate inventory
def child_inventory(rows, h1):
    h1.require(isinstance(rows, list) and len(rows) <= 6, "standard-ralplan-browser-children")
    result = {}
    # require every child to belong to this root, not another agent
    for row in rows:
        thread, role = row.get("threadId"), row.get("role")
        h1.require(set(row) == {"threadId", "parentThreadId", "role"} and row.get("parentThreadId") == THREAD and isinstance(thread, str)
                   and re.fullmatch(r"[a-f0-9-]{36}", thread) is not None and role in ROLES and thread not in result,
                   "standard-ralplan-browser-child")
        result[thread] = role
    return result


# verify the public catalog is a well-formed subset of the independently proved private roles
def public_children(receipt, native, h1):
    rows = receipt.get("children")
    h1.require(isinstance(rows, list) and len(rows) <= len(native)
               and all(isinstance(row, dict) and set(row) == {"role", "status", "key"}
                       and row.get("role") in ROLES and row.get("status") in ("idle", "notLoaded")
                       and isinstance(row.get("key"), str) and re.fullmatch(r"[A-Za-z0-9_-]{43}", row["key"])
                       for row in rows)
               and len({row["key"] for row in rows}) == len(rows), "standard-ralplan-browser-public-children")
    # compute the actual role subset rather than trusting browser labels or inventing missing public handles
    role_keys = (*ROLES, "other")
    public_roles = {role: sum(row["role"] == role for row in rows) for role in role_keys}
    native_roles = {role: sum(value == role for value in native.values()) for role in role_keys}
    missing = {role: native_roles[role] - public_roles[role] for role in role_keys}
    h1.require(all(value >= 0 for value in missing.values()), "standard-ralplan-browser-public-role-subset")
    counts = receipt.get("childInventoryCounts")
    h1.require(isinstance(counts, dict) and set(counts) == {"publicCount", "nativeCount", "publicRoles", "nativeRoles"}
               and type(counts.get("publicCount")) is int and counts["publicCount"] == len(rows)
               and type(counts.get("nativeCount")) is int and counts["nativeCount"] == len(native)
               and receipt.get("publicChildInventoryComplete") is (len(rows) == len(native)),
               "standard-ralplan-browser-public-counts")
    # require exact typed counter maps including an explicitly empty other-role bucket
    for observed, expected in ((counts.get("publicRoles"), public_roles), (counts.get("nativeRoles"), native_roles),
                               (receipt.get("missingPublicRoleCounts"), missing)):
        h1.require(isinstance(observed, dict) and set(observed) == set(role_keys)
                   and all(type(observed[role]) is int and observed[role] == expected[role] for role in role_keys),
                   "standard-ralplan-browser-public-role-counts")


# report planning separately from the secondary public catalog result
def planning_catalog_receipt(ready, complete):
    visible = ready["publicChildInventoryComplete"] and complete["publicChildInventoryComplete"]
    return {"planningWorkflowOnly": True, "fullOperatorParityClaimed": False,
            "publicChildInventoryComplete": visible, "publicChildInventoryStatus": "complete" if visible else "failed",
            "publicChildInventoryBefore": ready["childInventoryCounts"],
            "publicChildInventoryAfter": complete["childInventoryCounts"],
            "missingPublicRolesBefore": ready["missingPublicRoleCounts"],
            "missingPublicRolesAfter": complete["missingPublicRoleCounts"],
            **({"publicChildInventoryKnownGap": "stock-global-thread-list-excludes-empty-preview"} if not visible else {})}


# prove one and only one ordinary prompt and exactly three fresh roles
def browser_complete(row, ready, session, h1, workflow):
    h1.require(row.get("type") == "standard-ralplan-complete" and row.get("agentId") == AGENT
               and row.get("conversationId") == THREAD and isinstance(row.get("receipt"), dict),
               "standard-ralplan-browser-complete")
    receipt = row["receipt"]
    h1.require(session.safe_state(receipt.get("state"), AGENT, THREAD) and receipt.get("renderedAgentPanel") is True
               and receipt.get("mutationFenceClean") is True and receipt.get("promptSha256") == workflow.digest(PROMPT.encode())
               and all(type(receipt.get(key)) is int and receipt[key] == value for key, value in
                       {"mutationCount": 1, "ordinaryPromptWrites": 1, "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0}.items()),
               "standard-ralplan-browser-effects")
    return browser_completion_inventory(ready, receipt, h1)


# require the same history increment and actual private roles for either browser observation
def browser_completion_inventory(ready, receipt, h1):
    users = receipt.get("userIds")
    h1.require(isinstance(users, list) and users[:-1] == ready["userIds"] and len(users) == len(ready["userIds"]) + 1
               and users[-1] not in ready["userIds"], "standard-ralplan-browser-fresh-user")
    old, full = child_inventory(ready["nativeChildren"], h1), child_inventory(receipt.get("nativeChildren"), h1)
    new = child_inventory(receipt.get("newChildren"), h1)
    h1.require(not set(old) & set(new) and full == {**old, **new} and sorted(new.values()) == sorted(ROLES),
               "standard-ralplan-browser-new-children")
    public_children(receipt, full, h1)
    return {role: thread for thread, role in new.items()}


# grade only a current zero-write observation, never present it as the lost historical completion receipt
def browser_completed_inspection(row, ready, admission_sha, session, h1, workflow):
    h1.require(set(row) == {"type", "agentId", "conversationId", "receipt"}
               and row.get("type") == "standard-ralplan-completed-inspection"
               and row.get("agentId") == AGENT and row.get("conversationId") == THREAD
               and isinstance(row.get("receipt"), dict), "standard-ralplan-completed-inspection-frame")
    receipt = row["receipt"]
    keys = {"state", "userIds", "nativeChildren", "newChildren", "children", "publicChildInventoryComplete",
            "childInventoryCounts", "missingPublicRoleCounts", "promptSha256", "observationOnly",
            "historicalFinalBrowserReceiptRecovered", "ordinaryPromptWrites", "slashPromptWrites", "questionWrites",
            "closeWrites", "mutationCount", "renderedAgentPanel", "mutationFenceClean", "admissionSha256"}
    h1.require(set(receipt) == keys and session.safe_state(receipt.get("state"), AGENT, THREAD)
               and receipt.get("observationOnly") is True and receipt.get("historicalFinalBrowserReceiptRecovered") is False
               and receipt.get("admissionSha256") == admission_sha and receipt.get("renderedAgentPanel") is True
               and receipt.get("mutationFenceClean") is True and receipt.get("promptSha256") == workflow.digest(PROMPT.encode())
               and all(type(receipt.get(key)) is int and receipt[key] == 0 for key in
                       ("mutationCount", "ordinaryPromptWrites", "slashPromptWrites", "questionWrites", "closeWrites")),
               "standard-ralplan-completed-inspection-effects")
    h1.require(receipt["state"].get("latestSettledId") == COMPLETED_STANDARD_TURN + ":settled"
               and receipt["state"].get("latestSettledOutcome") == "done", "standard-ralplan-completed-inspection-turn")
    children = browser_completion_inventory(ready, receipt, h1)
    return receipt, children


# require the driver's final settled proof after independent grading
def browser_terminal(row, session, h1):
    h1.require(row.get("type") == "standard-ralplan-finished" and row.get("agentId") == AGENT
               and row.get("conversationId") == THREAD and row.get("status") == "complete"
               and row.get("effectUnknown") is False and row.get("mutationFenceClean") is True
               and row.get("renderedAgentPanel") is True and session.safe_state(row.get("state"), AGENT, THREAD)
               and all(type(row.get(key)) is int and row[key] == value for key, value in
                       {"mutationCount": 1, "ordinaryPromptWrites": 1, "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0}.items()),
               "standard-ralplan-browser-terminal")


# inspect-only mode must close its own renderer with no product mutation or model acknowledgement
def browser_inspection_terminal(row, ready, session, h1):
    h1.require(row.get("type") == "standard-ralplan-finished" and row.get("agentId") == AGENT
               and row.get("conversationId") == THREAD and row.get("status") == "complete"
               and row.get("effectUnknown") is False and row.get("mutationFenceClean") is True
               and row.get("renderedAgentPanel") is True and row.get("state") == ready.get("state")
               and session.safe_state(row.get("state"), AGENT, THREAD)
               and all(type(row.get(key)) is int and row[key] == 0 for key in
                       ("mutationCount", "ordinaryPromptWrites", "slashPromptWrites", "questionWrites", "closeWrites")),
               "standard-ralplan-readonly-inspection-terminal")


# distinguish bounded multiline native output from identifier validation
def text_bound(value):
    return isinstance(value, str) and 0 < len(value.encode()) <= 128 * 1024 and bool(value.strip())


class FrameReader:
    """Read bounded private browser frames, preserving any coalesced next frame."""

    # initialize one buffer for the whole browser phase
    def __init__(self, stream, h1):
        self.stream = stream
        self.h1 = h1
        self.raw = bytearray()

    # bound only machine readiness or model settlement
    def read(self, seconds):
        deadline = time.monotonic() + seconds
        # preserve partial reads and coalesced complete lines
        while b"\n" not in self.raw:
            remaining = deadline - time.monotonic()
            self.h1.require(remaining > 0 and bool(select.select([self.stream], [], [], remaining)[0]),
                            "standard-ralplan-browser-time")
            chunk = os.read(self.stream.fileno(), 65537 - len(self.raw))
            self.h1.require(bool(chunk), "standard-ralplan-browser-frame")
            self.raw.extend(chunk)
            self.h1.require(len(self.raw) <= 65536, "standard-ralplan-browser-frame")
        line, _, tail = self.raw.partition(b"\n")
        self.raw = bytearray(tail)
        row = json.loads(line)
        self.h1.require(isinstance(row, dict), "standard-ralplan-browser-frame")
        return row

OLD_PINS = {
    OLD_PROOF: (1909, "783c5a0850f9941a95af289e23d30d2fc88f40b9b57ac2f896d9e18dafbdb77d"),
    OLD_EVENTS: (2483, "39f34870a606ebf8ec5a25b88129aa649e253050f640b58f0b6dc090936400b2"),
    "product-lifecycle-initial.jsonl": (3476, "0081355c785e78f658872bf15d10d9c7664423b98bad3765bedd5a4f7eb9dfac"),
}
TRACE_NAME = "product-lifecycle-initial.jsonl"


# verify the old bytes before including them in a new claim
def pinned(path, size, sha, scope, h1, workflow):
    raw = workflow.artifact_bytes(path, scope.root, h1, 65536)
    h1.require((len(raw), workflow.digest(raw)) == (size, sha), "standard-ralplan-prior-byte-pin")
    return raw


# verify the prior failed advisory's append-only terminal projection from its actual disk evidence
def prior_advisory(scope, state, old_mode, h1, workflow):
    mode = json.loads(old_mode)
    # shell bootstrap can omit generic turn_id; closeout publishes its exact closing turn instead
    h1.require(mode.get("workflow_variant") == "advisory" and mode.get("active") is False
               and mode.get("current_phase") == "failed" and mode.get("status") == "failed"
               and mode.get("error") == "ralplan_advisory_tracker_evidence_invalid"
               and mode.get("session_id") == OWNER and mode.get("thread_id") == THREAD
               and mode.get("advisory_closing_turn_id") == ADVISORY_TURN
               and mode.get("turn_id") in (None, ADVISORY_TURN)
               and mode.get("planning_complete") is False and mode.get("host_verified") is False
               and mode.get("execution_handoff_authorized") is False
               and mode.get("ralplan_consensus_gate", {}).get("complete") is False,
               "standard-ralplan-prior-advisory-failed")
    root = state / "ralplan-advisory"
    pointer = workflow.read_json(root / "current.json", scope.root, h1)
    generation = pointer.get("generation_id")
    h1.require(isinstance(generation, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", generation)
               and generation == mode.get("advisory_generation_id"), "standard-ralplan-prior-generation")
    directory = root / generation
    files = [root / "current.json", *(directory / filename for filename in (
        "activation.json", "fence.json", "fence-event-0001.json", "closeout-journal.json"))]
    raw = {path: workflow.artifact_bytes(path, scope.root, h1, 65536) for path in files}
    _, activation, base, terminal, journal = [json.loads(raw[path]) for path in files]
    h1.require(activation.get("generation_id") == generation and activation.get("session_id") == OWNER
               and activation.get("activation_turn_id") == ADVISORY_TURN and activation.get("root_thread_id") == THREAD
               and base.get("generation_id") == generation and base.get("session_id") == OWNER
               and base.get("root_thread_id") == THREAD and base.get("activation_turn_id") == ADVISORY_TURN
               and base.get("closing_turn_id") == ADVISORY_TURN
               and base.get("state") == "pending_closeout" and base.get("sequence") == 0
               and terminal.get("state") == "abandoned" and terminal.get("sequence") == 1
               and terminal.get("outcome") == "failed" and terminal.get("integrity_status") == "proven"
               and terminal.get("previous_event_sha256") == workflow.digest(workflow.exact_json(base) + b"\n")
               and set(directory.glob("fence-event-*.json")) == {files[3]}, "standard-ralplan-prior-terminal-fence")
    inherited = ("schema_version", "generation_id", "predecessor_generation_id", "canonical_cwd", "session_id", "root_thread_id",
                 "activation_turn_id", "created_at", "closing_turn_id", "iteration", "activation_prompt_sha256", "iteration_id",
                 "plan_manifest_sha256", "architect_review_sha256", "critic_review_sha256", "evidence_bundle_sha256")
    h1.require(all(terminal.get(key) == base.get(key) for key in inherited)
               and journal.get("generation_id") == generation and journal.get("phase") == "committed"
               and journal.get("outcome") == "failed" and journal.get("integrity_status") == "proven"
               and journal.get("evidence_bundle_sha256") == terminal.get("evidence_bundle_sha256"),
               "standard-ralplan-prior-failure-binding")
    return raw


# reject a new execution artifact or change to any non-planning workspace file
def nonplanning_files(scope, h1, workflow):
    workspace = scope.subpaths["workspace"]
    files = {}
    # the private qualification workspace is tiny; don't follow directory links
    for root, dirs, names in os.walk(workspace, followlinks=False):
        directory = Path(root)
        if directory == workspace:
            dirs[:] = [name for name in dirs if name != ".omx"]
        for name in dirs + names:
            path = directory / name
            meta = path.lstat()
            h1.require(not stat.S_ISLNK(meta.st_mode) and (stat.S_ISREG(meta.st_mode) or stat.S_ISDIR(meta.st_mode)),
                       "standard-ralplan-workspace-nonplanning")
            if stat.S_ISREG(meta.st_mode):
                files[str(path.relative_to(workspace))] = workflow.digest(workflow.artifact_bytes(path, scope.root, h1, 65536))
            else:
                # empty directories are also effects outside planning
                files[str(path.relative_to(workspace))] = "directory"
            h1.require(len(files) <= 128, "standard-ralplan-workspace-bound")
    h1.require(not os.path.lexists(workspace / "qualification.txt"), "standard-ralplan-implementation")
    return files


# detect any execution mode artifacts, without modifying hidden goal state
def goal_artifacts(scope, base, state, h1, workflow):
    artifacts = {}
    # inspect only known private workflow and goal storage coordinates
    for directory in (scope.subpaths["workspace"] / ".omx", base / ".omx", base / ".omx/state", state):
        for glob in ("ultragoal", "ultragoal-state.json", "autopilot-state.json", "team-state.json", "goals.json", "ledger.jsonl", "goal-state.json"):
            path = directory / glob
            h1.require(not os.path.lexists(path), "standard-ralplan-unapproved-goal-artifact")
    db = scope.subpaths["codexHome"] / "goals_1.sqlite"
    wal, shm = db.with_name(db.name + "-wal"), db.with_name(db.name + "-shm")
    present_wal = os.path.lexists(wal)
    # without WAL, immutable read-only access cannot create SQLite sidecars
    for path in (db, wal, shm):
        if path == db or os.path.lexists(path):
            meta = path.lstat()
            h1.require(path.resolve(strict=True) == path and stat.S_ISREG(meta.st_mode) and meta.st_uid == os.getuid()
                       and meta.st_nlink == 1 and not meta.st_mode & 0o022 and meta.st_size <= 8 * 1024 * 1024,
                       "standard-ralplan-goal-db-file")
    # only an existing shared-memory sidecar permits a read-only WAL snapshot
    h1.require(not present_wal or os.path.lexists(shm), "standard-ralplan-goal-db-wal")
    suffix = "?mode=ro" if present_wal else "?mode=ro&immutable=1"
    with contextlib.closing(sqlite3.connect(db.as_uri() + suffix, uri=True, timeout=1)) as connection:
        connection.execute("PRAGMA query_only=ON")
        connection.execute("BEGIN")
        artifacts["threadGoals"] = connection.execute("SELECT COUNT(*) FROM thread_goals").fetchone()[0]
        artifacts["continuationDeferrals"] = connection.execute("SELECT COUNT(*) FROM thread_goal_continuation_deferrals").fetchone()[0]
    h1.require(all(count == 0 for count in artifacts.values()) and (present_wal or not os.path.lexists(wal)),
               "standard-ralplan-unapproved-native-goal")
    return artifacts


# bind the existing root rollout to its exact physical bytes rather than reconstructed JSON
def root_rollout_bytes(scope, h1, workflow):
    paths = []
    # require a unique actual private native transcript
    for folder in ("sessions", "archived_sessions"):
        directory = scope.subpaths["codexHome"] / folder
        if directory.exists():
            workflow.canonical_under(directory, scope.root, h1)
            paths.extend(directory.rglob(f"rollout-*-{THREAD}.jsonl"))
    h1.require(len(paths) == 1, "standard-ralplan-rollout")
    return workflow.artifact_bytes(paths[0], scope.root, h1, 8 * 1024 * 1024)


# actual approved hook trace is mandatory even when developer additionalContext was not stored
def native_hook_proof(scope, hooks, suffix, turn, activation, h1, workflow):
    h1.require(suffix and all(row.get("threadId") == THREAD and row.get("turnId") == turn for row in suffix),
               "standard-ralplan-extra-native-turn")
    workflow.phase_hooks(suffix, scope, hooks, THREAD, turn, h1, True)
    return {"approvedNativeHookTraceComplete": True, "nativeHookTraceRowsSha256": workflow.digest(workflow.exact_json(suffix)),
            "nativeHookAdditionalContextRecorded": activation is not None,
            **({"nativeActivationSha256": activation} if activation is not None else {})}


# identify the actual recorded stock runtime API invocation without relying on private output text
def stock_runtime_invocation(rows, runtime_path):
    # actual custom exec invocation imported the installed helper and called it with real native role results
    for _, call, _ in tool_calls(rows):
        value = call.get("input") if call.get("type") == "custom_tool_call" else call.get("arguments")
        if (isinstance(value, str) and str(runtime_path) in value
                and re.search(r"\bimport\s*\{\s*runRalplanConsensus\s*\}\s*from\b", value)
                and re.search(r"\brunRalplanConsensus\s*\(", value)):
            return True
    return False


# independently grade the new standard planning result at the current state
def verify_native_result(scope, record, hooks, ready, observation, children, baseline, h1, workflow, ralplan, verify_live):
    h1.require(verify_live(), "standard-ralplan-live-frontier")
    base, state, owner = workflow.state_scope(scope, record, h1)
    raw = root_rollout_bytes(scope, h1, workflow)
    h1.require(len(raw) > baseline["rolloutBytes"] and workflow.digest(raw[:baseline["rolloutBytes"]]) == baseline["rolloutRawDigest"],
               "standard-ralplan-raw-rollout-prefix")
    rows = [json.loads(line) for line in raw.splitlines()]
    count = baseline["rolloutCount"]
    h1.require(len(rows) > count and h1.digest_json(rows[:count]) == baseline["rolloutDigest"], "standard-ralplan-rollout-prefix")
    phase = rows[count:]
    skill = scope.subpaths["codexHome"] / "plugins/cache/oh-my-codex-local/oh-my-codex" / scope.provenance.omx_version / "skills/ralplan/SKILL.md"
    turn, activation = root_turn(phase, owner, skill, h1, workflow)
    h1.require(observation["state"].get("latestSettledId") == turn + ":settled"
               and observation["state"].get("latestSettledOutcome") == "done", "standard-ralplan-browser-native-terminal")
    child_rows = {role: ralplan.rollout(scope, thread, h1, workflow) for role, thread in children.items()}
    roles = validate_role_sequence(phase, children, child_rows, turn, scope.subpaths["workspace"], h1, workflow, ralplan)
    mode = workflow.read_json(state / "ralplan-state.json", scope.root, h1)
    tracker = workflow.read_json(base / ".omx/state/subagent-tracking.json", scope.root, h1)
    paths = {kind: str(scope.subpaths["workspace"] / plan_path(kind)) for kind in OLD_ARTIFACTS}
    artifacts = {kind: workflow.artifact_bytes(Path(path), scope.root, h1) for kind, path in paths.items()}
    verify_mode(mode, owner, turn, paths, children, tracker, h1)
    h1.require(roles["critic"]["finish"] <= timestamp(events(phase, "task_complete")[0][2], h1),
               "standard-ralplan-consensus-before-terminal")
    # compare the actual terminal reviewer text with independently read planning artifacts
    for role in ("architect", "critic"):
        final = roles[role]["final"]
        h1.require(final.encode() == artifacts[f"{role}-review"]
                   and re.search(r"\bAPPROVE\b", final, re.IGNORECASE), "standard-ralplan-review-artifact")
    h1.require(all(artifacts.values()) and all(b"qualification.txt" in artifacts[kind] for kind in ("prd", "test-spec")),
               "standard-ralplan-plan-artifact")
    hook_proof = native_hook_proof(scope, hooks, workflow.trace_rows(scope, h1)[baseline["traceCount"]:], turn, activation, h1, workflow)
    # stock local handoff metadata is recorded, never actually consumed or claimed as host authority
    return {"workflow": "ralplan-standard", "genuineActivation": True, "nativeRoleSequence": list(ROLES),
            **planning_catalog_receipt(ready, observation),
            "nativeRoleThreadDigests": {role: workflow.digest(thread.encode()) for role, thread in children.items()},
            "nativeRoleRolloutDigests": {role: proof["rolloutSha256"] for role, proof in roles.items()},
            "nativeTerminalTurn": True, "turnId": turn, **hook_proof,
            "nativeTypedSkillPromptSha256": workflow.digest(PROMPT.encode()), "nativeOrdinaryUserTurns": 1,
            "stockRuntimeApiInvocation": stock_runtime_invocation(phase, scope.provenance.omx_package_root / "dist/ralplan/runtime.js"),
            "localConsensusComplete": True, "hostConsensusClaimed": False, "strictAdvisoryQualified": False,
            "stockHandoffMetadataAuthorized": True, "handoffConsumed": False, "goalToolCalls": 0,
            "nativeGoalRows": 0, "nativeGoalContinuationDeferrals": 0, "qualificationFileAbsent": True,
            "planningArtifacts": {kind: workflow.digest(raw) for kind, raw in artifacts.items()},
            "controllerRecoveryQualified": False, "priorAdvisoryFailurePreserved": True}


# the original live browser proof includes its actual witnessed write count
def verify_result(scope, record, hooks, ready, complete, baseline, h1, workflow, ralplan, session, verify_live):
    children = browser_complete(complete, ready, session, h1, workflow)
    proof = verify_native_result(scope, record, hooks, ready, complete["receipt"], children, baseline, h1,
                                 workflow, ralplan, verify_live)
    return {**proof, "ordinaryPromptWrites": 1, "slashPromptWrites": 0, "questionWrites": 0, "closeWrites": 0,
            "outsidePlanningWorkspaceUnchanged": True, "historicalFinalBrowserReceiptRecovered": True}


# preserve bounded fixed browser protocol observations even when its initial ready check refuses
def browser_diagnostic(row):
    kinds = {"standard-ralplan-ready", "standard-ralplan-finished", "standard-ralplan-refused", "standard-ralplan-blocked", "standard-ralplan-completed-inspection"}
    kind = row.get("type")
    result = {"frameType": kind if isinstance(kind, str) and kind in kinds else "unknown"}
    gate = row.get("gate")
    # only fixed machine-stage strings from this reviewed browser protocol may escape
    allowed = {"standard-ralplan-" + name for name in (
        "arguments", "target", "browser", "signed-session", "ready", "ready-panel", "ready-state", "ready-inventory",
        "ready-state-repeat", "ready-fence", "ready-park", "ready-frame", "baseline-drift", "baseline-prompt-replayed",
        "baseline-unsettled", "browser-cleanup-close", "browser-cleanup-park", "dashboard-first-read", "dashboard-last-read",
        "fence", "fence-body", "fence-mutation", "fence-origin", "fence-socket", "history-bound", "history-shape",
        "native-child-binding", "native-inventory-read", "native-rollout-count", "native-rollout-file", "native-rollout-filename",
        "native-rollout-identity", "native-root-absent", "native-root-binding", "owner-child-capability", "owner-goal-present",
        "owner-mode", "owner-mode-pending", "owner-not-idle", "owner-projection", "public-child-duplicate", "public-child-identity",
        "public-child-unsettled", "public-children-read", "public-children-shape", "public-native-count", "public-native-roles",
        "queue-read", "session-drift", "session-identity", "session-read", "terminal-identities", "transcript-read",
        "unexpected-question", "user-identities", "question-agent-navigation", "question-agent-origin", "question-agent-panel",
        "question-browser-park", "question-dashboard-outage", "question-manual-input", "question-panel-agent-not-rendered",
        "question-panel-dashboard-agent-missing", "question-panel-dashboard-http", "question-panel-dashboard-missing",
        "question-panel-hidden", "question-panel-javascript", "question-panel-multiple", "question-panel-transcript",
        "supervisor", "readmission-target", "readmission-panel", "readmission-state", "readmission-inventory", "readmission-fence",
        "prompt", "terminal", "native-children", "verification", "completed-admission", "completed-history",
        "completed-terminal", "completed-unsettled", "completed-state", "completed-panel", "completed-inventory",
        "completed-revalidate", "completed-park", "completed-frame")}
    if isinstance(gate, str) and gate in allowed:
        result["browserGate"] = gate
    # this one count-mismatch diagnostic may include only finite role counters, never child identities
    counts = row.get("childInventoryCounts")
    if gate == "standard-ralplan-public-native-count" and isinstance(counts, dict) and set(counts) == {
        "publicCount", "nativeCount", "publicRoles", "nativeRoles"
    }:
        public, native = counts["publicCount"], counts["nativeCount"]
        role_keys = {*ROLES, "other"}
        # require exact nonnegative counts and consistent totals; discard the whole diagnostic on malformed metadata
        if type(public) is int and type(native) is int and 0 <= public <= 32 and 0 <= native <= 32 and public != native:
            inventories = ((counts["publicRoles"], public), (counts["nativeRoles"], native))
            if all(isinstance(roles, dict) and set(roles) == role_keys
                   and all(type(value) is int and 0 <= value <= total for value in roles.values())
                   and sum(roles.values()) == total for roles, total in inventories):
                result["childInventoryCounts"] = {"publicCount": public, "nativeCount": native,
                    "publicRoles": {role: counts["publicRoles"][role] for role in (*ROLES, "other")},
                    "nativeRoles": {role: counts["nativeRoles"][role] for role in (*ROLES, "other")}}
    http_status = row.get("httpStatus")
    if type(http_status) is int and 100 <= http_status <= 599:
        result["httpStatus"] = http_status
    status = row.get("status")
    if status in ("complete", "failed", "unsafe"):
        result["browserStatus"] = status
    result["statePresent"] = isinstance(row.get("state"), dict)
    for key in ("renderedAgentPanel", "mutationFenceClean", "effectUnknown"):
        if type(row.get(key)) is bool:
            result[key] = row[key]
    for key in ("mutationCount", "ordinaryPromptWrites", "slashPromptWrites", "questionWrites", "closeWrites"):
        if type(row.get(key)) is int and 0 <= row[key] <= 24:
            result[key] = row[key]
    return result


# run the single fixed browser driver; no arbitrary caller command or human response path
def run_browser(scope, paths, capture, record, hooks, baseline, h1, wrapper, workflow, ralplan, session, wire,
                verify_frontier, verify_live, frozen, publish, *, inspect_only=False, completed_ready=None, admission_sha=None):
    source = REPO / "apps/web/e2e/stock-omx-product-standard-ralplan-browser.mjs"
    h1.require(source.is_file() and wrapper.path_is_readonly(source), "standard-ralplan-browser-readonly")
    argv = [str(scope.provenance.node_entrypoint), str(source), "--base-url", capture["baseUrl"],
            "--profile-path", str(scope.subpaths["browser"])]
    # inspection is a closed no-mutation driver mode, never a caller-selected command
    completed_inspection = completed_ready is not None
    h1.require(not (inspect_only and completed_inspection), "standard-ralplan-inspection-selection")
    if inspect_only:
        argv.append("--inspect-ready-only")
    if completed_inspection:
        argv.append("--inspect-completed-only")
    child = subprocess.Popen(argv, cwd=scope.root, env=h1.browser_environment(scope, paths),
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             start_new_session=True, close_fds=True, bufsize=0)
    stderr = wrapper.BoundedCollector(child.stderr)
    reader = FrameReader(child.stdout, h1)
    try:
        ready = reader.read(120)
        if completed_inspection:
            # current read-only observation does not require and must never receive a new browser acknowledgement
            try:
                receipt, children = browser_completed_inspection(ready, completed_ready, admission_sha, session, h1, workflow)
                terminal = reader.read(120)
                browser_inspection_terminal(terminal, {"state": receipt["state"]}, session, h1)
            except Exception as error:
                error.browser_observation = browser_diagnostic(ready)
                raise
            h1.require(child.wait(timeout=30) == 0 and not reader.raw and not child.stdout.read(1),
                       "standard-ralplan-completed-inspection-exit")
            h1.require(verify_frontier() == frozen, "standard-ralplan-completed-inspection-frontier")
            return receipt, children
        try:
            browser_ready(ready, session, h1)
        except Exception as error:
            # retain only bounded machine diagnostics, not raw state or transcript data
            error.browser_observation = browser_diagnostic(ready)
            raise
        h1.require(verify_frontier() == frozen, "standard-ralplan-browser-admission-drift")
        if inspect_only:
            terminal = reader.read(120)
            try:
                browser_inspection_terminal(terminal, ready, session, h1)
            except Exception as error:
                error.browser_observation = browser_diagnostic(terminal)
                raise
            h1.require(child.wait(timeout=30) == 0 and not reader.raw and not child.stdout.read(1),
                       "standard-ralplan-inspection-exit")
            h1.require(verify_frontier() == frozen, "standard-ralplan-inspection-frontier")
            return ready
        publish({"browserReady": ready, "priorFrontier": frozen, "exactPromptSha256": workflow.digest(PROMPT.encode())})
        h1.require(verify_frontier() == frozen, "standard-ralplan-browser-admission-drift")
        wire.send(child.stdin, {"type": "standard-ralplan-ready-verified"}, h1)
        complete = reader.read(MACHINE_SECONDS)
        if complete.get("type") == "standard-ralplan-blocked":
            # preserve an actual new question without answering, canceling or defaulting
            h1.require(complete.get("agentId") == AGENT and complete.get("conversationId") == THREAD
                       and session.pending_state(complete.get("state"), AGENT, THREAD)
                       and complete.get("gate") == "standard-ralplan-unexpected-question",
                       "standard-ralplan-browser-question-proof")
            failure = h1.ProductHarnessFailure("standard-ralplan-unexpected-question")
            failure.pending_observation = {"state": complete["state"], "ordinaryPromptWrites": complete.get("ordinaryPromptWrites"),
                                           "mutationCount": complete.get("mutationCount"), "notAnswered": True}
            raise failure
        if complete.get("type") == "standard-ralplan-finished" and complete.get("status") != "complete":
            gate = complete.get("gate")
            h1.require(False, gate if isinstance(gate, str) and re.fullmatch(r"standard-ralplan-[a-z0-9-]{1,80}", gate) else "standard-ralplan-browser-refused")
        proof = verify_result(scope, record, hooks, ready, complete, baseline, h1, workflow, ralplan, session, verify_live)
        wire.send(child.stdin, {"type": "standard-ralplan-verified"}, h1)
        terminal = reader.read(120)
        browser_terminal(terminal, session, h1)
        h1.require(terminal["state"] == complete["receipt"]["state"], "standard-ralplan-browser-terminal-drift")
        h1.require(child.wait(timeout=30) == 0 and not reader.raw and not child.stdout.read(1),
                   "standard-ralplan-browser-exit")
        h1.require(verify_result(scope, record, hooks, ready, complete, baseline, h1, workflow, ralplan, session, verify_live) == proof,
                   "standard-ralplan-terminal-proof-drift")
        return proof
    except BaseException:
        # never answer a question or treat failed verification as a new model authorization
        if not inspect_only and not completed_inspection and child.poll() is None:
            try:
                wire.send(child.stdin, {"type": "standard-ralplan-refused"}, h1)
            except (OSError, ValueError):
                pass
        raise
    finally:
        # close only our own browser test process, never an existing keeper or native holder
        child.stdin.close()
        try:
            child.wait(timeout=30)
        except subprocess.TimeoutExpired:
            child.terminate()
            child.wait(timeout=30)
        _, overflow = stderr.finish()
        h1.require(not overflow, "standard-ralplan-browser-diagnostics-bound")
        child.stdout.close()


# expose only fixed exception categories and an own-source line for an unexpected refusal
def private_diagnostic(error):
    allowed = {"AttributeError", "AssertionError", "BlockingIOError", "BrokenPipeError", "CalledProcessError",
               "DatabaseError", "FileExistsError", "FileNotFoundError", "IndexError", "IntegrityError",
               "IsADirectoryError", "JSONDecodeError", "KeyError", "NotADirectoryError", "OperationalError",
               "OSError", "OverflowError", "PermissionError", "RuntimeError", "TimeoutError", "TimeoutExpired",
               "TypeError", "UnicodeDecodeError", "ValueError"}
    kind = type(error).__name__
    frame = error.__traceback__
    source_line = None
    # traverse metadata only; never format traceback text, filenames, error values, or locals
    while frame is not None:
        if frame.tb_frame.f_code.co_filename == __file__:
            source_line = frame.tb_lineno
        frame = frame.tb_next
    return {"exceptionKind": kind if kind in allowed else "unknown",
            "sourceLine": source_line if type(source_line) is int and 0 < source_line <= 10000 else None}


# admit the exact already authenticated private fixture and run once, or inspect without effects
def main():
    spec = importlib.util.spec_from_file_location("standard_ralplan_wire", REPO / "scripts/verify-stock-omx-product-real-provider.py")
    wire = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wire)
    load = wire.load
    h1 = load("standard_ralplan_h1", "verify-stock-omx-product-harness.py")
    activation = load("standard_ralplan_activation", "verify-stock-omx-product-activation.py")
    bootstrap = load("standard_ralplan_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = load("standard_ralplan_profile", "verify-stock-omx-product-profile.py")
    auth = load("standard_ralplan_auth", "verify-stock-omx-product-auth.py")
    real = load("standard_ralplan_real", "verify-stock-omx-real-provider.py")
    recovery = load("standard_ralplan_recovery", "verify-stock-omx-product-retained-recovery.py")
    qualifier = load("standard_ralplan_qualifier", "verify-stock-omx-product-runtime-requalification.py")
    session = load("standard_ralplan_session", "verify-stock-omx-product-session.py")
    pending = load("standard_ralplan_pending", "verify-stock-omx-product-pending-interview.py")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true")
    mode_options = parser.add_mutually_exclusive_group()
    mode_options.add_argument("--resume-before-prompt", action="store_true")
    mode_options.add_argument("--verify-completed-turn", action="store_true")
    # caller can provide only the existing scope and exact selected process coordinates
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin", "controller-birth", "prior-coordinator-birth"):
        parser.add_argument("--" + name, required=True)
    for name in ("supervisor-pid", "supervisor-birth", "controller-pid", "prior-coordinator-pid"):
        parser.add_argument("--" + name, type=int, required=True)
    args = parser.parse_args()
    wrapper = bootstrap.load_wrapper()
    claimed = False
    scope = None
    try:
        scope = wrapper.validate_retained_scope(args, args.supervisor_pid, args.supervisor_birth)
        validate_coordinates(args, scope, h1)
        h1.require(scope.provenance.readonly and wrapper.path_is_readonly(Path(__file__)), "standard-ralplan-readonly-source")
        unused(scope, h1, args.resume_before_prompt, args.verify_completed_turn)
        _, _, _, workflow, ralplan = session.source_modules(load, wrapper, h1)
        home, codex, workspace, state_root, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("stock-product-standard-ralplan", home, codex, workspace, state_root, tmp, None, None, {})
        capture = recovery.capture_controller(scope, paths, wrapper, h1, args.controller_pid, args.controller_birth)
        recovery_raw, original_claim = {}, None
        if args.resume_before_prompt or args.verify_completed_turn:
            recovery_raw, original_claim = recovery_receipts(scope, h1, workflow)
            if args.verify_completed_turn:
                recovery_raw.update(completed_receipts(scope, h1, workflow))
            retired_coordinator(scope, h1, qualifier)
            prior = RECOVERY_PRIOR
        else:
            prior = prior_coordinator(scope, h1, recovery, args)
        keeper = pending.check_context(scope, h1, recovery, args, capture, {"T"})
        target = capture["target"]
        h1.require(target["agentId"] == AGENT and target["conversationId"] == THREAD, "standard-ralplan-target")
        record = wire.owner_record(scope, wrapper, h1, retired=False)
        owner = record["owner"]
        h1.require(owner.get("ownerId") == OWNER and owner.get("threadId") == THREAD
                   and record.get("rootId") == "root-3c803422-f976-403b-8829-5c6045e0ea72"
                   and owner.get("wrapper", {}).get("pid") == 1961 and owner.get("child", {}).get("pid") == 1999,
                   "standard-ralplan-exact-owner")
        native = wire.retained_native_proof(scope, h1, record, target)
        reviewed = qualifier.receipt(scope, h1, "product-activation-expected-hooks.json")
        hooks = reviewed["hooks"]
        h1.require(reviewed.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST and len(hooks) == 10,
                   "standard-ralplan-approved-hooks")
        trust = activation.verify_native_trust(codex, hooks, h1)
        config = h1.sha256_file(codex / "config.toml")
        cache = codex / "plugins/cache/oh-my-codex-local/oh-my-codex" / scope.provenance.omx_version
        bundle = profile.plugin_bundle_hash(cache)
        artifact = json.loads((REPO / "docs/native-omx-stock-product-profile-review.json").read_text())
        assets = artifact["review"]["assets"]
        h1.require(bootstrap.review_digest(artifact["review"]) == activation.APPROVED_REVIEW_DIGEST == artifact["reviewDigest"]
                   and profile.portable_hook_review(hooks, bundle) == artifact["review"]["hooks"], "standard-ralplan-approved-review")
        auth_path = scope.subpaths["evidence"] / "product-auth-result.json"
        auth_result = qualifier.stable_file(auth_path, h1, 4096)
        auth.verify_result(auth.read_frame(auth_path, wrapper, h1), THREAD, h1)
        provision_name = "product-fresh-native-runtime-provisioned.json"
        provision = qualifier.receipt(scope, h1, provision_name)
        h1.require(provision == {"schema": "rac-stock-omx-fresh-native-runtime-provision/v1", "nonce": scope.nonce,
                   "approvedReviewDigest": activation.APPROVED_REVIEW_DIGEST, "sha256": qualifier.RUNTIME_SHA256,
                   "bytes": qualifier.RUNTIME_BYTES, "relativePath": qualifier.RUNTIME_PATH, "verifiedResolver": True,
                   "schemaProbePassed": True, "leaseProbePassed": True, "stockPublisher": True,
                   "modelRequests": 0, "credentialReads": 0}, "standard-ralplan-runtime-provision")
        base, state, _ = workflow.state_scope(scope, record, h1)
        evidence = scope.subpaths["evidence"]
        mode_path, tracker_path = state / "ralplan-state.json", base / ".omx/state/subagent-tracking.json"
        if args.verify_completed_turn:
            # original mode/tracker can now only be recovered from their pre-model immutable archive
            old_mode, old_tracker = recovery_raw[ARCHIVE_MODE], recovery_raw[ARCHIVE_TRACKER]
        else:
            old_mode = pinned(mode_path, 7145, OLD_MODE_SHA, scope, h1, workflow)
            old_tracker = pinned(tracker_path, 2652, OLD_TRACKER_SHA, scope, h1, workflow)
        prior_files = prior_advisory(scope, state, old_mode, h1, workflow)
        old_evidence = {name: pinned(evidence / name, size, digest, scope, h1, workflow)
                        for name, (size, digest) in OLD_PINS.items() if name != TRACE_NAME}
        completed_trace = None
        if args.verify_completed_turn:
            # exact already-observed full trace and immutable prior physical prefix
            completed_trace = pinned(evidence / TRACE_NAME, *COMPLETED_TRACE_PIN, scope, h1, workflow)
            size, digest = OLD_PINS[TRACE_NAME]
            prior_trace = completed_trace[:size]
            h1.require(len(prior_trace) == size and workflow.digest(prior_trace) == digest,
                       "standard-ralplan-completed-prior-trace")
            prior_files[mode_path] = pinned(mode_path, *COMPLETED_MODE_PIN, scope, h1, workflow)
            prior_files[tracker_path] = pinned(tracker_path, *COMPLETED_TRACKER_PIN, scope, h1, workflow)
        else:
            prior_trace = pinned(evidence / TRACE_NAME, *OLD_PINS[TRACE_NAME], scope, h1, workflow)
        old_evidence.update(recovery_raw)
        if args.resume_before_prompt or args.verify_completed_turn:
            h1.require(recovery_raw[ARCHIVE_MODE] == old_mode and recovery_raw[ARCHIVE_TRACKER] == old_tracker,
                       "standard-ralplan-recovery-archive")
        completed = json.loads(old_evidence[OLD_PROOF])
        interview = completed["receipt"]
        h1.require(completed.get("nonce") == NONCE and completed.get("agentId") == AGENT and completed.get("conversationId") == THREAD
                   and completed.get("originalTurnId") == pending.TURN and completed.get("recoveredNativeRounds") == 2
                   and completed.get("originalFailuresPreserved") is True
                   and interview.get("genuineActivation") is True and interview.get("journalResolved") is True,
                   "standard-ralplan-prior-interview")
        spec_path = workspace / ".omx/specs/deep-interview-qualification-marker-native-runtime.md"
        accepted_spec = workflow.artifact_bytes(spec_path, scope.root, h1)
        h1.require(workflow.digest(accepted_spec) == interview.get("specSha256"), "standard-ralplan-interview-spec")
        prior_files[spec_path] = accepted_spec
        # preserve every prior reviewed artifact and require all four new names unused
        for kind, digest in OLD_ARTIFACTS.items():
            path = workspace / plan_path(kind, old=True)
            raw = workflow.artifact_bytes(path, scope.root, h1)
            h1.require(workflow.digest(raw) == digest, "standard-ralplan-prior-artifact")
            prior_files[path] = raw
            current_path = workspace / plan_path(kind)
            if args.verify_completed_turn:
                prior_files[current_path] = pinned(current_path, *COMPLETED_ARTIFACT_PINS[kind], scope, h1, workflow)
            else:
                h1.require(not os.path.lexists(current_path), "standard-ralplan-prior-artifact")
        # freeze old claim and admission evidence, never copy native credentials
        for path in sorted(evidence.glob("*.json")):
            if re.search(r"(?:claim|admission)(?:ed)?\.json$", path.name):
                h1.require(len(old_evidence) < 64, "standard-ralplan-prior-evidence-bound")
                raw = qualifier.stable_file(path, h1, 65536)
                if path.name in old_evidence:
                    h1.require(old_evidence[path.name] == raw, "standard-ralplan-prior-evidence-drift")
                old_evidence[path.name] = raw
        journal_path = scope.root / "rac/.data/native-question-answers/journal.json"
        journal = pinned(journal_path, pending.FINAL_JOURNAL_BYTES, pending.FINAL_JOURNAL_SHA, scope, h1, workflow)
        h1.require(len(json.loads(journal).get("operations", [])) == 2, "standard-ralplan-native-journal-rounds")
        completed_root = None
        root_raw = root_rollout_bytes(scope, h1, workflow)
        if args.verify_completed_turn:
            # prove the exact old frontier and one observed current native turn, not a replayed invocation
            completed_root = root_raw
            h1.require((len(completed_root), workflow.digest(completed_root)) == COMPLETED_ROOT_PIN,
                       "standard-ralplan-completed-root-pin")
            root_raw = completed_root[:PRIOR_ROOT_PIN[0]]
            h1.require((len(root_raw), workflow.digest(root_raw)) == PRIOR_ROOT_PIN, "standard-ralplan-completed-prior-root")
        root_rows = [json.loads(line) for line in root_raw.splitlines()]
        terminal = events(root_rows, "task_complete")
        h1.require(terminal and terminal[-1][1].get("turn_id") == terminal[-1][1].get("root_turn_id") == ADVISORY_TURN
                   and terminal[-1][1].get("error") is None and events(root_rows, "task_started")[-1][1].get("turn_id") == ADVISORY_TURN,
                   "standard-ralplan-prior-root-settled")
        trace_rows = [json.loads(line) for line in prior_trace.splitlines()]
        h1.require(trace_rows[-1] == {"kind": "turn", "threadId": THREAD, "turnId": ADVISORY_TURN,
                                       "status": "completed", "errorAbsent": True}, "standard-ralplan-prior-trace-settled")
        # independently verify the old real roles ended before starting a new generation
        old_children = {role: child_proof(ralplan.rollout(scope, child, h1, workflow), child, role, ADVISORY_TURN,
                                        workspace, h1, workflow) for role, child in OLD_CHILDREN.items()}
        for role in ("architect", "critic"):
            h1.require(old_children[role]["final"].encode() == prior_files[workspace / plan_path(f"{role}-review", old=True)],
                       "standard-ralplan-prior-review")
        workspace_files = nonplanning_files(scope, h1, workflow)
        if args.verify_completed_turn:
            h1.require(not workspace_files, "standard-ralplan-completed-outside-planning")
        goal_baseline = goal_artifacts(scope, base, state, h1, workflow)
        baseline = {"rolloutCount": len(root_rows), "rolloutDigest": h1.digest_json(root_rows), "traceCount": len(trace_rows),
                    "rolloutBytes": len(root_raw), "rolloutRawDigest": workflow.digest(root_raw)}
        own_evidence = {}
        recovery_locks = None
        browser_source = REPO / "apps/web/e2e/stock-omx-product-standard-ralplan-browser.mjs"
        h1.require(browser_source.is_file() and wrapper.path_is_readonly(browser_source), "standard-ralplan-browser-source")
        browser_path = recovery.proc_coordinates(args.supervisor_pid, ("PLAYWRIGHT_BROWSERS_PATH",), h1)["PLAYWRIGHT_BROWSERS_PATH"]
        h1.require(Path(browser_path).is_dir() and wrapper.path_is_readonly(Path(browser_path)), "standard-ralplan-browser-runtime")

        # every new gate reproves owner, kernel scope, reviewed assets and old evidence
        def verify_live():
            wrapper.retained_admission_time(args, scope.receipt, args.supervisor_pid, args.supervisor_birth)
            h1.require(pending.check_context(scope, h1, recovery, args, capture, {"T"}) == keeper, "standard-ralplan-keeper")
            observed, env = recovery.controller_environment(scope, paths, h1, args.controller_pid, args.controller_birth)
            h1.require(observed == {"birth": CONTROLLER_BIRTH, "parent": KEEPER_PID} and env == capture["env"]
                       and recovery.listener_open(capture["baseUrl"]), "standard-ralplan-controller-drift")
            current = wire.owner_record(scope, wrapper, h1, retired=False)
            h1.require(record == current and wire.retained_native_proof(scope, h1, current, target) == native,
                       "standard-ralplan-native-owner-drift")
            activation.verify_contained_live_owner(scope, h1, base / ".omx/state", owner)
            h1.require(profile.plugin_bundle_hash(cache) == bundle and h1.sha256_file(codex / "config.toml") == config
                       and activation.verify_native_trust(codex, hooks, h1) == trust, "standard-ralplan-profile-drift")
            current_assets = profile.profile_assets(scope, paths, wrapper, bootstrap, scope.provenance.omx_package_root / "plugins/oh-my-codex",
                                                    cache, scope.root / "rac/scripts/stock-omx-bootstrap-stop.py")
            h1.require({key: value for key, value in current_assets.items() if key != "config"}
                       == {key: value for key, value in assets.items() if key != "config"}, "standard-ralplan-approved-assets")
            h1.require(qualifier.stable_file(auth_path, h1, 4096) == auth_result and qualifier.receipt(scope, h1, provision_name) == provision,
                       "standard-ralplan-auth-receipt-drift")
            h1.require(qualifier.stable_file(journal_path, h1, 65536) == journal
                       and session.journal_settled(scope, h1, wrapper, owner, native), "standard-ralplan-journal-drift")
            h1.require(qualifier.stable_file(evidence / TRACE_NAME, h1, 65536).startswith(prior_trace),
                       "standard-ralplan-trace-prefix")
            # retain all original failure evidence plus this one-use claim and archive once written
            for name, raw in {**old_evidence, **own_evidence}.items():
                h1.require(workflow.artifact_bytes(evidence / name, scope.root, h1, 65536) == raw, "standard-ralplan-evidence-drift")
            for path, raw in prior_files.items():
                h1.require(workflow.artifact_bytes(path, scope.root, h1) == raw, "standard-ralplan-prior-artifact-drift")
            h1.require(nonplanning_files(scope, h1, workflow) == workspace_files and
                       goal_artifacts(scope, base, state, h1, workflow) == goal_baseline, "standard-ralplan-unapproved-effect")
            wire.require_runtime_dependency(scope, wrapper, h1)
            wrapper.revalidate_source_digests(scope.provenance)
            h1.fixture_bytes(scope.root)
            if recovery_locks is not None:
                verify_recovery_locks(scope, h1, qualifier, recovery_locks)
            return True

        frozen = {"ownerDigest": h1.digest_json(owner), "oldModeSha256": OLD_MODE_SHA, "oldTrackerSha256": OLD_TRACKER_SHA,
                    "oldTraceSha256": workflow.digest(prior_trace), "oldCompletedInterviewSha256": OLD_PINS[OLD_PROOF][1],
                    "oldEventsSha256": OLD_PINS[OLD_EVENTS][1], "oldJournalSha256": pending.FINAL_JOURNAL_SHA,
                    "rolloutCount": baseline["rolloutCount"], "rolloutDigest": baseline["rolloutDigest"],
                    "rolloutRawDigest": baseline["rolloutRawDigest"], "rolloutBytes": baseline["rolloutBytes"]}


        # before a model gate, require the exact old mode, tracker, full trace and native turn frontier
        def verify_frontier():
            h1.require(verify_live() and workflow.artifact_bytes(mode_path, scope.root, h1) == old_mode
                       and workflow.artifact_bytes(tracker_path, scope.root, h1) == old_tracker
                       and qualifier.stable_file(evidence / TRACE_NAME, h1, 65536) == prior_trace
                       and root_rollout_bytes(scope, h1, workflow) == root_raw
                       and all(not os.path.lexists(workspace / plan_path(kind)) for kind in OLD_ARTIFACTS),
                       "standard-ralplan-pre-model-frontier")
            return frozen

        identity = {"nonce": NONCE, "agentId": AGENT, "conversationId": THREAD, "priorCoordinator": prior,
                    "supervisor": keeper, "controller": {"pid": CONTROLLER_PID, "birth": CONTROLLER_BIRTH}}
        claim = {"schema": "rac-stock-omx-product-standard-ralplan-claim/v1", **identity, "priorFrontier": frozen,
                 "promptSha256": workflow.digest(PROMPT.encode()), "planOnly": True}
        if args.verify_completed_turn:
            # completed-turn qualification is always read-only; no one-use admission, prompt handshake or signal
            verify_recovery_claim(original_claim, claim, h1)
            ready = completed_admission(recovery_raw, identity, frozen, session, h1, workflow)

            # retain exact current completed bytes through the independent browser observation
            def verify_completed_frontier():
                retired_coordinator(scope, h1, qualifier)
                h1.require(verify_live() and root_rollout_bytes(scope, h1, workflow) == completed_root
                           and qualifier.stable_file(evidence / TRACE_NAME, h1, 65536) == completed_trace,
                           "standard-ralplan-completed-frontier")
                unused(scope, h1, completed=True)
                return frozen

            verify_completed_frontier()
            os.environ["PLAYWRIGHT_BROWSERS_PATH"] = browser_path
            observation, children = run_browser(scope, paths, capture, record, hooks, baseline, h1, wrapper, workflow,
                ralplan, session, wire, verify_completed_frontier, verify_completed_frontier, frozen, None,
                completed_ready=ready, admission_sha=COMPLETED_RECEIPT_PINS[ADMISSION][1])
            proof = verify_native_result(scope, record, hooks, ready, observation, children, baseline, h1, workflow,
                                         ralplan, verify_completed_frontier)
            h1.require(proof["turnId"] == COMPLETED_STANDARD_TURN and proof["stockRuntimeApiInvocation"] is True
                       and verify_completed_frontier() == frozen, "standard-ralplan-completed-stock-runtime")
            receipt = {**proof, "observationOnly": True, "historicalFinalBrowserReceiptRecovered": False,
                       "historicalHttp204ReceiptRecovered": False, "historicalOrdinaryPromptWritesVerified": False,
                       "currentObservationOrdinaryPromptWrites": 0, "currentObservationSlashPromptWrites": 0,
                       "currentObservationQuestionWrites": 0, "currentObservationCloseWrites": 0,
                       "outsidePlanningWorkspaceCurrentEmpty": True, "outsidePlanningWorkspaceHistoricalBaselineAvailable": False,
                       "sameNativeOwner": True, "sameController": True, "ownerStillLive": True,
                       "originalKeeperStillStopped": True, "closed": False, "automaticCleanup": False,
                       "postModelRefusalPreserved": True, "admissionSha256": COMPLETED_RECEIPT_PINS[ADMISSION][1],
                       "currentNativeRolloutSha256": COMPLETED_ROOT_PIN[1], "currentNativeTraceSha256": COMPLETED_TRACE_PIN[1]}
            # stdout only; parent separately owns any evidence export or normal cleanup
            real.emit_operator_event({"type": "standard-ralplan-completed-observed", "receipt": receipt,
                                     "mutations": 0, "modelRequests": 0})
            return 0
        h1.require(verify_frontier() == frozen, "standard-ralplan-pre-model-frontier")
        with contextlib.ExitStack() as stack:
            inspect_ready = None
            if args.resume_before_prompt:
                # the original refusal occurred before any admission/ack; reprove all bytes and no prior effect
                verify_recovery_claim(original_claim, claim, h1)
                recovery_locks = lock_retired_coordinator(scope, h1, qualifier, stack)
                h1.require(verify_frontier() == frozen, "standard-ralplan-recovery-frontier")
                os.environ["PLAYWRIGHT_BROWSERS_PATH"] = browser_path
                inspect_ready = run_browser(scope, paths, capture, record, hooks, baseline, h1, wrapper, workflow, ralplan,
                                            session, wire, verify_frontier, verify_live, frozen, None, inspect_only=True)
                h1.require(verify_frontier() == frozen, "standard-ralplan-recovery-inspection-frontier")
            else:
                h1.require(prior_coordinator(scope, h1, recovery, args) == prior, "standard-ralplan-prior-drift")
            if args.check_only:
                real.emit_operator_event({"type": "standard-ralplan-check-passed", "sameOwner": True, "sameLogin": True,
                    "priorAdvisoryFailed": True, "mutations": 0,
                    **({"prepromptRecovery": True, "priorCoordinatorExited": True, "browserReadOnlyReady": True}
                       if args.resume_before_prompt else {"priorCoordinatorIdle": True})})
                return 0
            unused(scope, h1, args.resume_before_prompt)
            if args.resume_before_prompt:
                # never replace the first consumed claim/refusal; this is one distinct recovery claim
                pending.publish(evidence / RECOVERY_CLAIM, {"schema": "rac-stock-omx-product-standard-ralplan-preprompt-recovery-claim/v1",
                    **identity, "priorFrontier": frozen, "promptSha256": workflow.digest(PROMPT.encode()),
                    "priorClaimSha256": RECOVERY_PRIOR_PINS[CLAIM][1], "priorRefusalSha256": RECOVERY_PRIOR_PINS[FAILURE][1],
                    "noPriorAdmission": True, "priorPromptAckSent": False, "readOnlyBrowserReady": inspect_ready,
                    "planOnly": True}, h1)
                claimed = True
                own_evidence[RECOVERY_CLAIM] = qualifier.stable_file(evidence / RECOVERY_CLAIM, h1, 65536)
            else:
                pending.publish(evidence / CLAIM, claim, h1)
                claimed = True
                own_evidence[CLAIM] = qualifier.stable_file(evidence / CLAIM, h1, 65536)
                # archive exact failed stock bytes only on the original attempt
                for name, raw in ((ARCHIVE_MODE, old_mode), (ARCHIVE_TRACKER, old_tracker)):
                    pending.publish_bytes(evidence / name, raw, h1)
                    own_evidence[name] = raw
                handoff(scope, h1, recovery, args, prior, verify_frontier, frozen, stack)

            # admission is published once before acknowledging the one possible model gate
            def publish_admission(rows):
                pending.publish(evidence / ADMISSION, {"schema": "rac-stock-omx-product-standard-ralplan-admission/v1",
                    **identity, **rows, "priorCoordinatorExitObserved": True, "legacyFifoLocksHeld": True,
                    "priorAdvisoryRawModeAndTrackerArchived": True, "planOnly": True,
                    **({"prepromptRecovery": True, "recoveryClaimSha256": workflow.digest(own_evidence[RECOVERY_CLAIM])}
                       if args.resume_before_prompt else {})}, h1)
                own_evidence[ADMISSION] = qualifier.stable_file(evidence / ADMISSION, h1, 65536)

            os.environ["PLAYWRIGHT_BROWSERS_PATH"] = browser_path
            real.emit_operator_event({"type": "standard-ralplan-handoff-complete", "sameOwner": True, "sameLogin": True,
                                     "originalKeeperStillStopped": True, "priorFailurePreserved": True,
                                     "prepromptRecovery": args.resume_before_prompt})
            proof = run_browser(scope, paths, capture, record, hooks, baseline, h1, wrapper, workflow, ralplan, session, wire,
                                verify_frontier, verify_live, frozen, publish_admission)
            h1.require(verify_live(), "standard-ralplan-final-owner")
            pending.publish(evidence / COMPLETE, {"schema": "rac-stock-omx-product-standard-ralplan-complete/v1",
                **identity, "receipt": proof, "ownerStillLive": True, "closed": False}, h1)
            own_evidence[COMPLETE] = qualifier.stable_file(evidence / COMPLETE, h1, 65536)
            h1.require(verify_live(), "standard-ralplan-close-owner")
            pending.publish(evidence / CLOSE, {"schema": "rac-stock-omx-product-standard-ralplan-close-handoff/v1",
                **identity, "closeHandoff": True, "closed": False, "ownerStillLive": True, "operatorCloseWrites": 0,
                "originalKeeperStillStopped": True, "qualification": proof}, h1)
            real.emit_operator_event({"type": "standard-ralplan-qualified", "receipt": proof, "closeHandoff": True,
                                     "closed": False, "sameOwner": True, "automaticCleanup": False})
        return 0
    except Exception as err:
        # retain existing login, controller, native owner and all historical evidence on refusal
        gate = getattr(err, "gate", "standard-ralplan-private-diagnostic")
        if not isinstance(gate, str) or not re.fullmatch(r"[a-z0-9_-]{1,120}", gate):
            gate = "standard-ralplan-private-diagnostic"
        diagnostic = private_diagnostic(err) if gate == "standard-ralplan-private-diagnostic" else {}
        pending_observation = getattr(err, "pending_observation", None)
        browser_observation = getattr(err, "browser_observation", None)
        if browser_observation is not None:
            diagnostic["browserObservation"] = browser_observation
        if claimed:
            try:
                pending.publish(scope.subpaths["evidence"] / (RECOVERY_FAILURE if args.resume_before_prompt else FAILURE),
                    {"schema": ("rac-stock-omx-product-standard-ralplan-preprompt-recovery-refusal/v1" if args.resume_before_prompt
                                else "rac-stock-omx-product-standard-ralplan-refusal/v1"),
                    "nonce": NONCE, "agentId": AGENT, "conversationId": THREAD, "gate": gate,
                    "automaticCleanup": False, "oneUseClaimConsumed": True, "priorFailurePreserved": True,
                    **diagnostic, **({"pendingObservation": pending_observation} if pending_observation is not None else {})}, h1)
            except Exception:
                # never replace a prior refusal or seek broader cleanup authority
                pass
        real.emit_operator_event({"type": "standard-ralplan-refused", "gate": gate,
                                 "oneUseClaimConsumed": claimed or args.resume_before_prompt or args.verify_completed_turn,
                                 "automaticCleanup": False, "noAutomaticRetry": True, **diagnostic,
                                 **({"prepromptRecoveryClaimConsumed": claimed} if args.resume_before_prompt else {}),
                                 **({"observationOnly": True, "mutations": 0, "modelRequests": 0} if args.verify_completed_turn else {})})
        return 1


# imports remain side-effect free for synthetic verifier tests
if __name__ == "__main__":
    raise SystemExit(main())
