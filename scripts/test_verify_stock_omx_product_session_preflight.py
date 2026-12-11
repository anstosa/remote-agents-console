"""Source-only safety contracts for retained-session no-model preflight receipts."""
import io
import json
import sys
from contextlib import redirect_stderr
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from pathlib import Path

from stock_omx_test_support import load_script

preflight = load_script("session_preflight_test", "verify-stock-omx-product-session-preflight.py")


integration = load_script("integration_preflight_test", "verify-stock-omx-integration.py")


class Guard:
    """Reject failed evidence contracts without executing browser or product code."""

    @staticmethod
    def require(ok, gate):
        if not ok:
            raise RuntimeError(gate)


class SessionPreflightTests(unittest.TestCase):
    def test_fixed_backend_control_preserves_cleanup_and_never_claims_owner_proof(self):
        """Compare a fixed command without threads or raw diagnostic retention."""
        responses = [({"result": {"exitCode": 0, "stdout": "/private/work\n", "stderr": ""}}, "passed", False),
                     ({"result": {"exitCode": 0, "stdout": "/private/work\n", "stderr": ""}}, "passed", True),
                     ({"error": {"code": -32603, "message": "failed to spawn command: private path: Permission denied"}}, "failed", False)]
        # cover successful output and content-free failure projection
        for response, status, through_omx in responses:
            with self.subTest(status=status):
                scope = SimpleNamespace(provenance=SimpleNamespace(codex_entrypoint=Path("/stock/codex"), omx_entrypoint=Path("/stock/omx")))
                paths = SimpleNamespace(workspace=Path("/private/work"))
                process, client, wrapper = Mock(), Mock(), Mock()
                client.request.return_value = {"config": {"sandbox_mode": "danger-full-access"}}
                client.request_raw.return_value = response
                wrapper.StrictJsonlClient.return_value = client
                guard = SimpleNamespace(fixed_environment=lambda *_: {}, require=Guard.require)
                with patch.object(preflight.subprocess, "Popen", return_value=process) as popen:
                    observed = preflight.native_execution_control(scope, paths, wrapper, guard, through_omx=through_omx)
                self.assertEqual(observed["status"], status)
                self.assertEqual(observed["threadStartRequests"], 0)
                self.assertEqual(observed["modelRequests"], 0)
                self.assertNotIn("private path", str(observed))
                self.assertNotIn("owner", observed)
                prefix = ["/stock/omx", "--direct"] if through_omx else ["/stock/codex"]
                self.assertEqual(popen.call_args.args[0], [*prefix, "app-server", "--listen", "stdio://", "-c", 'sandbox_mode="danger-full-access"'])
                client.request_raw.assert_called_once_with("command/exec", {"command": ["/usr/bin/pwd"], "cwd": "/private/work", "outputBytesCap": 4096,
                                                          "timeoutMs": 10000, "sandboxPolicy": {"type": "dangerFullAccess"}})
                wrapper.stop_owned_process.assert_called_once_with(process, wrapper.read_process_birth.return_value, "stdio")
                wrapper.BoundedCollector.return_value.finish.assert_called_once()

    def test_inspection_requires_same_stopped_turn_and_no_mutation(self):
        initial = {"agentId": "agent", "conversationId": "thread", "bootstrapTurnId": "bootstrap"}
        result = {"phase": "inspect", "status": "complete", "safe": True, "effectGateOpened": False}
        state = {"agentId": "agent", "conversationId": "thread", "settled": True, "queuedCount": 0,
                 "pendingQuestionCount": 0, "latestSettledId": "bootstrap:settled", "latestSettledOutcome": "done"}
        terminal = {"mutationCount": 0, "effectUnknown": False, "state": state}
        preflight.verify_inspection(result, terminal, initial, Guard)
        with self.assertRaises(RuntimeError):
            preflight.verify_inspection({**result, "effectGateOpened": True}, terminal, initial, Guard)
        for changed in ({"mutationCount": 1}, {"effectUnknown": True}, {"state": {**state, "pendingQuestionCount": 1}},
                        {"state": {**state, "queuedCount": 1}}, {"state": {**state, "latestSettledId": "unknown:settled"}}):
            with self.assertRaises(RuntimeError):
                preflight.verify_inspection(result, {**terminal, **changed}, initial, Guard)

    def test_close_requires_single_effect_and_empty_inventory(self):
        result = {"phase": "close", "status": "complete", "safe": True, "effectGateOpened": True}
        terminal = {"state": {"closed": True, "agentCount": 0}, "mutationCount": 1, "closeWrites": 1,
                    "ordinaryPromptWrites": 0, "slashPromptWrites": 0, "questionWrites": 0, "effectUnknown": False}
        preflight.verify_close(result, terminal, Guard)
        with self.assertRaises(RuntimeError):
            preflight.verify_close({**result, "effectGateOpened": False}, terminal, Guard)
        for changed in ({"mutationCount": 2}, {"closeWrites": 0}, {"ordinaryPromptWrites": 1}, {"effectUnknown": True},
                        {"state": {"closed": True, "agentCount": 1}}):
            with self.assertRaises(RuntimeError):
                preflight.verify_close(result, {**terminal, **changed}, Guard)


    def test_native_sandbox_result_requires_fixed_redacted_success(self):
        """A successful classification proves exact pwd only, never arbitrary output."""
        classification = {name: False for name in ("permissionDenied", "sandboxSetup", "namespaceFailure", "bubblewrapFailure", "missingFile")}
        result = {"status": "passed", "category": "exact-pwd", "exitCode": 0,
                  "expectedOutput": True, "classification": classification}
        self.assertEqual(preflight.validate_sandbox_result(result, Guard), result)
        for changed in ({"exitCode": 1}, {"expectedOutput": False}, {"stdout": "private"},
                        {"classification": classification | {"permissionDenied": True}},
                        {"category": "unsupported"}):
            with self.assertRaises(RuntimeError):
                preflight.validate_sandbox_result(result | changed, Guard)
        failed = {"status": "failed", "category": "request-refused"}
        self.assertEqual(preflight.validate_sandbox_result(failed, Guard), failed)


    def test_unsandboxed_result_requires_distinct_full_access_proof(self):
        """Do not infer a disabled sandbox from pwd alone or label it sandbox feasible."""
        result = {"status": "passed", "category": "exact-pwd", "exitCode": 0,
                  "expectedOutput": True, "classification": {name: False for name in
                      ("permissionDenied", "sandboxSetup", "namespaceFailure", "bubblewrapFailure", "missingFile")}}
        observed = result | {"effectiveSandbox": "danger-full-access"}
        self.assertEqual(preflight.validate_unsandboxed_result(observed, Guard), observed)
        with self.assertRaises(RuntimeError):
            preflight.validate_sandbox_result(observed, Guard)
        with self.assertRaises(RuntimeError):
            preflight.validate_unsandboxed_result(result, Guard)
        for changed in ({"effectiveSandbox": "workspace-write"}, {"exitCode": 1}, {"stdout": "private"}):
            with self.assertRaises(RuntimeError):
                preflight.validate_unsandboxed_result(observed | changed, Guard)
        refused = {"status": "failed", "category": "request-refused", "effectiveSandbox": "danger-full-access"}
        self.assertEqual(preflight.validate_unsandboxed_result(refused, Guard), refused)


    def test_execution_refusal_requires_exact_cleanup_and_explicit_mode(self):
        """Only a classified execution refusal may finish ordinary outer cleanup."""
        report = {"schema": "rac-stock-omx-product-unsandboxed-execution-preflight-report/v1",
                  "status": "execution-unavailable", "nativeExecutionFeasible": False, "toolSandboxEnabled": False,
                  "effectiveSandbox": "danger-full-access", "sameStoppedOwner": True, "modelRequests": 0,
                  "quarantineCount": 0, "nativeExecution": {"status": "failed", "effectiveSandbox": "danger-full-access"},
                  "cleanup": {"remainingPrivatePostBaselineProcesses": 0, "remainingAgentRecords": 0,
                              "quarantineCount": 0, "listenerClosed": True, "tmuxClosed": True, "productClosedReceipt": True}}
        mode = integration.PRODUCT_UNSANDBOXED_EXECUTION_MODE
        self.assertTrue(integration.completed_execution_refusal(2, mode, report))
        self.assertFalse(integration.completed_execution_refusal(1, mode, report))
        self.assertFalse(integration.completed_execution_refusal(2, integration.PRODUCT_SESSION_PREFLIGHT_MODE, report))
        for changed in ({"nativeExecutionFeasible": True}, {"modelRequests": 1}, {"quarantineCount": 1},
                        {"cleanup": {**report["cleanup"], "remainingPrivatePostBaselineProcesses": 1}},
                        {"cleanup": {**report["cleanup"], "productClosedReceipt": False}}):
            self.assertFalse(integration.completed_execution_refusal(2, mode, report | changed))


    def test_v1_execution_prerequisite_requires_actual_fixed_owner_proof(self):
        """The actual reviewed receipt qualifies only this exact full-access owner outcome."""
        path = integration.REPO / "docs/native-omx-stock-product-unsandboxed-execution-preflight-receipt.json"
        report = json.loads(path.read_text())
        digest = integration.APPROVED_PRODUCT_MANIFEST
        self.assertTrue(integration.valid_v1_execution_prerequisite(report, digest))
        self.assertFalse(integration.valid_v1_execution_prerequisite(report, "sha256:" + "0" * 64))
        # reject substitutions and absent or malformed evidence at every owning boundary
        for changed in (
            {"schema": "rac-stock-omx-product-native-sandbox-preflight-report/v1"}, {"provider": "codex"},
            {"status": "execution-unavailable"}, {"approvedReviewDigest": "stale"}, {"compiledProduct": False},
            {"contained": False}, {"nativeExecutionFeasible": False}, {"nativeExecution": None},
            {"sameStoppedOwner": False}, {"toolSandboxEnabled": True}, {"effectiveSandbox": "workspace-write"},
            {"modelRequests": 1}, {"modelRequests": False}, {"credentials": {"credentialFilesObserved": 0}},
            {"credentials": {**report["credentials"], "credentialEnvironmentObserved": 1}},
            {"trust": {**report["trust"], "writes": 9}}, {"trust": {**report["trust"], "nativeExactReadback": False}},
            {"trust": {**report["trust"], "extraTrustedRows": 1}},
            {"retainedSession": {**report["retainedSession"], "sameAgentThreadAndProcessGeneration": False}},
            {"retainedSession": {**report["retainedSession"], "sameOwnerReceipt": "invalid"}},
            {"retainedSession": {**report["retainedSession"], "ordinaryPromptAdmissions": 1}},
            {"cleanup": {**report["cleanup"], "remainingAgentRecords": 1}},
            {"cleanup": {**report["cleanup"], "remainingPrivatePostBaselineProcesses": 1}},
            {"cleanup": {**report["cleanup"], "tmuxClosed": False}},
            {"cleanup": {**report["cleanup"], "productClosedReceipt": False}},
            {"cleanup": {**report["cleanup"], "listenerClosed": False}}, {"quarantineCount": 1},
            {"disposal": {**report["disposal"], "fixtureRemoved": False}},
            {"disposal": {**report["disposal"], "gracefulRacClose": False}},
            {"disposal": {**report["disposal"], "retainedRawBytes": 1}},
            {"sharedRoots": {**report["sharedRoots"], "sharedRootIdentitiesUnchanged": False}},
            {"sharedRoots": {**report["sharedRoots"], "sharedRootIdentityCount": 11}},
            {"nativeExecution": {**report["nativeExecution"], "status": "failed"}},
            {"nativeExecution": {**report["nativeExecution"], "category": "process-exit"}},
            {"nativeExecution": {**report["nativeExecution"], "exitCode": 1}},
            {"nativeExecution": {**report["nativeExecution"], "exitCode": False}},
            {"nativeExecution": {**report["nativeExecution"], "expectedOutput": False}},
            {"nativeExecution": {**report["nativeExecution"], "effectiveSandbox": "workspace-write"}},
            {"nativeExecution": {**report["nativeExecution"], "classification": {**report["nativeExecution"]["classification"], "permissionDenied": True}}},
            {"nativeExecution": {**report["nativeExecution"], "classification": {}}},
            {"nativeExecution": {**report["nativeExecution"], "stdout": "private"}},
            {"standaloneOmxControl": {"status": "passed"}, "nativeExecution": None}
        ):
            with self.subTest(changed=changed):
                self.assertFalse(integration.valid_v1_execution_prerequisite(report | changed, digest))
        self.assertFalse(integration.valid_v1_execution_prerequisite({}, digest))
        self.assertFalse(integration.valid_v1_execution_prerequisite(None, digest))

    def test_every_real_product_mode_requires_v1_execution_before_dispatch(self):
        """Mock both dispatch routes so no fixture or real login can run."""
        original_is_file = Path.is_file
        receipt = integration.REPO / "docs/native-omx-stock-product-unsandboxed-execution-preflight-receipt.json"
        def without_execution_receipt(path):
            # hide only the execution proof and preserve all unrelated prerequisites
            return path != receipt and original_is_file(path)

        # every real product route must reject before invoking either supervisor
        for mode in integration.PRODUCT_REAL_MODES:
            for inside_flag in ([], ["--inside"]):
                with self.subTest(mode=mode, inside=inside_flag):
                    with patch.object(sys, "argv", ["integration", mode, integration.APPROVED_PRODUCT_MANIFEST, *inside_flag]), \
                         patch.object(Path, "is_file", without_execution_receipt), \
                         patch.object(integration, "inside") as inside, patch.object(integration, "run_isolated") as isolated, \
                         redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit):
                        integration.main()
                    self.assertIn("unsandboxed execution", stderr.getvalue())
                    inside.assert_not_called()
                    isolated.assert_not_called()

    def test_all_real_product_modes_dispatch_only_with_actual_prerequisites(self):
        """Confirm positive admission without invoking a supervisor or live fixture."""
        digest = integration.APPROVED_PRODUCT_MANIFEST
        # the exact actual receipt may satisfy the new gate in either supervisor path
        for mode in integration.PRODUCT_REAL_MODES:
            for inside_flag in ([], ["--inside"]):
                with self.subTest(mode=mode, inside=inside_flag):
                    with patch.object(sys, "argv", ["integration", mode, digest, *inside_flag]), \
                         patch.object(integration, "inside", return_value=0) as inside, \
                         patch.object(integration, "run_isolated", return_value=0) as isolated:
                        self.assertEqual(integration.main(), 0)
                    expected, blocked = (inside, isolated) if inside_flag else (isolated, inside)
                    expected.assert_called_once_with(mode, digest)
                    blocked.assert_not_called()

    def test_mount_execution_projection_uses_deepest_exact_mount(self):
        """Observe mount executability without changing any native permission."""
        lines = ["1 0 0:1 / / rw - tmpfs tmpfs rw",
                 "2 1 0:2 / /private rw,noexec - tmpfs tmpfs rw",
                 "3 2 0:3 / /private/stock ro - ext4 ext4 ro"]
        self.assertFalse(preflight.mount_execution_allowed(lines, Path("/private/alias")))
        self.assertTrue(preflight.mount_execution_allowed(lines, Path("/private/stock/codex")))
        self.assertIsNone(preflight.mount_execution_allowed(lines + ["4 2 0:4 / /private/stock ro,noexec - tmpfs tmpfs ro"], Path("/private/stock/codex")))


if __name__ == "__main__":
    unittest.main()
