"""Offline retained-controller recovery fences, without signals to live processes."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from stock_omx_test_support import load_script

recovery = load_script("retained_recovery", "verify-stock-omx-product-retained-recovery.py")


def require(condition, gate):
    """Model the fixed refusal contract in the actual harness."""
    if not condition:
        raise RuntimeError(gate)


class RetainedRecoveryTests(unittest.TestCase):
    """Lock exact cancellation, process identity and compiled-module preservation."""

    def setUp(self):
        """Build non-live scope coordinates and immutable cancellation evidence."""
        self.h1 = SimpleNamespace(require=require, PRODUCT_STOP_SECONDS=1)
        self.target = {"agentId": "a", "conversationId": "b"}
        self.cancel = {**self.target, "turnId": "01234567-0123-4123-8123-0123456789ab",
                       "verified": True, "settled": True, "outcome": "cancelled"}
        self.capture = {"pid": 123, "birth": "876", "controllerParentPid": 100,
                        "controllerParentBirth": "600", "target": self.target}

    def test_only_verified_exact_cancellation_is_eligible(self):
        """Reject unverified, unresolved or foreign cancellations before stopping anything."""
        recovery.validate_cancellation(self.capture, self.cancel, self.h1)
        for change in ({"verified": False}, {"settled": False}, {"outcome": "done"},
                       {"agentId": "other"}, {"conversationId": "other"}, {"turnId": "bogus"},
                       {"extra": "answer"}):
            with self.subTest(change=change), self.assertRaisesRegex(RuntimeError, "retained-recovery-cancellation"):
                recovery.validate_cancellation(self.capture, self.cancel | change, self.h1)

    def test_unsafe_cancellation_refuses_before_pidfd(self):
        """No signal or pidfd open occurs on a refused cancellation."""
        with patch.object(recovery, "require_scope"), patch.object(recovery.os, "pidfd_open") as pidfd:
            with self.assertRaisesRegex(RuntimeError, "retained-recovery-cancellation"):
                recovery.stop_controller(None, None, self.h1, self.capture,
                                         self.cancel | {"settled": False}, lambda: True)
            pidfd.assert_not_called()

    def test_reused_birth_refuses_before_signal(self):
        """A numeric PID alone cannot authorize controller termination."""
        with patch.object(recovery, "require_scope"), patch.object(recovery.os, "pidfd_open", return_value=9), \
                patch.object(recovery.os, "close"), patch.object(recovery, "proc_stat",
                    return_value={"birth": "different", "parent": 100}), \
                patch.object(recovery.signal, "pidfd_send_signal") as send:
            with self.assertRaisesRegex(RuntimeError, "retained-recovery-controller-birth"):
                recovery.stop_controller(None, None, self.h1, self.capture, self.cancel, lambda: {"owner": "same"})
            send.assert_not_called()

    def test_timeout_never_escalates_to_kill(self):
        """The only stop signal is one SIGTERM to the frozen controller pidfd."""
        with tempfile.TemporaryDirectory() as directory:
            scope = SimpleNamespace(subpaths={"evidence": Path(directory)})
            with patch.object(recovery, "require_scope"), patch.object(recovery.os, "pidfd_open", return_value=9), \
                    patch.object(recovery.os, "close"), patch.object(recovery, "proc_stat",
                        side_effect=[{"birth": "876", "parent": 100}, {"birth": "600", "parent": 1}]), \
                    patch.object(recovery, "verify_proc_scope"), patch.object(recovery.signal, "pidfd_send_signal") as send, \
                    patch.object(recovery.select, "poll") as poll:
                poll.return_value.poll.return_value = []
                with self.assertRaisesRegex(RuntimeError, "retained-recovery-controller-stop"):
                    recovery.stop_controller(scope, None, self.h1, self.capture, self.cancel, lambda: {"owner": "same"})
                send.assert_called_once_with(9, recovery.signal.SIGTERM)

    def test_only_dispatch_compilation_drift_is_allowed(self):
        """Preserve every unrelated compiled file and exact retained owner module hashes."""
        before = dict.fromkeys((*recovery.PRESERVED_MODULES, *recovery.CHANGED_MODULES, "app.js"), "old")
        after = before | {"transports/structured-agents.js": "new", "transports/structured-agents.js.map": "new"}
        self.assertEqual(recovery.validate_compiled_change(before, after, self.h1),
                         {"transports/structured-agents.js", "transports/structured-agents.js.map"})
        for name in (*recovery.PRESERVED_MODULES, "app.js"):
            with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, "retained-recovery-build-drift"):
                recovery.validate_compiled_change(before, after | {name: "foreign"}, self.h1)
        with self.assertRaisesRegex(RuntimeError, "retained-recovery-build-inventory"):
            recovery.validate_compiled_change(before, after | {"new.js": "foreign"}, self.h1)
        with self.assertRaisesRegex(RuntimeError, "retained-recovery-build-drift"):
            recovery.validate_compiled_change(before, before, self.h1)

    def test_inventory_does_not_follow_links(self):
        """Reject a build directory whose file or subdirectory redirects elsewhere."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "good.js").write_text("good")
            self.assertEqual(set(recovery.compiled_inventory(root, self.h1)), {"good.js"})
            (root / "link.js").symlink_to(root / "good.js")
            with self.assertRaisesRegex(RuntimeError, "retained-recovery-build-file"):
                recovery.compiled_inventory(root, self.h1)
            (root / "link.js").unlink()
            (root / "link-directory").symlink_to(root)
            with self.assertRaisesRegex(RuntimeError, "retained-recovery-build-file"):
                recovery.compiled_inventory(root, self.h1)

    def test_supervisor_exact_arguments_only(self):
        """The process parent must be the original fixed session supervisor."""
        root = recovery.FIXED_ROOT
        scope = SimpleNamespace(root=root, receipt_path=root / "evidence/scope.json",
            provenance=SimpleNamespace(omx_entrypoint=Path("/bin/omx"), codex_entrypoint=Path("/bin/codex")),
            subpaths={"answers": root / "answers"})
        proxy = "http://127.0.0.1:1234"
        argv = (
            "/usr/bin/python3", "-B", str(recovery.REPO / "scripts/verify-stock-omx-product-real-provider.py"),
            "--fixture-root", str(root), "--scope-receipt", str(scope.receipt_path),
            "--omx-bin", "/bin/omx", "--codex-bin", "/bin/codex",
            "--approved-review-digest", recovery.APPROVED_DIGEST,
            "--egress-control-socket", "/run/rac-real-provider-egress/control.sock",
            "--egress-phase-secret-file", str(root / "answers" / ("phase-" + ("a" * 24))),
            "--egress-proxy-url", proxy, "--session-qualification",
        )
        with patch.object(recovery, "verify_proc_scope"), patch.object(recovery.os, "readlink",
                return_value=str(Path("/usr/bin/python3").resolve())):
            with patch.object(recovery, "proc_argv", return_value=argv):
                recovery.verify_supervisor(100, scope, self.h1, proxy)
            for invalid in (argv[:-1], argv + ("--extra",), argv[:-2] + ("http://127.0.0.1:1235", argv[-1])):
                with self.subTest(invalid=invalid), patch.object(recovery, "proc_argv", return_value=invalid):
                    with self.assertRaisesRegex(RuntimeError, "retained-recovery-supervisor-argv"):
                        recovery.verify_supervisor(100, scope, self.h1, proxy)

    def test_health_requires_exact_loopback_origin_and_body(self):
        """Use a single direct loopback health request and require its exact success body."""
        origin = "http://127.0.0.1:1234"
        with patch.object(recovery.http.client, "HTTPConnection") as factory:
            conn = factory.return_value
            response = conn.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"ok":true}'
            self.assertTrue(recovery.listener_open(origin))
            factory.assert_called_once_with("127.0.0.1", 1234, timeout=1)
            conn.request.assert_called_once_with("GET", "/healthz")
            response.read.assert_called_once_with(129)
            conn.close.assert_called_once()
            for status, body in ((302, b'{"ok":true}'), (500, b'{"ok":true}'),
                                 (200, b'{"ok":1}'), (200, b'{"ok":false}'),
                                 (200, b'{"ok":true,"extra":1}'), (200, b'bad'),
                                 (200, b' ' * 129)):
                with self.subTest(status=status, body=body):
                    response.status = status
                    response.read.return_value = body
                    self.assertFalse(recovery.listener_open(origin))
            conn.request.side_effect = ConnectionRefusedError()
            self.assertFalse(recovery.listener_open(origin))
            factory.reset_mock()
            for invalid in ("http://localhost:1234", "http://127.0.0.1:65536",
                            "http://127.0.0.1:1234/healthz", "https://127.0.0.1:1234"):
                self.assertFalse(recovery.listener_open(invalid))
            factory.assert_not_called()

    def test_recovery_boot_does_not_use_shutdown_probe_for_live_origin(self):
        """The real shutdown probe raises on an open listener, not returns false."""
        old = "http://127.0.0.1:1234"
        new = "http://127.0.0.1:5432"
        initial = {"instanceId": "a" * 36, "bootId": "a" * 32, "baseUrl": old}
        ready = {"instanceId": "b" * 36, "bootId": "b" * 32,
                 "bootMode": "recover", "persistedAgentCount": 1, "baseUrl": new, "port": 5432}
        self.capture.update({"closed": {"closed": True}, "build": {},
                             "ownerBefore": {"owner": "same"}, "ready": initial,
                             "baseUrl": old, "credential": None, "env": {}})

        def shutdown_probe(origin):
            """Model the real helper's true-or-raise contract."""
            if origin == old:
                return True
            raise RuntimeError("listener-stop")

        self.h1.listener_closed = unittest.mock.Mock(side_effect=shutdown_probe)
        self.h1.start_product = unittest.mock.Mock(return_value=(object(), object()))
        self.h1.wait_receipt = unittest.mock.Mock(return_value=ready)
        self.h1.private_file = unittest.mock.Mock()
        self.h1.fixture_bytes = unittest.mock.Mock()
        self.h1.PRODUCT_START_SECONDS = 1
        with tempfile.TemporaryDirectory() as directory:
            scope = SimpleNamespace(root=Path(directory), subpaths={"evidence": Path(directory)})
            with patch.object(recovery, "require_scope"), patch.object(recovery, "listener_open", return_value=True) as health:
                boot = recovery.boot_recovered(scope, None, None, self.h1, self.capture, lambda: {"owner": "same"})
            self.assertEqual(boot["baseUrl"], new)
            health.assert_called_once_with(new)
            self.h1.listener_closed.assert_called_once_with(old)

    def test_owner_drift_cannot_boot(self):
        """A replaced native owner is not recoverable with the retained login."""
        self.capture.update({"closed": {"closed": True}, "build": {}, "ownerBefore": {"owner": "first"}})
        self.h1.start_product = unittest.mock.Mock()
        with patch.object(recovery, "require_scope"):
            with self.assertRaisesRegex(RuntimeError, "retained-recovery-boot-owner"):
                recovery.boot_recovered(None, None, None, self.h1, self.capture, lambda: {"owner": "other"})
            self.h1.start_product.assert_not_called()

    def test_resume_recovered_preserves_exact_history_and_build(self):
        """A former coordinator exit does not require restarting the recovered controller."""
        old = "http://127.0.0.1:1234"
        new = "http://127.0.0.1:5432"
        initial = {"instanceId": "a" * 36, "bootId": "a" * 32, "nonce": "same", "baseUrl": old}
        ready = initial | {"instanceId": "b" * 36, "bootId": "b" * 32,
                           "baseUrl": new, "port": 5432, "bootMode": "recover", "persistedAgentCount": 1}
        self.h1.CLOSED_SCHEMA = "closed"
        closed = {**initial, "schema": "closed", "closed": True,
                  "remainingAgentRecords": 1, "qualificationCleanupComplete": False}
        target = {"agentId": "12345678-1234-4123-8123-123456789abc",
                  "conversationId": "ab123456-1234-4123-8123-123456789abc",
                  "schema": "rac-stock-omx-product-session-target/v1", "baseUrl": new}
        self.h1.digest_json = lambda _: "compiled-digest"
        compiled = dict.fromkeys((*recovery.PRESERVED_MODULES, "app.js", "transports/structured-agents.js"), "hash")
        receipt = {"schema": "rac-stock-omx-product-retained-controller-recovery/v1",
                   "cancelled": self.cancel | {"agentId": target["agentId"], "conversationId": target["conversationId"]},
                   "sameNativeOwner": True, "sameLoginInPlace": True, "credentialsCopied": False,
                   "originalFailureNotReclassified": True,
                   "build": {"server": "compiled-digest", "structuredAgentsSha256": "hash",
                             "preservedModules": list(recovery.PRESERVED_MODULES)}}
        receipts = {
            "product-ready-initial.json": initial,
            "product-closed-initial.json": closed,
            "product-ready-recover.json": ready,
            "product-session-target.json": target,
            "product-session-target-initial.json": target | {"baseUrl": old},
            "product-retained-recovery.json": receipt,
        }
        self.h1.validate_ready = lambda *_: (old, Path("/test/credential"))
        self.h1.listener_closed = lambda origin: origin == old
        self.h1.private_file = lambda *_: None
        wrapper = SimpleNamespace(read_limited_json=lambda path, *_: receipts[path.name])
        with tempfile.TemporaryDirectory() as directory:
            scope = SimpleNamespace(root=Path(directory), subpaths={"evidence": Path(directory)})
            with patch.object(recovery, "require_scope"), patch.object(recovery, "controller_environment",
                    return_value=({"birth": "876", "parent": 1}, {"RAC_STOCK_PRODUCT_BOOT_MODE": "recover"})) as env, \
                    patch.object(recovery, "proc_stat", return_value={"birth": "876", "parent": 1}), \
                    patch.object(recovery, "listener_open", return_value=True), \
                    patch.object(recovery, "compiled_inventory", return_value=compiled), \
                    patch.object(recovery, "verify_supervisor") as supervisor:
                captured = recovery.capture_recovered(scope, None, wrapper, self.h1, 123, "876")
                self.assertEqual(captured["target"], target)
                self.assertEqual(captured["recoveryReceipt"], receipt)
                self.assertEqual(captured["baseUrl"], new)
                env.assert_called_once_with(scope, None, self.h1, 123, "876", recovered=True)
                supervisor.assert_not_called()
                for filename, changed, gate in (
                    ("product-retained-recovery.json", {"credentialsCopied": True}, "retained-recovery-resume-receipt"),
                    ("product-retained-recovery.json", {"build": {}}, "retained-recovery-resume-build"),
                    ("product-session-target-initial.json", {"agentId": target["conversationId"]}, "retained-recovery-resume-target"),
                    ("product-closed-initial.json", {"nonce": "foreign"}, "retained-recovery-resume-initial-closed"),
                    ("product-ready-recover.json", {"bootMode": "initial"}, "retained-recovery-boot-ready"),
                ):
                    previous = receipts[filename]
                    receipts[filename] = previous | changed
                    with self.subTest(filename=filename, changed=changed), self.assertRaisesRegex(RuntimeError, gate):
                        recovery.capture_recovered(scope, None, wrapper, self.h1, 123, "876")
                    receipts[filename] = previous

    def test_final_recovered_stop_requires_exact_retirement_and_receipt(self):
        """Only a proved retired owner may close the same recovered controller."""
        ready = {"bootMode": "recover", "instanceId": "i", "bootId": "b", "nonce": "n"}
        self.capture.update({"ready": ready, "baseUrl": "http://127.0.0.1:5432"})
        self.h1.CLOSED_SCHEMA = "closed"
        self.h1.private_file = lambda *_: None
        self.h1.listener_closed = lambda _: True
        closed = ready | {"schema": "closed", "closed": True,
                          "remainingAgentRecords": 0, "qualificationCleanupComplete": True}
        receipts = {"product-ready-recover.json": ready, "product-closed-recover.json": closed}
        wrapper = SimpleNamespace(read_limited_json=lambda path: receipts[path.name])
        with tempfile.TemporaryDirectory() as directory:
            scope = SimpleNamespace(subpaths={"evidence": Path(directory)})
            with patch.object(recovery, "require_scope"), patch.object(recovery.os, "pidfd_open", return_value=9) as fd, \
                    patch.object(recovery.os, "close"), patch.object(recovery, "proc_stat",
                        return_value={"birth": "876", "parent": 1}), \
                    patch.object(recovery, "verify_proc_scope"), patch.object(recovery.signal, "pidfd_send_signal") as send, \
                    patch.object(recovery.select, "poll") as poll:
                poll.return_value.poll.return_value = [(9, recovery.select.POLLIN)]
                with self.assertRaisesRegex(RuntimeError, "retained-recovery-final-owner"):
                    recovery.stop_recovered(scope, wrapper, self.h1, self.capture, lambda: False)
                fd.assert_not_called()
                send.assert_not_called()
                verified = unittest.mock.Mock(return_value={"retired": True})
                result = recovery.stop_recovered(scope, wrapper, self.h1, self.capture, verified)
                self.assertEqual(result, closed)
                send.assert_called_once_with(9, recovery.signal.SIGTERM)
                self.assertEqual(verified.call_count, 3)
                receipts["product-closed-recover.json"] = closed | {"remainingAgentRecords": 1}
                with self.assertRaisesRegex(RuntimeError, "retained-recovery-final-closed"):
                    recovery.stop_recovered(scope, wrapper, self.h1, self.capture, verified)

    def test_environment_extracts_only_requested_coordinates(self):
        """Unknown environment values are never returned or decoded."""
        raw = b"HOME=/private\0SECRET=\xff\0CODEX_HOME=/private/codex\0"
        with patch.object(recovery, "proc_bytes", return_value=raw):
            self.assertEqual(recovery.proc_coordinates(123, ("HOME", "CODEX_HOME"), self.h1),
                             {"HOME": "/private", "CODEX_HOME": "/private/codex"})
        for invalid in (b"HOME=x\0", b"HOME=x\0HOME=y\0CODEX_HOME=z\0"):
            with self.subTest(invalid=invalid), patch.object(recovery, "proc_bytes", return_value=invalid):
                with self.assertRaisesRegex(RuntimeError, "retained-recovery-controller-env"):
                    recovery.proc_coordinates(123, ("HOME", "CODEX_HOME"), self.h1)


if __name__ == "__main__":
    unittest.main()
