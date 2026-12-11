#!/usr/bin/env python3
"""Independent read-only verifier of stock non-authorizing Ralplan Advisory."""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from pathlib import Path

PROMPT_SHA256 = "5c9570f8161eb9cfa304a5044cacdc29c7088c1f76e6454dc1d8b9cf538248d2"
ROLES = ("planner", "architect", "critic")
JOURNAL_STEPS = {"session_mode", "root_mode", "session_skill", "root_skill", "post_digest", "journal_commit", "fence_terminal"}
PLAN = ".omx/plans/prd-qualification-marker-native-runtime.md"
TEST_SPEC = ".omx/plans/test-spec-qualification-marker-native-runtime.md"


def hash_parts(domain, parts):
    """Mirror stock advisory evidence's domain separated length-prefixed hash."""
    hashed = hashlib.sha256(domain.encode() + b"\0")
    for part in parts:
        raw = part.encode() if isinstance(part, str) else part
        hashed.update(str(len(raw)).encode() + b"\0" + raw + b"\0")
    return hashed.hexdigest()


def rollout(scope, thread, h1, workflow):
    """Read only a named actual private native thread's bounded rollout."""
    h1.require(isinstance(thread, str) and re.fullmatch(workflow.UUID, thread), "ralplan-rollout-thread")
    codex = scope.subpaths["codexHome"]
    paths = []
    for folder in ("sessions", "archived_sessions"):
        directory = codex / folder
        if directory.exists():
            workflow.canonical_under(directory, scope.root, h1)
            paths.extend(directory.rglob(f"rollout-*-{thread}.jsonl"))
    h1.require(len(paths) == 1, "ralplan-rollout")
    rows = [json.loads(line) for line in workflow.artifact_bytes(paths[0], scope.root, h1, 8 * 1024 * 1024).splitlines()]
    h1.require(rows and all(isinstance(row, dict) for row in rows), "ralplan-rollout-shape")
    return rows


def capture_ralplan_baseline(scope, record, h1, workflow, interview):
    """Freeze exact approved interview spec, owner, trace and private root before planning."""
    base, state, owner = workflow.state_scope(scope, record, h1)
    spec = scope.subpaths["workspace"] / ".omx/specs/deep-interview-qualification-marker-native-runtime.md"
    h1.require(interview.get("genuineActivation") is True and interview.get("journalResolved") is True
               and workflow.digest(workflow.artifact_bytes(spec, scope.root, h1)) == interview.get("specSha256"),
               "ralplan-interview-spec")
    h1.require(not (state / "ralplan-state.json").exists() and not (state / "ralplan-advisory").exists()
               and not (scope.subpaths["workspace"] / PLAN).exists() and not (scope.subpaths["workspace"] / TEST_SPEC).exists(),
               "ralplan-preexisting")
    rows = rollout(scope, owner["threadId"], h1, workflow)
    return {"ownerDigest": h1.digest_json(owner), "traceCount": len(workflow.trace_rows(scope, h1)),
            "rolloutCount": len(rows), "rolloutDigest": h1.digest_json(rows), "specSha256": interview["specSha256"]}


def activity(row):
    """Decode pinned stock legacy and paginated durable subagent activity events."""
    if row.get("type") != "event_msg" or not isinstance(row.get("payload"), dict):
        return None
    event = row["payload"]
    if event.get("type") == "item_completed" and isinstance(event.get("item"), dict) and event["item"].get("type") == "SubAgentActivity":
        item = event["item"]
        return item.get("kind"), item.get("agent_thread_id"), item.get("id")
    if event.get("type") == "sub_agent_activity":
        return event.get("kind"), event.get("agent_thread_id"), event.get("event_id")
    return None


def role_sequence(rows, h1):
    """Require actual native role spawn calls correlated to ordered child start/completion events."""
    calls = {}
    selected = []
    child_for_call = {}
    for row in rows:
        payload = row.get("payload")
        if row.get("type") == "response_item" and isinstance(payload, dict) and payload.get("type") == "function_call" and payload.get("name") == "spawn_agent":
            args = json.loads(payload.get("arguments", ""))
            call = payload.get("call_id")
            h1.require(isinstance(args, dict) and args.get("agent_type") in ROLES and isinstance(call, str) and call and call not in calls, "ralplan-native-role-call")
            calls[call] = args["agent_type"]
        item = activity(row)
        if item is None:
            continue
        phase, child, call = item
        if phase == "started":
            h1.require(call in calls and isinstance(child, str) and child not in child_for_call.values()
                       and call not in child_for_call, "ralplan-native-role-start")
            child_for_call[call] = child
            selected.append((calls[call], child, phase))
        elif phase == "completed":
            matched = [calls[known] for known, known_child in child_for_call.items() if known_child == child]
            h1.require(len(matched) == 1, "ralplan-native-role-complete")
            selected.append((matched[0], child, phase))
        else:
            # this bounded qualification requires one clean first review cycle, not retries or interrupted roles
            h1.require(False, "ralplan-native-role-interruption")
    h1.require(len(calls) == len(child_for_call) == 3 and len(selected) == 6, "ralplan-native-role-count")
    children = {}
    for index, role in enumerate(ROLES):
        start, finish = selected[index * 2:index * 2 + 2]
        h1.require(start[0] == finish[0] == role and start[1] == finish[1]
                   and start[2] == "started" and finish[2] == "completed", "ralplan-native-role-sequence")
        children[role] = start[1]
    return children


def native_child(scope, thread, parent, role, h1, workflow):
    """Confirm direct child role, workspace and actual successful native terminal turn."""
    rows = rollout(scope, thread, h1, workflow)
    meta = rows[0].get("payload")
    h1.require(rows[0].get("type") == "session_meta" and isinstance(meta, dict)
               and meta.get("id") == thread and meta.get("cwd") == str(scope.subpaths["workspace"]), "ralplan-native-child")
    source = meta.get("source")
    spawn = source.get("subagent", {}).get("thread_spawn") if isinstance(source, dict) and isinstance(source.get("subagent"), dict) else None
    h1.require(isinstance(spawn, dict) and spawn.get("parent_thread_id") == parent and spawn.get("agent_role") == role
               and spawn.get("depth") == 1, "ralplan-native-child-role")
    terminals = [row.get("payload") for row in rows if row.get("type") == "event_msg"
                 and isinstance(row.get("payload"), dict) and row["payload"].get("type") == "task_complete"]
    h1.require(terminals and terminals[-1].get("error") is None
               and isinstance(terminals[-1].get("last_agent_message"), str)
               and terminals[-1]["last_agent_message"].strip(), "ralplan-child-terminal")
    # actual role's terminal text must independently agree with durable review verdict
    if role in ("architect", "critic"):
        h1.require(re.search(r"\bAPPROVE\b", terminals[-1]["last_agent_message"], re.IGNORECASE)
                   and not re.search(r"\b(?:REJECT|ITERATE)\b", terminals[-1]["last_agent_message"], re.IGNORECASE),
                   "ralplan-native-review-verdict")
    return workflow.digest(thread.encode())


def plan_context(rows, owner, h1, workflow):
    """Require exact literal user activation and actual hook-injected developer context."""
    entries, activations = [], []
    initialized = f".omx/state/sessions/{owner['ownerId']}/ralplan-state.json"
    for index, row in enumerate(rows):
        payload = row.get("payload")
        if row.get("type") != "response_item" or not isinstance(payload, dict) or payload.get("type") != "message":
            continue
        content = payload.get("content")
        if not isinstance(content, list):
            continue
        text = "\n".join(part["text"] for part in content if isinstance(part, dict) and isinstance(part.get("text"), str))
        if payload.get("role") == "user" and workflow.digest(text.encode()) == PROMPT_SHA256:
            entries.append(index)
        if payload.get("role") == "developer" and 'OMX native UserPromptSubmit detected workflow keyword "$ralplan" -> ralplan.' in text and f"skill: ralplan activated and initial state initialized at {initialized}" in text:
            activations.append((index, workflow.digest(text.encode())))
    h1.require(len(entries) == len(activations) == 1 and entries[0] < activations[0][0], "ralplan-native-prompt")
    return activations[0][1]


def manifest(scope, path_value, h1, workflow):
    """Independently recompute the stock single-artifact byte-bound manifest."""
    h1.require(isinstance(path_value, str) and 0 < len(path_value) <= 4096, "ralplan-artifact-path")
    workspace = scope.subpaths["workspace"]
    path = Path(path_value)
    if not path.is_absolute():
        path = workspace / path
    workflow.canonical_under(path, workspace, h1)
    relative = path.relative_to(workspace).as_posix()
    h1.require(relative.startswith((".omx/plans/", ".omx/artifacts/", ".omx/specs/", ".omx/context/")), "ralplan-artifact-scope")
    raw = workflow.artifact_bytes(path, scope.root, h1)
    h1.require(raw, "ralplan-artifact-empty")
    entry = {"path": relative, "byte_length": len(raw), "sha256": hash_parts("omx.ralplan.advisory.artifact.v1", [relative, raw])}
    return entry, hash_parts("omx.ralplan.advisory.manifest.v1", [workflow.exact_json(entry)]), raw


def verify_advisory_fence(scope, state, owner, turn, lifecycle, h1, workflow):
    """Read the exact stock closeout chain and require an approved proven non-authorizing terminal."""
    root = state / "ralplan-advisory"
    pointer = workflow.read_json(root / "current.json", scope.root, h1)
    generation = pointer.get("generation_id")
    h1.require(isinstance(generation, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", generation)
               and pointer.get("session_id") == owner["ownerId"] and pointer.get("canonical_cwd") == str(scope.subpaths["workspace"]),
               "ralplan-advisory-pointer")
    directory = root / generation
    activation = workflow.read_json(directory / "activation.json", scope.root, h1)
    h1.require(activation.get("schema_version") == 1 and activation.get("generation_id") == generation
               and activation.get("session_id") == owner["ownerId"] and activation.get("root_thread_id") == owner["threadId"]
               and activation.get("activation_turn_id") == turn and activation.get("activation_prompt_sha256") == PROMPT_SHA256,
               "ralplan-advisory-activation")
    base = workflow.read_json(directory / "fence.json", scope.root, h1)
    terminal = workflow.read_json(directory / "fence-event-0001.json", scope.root, h1)
    h1.require(base.get("state") == "pending_closeout" and base.get("sequence") == 0 and terminal.get("sequence") == 1
               and terminal.get("previous_event_sha256") == workflow.digest(workflow.exact_json(base) + b"\n")
               and terminal.get("state") == "closed" and terminal.get("outcome") == "approved"
               and terminal.get("integrity_status") == "proven" and not (directory / "fence-event-0002.json").exists(),
               "ralplan-advisory-fence")
    for fence in (base, terminal):
        h1.require(all(fence.get(key) == activation.get(key) for key in ("generation_id", "session_id", "root_thread_id", "activation_turn_id"))
                   and fence.get("closing_turn_id") == turn and fence.get("iteration") == 1
                   and all(fence.get(key) == lifecycle.get(key) for key in ("iteration_id", "plan_manifest_sha256", "architect_review_sha256", "critic_review_sha256", "evidence_bundle_sha256")),
                   "ralplan-advisory-fence-binding")
    journal = workflow.read_json(directory / "closeout-journal.json", scope.root, h1)
    steps = journal.get("steps")
    h1.require(journal.get("generation_id") == generation and journal.get("phase") == "committed" and journal.get("outcome") == "approved"
               and journal.get("integrity_status") == "proven" and journal.get("evidence_bundle_sha256") == lifecycle.get("evidence_bundle_sha256")
               and isinstance(steps, dict) and set(steps) == JOURNAL_STEPS and set(steps.values()) == {"applied"},
               "ralplan-advisory-journal")
    return generation


def verify_tracker(scope, base, owner, generation, children, h1, workflow):
    """Check source-owned independent native review tracking and temporal sequence."""
    tracker = workflow.read_json(base / ".omx/state/subagent-tracking.json", scope.root, h1)
    sessions = tracker.get("sessions")
    session = sessions.get(owner["ownerId"]) if isinstance(sessions, dict) else None
    h1.require(isinstance(session, dict) and session.get("session_id") == owner["ownerId"]
               and session.get("leader_thread_id") == owner["threadId"], "ralplan-tracker-session")
    threads = session.get("threads")
    h1.require(isinstance(threads, dict), "ralplan-tracker-threads")
    times = []
    for role in ("architect", "critic"):
        row = threads.get(children[role])
        h1.require(isinstance(row, dict) and row.get("kind") == "subagent"
                   and row.get("provenance_kind") == "native_subagent"
                   and row.get("direct_child_root_id") == row.get("direct_child_parent_id") == owner["threadId"]
                   and (row.get("role") or row.get("mode")) == role
                   and row.get("scope") == f"ralplan-advisory:{generation}", "ralplan-tracker-role")
        for key in ("first_seen_at", "completed_at"):
            timing = row.get(key)
            h1.require(isinstance(timing, str) and timing.endswith("Z"), "ralplan-tracker-time")
            times.append(datetime.fromisoformat(timing.replace("Z", "+00:00")))
    h1.require(times == sorted(times), "ralplan-tracker-sequence")


def verify_ralplan_complete(scope, record, hooks, h1, workflow, baseline, browser):
    """Qualify only real advisory planning and actual sequential native roles; no execution handoff."""
    base, state, owner = workflow.state_scope(scope, record, h1)
    h1.require(baseline["ownerDigest"] == h1.digest_json(owner) and browser.get("promptSha256") == PROMPT_SHA256
               and browser.get("nativeChildDisplayRoles") == list(ROLES) and browser.get("nativeChildDisplayOnly") is True
               and browser.get("ordinaryPromptWrites") == 1, "ralplan-browser")
    rows = rollout(scope, owner["threadId"], h1, workflow)
    count = baseline["rolloutCount"]
    h1.require(len(rows) > count and h1.digest_json(rows[:count]) == baseline["rolloutDigest"], "ralplan-rollout-prefix")
    phase = rows[count:]
    prompt_activation = plan_context(phase, owner, h1, workflow)
    children = role_sequence(phase, h1)
    native_roles = {role: native_child(scope, child, owner["threadId"], role, h1, workflow) for role, child in children.items()}
    mode = workflow.read_json(state / "ralplan-state.json", scope.root, h1)
    lifecycle = mode.get("ralplan_review_lifecycle")
    gate = mode.get("ralplan_consensus_gate")
    handoff = mode.get("ralplan_execution_handoff")
    turn = mode.get("turn_id")
    h1.require(mode.get("mode") == "ralplan" and mode.get("workflow_variant") == "advisory" and mode.get("active") is False
               and mode.get("current_phase") == "complete" and mode.get("planning_complete") is True
               and mode.get("session_id") == owner["ownerId"] and mode.get("thread_id") == owner["threadId"]
               and mode.get("execution_handoff_authorized") is False and mode.get("host_verified") is False
               and isinstance(gate, dict) and gate.get("complete") is False and (handoff is None or isinstance(handoff, dict) and handoff.get("authorized") is False)
               and workflow.bounded(turn, 256) and mode.get("iteration") == 1, "ralplan-non-authorizing-mode")
    h1.require(isinstance(lifecycle, dict) and lifecycle.get("complete") is True and lifecycle.get("sequence_valid") is True
               and lifecycle.get("iteration") == 1 and lifecycle.get("evidence_scope") == "local_runtime"
               and lifecycle.get("host_observable") is False and lifecycle.get("host_verified") is False,
               "ralplan-review-lifecycle")
    workflow.phase_hooks(workflow.trace_rows(scope, h1)[baseline["traceCount"]:], scope, hooks, owner["threadId"], turn, h1, True)
    history = mode.get("review_history")
    h1.require(isinstance(history, list) and len(history) == 1 and isinstance(history[0], dict) and history[0].get("iteration") == 1, "ralplan-review-history")
    draft, architect, critic = (history[0].get(key) for key in ("draft", "architect_review", "critic_review"))
    h1.require(all(isinstance(row, dict) for row in (draft, architect, critic)), "ralplan-review-history")
    h1.require(draft.get("thread_id") == children["planner"] and draft.get("agent_role") == "planner", "ralplan-planner-proof")
    for role, review in (("architect", architect), ("critic", critic)):
        h1.require(review.get("thread_id") == children[role] and review.get("agent_role") == role
                   and review.get("verdict") == "approve" and review.get("provenance_kind") == "native_subagent",
                   "ralplan-review-proof")
    plan, plan_digest, plan_raw = manifest(scope, draft.get("planPath"), h1, workflow)
    arch, arch_manifest, _ = manifest(scope, architect.get("artifact_path"), h1, workflow)
    crit, crit_manifest, _ = manifest(scope, critic.get("artifact_path"), h1, workflow)
    h1.require(plan["path"] == PLAN and len({plan["path"], arch["path"], crit["path"]}) == 3
               and draft.get("advisory_plan_manifest_sha256") == plan_digest
               and architect.get("advisory_artifact_manifest_sha256") == arch_manifest
               and critic.get("advisory_artifact_manifest_sha256") == crit_manifest, "ralplan-artifact-baselines")
    test_spec = workflow.artifact_bytes(scope.subpaths["workspace"] / TEST_SPEC, scope.root, h1)
    h1.require(b"qualification.txt" in plan_raw and b"qualification.txt" in test_spec, "ralplan-artifact-content")
    generation = verify_advisory_fence(scope, state, owner, turn, lifecycle, h1, workflow)
    h1.require(mode.get("advisory_generation_id") == generation, "ralplan-generation")
    verify_tracker(scope, base, owner, generation, children, h1, workflow)
    iteration_id = hash_parts("omx.ralplan.advisory.iteration.v1", ["1", generation, owner["ownerId"], turn, "1", plan_digest])
    arch_digest = hash_parts("omx.ralplan.advisory.architect.review.v1", [generation, iteration_id, plan_digest, workflow.exact_json(arch), ""])
    crit_digest = hash_parts("omx.ralplan.advisory.critic.review.v1", [generation, iteration_id, plan_digest, workflow.exact_json(crit), arch_digest])
    bundle = hash_parts("omx.ralplan.advisory.bundle.v1", [iteration_id, plan_digest, arch_digest, crit_digest])
    h1.require(lifecycle.get("iteration_id") == iteration_id and lifecycle.get("plan_manifest_sha256") == plan_digest
               and lifecycle.get("architect_review_sha256") == arch_digest and lifecycle.get("critic_review_sha256") == crit_digest
               and lifecycle.get("evidence_bundle_sha256") == bundle, "ralplan-artifact-byte-binding")
    h1.require(not (scope.subpaths["workspace"] / "qualification.txt").exists(), "ralplan-unapproved-execution")
    return {"workflow": "ralplan-advisory", "genuineActivation": True, "nativeRoleSequence": list(ROLES),
            "nativeRoleThreadDigests": native_roles, "nativeTerminalTurn": True,
            "nativeActivationSha256": prompt_activation, "reviewLifecycle": "approved+proven",
            "planManifestSha256": plan_digest, "testSpecSha256": workflow.digest(test_spec),
            "reviewBundleSha256": bundle, "executionHandoffAuthorized": False,
            "hostConsensusClaimed": False, "controllerRecoveryQualified": False}
