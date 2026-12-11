#!/usr/bin/env python3
"""Offline contract tests for the approved stock OMX product activation runner."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from stock_omx_test_support import load_script

MODULE = load_script("verify_stock_omx_product_activation", "verify-stock-omx-product-activation.py")


class GateFailure(RuntimeError):
    """Match the H1 runner's redacted gate contract in pure tests."""

    def __init__(self, gate: str) -> None:
        """Retain the fixed gate selected by the unit under test."""
        super().__init__(gate)
        self.gate = gate


def fake_h1():
    """Provide the small fail-closed H1 surface consumed by pure boundaries."""
    def require(condition, gate):
        """Raise one content-free gate when a test invariant fails."""
        # tests exercise both accepted and rejected evidence
        if not condition:
            raise GateFailure(gate)

    return SimpleNamespace(
        require=require,
        ProductHarnessFailure=GateFailure,
        private_file=lambda path: None,
        digest_json=lambda value: "sha256:test-" + str(len(json.dumps(value, sort_keys=True))),
        run_bounded=mock.Mock(),
        browser_environment=mock.Mock(return_value={}),
        PRODUCT_LOG_LIMIT_BYTES=1024 * 1024,
    )


def approved_hooks():
    """Build ten normalized rows with one stopper and nine composite plugin hashes."""
    bundle = "sha256:" + "2" * 64
    rows = [{
        "key": "/<session-flags>/config.toml:session_start:0:0", "sourcePath": "/<session-flags>/config.toml",
        "source": "sessionFlags", "pluginId": None, "eventName": "sessionStart", "handlerType": "command",
        "command": '"/usr/bin/python3" "<private>/rac/scripts/stock-omx-bootstrap-stop.py"',
        "matcher": "startup|resume|clear", "async": False, "timeoutSec": 10, "enabled": True,
        "isManaged": False, "trustStatus": "untrusted", "currentHash": "sha256:" + "1" * 64, "displayOrder": 0,
    }]
    # each plugin row binds a distinct declaration to the same reviewed bundle
    for index in range(1, 10):
        rows.append({
            "key": f"plugin:hook:{index}", "sourcePath": "<private>/codex/plugins/cache/plugin/hooks/hooks.json",
            "source": "plugin", "pluginId": "oh-my-codex@oh-my-codex-local", "eventName": f"event{index}",
            "handlerType": "command", "command": 'node "<private>/codex/plugin/hook.mjs"', "matcher": None,
            "async": False, "timeoutSec": 600, "enabled": True, "isManaged": False,
            "trustStatus": "untrusted", "currentHash": "sha256:" + f"{index:x}" * 64 + f"/{bundle}",
            "displayOrder": index,
        })
    return rows, bundle


class ProductActivationContractTests(unittest.TestCase):
    """Lock approval, exact trust, owner proof and no-prompt boundaries."""

    def test_parser_requires_the_explicit_approved_digest(self):
        """Do not expose model, trust selection or command passthrough arguments."""
        values = [
            "--fixture-root", str(MODULE.FIXED_ROOT), "--scope-receipt", "/tmp/scope.json",
            "--omx-bin", "/stock/omx", "--codex-bin", "/stock/codex",
            "--approved-review-digest", MODULE.APPROVED_REVIEW_DIGEST,
        ]
        parsed = MODULE.parse_args(values)
        self.assertEqual(parsed.approved_review_digest, MODULE.APPROVED_REVIEW_DIGEST)
        # arbitrary launch choices remain outside the qualification interface
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            MODULE.parse_args([*values, "--model", "gpt-anything"])

    def test_exact_review_crosschecks_raw_hashes_and_portable_manifest(self):
        """Accept only the regenerated ten-row inventory behind the approved digest."""
        hooks, bundle = approved_hooks()
        h1 = fake_h1()
        portable = [{"portable": True}]
        profile = SimpleNamespace(
            stopper_hash=lambda _command: "sha256:" + "1" * 64,
            portable_hook_review=lambda observed, observed_bundle: portable if observed == hooks and observed_bundle == bundle else None,
        )
        bootstrap = SimpleNamespace(review_digest=lambda _review: MODULE.APPROVED_REVIEW_DIGEST)
        result = {
            "schema": "rac-stock-omx-product-profile-review/v1", "status": "awaiting-exact-hook-trust",
            "reviewDigest": MODULE.APPROVED_REVIEW_DIGEST, "threadStartRequests": 0, "turnStartRequests": 0,
            "modelRequests": 0, "trustWrites": 0, "quarantineCount": 0,
            "cleanup": {"remainingPrivatePostBaselineProcesses": 0}, "hookInventory": hooks,
            "nativePluginContentHash": bundle, "review": {"hooks": portable},
        }
        self.assertEqual(MODULE.exact_review(profile, bootstrap, h1, result), hooks)
        # even one altered raw native component invalidates the approved review
        changed = {**result, "hookInventory": [{**hooks[0], "currentHash": "sha256:" + "0" * 64}, *hooks[1:]]}
        with self.assertRaisesRegex(GateFailure, "native-hook-hash"):
            MODULE.exact_review(profile, bootstrap, h1, changed)

    def test_native_trust_readback_rejects_extra_or_changed_state(self):
        """Require config hooks.state to equal all ten selected current hashes."""
        hooks, _bundle = approved_hooks()
        h1 = fake_h1()
        with tempfile.TemporaryDirectory() as directory:
            codex = Path(directory)
            values = []
            # mirror stock config/batchWrite's native composite-hash decomposition
            for row in hooks:
                if row["source"] == "plugin":
                    declaration, content = row["currentHash"].split("/", 1)
                    values.append(f'"{row["key"]}" = {{ trusted_hash = "{declaration}", trusted_content_hash = "{content}" }}')
                else:
                    values.append(f'"{row["key"]}" = {{ trusted_hash = "{row["currentHash"]}" }}')
            state = "\n".join(values)
            config = codex / "config.toml"
            config.write_text(f"[hooks.state]\n{state}\n")
            config.chmod(0o600)
            self.assertTrue(MODULE.verify_native_trust(codex, hooks, h1).startswith("sha256:test-"))
            # an unrelated previously trusted key violates the no-extra-trust postcondition
            config.write_text(f'[hooks.state]\n{state}\n"extra" = {{ trusted_hash = "sha256:{"9" * 64}" }}\n')
            with self.assertRaisesRegex(GateFailure, "native-trust-readback"):
                MODULE.verify_native_trust(codex, hooks, h1)

    def test_contained_live_owner_preserves_persisted_receipt_order(self):
        """Send the retained receipt without reordering its raw digest-bound fields."""
        h1 = fake_h1()
        scope = SimpleNamespace(
            root=Path("/tmp/s-000000000001"),
            provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
            subpaths={"home": Path("/home"), "codexHome": Path("/codex"), "tmp": Path("/tmp"), "workspace": Path("/work")},
        )
        completed = SimpleNamespace(returncode=0, stdout=b'{"status":"verified"}\n')
        owner = {"zLast": 1, "aFirst": 2}
        with mock.patch.object(MODULE.subprocess, "run", return_value=completed) as run:
            MODULE.verify_contained_live_owner(scope, h1, Path("/state"), owner)
        self.assertEqual(run.call_args.kwargs["input"], b'{"receipt":{"zLast":1,"aFirst":2}}\n')

    def test_browser_boundary_requires_trust_new_and_close_receipts(self):
        """Reject a browser report lacking exact product trust or graceful Close."""
        h1 = fake_h1()
        report = {
            "schema": MODULE.BROWSER_SCHEMA, "authenticated": True,
            "approvedReviewDigest": MODULE.APPROVED_REVIEW_DIGEST,
            "hookInventory": {"count": 10, "digest": "sha256:hooks", "trustedReadback": True},
            "trustWrites": 10, "agentId": "agent", "conversationId": "thread",
            "liveAgent": {"kind": "omx", "transport": "structured", "lifecycle": "live"},
            "bootstrapTranscriptItems": 1, "bootstrapTurnId": "turn", "ordinaryPromptWrites": 0,
            "explicitModelSelections": 0,
            "finalAgentCount": 0, "closeStatus": 204,
        }
        h1.run_bounded.return_value = json.dumps(report).encode()
        scope = SimpleNamespace(
            root=Path("/fixture"), provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
            subpaths={"browser": Path("/browser")},
        )
        observed = MODULE.run_browser_activation(scope, object(), h1, {
            "baseUrl": "http://127.0.0.1:1234", "credential": Path("/password"),
        }, Path("/expected"))
        self.assertEqual(observed["trustWrites"], 10)
        h1.run_bounded.return_value = json.dumps({**report, "ordinaryPromptWrites": 1}).encode()
        with self.assertRaisesRegex(GateFailure, "browser-activation-check"):
            MODULE.run_browser_activation(scope, object(), h1, {
                "baseUrl": "http://127.0.0.1:1234", "credential": Path("/password"),
            }, Path("/expected"))

    def test_browser_failure_retains_only_one_bounded_unknown_notice_method(self):
        """Refine a fixed pre-owner stage with its bounded native method and no payload."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX notice] thread/settings/updated\n"
                "[native stock OMX launch] pre_owner_notice_other\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^pre_owner_notice_thread_settings_updated:409$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_prefers_the_fixed_provider_runtime_stage(self):
        """Replace the generic bootstrap refusal with one content-free provider stage."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX runtime] capabilities\n"
                "[native stock OMX launch] bootstrap_runtime_verify\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^runtime_capabilities:409$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_refines_manifest_to_one_public_dimension(self):
        """Report only the fixed spawned-manifest dimension instead of opaque identities."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native question spawned] ctx_config_layers\n"
                "[native stock OMX runtime] manifest\n"
                "[native stock OMX launch] bootstrap_runtime_result_false\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^manifest_ctx_config_layers:409$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_refines_protocol_to_one_initialize_field(self):
        """Report only one fixed initialize field category for protocol drift."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX initialize] user_agent\n"
                "[native question spawned] dep_app_server_protocol\n"
                "[native stock OMX runtime] manifest\n"
                "[native stock OMX launch] bootstrap_runtime_result_false\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^initialize_user_agent:409$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_refines_owner_prepare_to_one_fixed_stage(self):
        """Report only the owner preparation subsystem that refused activation."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX owner] prepare_baseline\n"
                "[native stock OMX launch] bootstrap_owner_prepare\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^owner_prepare_baseline:409$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_compacts_provider_owned_receipt_stage(self):
        """Keep a provider receipt substage without the long generic browser prefix."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX launch] bootstrap_owner_receipt_hook_identity\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^owner_receipt_hook_identity:409$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_selects_owner_proof_stage_on_new_500(self):
        """Map a generic launch 500 to the fixed owner proof subsystem."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch:500")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text("[native stock OMX owner] prove_observation\n")
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^owner_prove_observation:500$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_selects_product_publication_stage_on_new_500(self):
        """Map a post-owner launch 500 to the fixed product publication subsystem."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch:500")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text("[native stock OMX product] publication_stock_owner_persist\n")
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^product_publication_stock_owner_persist:500$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_selects_terminal_retirement_mask_on_close(self):
        """Prefer the holder's fixed terminal proof mask over earlier diagnostics."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-product-close-bundle-ok:500")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX product] publication_bundle_ok\n"
                "[native stock OMX retirement] terminal_mask_5f\n"
                "[native stock OMX close] receipt_unproved\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^retirement_terminal_mask_5f:500$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_retains_hex_owner_verifier_mask(self):
        """Keep a bounded verifier mask rather than falling back to product publication."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch:500")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text("[native stock OMX owner] reattach_retained_native_sidecar_mask_40\n")
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            with self.assertRaisesRegex(GateFailure, "^owner_reattach_retained_native_sidecar_mask_40:500$"):
                MODULE.run_browser_activation(scope, object(), h1, {
                    "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                }, root / "expected")

    def test_browser_failure_reports_all_changed_reviewed_inventory_fields(self):
        """Retain fixed field names but no native hook values in the refusal gate."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX owner field] current_hash\n"
                "[native stock OMX owner field] trust_status\n"
                "[native stock OMX owner hash] session_start_content\n"
                "[native stock OMX owner] prepare_inventory_fields\n"
                "[native stock OMX launch] bootstrap_owner_prepare\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            output = io.StringIO()
            with mock.patch("sys.stdout", output):
                with self.assertRaisesRegex(GateFailure, "^owner_prepare_inventory_fields_current_hash_trust_status_session_start_content:409$"):
                    MODULE.run_browser_activation(scope, object(), h1, {
                        "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                    }, root / "expected")
            self.assertEqual(json.loads(output.getvalue()), {"ownerInventoryHashDrift": ["session_start_content"]})

    def test_browser_failure_reports_every_current_hash_component_class(self):
        """Preserve all fixed hash-drift classes without exposing digest bytes."""
        h1 = fake_h1()
        h1.run_bounded.side_effect = GateFailure("browser-activation-check-new-omx-launch-launch_failed_after_start:409")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            logs = root / "logs"
            logs.mkdir()
            (logs / "product-harness.log").write_text(
                "[native stock OMX owner] prepare_inventory_hash_session_start_content\n"
                "[native stock OMX owner] prepare_inventory_hash_user_prompt_submit_content\n"
                "[native stock OMX owner] prepare_inventory_hash_multiple\n"
                "[native stock OMX launch] bootstrap_owner_prepare\n"
            )
            scope = SimpleNamespace(
                root=root, provenance=SimpleNamespace(node_entrypoint=Path("/stock/node")),
                subpaths={"browser": root / "browser", "logs": logs},
            )
            output = io.StringIO()
            with mock.patch("sys.stdout", output):
                with self.assertRaisesRegex(GateFailure, "^owner_prepare_inventory_hash_session_start_content_and_user_prompt_submit_content:409$"):
                    MODULE.run_browser_activation(scope, object(), h1, {
                        "baseUrl": "http://127.0.0.1:1234", "credential": root / "password",
                    }, root / "expected")
            self.assertEqual(json.loads(output.getvalue()), {
                "ownerInventoryHashDrift": ["session_start_content", "user_prompt_submit_content"],
            })

    def test_owner_proof_binds_committed_new_retirement_and_visible_input(self):
        """Validate product-generated owner evidence instead of accepting an API id alone."""
        h1 = fake_h1()
        thread = "018f2a80-1234-7abc-8def-123456789abc"
        process = {"pid": 101, "startTime": "1", "bootId": "b" * 36, "uid": 1000}
        child = {**process, "pid": 102}
        owner = {
            "schema": MODULE.OWNER_SCHEMA, "ownerId": "owner", "threadId": thread, "turnId": "turn",
            "nativeStartedAt": "2026-01-01T00:00:01.000Z", "wrapper": process, "child": child,
            "lineageToken": "lineage", "history": {"startIndex": 0, "reconciledIndex": 1},
        }
        retirement = {
            "schema": MODULE.RETIREMENT_SCHEMA, "proofId": "retirement", "threadId": thread,
            "rootId": "root-00000000-0000-4000-8000-000000000000", "recordGeneration": 3,
            "ownerId": "owner", "wrapper": process, "child": child, "basis": "graceful-stop-receipt",
            "retiredAt": "2026-01-01T00:00:00Z",
        }
        store = {
            "schema": MODULE.STORE_SCHEMA, "revision": 4, "records": [{
                "schema": MODULE.RECORD_SCHEMA, "phase": "committed", "operation": "new", "threadId": thread,
                "generation": 3, "owner": owner, "retirement": retirement, "forkSource": None, "archivedOwners": [],
            }],
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            store_path = root / "rac/.data/structured/stock-omx-conversations/stock-omx-conversations.json"
            store_path.parent.mkdir(parents=True)
            store_path.write_text(json.dumps(store))
            store_path.chmod(0o600)
            codex = root / "codex"
            rollout = codex / "sessions/2026/01" / f"rollout-test-{thread}.jsonl"
            rollout.parent.mkdir(parents=True)
            records = [
                {"type": "session_meta", "payload": {"id": thread, "cwd": str(root / "work")}},
            ]
            rollout.write_text("\n".join(json.dumps(row) for row in records) + "\n")
            rollout.chmod(0o600)
            scope = SimpleNamespace(root=root, subpaths={"codexHome": codex, "workspace": root / "work"})
            wrapper = SimpleNamespace(read_limited_json=lambda path: json.loads(path.read_text()))
            proof = MODULE.verify_owner_proof(scope, wrapper, h1, {
                "conversationId": thread, "bootstrapTurnId": "turn",
            })
            self.assertEqual(proof["rollout"]["activationInputs"], 0)
            self.assertEqual(proof["rollout"]["ordinaryInputs"], 0)
            self.assertEqual(proof["rollout"]["assistantMessages"], 0)

    def test_browser_source_has_a_closed_no_prompt_mutation_surface(self):
        """Keep the approved ten-hook commit and exact agent Close as the only new effects."""
        source = (MODULE.SOURCE_REPO / "apps/web/e2e/stock-omx-product-activation-browser.mjs").read_text()
        self.assertIn("'/api/launch/hooks/trust'", source)
        self.assertIn("'/api/agents/launch'", source)
        self.assertIn("agentClosePath", source)
        self.assertIn("ordinaryPromptWrites: 0", source)
        self.assertNotIn("/api/agents/${launchReceipt.agentId}/prompt`", source)
        self.assertIn("{ kind: 'omx' }", source)


if __name__ == "__main__":
    unittest.main()
