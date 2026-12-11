#!/usr/bin/env python3
"""Verify real contained product cold Resume and Fork using exact retained owners."""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import threading
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
STEPS = ("new", "resume", "fork")


def run_browser(scope, h1, paths, driver, boot, expected):
    """Bound the private machine driver and classify only its fixed phase or status."""
    argv = [str(scope.provenance.node_entrypoint), str(driver), "--base-url", boot["baseUrl"], "--password-file", str(boot["credential"]), "--profile-path", str(scope.subpaths["browser"]), "--expected-hooks-file", str(expected)]
    child = subprocess.Popen(argv, cwd=scope.root, env=h1.browser_environment(scope, paths), stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, close_fds=True)
    try:
        stdout, stderr = child.communicate(timeout=240.0)
    except subprocess.TimeoutExpired as error:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait()
        raise h1.ProductHarnessFailure("lineage-browser-timeout") from error
    h1.require(len(stdout) <= h1.OUTPUT_LIMIT_BYTES and len(stderr) <= h1.OUTPUT_LIMIT_BYTES, "lineage-browser-output")
    # no captured native, DOM, credential or private response body escapes the fixture
    if child.returncode != 0:
        phase = re.search(rb"^stock product lineage checkpoint failed: ([a-z-]{1,64})$", stderr, re.MULTILINE)
        status = re.findall(rb"^\[stock product lineage stage\] (cold-restart|fork):([0-9]{3})$", stderr, re.MULTILINE)
        if phase is not None:
            name = phase.group(1).decode("ascii")
            # before the lineage callback, retain the existing activation driver's fixed refusal
            if name == "initial":
                activation = re.search(rb"^stock product activation browser failed: ([a-z0-9_-]{1,80}(?::[0-9]{3})?)$", stderr, re.MULTILINE)
                if activation is not None:
                    raise h1.ProductHarnessFailure(f"lineage-{activation.group(1).decode('ascii')}")
            if status and status[-1][0] == phase.group(1):
                refusal = re.search(rb"^\[stock product lineage refusal\] ([a-z-]{1,40})$", stderr, re.MULTILINE)
                reason = "" if refusal is None else f"-{refusal.group(1).decode('ascii')}"
                raise h1.ProductHarnessFailure(f"lineage-{name}{reason}:{status[-1][1].decode('ascii')}")
            raise h1.ProductHarnessFailure(f"lineage-{name}")
        raise h1.ProductHarnessFailure("lineage-browser-check")
    return stdout


def read_store(scope, wrapper, h1, activation):
    """Read only the product's retained store in the private fixture."""
    path = scope.root / "rac/.data/structured/stock-omx-conversations/stock-omx-conversations.json"
    h1.private_file(path)
    store = wrapper.read_limited_json(path, 256 * 1024)
    h1.require(store.get("schema") == activation.STORE_SCHEMA and type(store.get("revision")) is int, "lineage-store")
    records = store.get("records")
    h1.require(isinstance(records, list) and all(isinstance(row, dict) and row.get("schema") == activation.RECORD_SCHEMA and row.get("phase") == "committed" for row in records), "lineage-store")
    return records


def classify_effect_failure(scope, wrapper, h1, error):
    """Retain only fixed ownership-stage categories after an actual refused effect."""
    gate = getattr(error, "gate", "")
    if not isinstance(gate, str) or not gate.startswith(("lineage-cold-restart", "lineage-fork")):
        return error
    try:
        path = scope.root / "rac/.data/structured/stock-omx-conversations/stock-omx-conversations.json"
        h1.private_file(path)
        rows = wrapper.read_limited_json(path, 256 * 1024)["records"]
        source = rows[0]
        selected = rows[-1] if gate.startswith("lineage-fork") else source
        operation = selected.get("operation")
        if operation not in ("new", "cold-resume", "fork"):
            return error
        if selected.get("phase") == "committed":
            stage = "retired" if selected.get("retirement") is not None else "owned"
        elif selected.get("phase") == "prepared":
            stage = "claimed" if selected.get("claimedBy") is not None else "prepared"
        else:
            return error
        detail = f"{operation}-{stage}"
        log = scope.subpaths["logs"] / "product-harness.log"
        h1.private_file(log)
        with log.open("rb") as stream:
            stream.seek(max(0, log.stat().st_size - h1.PRODUCT_LOG_LIMIT_BYTES))
            raw = stream.read(h1.PRODUCT_LOG_LIMIT_BYTES)
        codes = re.findall(rb"\[native stock OMX (?:launch|runtime|close|retirement|owner)\] ([a-z0-9_]{1,48})\b", raw)
        if codes:
            # stock itself emits only one bounded method token on this exact gate
            if codes[-1] == b"pre_owner_notice_other":
                notices = re.findall(rb"\[native stock OMX notice\] ([A-Za-z0-9_/.-]{1,64})\b", raw)
                if notices:
                    method = re.sub(r"[^A-Za-z0-9]+", "_", notices[-1].decode("ascii")).strip("_").lower()
                    return h1.ProductHarnessFailure(f"lineage-pre-owner-notice-{method}")
            detail += "-" + codes[-1].decode("ascii")
        base, sep, status = gate.rpartition(":")
        classified = f"{base}-{detail}:{status}" if sep and status.isdigit() else f"{gate}-{detail}"
        return h1.ProductHarnessFailure(classified) if len(classified) <= 104 else error
    except Exception:
        return error


def require_retirement(h1, retirement, row):
    """Bind a genuine graceful retirement to its exact immutable generation."""
    owner = row["owner"]
    h1.require(isinstance(retirement, dict) and retirement.get("basis") == "graceful-stop-receipt"
               and retirement.get("threadId") == row["threadId"] and retirement.get("rootId") == row["rootId"]
               and retirement.get("recordGeneration") == row["generation"] and retirement.get("ownerId") == owner["ownerId"]
               and retirement.get("wrapper") == owner["wrapper"] and retirement.get("child") == owner["child"], "lineage-retirement")


def prove_live(scope, h1, activation, record, candidate, agents):
    """Bind product holder, store and independent host verifier to one current owner."""
    owner = record.get("owner")
    h1.require(isinstance(owner, dict) and owner.get("schema") == activation.OWNER_SCHEMA and owner.get("threadId") == candidate.get("threadId") == record.get("threadId") and owner.get("turnId") == candidate.get("settledTurnId"), "lineage-owner")
    h1.require(record.get("retirement") is None and isinstance(record.get("launchAttempt"), dict) and isinstance(record.get("containmentDigest"), str) and isinstance(owner.get("containment"), dict), "lineage-containment")
    selected = [agent for agent in agents if agent.get("id") == candidate.get("agentId")]
    h1.require(len(selected) == 1, "lineage-product-holder")
    agent = selected[0]
    h1.require(agent.get("kind") == "omx" and agent.get("lifecycle") == "live" and agent.get("conversationId") == record["threadId"], "lineage-product-holder")
    holder = agent.get("holder")
    h1.require(isinstance(holder, dict) and holder.get("agentId") == agent["id"] and holder.get("pid") == owner["wrapper"]["pid"] and holder.get("startTime") == owner["wrapper"]["startTime"] and holder.get("stockOmxAttempt") == record["launchAttempt"] and holder.get("stockOmx", {}).get("owner") == owner and holder.get("stockOmx", {}).get("generation") == record["generation"], "lineage-product-holder")
    root = Path(record["rootPath"])
    h1.require(root.is_relative_to(scope.root / "rac/.data/structured/stock-omx-conversations") and root.resolve() == root, "lineage-root")
    activation.verify_contained_live_owner(scope, h1, root / ".omx/state", owner)
    activation.verify_visible_bootstrap(scope.subpaths["codexHome"], record["threadId"], scope.subpaths["workspace"], h1)


def verify_checkpoint(scope, wrapper, h1, activation, step, path, checkpoints):
    """Prove the paused real product's source and child lineage independently."""
    h1.private_file(path)
    candidate = wrapper.read_limited_json(path, 16 * 1024)
    h1.require(candidate.get("schema") == "rac-stock-omx-product-lineage-candidate/v1" and candidate.get("step") == step, "lineage-candidate")
    candidates = candidate.get("candidates")
    count = 2 if step == "fork" else 1
    h1.require(isinstance(candidates, list) and len(candidates) == count and all(isinstance(row, dict) and set(row) == {"agentId", "threadId", "settledTurnId"} for row in candidates), "lineage-candidate")
    records = read_store(scope, wrapper, h1, activation)
    agent_path = scope.root / "rac/.data/structured-agents.json"
    h1.private_file(agent_path)
    h1.require(agent_path.stat().st_size <= 256 * 1024, "lineage-product-holder")
    agents = json.loads(agent_path.read_text())
    h1.require(len(records) == count and isinstance(agents, list) and len(agents) == count, "lineage-count")
    rows = []
    # each candidate must match exactly one independently persisted current record
    for claimed in candidates:
        matched = [row for row in records if row.get("threadId") == claimed["threadId"]]
        h1.require(len(matched) == 1, "lineage-thread")
        record = matched[0]
        prove_live(scope, h1, activation, record, claimed, agents)
        rows.append(record)
    source = rows[0]
    # New has no archived ownership or inherited lineage
    if step == "new":
        h1.require(source.get("operation") == "new" and source.get("forkSource") is None and source.get("archivedOwners") == [], "lineage-new")
    # cold Resume retains the exact root and thread but archives the old owner
    elif step == "resume":
        previous = checkpoints["new"][0]
        h1.require(source.get("operation") == "cold-resume" and source["threadId"] == previous["threadId"] and source["rootId"] == previous["rootId"] and source["rootPath"] == previous["rootPath"] and source["rootIdentity"] == previous["rootIdentity"] and source["generation"] > previous["generation"] and source["owner"]["ownerId"] != previous["owner"]["ownerId"], "lineage-cold-resume")
        archived = source.get("archivedOwners")
        h1.require(isinstance(archived, list) and len(archived) == 1 and archived[0].get("owner") == previous["owner"] and archived[0].get("recordGeneration") == previous["generation"] and archived[0].get("launchAttempt") == previous["launchAttempt"], "lineage-archive")
        require_retirement(h1, archived[0].get("retirement"), previous)
    # Fork leaves the source untouched and publishes a distinct exact owner/root
    else:
        previous = checkpoints["resume"][0]
        child = rows[1]
        h1.require(source == previous, "lineage-source-changed")
        h1.require(child.get("operation") == "fork" and child["threadId"] != source["threadId"] and child["rootId"] != source["rootId"] and child["owner"]["ownerId"] != source["owner"]["ownerId"], "lineage-fork-child")
        h1.require(child.get("forkSource") == {"threadId": source["threadId"], "rootId": source["rootId"], "rootPath": source["rootPath"], "recordGeneration": source["generation"], "ownerId": source["owner"]["ownerId"]}, "lineage-fork-source")
        effect = child.get("forkEffect")
        h1.require(isinstance(effect, dict) and effect.get("phase") == "result" and effect.get("sourceThreadId") == source["threadId"] and effect.get("childThreadId") == child["threadId"] and effect.get("lastTurnId") == candidates[0]["settledTurnId"], "lineage-fork-effect")
        h1.require(child.get("archivedOwners") == source.get("archivedOwners"), "lineage-fork-archive")
    checkpoints[step] = rows


def run_lineage_checkpoint(scope, paths, wrapper, h1, activation, boot, expected):
    """Run the fixed browser and supervise only three exact machine checkpoints."""
    driver = REPO / "apps/web/e2e/stock-omx-product-lineage-browser.mjs"
    h1.require(scope.root == activation.FIXED_ROOT and wrapper.path_is_readonly(driver) and wrapper.path_is_readonly(Path(__file__)), "lineage-scope")
    stop = threading.Event()
    failures = []
    checkpoints = {}
    live = activation.load_script("product_lineage_live_helpers", "verify-stock-omx-product-live-owner.py")

    def verify():
        """Independently verify exact each candidate in the predeclared order."""
        for step in STEPS:
            candidate = scope.subpaths["evidence"] / f"product-lineage-{step}-candidate.json"
            proof = scope.subpaths["evidence"] / f"product-lineage-{step}-proof.json"
            while not stop.is_set():
                if candidate.exists():
                    try:
                        verify_checkpoint(scope, wrapper, h1, activation, step, candidate, checkpoints)
                        live.publish_proof(proof, {"schema": "rac-stock-omx-product-lineage-proof/v1", "step": step, "verified": True})
                    except Exception as error:
                        failures.append(error if isinstance(error, h1.ProductHarnessFailure) else h1.ProductHarnessFailure(f"lineage-{step}-checkpoint"))
                        return
                    break
                stop.wait(0.1)
            if stop.is_set():
                return

    verifier = threading.Thread(target=verify, name="private-lineage-checkpoints")
    verifier.start()
    try:
        output = run_browser(scope, h1, paths, driver, boot, expected)
    except Exception as error:
        if failures:
            raise failures[0]
        raise classify_effect_failure(scope, wrapper, h1, error) from error
    finally:
        stop.set()
        verifier.join()
    h1.require(tuple(checkpoints) == STEPS and not failures, "lineage-checkpoints")
    browser = json.loads(output)
    h1.require(browser.get("schema") == activation.BROWSER_SCHEMA and browser.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST and browser.get("ordinaryPromptWrites") == 0 and browser.get("trustWrites") == 10 and browser.get("finalAgentCount") == 0 and browser.get("closeStatus") == 204 and browser.get("lineage") == {"restartWrites": 1, "forkWrites": 1, "childCloseWrites": 1}, "lineage-browser-check")
    records = read_store(scope, wrapper, h1, activation)
    h1.require(len(records) == 2, "lineage-final-count")
    # validate both real final retirements against the previously proved current owners
    for before in checkpoints["fork"]:
        matched = [row for row in records if row.get("threadId") == before["threadId"]]
        h1.require(len(matched) == 1 and {**matched[0], "retirement": None} == before, "lineage-final-owner")
        require_retirement(h1, matched[0].get("retirement"), before)
    return {"browser": browser, "lineage": {"newOwnerDigest": h1.digest_json(checkpoints["new"][0]["owner"]),
            "resumedOwnerDigest": h1.digest_json(checkpoints["resume"][0]["owner"]), "sameThreadAndRoot": True,
            "forkOwnerDigest": h1.digest_json(checkpoints["fork"][1]["owner"]), "sourceStillLive": True,
            "distinctForkThreadAndRoot": True, "gracefulRetirements": 3, "realModelRequests": 0}}


def main():
    """Regenerate the approved profile and qualify only contained no-model lineage."""
    import importlib.util
    import os
    import re
    import sys

    spec = importlib.util.spec_from_file_location("stock_product_lineage_activation", Path(__file__).with_name("verify-stock-omx-product-activation.py"))
    activation = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = activation
    spec.loader.exec_module(activation)
    h1 = activation.load_script("stock_product_lineage_h1", "verify-stock-omx-product-harness.py")
    bootstrap = activation.load_script("stock_product_lineage_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = activation.load_script("stock_product_lineage_profile", "verify-stock-omx-product-profile.py")
    wrapper = bootstrap.load_wrapper()
    boot = None
    try:
        args = activation.parse_args()
        h1.require(args.approved_review_digest == activation.APPROVED_REVIEW_DIGEST and os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1", "lineage-approval")
        scope = wrapper.validate_scope(args)
        h1.require(scope.root == activation.FIXED_ROOT and scope.provenance.readonly, "lineage-scope")
        activation.require_sources_readonly(h1, wrapper)
        home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("stock-product-activation", home, codex, workspace, state, tmp, None, None, {})
        with activation.qualification_gate(h1, "lineage-baseline"):
            baseline = bootstrap.private_process_census(wrapper)
        with activation.qualification_gate(h1, "lineage-profile"):
            hooks, expected, credentials = activation.stage_approved_profile(scope, paths, wrapper, bootstrap, profile, h1)
            cache_hooks = next((codex / "plugins/cache/oh-my-codex-local/oh-my-codex").glob("*/hooks/hooks.json"))
            hooks_before = h1.sha256_file(cache_hooks)
            cache = cache_hooks.parent.parent
            bundle_before = profile.plugin_bundle_hash(cache)
        with activation.qualification_gate(h1, "lineage-product-build"):
            build, env = activation.stage_compiled_product(scope, paths, wrapper, h1)
        try:
            with activation.qualification_gate(h1, "lineage-product-boot"):
                boot = activation.boot_product(scope, paths, wrapper, h1, env)
            with activation.qualification_gate(h1, "lineage-browser"):
                result = run_lineage_checkpoint(scope, paths, wrapper, h1, activation, boot, expected)
            with activation.qualification_gate(h1, "lineage-native-trust"):
                trust = activation.verify_native_trust(codex, hooks, h1)
                h1.require(h1.sha256_file(cache_hooks) == hooks_before and profile.plugin_bundle_hash(cache) == bundle_before, "lineage-plugin-write-fence")
                h1.require(bootstrap.validate_review_has_no_credentials(codex) == credentials and not (codex / "auth.json").exists(), "lineage-credential-fence")
            with activation.qualification_gate(h1, "lineage-cleanup"):
                cleanup = activation.cleanup_product(scope, wrapper, bootstrap, h1, env, boot, baseline)
                wrapper.revalidate_source_digests(scope.provenance)
                active_bytes = h1.fixture_bytes(scope.root)
            receipt = {
                "schema": "rac-stock-omx-product-lineage-report/v1", "status": "complete", "provider": "stock-omx", "compiledProduct": True,
                "contained": True, "approvedReviewDigest": activation.APPROVED_REVIEW_DIGEST,
                "trust": {"writes": 10, "nativeExactReadback": True, "stateDigest": trust, "extraTrustedRows": 0},
                "lineage": result["lineage"], "modelRequests": 0, "credentials": credentials, "build": build,
                "cleanup": cleanup, "activeBytes": active_bytes, "quarantineCount": cleanup["quarantineCount"],
            }
        finally:
            active_failure = sys.exc_info()[0] is not None
            try:
                activation.emergency_cleanup(scope, h1, env, boot)
            except Exception:
                # preserve an existing classified failure; otherwise cleanup itself must fail
                if not active_failure:
                    raise h1.ProductHarnessFailure("lineage-emergency-cleanup")
        print(json.dumps(receipt, sort_keys=True))
        return 0
    except Exception as error:
        # emit only fixed content-free qualification stages
        gate = getattr(error, "gate", None)
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,100}(?::[0-9]{3})?", gate) is None:
            gate = "private-diagnostic"
        print(f"stock product activation failed: {gate}", file=sys.stderr)
        return 1


# invoke only as the isolated fixed lineage entrypoint
if __name__ == "__main__":
    raise SystemExit(main())
