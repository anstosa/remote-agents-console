#!/usr/bin/env python3
"""Commit one approved hook review and prove a genuine no-model stock OMX New lifecycle."""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import stat
import subprocess
import sys
import tomllib
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Mapping, Sequence

FIXED_ROOT = Path("/tmp/s-000000000001")
SOURCE_REPO = Path(__file__).resolve().parents[1]
APPROVED_REVIEW_DIGEST = "sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f"
REPORT_SCHEMA = "rac-stock-omx-product-activation-report/v1"
BROWSER_SCHEMA = "rac-stock-omx-product-activation-browser/v1"
EXPECTED_HOOKS_SCHEMA = "rac-stock-omx-product-activation-hooks/v1"
ACTIVATION_INPUT = "RAC visible no-model initialization; this startup input must be stopped before inference."
OWNER_SCHEMA = "rac-stock-omx-owner-evidence/v1"
STORE_SCHEMA = "rac-stock-omx-conversation-store/v1"
RECORD_SCHEMA = "rac-stock-omx-conversation/v1"
RETIREMENT_SCHEMA = "rac-stock-omx-retirement-proof/v1"
MAX_ROLLOUT_BYTES = 4 * 1024 * 1024
MAX_ROLLOUT_LINES = 4096


@contextmanager
def qualification_gate(h1, gate: str):
    """Collapse private exceptions into one fixed activation stage without hiding known gates."""
    try:
        yield
    except Exception as error:
        # an already classified product failure retains its narrower content-free gate
        if isinstance(error, h1.ProductHarnessFailure):
            raise
        raise h1.ProductHarnessFailure(gate) from error


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse the four standard scope coordinates plus one immutable approval digest."""
    parser = argparse.ArgumentParser(description=__doc__)
    # every coordinate comes from the existing isolated outer harness
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin", "approved-review-digest"):
        parser.add_argument(f"--{name}", required=True)
    return parser.parse_args(argv)


def load_script(name: str, filename: str):
    """Load one fixed sibling source module without searching caller-controlled paths."""
    import importlib.util

    path = Path(__file__).with_name(filename)
    spec = importlib.util.spec_from_file_location(name, path)
    # absence of any reviewed helper is a closed qualification failure
    if spec is None or spec.loader is None:
        raise RuntimeError("source-module")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def require_sources_readonly(h1, wrapper) -> None:
    """Bind activation to the H1 closure and the new source-only driver."""
    h1.require_readonly_sources(wrapper)
    sources = (
        Path(__file__),
        SOURCE_REPO / "scripts/verify-stock-omx-product-profile.py",
        SOURCE_REPO / "scripts/verify-stock-omx-product-live-owner.py",
        SOURCE_REPO / "scripts/verify-stock-omx-product-real-provider.py",
        SOURCE_REPO / "scripts/verify-stock-omx-owner-host.ts",
        SOURCE_REPO / "apps/web/e2e/stock-omx-product-activation-browser.mjs",
        SOURCE_REPO / "apps/web/e2e/stock-omx-product-live-owner-browser.mjs",
    )
    # an outer read-write source mount could substitute reviewed activation code
    for path in sources:
        h1.require(path.is_file() and wrapper.path_is_readonly(path), "readonly-activation-source")


def exact_review(profile, bootstrap, h1, result: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Cross-check the regenerated portable manifest against raw native trust hashes."""
    h1.require(result.get("schema") == "rac-stock-omx-product-profile-review/v1", "approved-review")
    h1.require(result.get("status") == "awaiting-exact-hook-trust", "approved-review")
    h1.require(result.get("reviewDigest") == APPROVED_REVIEW_DIGEST, "approved-review")
    h1.require(bootstrap.review_digest(result.get("review")) == APPROVED_REVIEW_DIGEST, "approved-review")
    h1.require(result.get("threadStartRequests") == 0 and result.get("turnStartRequests") == 0, "review-effect")
    h1.require(result.get("modelRequests") == 0 and result.get("trustWrites") == 0, "review-effect")
    h1.require(result.get("quarantineCount") == 0, "review-effect")
    cleanup = result.get("cleanup")
    h1.require(isinstance(cleanup, dict) and cleanup.get("remainingPrivatePostBaselineProcesses") == 0, "review-cleanup")
    hooks = result.get("hookInventory")
    h1.require(isinstance(hooks, list) and len(hooks) == 10, "native-hook-inventory")
    h1.require(len({row.get("key") for row in hooks if isinstance(row, dict)}) == 10, "native-hook-inventory")
    h1.require([row.get("displayOrder") for row in hooks] == list(range(10)), "native-hook-inventory")
    bundle = result.get("nativePluginContentHash")
    h1.require(isinstance(bundle, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", bundle) is not None, "native-hook-hash")
    plugin_count = 0
    stopper_count = 0
    # bind every currentHash to either the reviewed bundle or exact fixed stopper declaration
    for row in hooks:
        h1.require(isinstance(row, dict), "native-hook-inventory")
        current = row.get("currentHash")
        h1.require(row.get("enabled") is True and row.get("isManaged") is False, "native-hook-inventory")
        h1.require(row.get("trustStatus") == "untrusted" and row.get("handlerType") == "command", "native-hook-inventory")
        # plugin hashes must preserve both declaration and current materialized bundle components
        if row.get("source") == "plugin":
            plugin_count += 1
            h1.require(isinstance(current, str) and current.endswith(f"/{bundle}"), "native-hook-hash")
            h1.require(re.fullmatch(r"sha256:[a-f0-9]{64}/sha256:[a-f0-9]{64}", current) is not None, "native-hook-hash")
        else:
            stopper_count += 1
            command = str(row.get("command", "")).replace("<private>", str(FIXED_ROOT))
            h1.require(row.get("source") == "sessionFlags" and current == profile.stopper_hash(command), "native-hook-hash")
    h1.require(plugin_count == 9 and stopper_count == 1, "native-hook-inventory")
    h1.require(profile.portable_hook_review(hooks, bundle) == result.get("review", {}).get("hooks"), "native-hook-hash")
    return hooks


def stage_approved_profile(scope, paths, wrapper, bootstrap, profile, h1) -> tuple[list[dict[str, Any]], Path, dict[str, int]]:
    """Regenerate the exact approved profile once and publish private browser expectations."""
    codex = paths.codex_home
    with qualification_gate(h1, "approved-profile-freshness"):
        h1.require(not any(codex.iterdir()), "fresh-product-profile")
        credentials = bootstrap.validate_review_has_no_credentials(codex)
        h1.require(credentials == {"credentialEnvironmentObserved": 0, "credentialFilesObserved": 0}, "credential-fence")
    with qualification_gate(h1, "approved-profile-native-review"):
        result = profile.review(scope, wrapper, bootstrap)
    with qualification_gate(h1, "approved-profile-manifest"):
        hooks = exact_review(profile, bootstrap, h1, result)
    with qualification_gate(h1, "approved-profile-browser-evidence"):
        h1.require(bootstrap.validate_review_has_no_credentials(codex) == credentials, "credential-fence")
        expected = scope.subpaths["evidence"] / "product-activation-expected-hooks.json"
        body = {"schema": EXPECTED_HOOKS_SCHEMA, "approvedReviewDigest": APPROVED_REVIEW_DIGEST, "hooks": hooks}
        bootstrap.private_write(expected, (json.dumps(body, sort_keys=True, separators=(",", ":")) + "\n").encode())
        h1.private_file(expected)
    return hooks, expected, credentials


def stage_compiled_product(scope, paths, wrapper, h1) -> tuple[dict[str, str], dict[str, str]]:
    """Build the source product into the private checkout and return its closed environment."""
    env = h1.fixed_environment(scope, paths)
    build = h1.stage_compiled_product(scope, paths, wrapper, env)
    h1.fixture_bytes(scope.root)
    return build, env


def boot_product(scope, paths, wrapper, h1, env: Mapping[str, str]) -> dict[str, Any]:
    """Start the private tmux socket and actual compiled product helper."""
    tmux_identity = h1.start_tmux(scope, env)
    product = None
    product_log = None
    # a failed product boot leaves cleanup ownership with the returned context
    try:
        product, product_log = h1.start_product(scope, h1.product_environment(scope, paths))
        ready_path = scope.subpaths["evidence"] / "product-ready-initial.json"
        ready = h1.wait_receipt(ready_path, product, wrapper, h1.PRODUCT_START_SECONDS)
        base_url, credential = h1.validate_ready(scope, ready)
        return {
            "product": product, "productLog": product_log, "ready": ready,
            "baseUrl": base_url, "credential": credential, "tmuxIdentity": tmux_identity,
            "tmuxClosed": False, "closed": None,
        }
    except Exception:
        # terminate only the product process and private socket allocated above
        if product is not None and product.poll() is None:
            product.terminate()
            try:
                product.wait(timeout=h1.PRODUCT_STOP_SECONDS)
            except subprocess.TimeoutExpired:
                os.killpg(product.pid, signal.SIGKILL)
                product.wait()
        # the log descriptor is runner-owned even when product startup fails
        if product_log is not None:
            product_log.close()
        # use the exact socket identity captured before product creation
        if h1.TMUX_SOCKET.exists():
            metadata = h1.TMUX_SOCKET.lstat()
            if stat.S_ISSOCK(metadata.st_mode) and (metadata.st_dev, metadata.st_ino) == tmux_identity[:2]:
                subprocess.run(["/usr/bin/tmux", "-S", str(h1.TMUX_SOCKET), "kill-server"], cwd=scope.root, env=dict(env),
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
        raise


def run_browser_activation(scope, paths, h1, boot: Mapping[str, Any], expected: Path, wrapper=None) -> dict[str, Any]:
    """Use the authenticated product API for exact trust, New, proof reads and graceful close."""
    try:
        # contained qualification pauses the same browser after owner proof for an independent live host check
        if os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1":
            h1.require(wrapper is not None, "live-owner-checkpoint-scope")
            live = load_script("product_live_owner_checkpoint", "verify-stock-omx-product-live-owner.py")
            output = live.run_live_checkpoint(scope, paths, wrapper, h1, sys.modules[__name__], boot, expected)
        else:
            output = h1.run_bounded(
                [str(scope.provenance.node_entrypoint), str(SOURCE_REPO / "apps/web/e2e/stock-omx-product-activation-browser.mjs"),
                 "--base-url", boot["baseUrl"], "--password-file", str(boot["credential"]),
                 "--profile-path", str(scope.subpaths["browser"]), "--expected-hooks-file", str(expected)],
                cwd=scope.root, env=h1.browser_environment(scope, paths), timeout=240.0, gate="browser-activation-check",
            )
    except h1.ProductHarnessFailure as error:
        log_path = scope.subpaths["logs"] / "product-harness.log"
        raw = b""
        # lifecycle output can precede the final refusal, so inspect only the bounded current tail
        if log_path.is_file():
            with log_path.open("rb") as stream:
                stream.seek(max(0, log_path.stat().st_size - h1.PRODUCT_LOG_LIMIT_BYTES))
                raw = stream.read(h1.PRODUCT_LOG_LIMIT_BYTES)
        hook_matches = re.findall(rb"\[native hook trust commit\] ([a-z_]{1,64})\b", raw)
        provider_matches = re.findall(rb"\[native stock OMX launch\] ([a-z_]{1,64})\b", raw)
        runtime_matches = re.findall(rb"\[native stock OMX runtime\] ([a-z_]{1,64})\b", raw)
        owner_matches = re.findall(rb"\[native stock OMX owner\] ([a-z0-9_]{1,64})\b", raw)
        owner_field_matches = re.findall(rb"\[native stock OMX owner field\] ([a-z_]{1,32})\b", raw)
        owner_hash_matches = re.findall(rb"\[native stock OMX owner hash\] ([a-z_]{1,64})\b", raw)
        product_matches = re.findall(rb"\[native stock OMX product\] ([a-z_]{1,64})\b", raw)
        spawned_matches = re.findall(rb"\[native question spawned\] ([a-z_]{1,64})\b", raw)
        initialize_matches = re.findall(rb"\[native stock OMX initialize\] ([a-z_]{1,64})\b", raw)
        notice_matches = re.findall(rb"\[native stock OMX notice\] ([A-Za-z0-9_/.-]{1,64})\b", raw)
        context_matches = re.findall(rb"\[native question admission\] ([a-z_]{1,64})\b", raw)
        config_matches = re.findall(rb"\[native config evidence\] ([a-z_]{1,64})\b", raw)
        close_matches = re.findall(rb"\[native stock OMX close\] ([a-z_]{1,64})\b", raw)
        retirement_matches = re.findall(rb"\[native stock OMX retirement\] ([a-z0-9_]{1,92})\b", raw)
        diagnostic = hook_matches[-1] if hook_matches else None
        provider_diagnostic = provider_matches[-1] if provider_matches else None
        runtime_diagnostic = runtime_matches[-1] if runtime_matches else None
        owner_diagnostic = owner_matches[-1] if owner_matches else None
        product_diagnostic = product_matches[-1] if product_matches else None
        spawned_diagnostic = spawned_matches[-1] if spawned_matches else None
        initialize_diagnostic = initialize_matches[-1] if initialize_matches else None
        context_diagnostic = context_matches[-1] if context_matches else None
        config_diagnostic = config_matches[-1] if config_matches else None
        close_diagnostic = close_matches[-1] if close_matches else None
        retirement_diagnostic = retirement_matches[-1] if retirement_matches else None
        # add only one product-owned mismatch category before an optional HTTP status
        if diagnostic is not None or provider_diagnostic is not None or runtime_diagnostic is not None or owner_diagnostic is not None or product_diagnostic is not None or spawned_diagnostic is not None or initialize_diagnostic is not None or context_diagnostic is not None or config_diagnostic is not None or close_diagnostic is not None or retirement_diagnostic is not None:
            use_context = context_diagnostic is not None and "admission_installed_context_changed" in error.gate
            use_config = config_diagnostic is not None and "ctx_config_layers" in error.gate
            use_runtime = runtime_diagnostic is not None and (
                "bootstrap_runtime_" in error.gate or provider_diagnostic is not None and provider_diagnostic.startswith(b"bootstrap_runtime_")
            )
            use_spawned = use_runtime and runtime_diagnostic == b"manifest" and spawned_diagnostic is not None
            use_initialize = use_spawned and spawned_diagnostic == b"dep_app_server_protocol" and initialize_diagnostic is not None
            provider_owner = provider_diagnostic is not None and provider_diagnostic.startswith(b"bootstrap_owner_")
            use_owner = provider_owner or owner_diagnostic is not None and ("new-omx-launch" in error.gate or "bootstrap_owner_prepare" in error.gate or provider_diagnostic == b"bootstrap_owner_prepare")
            use_product = product_diagnostic is not None and "new-omx-launch" in error.gate
            use_close = "product-close" in error.gate and (retirement_diagnostic is not None or close_diagnostic is not None)
            selected = diagnostic if diagnostic is not None else retirement_diagnostic if use_close and retirement_diagnostic is not None else close_diagnostic if use_close else config_diagnostic if use_config else context_diagnostic if use_context else initialize_diagnostic if use_initialize else spawned_diagnostic if use_spawned else runtime_diagnostic if use_runtime else (owner_diagnostic if owner_diagnostic is not None else provider_diagnostic) if use_owner else product_diagnostic if use_product else provider_diagnostic
            # a generic admission response without its provider stage cannot borrow an unrelated earlier context diagnostic
            if selected is None:
                raise
            category = selected.decode("ascii")
            # provider-owned receipt stages drop only the redundant generic bootstrap prefix
            if provider_owner and owner_diagnostic is None and category.startswith("bootstrap_owner_"):
                category = category[len("bootstrap_owner_"):]
            # attach every fixed changed inventory field while retaining no native values
            if use_owner and category == "prepare_inventory_fields" and owner_field_matches:
                fields = sorted({field.decode("ascii") for field in owner_field_matches})
                category = f"{category}_{'_'.join(fields)}"
            # repeated fixed owner stages retain every currentHash component class in one run
            if use_owner and category == "prepare_inventory_hash_multiple":
                prefix = "prepare_inventory_hash_"
                drifts = sorted({row.decode("ascii")[len(prefix):] for row in owner_matches
                                 if row.decode("ascii").startswith(prefix)
                                 and row.decode("ascii") not in {"prepare_inventory_hash_multiple", "prepare_inventory_hash_unresolved"}})
                print(json.dumps({"ownerInventoryHashDrift": drifts}, separators=(",", ":")), flush=True)
                detailed = f"{prefix}{'_and_'.join(drifts)}"
                if drifts and len(detailed) <= 80:
                    category = detailed
            # currentHash relationships are public fixed labels, never native digest bytes
            if use_owner and owner_hash_matches:
                hash_drift = sorted({row.decode("ascii") for row in owner_hash_matches})
                print(json.dumps({"ownerInventoryHashDrift": hash_drift}, separators=(",", ":")), flush=True)
                # the usual small drift set also remains attached to the fixed gate
                if len(category) + sum(len(row) + 1 for row in hash_drift) <= 80:
                    category = f"{category}_{'_'.join(hash_drift)}"
            # preserve only one bounded method name when the fixed stage cannot classify it yet
            if category == "pre_owner_notice_other" and notice_matches:
                method = notice_matches[-1].decode("ascii")
                category = f"pre_owner_notice_{re.sub(r'[^A-Za-z0-9]+', '_', method).strip('_').lower()}"
            _base, separator, status = error.gate.rpartition(":")
            # select one fixed owner namespace instead of retaining the generic browser prefix
            if category.startswith("pre_owner_notice_"):
                namespace = ""
            elif use_close: namespace = "retirement_" if retirement_diagnostic is not None else "close_"
            elif use_initialize: namespace = "initialize_"
            elif use_spawned: namespace = "manifest_"
            elif use_runtime: namespace = "runtime_"
            elif use_owner: namespace = "owner_"
            elif use_product: namespace = "product_"
            elif use_config: namespace = "config_"
            elif use_context or category.startswith(("ctx_", "dep_", "omx_")): namespace = "context_"
            elif diagnostic is not None: namespace = "hook_"
            else: namespace = "provider_"
            # augmented detail never displaces the owning fixed stage at the outer length boundary
            safe_category = category if len(namespace) + len(category) <= 92 else selected.decode("ascii")
            refined = f"{namespace}{safe_category}{f':{status}' if separator and status.isdigit() else ''}"
            if re.fullmatch(r"[a-z0-9_-]{1,100}(?::[0-9]{3})?", refined) is None:
                raise h1.ProductHarnessFailure("product-diagnostic-bound") from error
            raise h1.ProductHarnessFailure(refined) from error
        raise
    h1.require(len(output.splitlines()) == 1, "browser-activation-check")
    try:
        report = json.loads(output)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise h1.ProductHarnessFailure("browser-activation-check") from error
    h1.require(isinstance(report, dict) and report.get("schema") == BROWSER_SCHEMA, "browser-activation-check")
    h1.require(report.get("authenticated") is True and report.get("approvedReviewDigest") == APPROVED_REVIEW_DIGEST, "browser-activation-check")
    inventory = report.get("hookInventory")
    h1.require(isinstance(inventory, dict) and inventory.get("count") == 10 and inventory.get("trustedReadback") is True, "browser-activation-check")
    h1.require(report.get("trustWrites") == 10 and report.get("ordinaryPromptWrites") == 0, "browser-activation-check")
    # contained activation must prove the exact live owner before the browser closes it
    if os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1":
        h1.require(report.get("liveOwnerVerified") is True and isinstance(report.get("liveOwnerReceiptSha256"), str) and report.get("renderedAgentPanel") is True and report.get("browserParkedAndRestored") is True, "live-owner-checkpoint-proof")
    h1.require(report.get("explicitModelSelections") == 0 and report.get("bootstrapTranscriptItems") == 1
               and isinstance(report.get("bootstrapTurnId"), str), "browser-activation-check")
    h1.require(report.get("finalAgentCount") == 0 and report.get("closeStatus") == 204, "browser-activation-check")
    agent = report.get("liveAgent")
    h1.require(agent == {"kind": "omx", "transport": "structured", "lifecycle": "live"}, "browser-activation-check")
    h1.require(isinstance(report.get("agentId"), str) and isinstance(report.get("conversationId"), str), "browser-activation-check")
    return report


def verify_native_trust(codex: Path, hooks: Sequence[Mapping[str, Any]], h1) -> str:
    """Read the actual native config and require only the ten approved exact hashes."""
    config_path = codex / "config.toml"
    h1.private_file(config_path)
    try:
        config = tomllib.loads(config_path.read_text())
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        raise h1.ProductHarnessFailure("native-trust-readback") from error
    states = config.get("hooks", {}).get("state") if isinstance(config.get("hooks"), dict) else None
    expected = {}
    # native config/batchWrite decomposes composite plugin hashes into declaration and content fields
    for row in hooks:
        current = str(row["currentHash"])
        if row.get("source") == "plugin":
            declaration, content = current.split("/", 1)
            expected[str(row["key"])] = {"trusted_hash": declaration, "trusted_content_hash": content}
        else:
            expected[str(row["key"])] = {"trusted_hash": current}
    h1.require(states == expected, "native-trust-readback")
    return h1.digest_json(expected)


def user_response_text(record: Mapping[str, Any]) -> str | None:
    """Extract one persisted native user response item without interpreting other records."""
    payload = record.get("payload")
    # only response-item user messages can represent an operator-visible input
    if record.get("type") != "response_item" or not isinstance(payload, dict) or payload.get("type") != "message" or payload.get("role") != "user":
        return None
    content = payload.get("content")
    # malformed content cannot prove the fixed initialization input
    if not isinstance(content, list):
        return None
    texts = []
    # preserve each textual item in native order
    for item in content:
        if isinstance(item, dict) and isinstance(item.get("text"), str):
            texts.append(item["text"])
    return "\n".join(texts)


def verify_visible_bootstrap(codex: Path, thread_id: str, workspace: Path, h1) -> dict[str, Any]:
    """Require stable stopped-turn metadata without inventing pre-recorded user input."""
    candidates = list((codex / "sessions").rglob(f"rollout-*-{thread_id}.jsonl"))
    h1.require(len(candidates) == 1, "activation-rollout-candidate")
    rollout = candidates[0]
    h1.private_file(rollout)
    h1.require(rollout.stat().st_size <= MAX_ROLLOUT_BYTES, "activation-rollout-size")
    records = []
    # every bounded JSONL record must decode before it can support activation evidence
    for line in rollout.read_text().splitlines():
        h1.require(len(records) < MAX_ROLLOUT_LINES, "activation-rollout-size")
        try:
            value = json.loads(line)
        except json.JSONDecodeError as error:
            raise h1.ProductHarnessFailure("activation-rollout-json") from error
        h1.require(isinstance(value, dict), "activation-rollout-json")
        records.append(value)
    h1.require(len(records) >= 1, "activation-rollout-json")
    metadata = records[0]
    payload = metadata.get("payload")
    h1.require(metadata.get("type") == "session_meta" and isinstance(payload, dict), "activation-rollout-metadata")
    h1.require(payload.get("id") == thread_id and payload.get("cwd") == str(workspace), "activation-rollout-metadata")
    user_inputs = [text for record in records if (text := user_response_text(record)) is not None]
    h1.require(ACTIVATION_INPUT not in user_inputs, "activation-rollout-input-count")
    h1.require(all(text.startswith("# AGENTS.md instructions") or text.startswith("<environment_context>") for text in user_inputs), "activation-rollout-ordinary-input")
    assistant_messages = [record for record in records if record.get("type") == "response_item"
                          and isinstance(record.get("payload"), dict) and record["payload"].get("type") == "message"
                          and record["payload"].get("role") == "assistant"]
    h1.require(assistant_messages == [], "activation-rollout-assistant-output")
    return {"activationInputs": 0, "ordinaryInputs": 0, "assistantMessages": 0,
            "rolloutDigest": h1.digest_json(records)}


def verify_owner_proof(scope, wrapper, h1, browser: Mapping[str, Any]) -> dict[str, Any]:
    """Validate the committed owner and exact graceful retirement produced by the stock provider."""
    store_path = scope.root / "rac/.data/structured/stock-omx-conversations/stock-omx-conversations.json"
    h1.private_file(store_path)
    store = wrapper.read_limited_json(store_path)
    h1.require(store.get("schema") == STORE_SCHEMA and isinstance(store.get("revision"), int), "owner-store")
    records = store.get("records")
    h1.require(isinstance(records, list) and len(records) == 1, "owner-store")
    record = records[0]
    h1.require(isinstance(record, dict) and record.get("schema") == RECORD_SCHEMA, "owner-store")
    h1.require(record.get("phase") == "committed" and record.get("operation") == "new", "owner-store")
    h1.require(record.get("forkSource") is None and record.get("archivedOwners") == [], "owner-store")
    owner = record.get("owner")
    h1.require(isinstance(owner, dict) and owner.get("schema") == OWNER_SCHEMA, "owner-receipt")
    contained = os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1"
    # contained qualification requires its durable launch attempt and host/inner mapping receipt
    if contained:
        h1.require(isinstance(owner.get("containment"), dict) and owner["containment"].get("schema") == "rac-stock-omx-owner-containment/v1", "owner-containment")
        h1.require(isinstance(record.get("launchAttempt"), dict) and isinstance(record.get("containmentDigest"), str), "owner-containment")
    else:
        h1.require(owner.get("containment") is None, "owner-containment")
    thread_id = owner.get("threadId")
    h1.require(thread_id == browser.get("conversationId") == record.get("threadId"), "owner-receipt")
    h1.require(owner.get("turnId") == browser.get("bootstrapTurnId"), "owner-receipt")
    h1.require(isinstance(owner.get("turnId"), str) and 0 < len(owner["turnId"]) <= 160, "owner-receipt")
    h1.require(isinstance(owner.get("ownerId"), str) and 0 < len(owner["ownerId"]) <= 160, "owner-receipt")
    h1.require(isinstance(owner.get("lineageToken"), str) and 0 < len(owner["lineageToken"]) <= 1024, "owner-receipt")
    h1.require(isinstance(owner.get("nativeStartedAt"), str)
               and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", owner["nativeStartedAt"]) is not None,
               "owner-receipt")
    history = owner.get("history")
    h1.require(isinstance(history, dict) and isinstance(history.get("startIndex"), int), "owner-receipt")
    h1.require(isinstance(history.get("reconciledIndex"), int) and history["startIndex"] < history["reconciledIndex"], "owner-receipt")
    wrapper_process = owner.get("wrapper")
    child_process = owner.get("child")
    h1.require(isinstance(wrapper_process, dict) and isinstance(child_process, dict), "owner-receipt")
    h1.require(wrapper_process.get("pid") != child_process.get("pid"), "owner-receipt")
    h1.require(wrapper_process.get("bootId") == child_process.get("bootId") and wrapper_process.get("uid") == child_process.get("uid"), "owner-receipt")
    retirement = record.get("retirement")
    h1.require(isinstance(retirement, dict) and retirement.get("schema") == RETIREMENT_SCHEMA, "owner-retirement")
    h1.require(retirement.get("basis") == "graceful-stop-receipt", "owner-retirement")
    h1.require(retirement.get("threadId") == thread_id and retirement.get("ownerId") == owner.get("ownerId"), "owner-retirement")
    h1.require(retirement.get("wrapper") == wrapper_process and retirement.get("child") == child_process, "owner-retirement")
    h1.require(retirement.get("recordGeneration") == record.get("generation"), "owner-retirement")
    rollout = verify_visible_bootstrap(scope.subpaths["codexHome"], thread_id, scope.subpaths["workspace"], h1)
    return {
        "threadId": thread_id,
        "turnId": owner["turnId"],
        "ownerDigest": h1.digest_json(owner),
        "retirementDigest": h1.digest_json(retirement),
        "rollout": rollout,
        "contained": contained,
    }


def verify_contained_live_owner(scope, h1, state_root: Path, owner: Mapping[str, Any]) -> None:
    """Invoke the source retained-owner verifier for exact host and namespace evidence."""
    helper = SOURCE_REPO / "scripts/verify-stock-omx-owner-host.ts"
    tsx = SOURCE_REPO / "apps/server/node_modules/tsx/dist/cli.mjs"
    environment = {
        "HOME": str(scope.subpaths["home"]),
        "CODEX_HOME": str(scope.subpaths["codexHome"]),
        "TMPDIR": str(scope.subpaths["tmp"]),
        "PATH": "/usr/bin:/bin",
        "NO_COLOR": "1",
    }
    try:
        completed = subprocess.run(
            [str(scope.provenance.node_entrypoint), str(tsx), str(helper), "--retained",
             str(state_root), str(scope.subpaths["workspace"])],
            cwd=scope.root, env=environment,
            # preserve the persisted receipt's insertion order because the native active digest binds raw JSON.stringify order
            input=(json.dumps({"receipt": owner}, separators=(",", ":")) + "\n").encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise h1.ProductHarnessFailure("live-owner-contained-verifier") from error
    h1.require(completed.returncode == 0 and len(completed.stdout) <= 4096, "live-owner-contained-verifier")
    try:
        lines = completed.stdout.decode("utf-8").splitlines()
        result = json.loads(lines[0]) if len(lines) == 1 else None
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise h1.ProductHarnessFailure("live-owner-contained-verifier") from error
    h1.require(result == {"status": "verified"}, "live-owner-contained-verifier")


def verify_live_owner_proof(scope, wrapper, h1, browser: Mapping[str, Any]) -> dict[str, Any]:
    """Validate one committed active owner against its exact live births and host state files."""
    store_path = scope.root / "rac/.data/structured/stock-omx-conversations/stock-omx-conversations.json"
    h1.private_file(store_path)
    store = wrapper.read_limited_json(store_path)
    records = store.get("records")
    h1.require(store.get("schema") == STORE_SCHEMA and isinstance(records, list) and len(records) == 1, "live-owner-store")
    record = records[0]
    h1.require(isinstance(record, dict) and record.get("schema") == RECORD_SCHEMA, "live-owner-store")
    h1.require(record.get("phase") == "committed" and record.get("operation") == "new", "live-owner-store")
    h1.require(record.get("retirement") is None and record.get("forkSource") is None and record.get("archivedOwners") == [], "live-owner-store")
    owner = record.get("owner")
    h1.require(isinstance(owner, dict) and owner.get("schema") == OWNER_SCHEMA, "live-owner-receipt")
    thread_id = owner.get("threadId")
    h1.require(thread_id == browser.get("conversationId") == record.get("threadId"), "live-owner-receipt")
    h1.require(owner.get("turnId") == browser.get("bootstrapTurnId"), "live-owner-receipt")
    wrapper_process = owner.get("wrapper")
    child_process = owner.get("child")
    h1.require(isinstance(wrapper_process, dict) and isinstance(child_process, dict), "live-owner-receipt")
    h1.require(wrapper_process.get("pid") != child_process.get("pid"), "live-owner-receipt")
    h1.require(wrapper_process.get("bootId") == child_process.get("bootId") and wrapper_process.get("uid") == child_process.get("uid"), "live-owner-receipt")
    root_path = record.get("rootPath")
    h1.require(isinstance(root_path, str) and root_path.startswith(str(scope.root / "rac/.data/structured/stock-omx-conversations/")), "live-owner-root")
    state_root = Path(root_path) / ".omx/state"
    containment = owner.get("containment")
    # contained pointers and history use namespace-local pids, so verify them through the owning source contract
    if containment is not None:
        h1.require(isinstance(containment, dict) and containment.get("schema") == "rac-stock-omx-owner-containment/v1", "live-owner-containment")
        verify_contained_live_owner(scope, h1, state_root, owner)
        rollout = verify_visible_bootstrap(scope.subpaths["codexHome"], str(thread_id), scope.subpaths["workspace"], h1)
        return {"threadId": thread_id, "ownerReceiptSha256": h1.digest_json(owner), "rollout": rollout, "contained": True}
    boot_id = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    h1.require(boot_id == wrapper_process.get("bootId"), "live-owner-process")
    observed: dict[str, tuple[int, int, int, int]] = {}
    # bind both persisted process receipts to their current PID births and private workspace
    for label, process in (("wrapper", wrapper_process), ("child", child_process)):
        pid = process.get("pid")
        h1.require(type(pid) is int and pid > 1 and isinstance(process.get("startTime"), str), "live-owner-process")
        raw = Path(f"/proc/{pid}/stat").read_text(encoding="ascii")
        parsed = wrapper.parse_proc_stat(raw)
        h1.require(str(parsed[3]) == process["startTime"], "live-owner-process")
        uid_line = next((line for line in Path(f"/proc/{pid}/status").read_text(encoding="ascii").splitlines() if line.startswith("Uid:")), "")
        h1.require(uid_line.split()[1:2] == [str(process.get("uid"))], "live-owner-process")
        h1.require(Path(f"/proc/{pid}/cwd").resolve(strict=True) == scope.subpaths["workspace"], "live-owner-process")
        observed[label] = parsed
    h1.require(observed["child"][0] == wrapper_process["pid"], "live-owner-process")
    h1.require(observed["wrapper"][1] == wrapper_process["pid"] and observed["wrapper"][2] == wrapper_process["pid"], "live-owner-process")
    h1.require(observed["child"][2] == observed["wrapper"][2], "live-owner-process")
    pointer_path = state_root / "session.json"
    sidecar_path = state_root / "sessions" / str(thread_id) / "session-owner.json"
    h1.private_file(pointer_path)
    h1.private_file(sidecar_path)
    pointer = wrapper.read_limited_json(pointer_path)
    sidecar = wrapper.read_limited_json(sidecar_path)
    h1.require(pointer.get("session_id") == owner.get("ownerId") and pointer.get("native_session_id") == thread_id, "live-owner-readback")
    h1.require(pointer.get("owner_omx_session_id") is None and pointer.get("launch_lineage_token") == owner.get("lineageToken"), "live-owner-readback")
    h1.require(pointer.get("cwd") == str(scope.subpaths["workspace"]) and pointer.get("state_root") == str(state_root), "live-owner-readback")
    h1.require(pointer.get("pid") == child_process["pid"] and pointer.get("process_identity") == {"platform": "linux", "birth": child_process["startTime"]}, "live-owner-readback")
    h1.require(sidecar.get("session_id") == thread_id and sidecar.get("native_session_id") == thread_id, "live-owner-readback")
    h1.require(sidecar.get("cwd") == str(scope.subpaths["workspace"]) and sidecar.get("state_root") == str(sidecar_path.parent), "live-owner-readback")
    h1.require(sidecar.get("pid") == child_process["pid"] and sidecar.get("process_identity") == pointer.get("process_identity"), "live-owner-readback")
    h1.require(sidecar.get("started_at") == owner.get("nativeStartedAt"), "live-owner-readback")
    rollout = verify_visible_bootstrap(scope.subpaths["codexHome"], str(thread_id), scope.subpaths["workspace"], h1)
    return {"threadId": thread_id, "ownerReceiptSha256": h1.digest_json(owner), "rollout": rollout, "contained": False}


def cleanup_product(scope, wrapper, bootstrap, h1, env: Mapping[str, str], boot: dict[str, Any], baseline: Mapping[str, Any]) -> dict[str, Any]:
    """Close the product, listener and exact private tmux socket, then prove zero private processes."""
    closed_path = scope.subpaths["evidence"] / "product-closed-initial.json"
    closed = h1.stop_product(boot["product"], closed_path, wrapper, boot["ready"])
    boot["closed"] = closed
    boot["tmuxClosed"] = h1.stop_tmux(scope, boot["tmuxIdentity"], env)
    h1.require(h1.listener_closed(boot["baseUrl"]), "listener-stop")
    quarantine = h1.quarantine_count(scope)
    remaining = bootstrap.verify_private_process_cleanup(wrapper, baseline)
    h1.require(remaining == 0, "process-cleanup")
    return {
        "listenerClosed": True,
        "tmuxClosed": boot["tmuxClosed"],
        "productClosedReceipt": closed.get("closed") is True,
        "remainingAgentRecords": closed.get("remainingAgentRecords"),
        "remainingPrivatePostBaselineProcesses": remaining,
        "quarantineCount": quarantine,
    }


def emergency_cleanup(scope, h1, env: Mapping[str, str], boot: dict[str, Any] | None) -> None:
    """Settle only runner-owned product and tmux identities after a failed gate."""
    # no product or socket was allocated before boot returned
    if boot is None:
        return
    product = boot.get("product")
    # terminate the exact process group only when graceful cleanup did not already finish
    if product is not None and product.poll() is None:
        product.terminate()
        try:
            product.wait(timeout=h1.PRODUCT_STOP_SECONDS)
        except subprocess.TimeoutExpired:
            os.killpg(product.pid, signal.SIGKILL)
            product.wait()
    product_log = boot.get("productLog")
    # close the runner-owned descriptor after the process stops
    if product_log is not None and not product_log.closed:
        product_log.close()
    # stop only the exact private socket observed at creation
    if not boot.get("tmuxClosed") and h1.TMUX_SOCKET.exists():
        metadata = h1.TMUX_SOCKET.lstat()
        identity = boot.get("tmuxIdentity")
        if stat.S_ISSOCK(metadata.st_mode) and identity is not None and identity[:2] == (metadata.st_dev, metadata.st_ino):
            subprocess.run(["/usr/bin/tmux", "-S", str(h1.TMUX_SOCKET), "kill-server"], cwd=scope.root, env=dict(env),
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)


def run(args: argparse.Namespace) -> dict[str, Any]:
    """Run the approved source-only actual-product activation qualification."""
    h1 = load_script("stock_product_h1_activation", "verify-stock-omx-product-harness.py")
    bootstrap = load_script("stock_product_bootstrap_activation", "verify-stock-omx-bootstrap.py")
    wrapper = bootstrap.load_wrapper()
    profile = load_script("stock_product_profile_activation", "verify-stock-omx-product-profile.py")
    h1.require(args.approved_review_digest == APPROVED_REVIEW_DIGEST, "approval-digest")
    scope = wrapper.validate_scope(args)
    h1.require(scope.root == FIXED_ROOT and scope.provenance.readonly, "fixed-product-scope")
    require_sources_readonly(h1, wrapper)
    home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
    paths = wrapper.CandidatePaths("stock-product-activation", home, codex, workspace, state, tmp, None, None, {})
    with qualification_gate(h1, "activation-baseline"):
        baseline = bootstrap.private_process_census(wrapper)
    with qualification_gate(h1, "approved-profile-regeneration"):
        hooks, expected, credentials = stage_approved_profile(scope, paths, wrapper, bootstrap, profile, h1)
        cache_hooks = next((codex / "plugins/cache/oh-my-codex-local/oh-my-codex").glob("*/hooks/hooks.json"))
        hooks_before = h1.sha256_file(cache_hooks)
        cache = cache_hooks.parent.parent
        bundle_before = profile.plugin_bundle_hash(cache)
    with qualification_gate(h1, "activation-product-build"):
        build, env = stage_compiled_product(scope, paths, wrapper, h1)
    boot = None
    try:
        with qualification_gate(h1, "activation-product-boot"):
            boot = boot_product(scope, paths, wrapper, h1, env)
        with qualification_gate(h1, "activation-browser"):
            try:
                browser = run_browser_activation(scope, paths, h1, boot, expected, wrapper)
            except Exception as error:
                # the pinned native fingerprint covers every cache byte, including both stock markers
                bundle_after = profile.plugin_bundle_hash(cache)
                if bundle_after != bundle_before:
                    raise h1.ProductHarnessFailure("plugin-bundle-changed") from error
                gate = getattr(error, "gate", None)
                # retain the independently proved unchanged-bundle result in the fixed failure gate
                if isinstance(gate, str):
                    base, separator, status = gate.rpartition(":")
                    candidate = f"{base}-bundle-ok:{status}" if separator and status.isdigit() else f"{gate}-bundle-ok"
                    refined = candidate if len(candidate) <= 100 else gate
                    raise h1.ProductHarnessFailure(refined) from error
                raise
        with qualification_gate(h1, "activation-native-trust"):
            trust_digest = verify_native_trust(codex, hooks, h1)
            h1.require(h1.sha256_file(cache_hooks) == hooks_before, "plugin-write-fence")
            h1.require(profile.plugin_bundle_hash(cache) == bundle_before, "plugin-write-fence")
            h1.require(bootstrap.validate_review_has_no_credentials(codex) == credentials, "credential-fence")
            h1.require(not (codex / "auth.json").exists(), "credential-fence")
        with qualification_gate(h1, "activation-owner-proof"):
            owner = verify_owner_proof(scope, wrapper, h1, browser)
            h1.require(not owner["contained"] or browser.get("liveOwnerReceiptSha256") == owner["ownerDigest"], "live-owner-receipt-digest")
        with qualification_gate(h1, "activation-cleanup"):
            cleanup = cleanup_product(scope, wrapper, bootstrap, h1, env, boot, baseline)
            wrapper.revalidate_source_digests(scope.provenance)
            active_bytes = h1.fixture_bytes(scope.root)
        product_log = boot.get("productLog")
        # release the log descriptor only after its graceful receipt is consumed
        if product_log is not None and not product_log.closed:
            product_log.close()
        return {
            "schema": REPORT_SCHEMA,
            "status": "complete",
            "provider": "stock-omx",
            "compiledProduct": True,
            "contained": owner["contained"],
            "approvedReviewDigest": APPROVED_REVIEW_DIGEST,
            "hookInventory": {"count": 10, "digest": browser["hookInventory"]["digest"]},
            "trust": {"writes": 10, "nativeExactReadback": True, "stateDigest": trust_digest, "extraTrustedRows": 0},
            "new": {"genuine": True, "transport": "structured", "ownerReceipt": owner["ownerDigest"]},
            "liveOwnerVerified": owner["contained"] and browser.get("liveOwnerVerified") is True,
            "renderedAgentPanel": owner["contained"] and browser.get("renderedAgentPanel") is True,
            "browserParkedAndRestored": owner["contained"] and browser.get("browserParkedAndRestored") is True,
            "bootstrap": {
                "visibleStoppedLifecycle": browser["bootstrapTranscriptItems"] == 1,
                "sourceBoundActivationInput": True,
                "activationInputPersisted": owner["rollout"]["activationInputs"] != 0,
                "stoppedByCommittedOwnerProof": True,
                "ordinaryPromptAdmissions": 0,
                "operatorPromptWrites": 0,
                "assistantMessages": owner["rollout"]["assistantMessages"],
            },
            "modelRequests": 0,
            "credentials": credentials,
            "build": build,
            "cleanup": cleanup,
            "activeBytes": active_bytes,
            "quarantineCount": cleanup["quarantineCount"],
        }
    finally:
        active_failure = sys.exc_info()[0] is not None
        try:
            emergency_cleanup(scope, h1, env, boot)
        except Exception as error:
            # preserve the original classified gate; the outer namespace remains the terminal cleanup boundary
            if not active_failure:
                raise h1.ProductHarnessFailure("activation-emergency-cleanup") from error


def main(argv: Sequence[str] | None = None) -> int:
    """Print one redacted terminal receipt or one fixed failure gate."""
    try:
        parsed = parse_args(argv)
        report = run(parsed)
    except Exception as error:
        # recognize only the shared content-free product gate type
        gate = getattr(error, "gate", None)
        if isinstance(gate, str) and re.fullmatch(r"[a-z0-9_-]{1,100}(?::[0-9]{3})?", gate):
            print(f"stock product activation failed: {gate}", file=sys.stderr)
        else:
            print("stock product activation failed: private-diagnostic", file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


# execute only as the fixed standalone product activation runner
if __name__ == "__main__":
    raise SystemExit(main())
