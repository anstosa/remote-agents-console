#!/usr/bin/env python3
"""Offline regression tests for the supervised real-provider runner."""
from __future__ import annotations

import io
import inspect
import json
import os
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from stock_omx_test_support import load_script

MODULE = load_script("verify_stock_omx_real_provider", "verify-stock-omx-real-provider.py")


def question_request() -> dict:
    """Return one exact blocking native question callback."""
    return {
        "jsonrpc": "2.0", "id": 17, "method": "item/tool/requestUserInput",
        "params": {
            "threadId": "thread-1", "turnId": "turn-1", "itemId": "item-1", "isBlocking": True,
            "autoResolutionMs": None,
            "questions": [{
                "id": "label", "header": "Qualification", "question": "Choose a label.",
                "isOther": False, "isSecret": False,
                "options": [{"label": "Alpha", "description": "Use alpha."}, {"label": "Beta", "description": "Use beta."}],
            }],
        },
    }


def owner_activation(workspace: Path, config_path: Path) -> list[dict]:
    """Return the minimal exact pre-turn warning and stopped-owner lifecycle."""
    return [{
        "method": "thread/started", "params": {"thread": {
            "id": "thread-1", "cwd": str(workspace), "modelProvider": "openai",
            "model": "gpt-5.5", "turns": [],
        }},
    }, {
        "method": "warning", "params": {
            "threadId": "thread-1", "message": MODULE.reviewed_question_feature_warning(config_path),
        },
    }, {
        "method": "thread/status/changed", "params": {
            "threadId": "thread-1", "status": {"type": "active", "activeFlags": []},
        },
    }, {
        "method": "turn/started", "params": {
            "threadId": "thread-1", "turn": {"id": "turn-1", "status": "inProgress", "items": []},
        },
    }]


def private_auth_profile(directory: str) -> Path:
    """Create only private placeholder metadata for offline auth-file checks."""
    profile = Path(directory)
    auth = profile / "auth.json"
    auth.write_bytes(b"{}")
    auth.chmod(0o600)
    return profile


class BoundaryTests(unittest.TestCase):
    """Lock the local proxy, secret and exact review boundaries."""

    def test_proxy_accepts_only_loopback_http(self):
        """Reject credentials, alternate hosts, paths and invalid ports."""
        self.assertEqual(MODULE.validate_proxy_url("http://127.0.0.1:43123"), "http://127.0.0.1:43123")
        for value in (
            "https://127.0.0.1:43123", "http://localhost:43123", "http://127.0.0.1:43123/path",
            "http://user@127.0.0.1:43123", "http://127.0.0.1:0", "http://127.0.0.1:99999",
        ):
            with self.subTest(value=value), self.assertRaises(MODULE.RealProviderFailure):
                MODULE.validate_proxy_url(value)

    def test_phase_secret_is_owner_only_and_consumed(self):
        """Read and unlink the exact nonce before any child launch."""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "secret"
            path.write_text("n" * 48, encoding="ascii")
            path.chmod(0o600)
            self.assertEqual(MODULE.read_phase_secret(path), "n" * 48)
            self.assertFalse(path.exists())

    def test_phase_secret_rejects_permissive_or_malformed_files(self):
        """Never consume a weak or ambiguous phase token."""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "secret"
            path.write_text("short", encoding="ascii")
            path.chmod(0o600)
            with self.assertRaises(MODULE.RealProviderFailure):
                MODULE.read_phase_secret(path)
            path.write_text("n" * 48, encoding="ascii")
            path.chmod(0o644)
            with self.assertRaises(MODULE.RealProviderFailure):
                MODULE.read_phase_secret(path)

    def test_approved_review_is_exact_retained_digest(self):
        """Bind trust only to the retained exact real-provider review."""
        artifact = json.loads(MODULE.REVIEW_ARTIFACT.read_text(encoding="utf-8"))
        self.assertEqual(artifact["reviewDigest"], MODULE.APPROVED_REVIEW_DIGEST)
        self.assertEqual(artifact["reviewProjection"]["profilePolicy"]["model"], MODULE.DEFAULT_REVIEW_MODEL)
        bootstrap = MODULE.load_script("rac_stock_omx_bootstrap_real", "verify-stock-omx-bootstrap.py")
        review = {
            "schema": artifact["reviewProjection"]["schema"],
            "profilePolicy": artifact["reviewProjection"]["profilePolicy"],
            "hooks": [{"command": '"/fixture/bin/node" "/fixture/hook.js"'}],
        }
        with self.assertRaises(MODULE.RealProviderFailure):
            MODULE.approved_real_review(review, MODULE.APPROVED_REVIEW_DIGEST, bootstrap)
        digest = bootstrap.review_digest(review)
        receipt = {"reviewDigest": digest, "reviewProjection": bootstrap.review_projection(review)}
        with tempfile.TemporaryDirectory() as directory:
            receipt_path = Path(directory) / "review.json"
            receipt_path.write_text(json.dumps(receipt), encoding="utf-8")
            with mock.patch.object(MODULE, "REVIEW_ARTIFACT", receipt_path), mock.patch.object(MODULE, "APPROVED_REVIEW_DIGEST", digest):
                MODULE.approved_real_review(review, digest, bootstrap)
                changed = {**review, "schema": "foreign"}
                with self.assertRaises(MODULE.RealProviderFailure):
                    MODULE.approved_real_review(changed, digest, bootstrap)

    def test_owner_gate_precedes_fresh_login_and_question(self):
        """Keep authentication metadata traffic behind the exact stopped owner gate."""
        source = inspect.getsource(MODULE.run)
        owner_gate = source.index("gate_receipt = open_model_gate")
        login = source.index("account = wait_for_device_login")
        question = source.index("question = run_question")
        self.assertLess(owner_gate, login)
        self.assertLess(login, question)

    def test_auth_file_observation_never_reads_credentials(self):
        """Report only private file metadata and coarse size."""
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory)
            self.assertEqual(MODULE.observe_auth_file(profile), {"state": "absent"})
            auth = profile / "auth.json"
            auth.write_bytes(b"private-token" * 10)
            auth.chmod(0o600)
            with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("credential read")):
                self.assertEqual(MODULE.observe_auth_file(profile), {"state": "regular-private", "bytesBucket": 256})
        self.assertEqual(MODULE.effective_auth_store({"config": {"cli_auth_credentials_store": "file"}}), "file")
        self.assertEqual(MODULE.effective_auth_store({"config": {}}), "unreported")

    def test_activation_summary_hashes_warning_and_clamps_metadata(self):
        """Retain only bounded method/status metadata before strict validation."""
        bootstrap = MODULE.load_script("test_real_provider_bootstrap", "verify-stock-omx-bootstrap.py")
        notifications = [{
            "method": "warning", "params": {"threadId": "thread-1", "message": "private warning prose"},
        }, {
            "method": "hook/completed", "params": {"run": {
                "eventName": "SessionStart", "displayOrder": 5, "status": "stopped",
                "executionMode": "sync", "entries": [{"text": "private hook output"}],
            }},
        }]
        summary = MODULE.redacted_activation_summary(bootstrap, notifications)
        serialized = json.dumps(summary)
        self.assertNotIn("private warning", serialized)
        self.assertNotIn("private hook", serialized)
        self.assertEqual(summary["events"][0]["warningClass"], "unclassified")
        self.assertEqual(summary["events"][0]["messageSha256"], MODULE.sha256_hex(b"private warning prose"))
        self.assertEqual(summary["events"][1], {
            "method": "hook/completed", "eventName": "SessionStart", "displayOrder": 5,
            "status": "stopped", "executionMode": "sync",
        })

    def test_exact_reviewed_question_feature_warning_is_accepted_and_classified(self):
        """Accept only the pinned path-rendered warning on the audited stock binary."""
        bootstrap = MODULE.load_script("test_real_provider_bootstrap_reviewed", "verify-stock-omx-bootstrap.py")
        workspace = Path("/tmp/private-workspace")
        config_path = Path("/tmp/private-profile/config.toml")
        notifications = owner_activation(workspace, config_path)
        self.assertEqual(
            MODULE.real_activation_receipts(
                notifications, "thread-1", "turn-1", workspace, config_path, True,
            ),
            [],
        )
        summary = MODULE.redacted_activation_summary(
            bootstrap, notifications, MODULE.reviewed_question_feature_warning(config_path),
        )
        warning = summary["events"][1]
        self.assertEqual(warning["warningClass"], "reviewed-question-feature-under-development")
        self.assertNotIn(str(config_path), json.dumps(summary))

    def test_reviewed_question_feature_warning_rejects_mismatch_duplicate_and_late(self):
        """Reject wrong paths, repeat notices, post-status notices and unaudited binaries."""
        workspace = Path("/tmp/private-workspace")
        config_path = Path("/tmp/private-profile/config.toml")
        base = owner_activation(workspace, config_path)
        cases = []
        wrong_path = owner_activation(workspace, Path("/tmp/foreign/config.toml"))
        cases.append(("wrong-path", wrong_path, True))
        duplicate = list(base)
        duplicate.insert(2, dict(base[1]))
        cases.append(("duplicate", duplicate, True))
        late = [base[0], base[2], base[1], base[3]]
        cases.append(("post-status", late, True))
        cases.append(("unaudited", base, False))
        # every variation must stay outside the reviewed startup contract
        for label, notifications, audited in cases:
            with self.subTest(label=label), self.assertRaises(MODULE.RealProviderFailure):
                MODULE.real_activation_receipts(
                    notifications, "thread-1", "turn-1", workspace, config_path, audited,
                )

    def test_replacement_warning_is_closed_to_exact_new_profile_and_bundled_absence(self):
        """Accept only the exact fallback warning when the replacement profile proves absence."""
        workspace = Path("/tmp/private-workspace")
        config_path = Path("/tmp/private-profile/config.toml")
        notifications = owner_activation(workspace, config_path)
        notifications[0]["params"]["thread"]["model"] = MODULE.SOL_REVIEW_MODEL
        fallback = {"method": "warning", "params": {"threadId": "thread-1", "message": MODULE.reviewed_model_fallback_warning(MODULE.SOL_REVIEW_MODEL)}}
        notifications.insert(2, fallback)
        self.assertEqual(MODULE.real_activation_receipts(notifications, "thread-1", "turn-1", workspace, config_path, True, MODULE.SOL_REVIEW_MODEL, True), [])
        for audited, allow in ((False, True), (True, False)):
            with self.subTest(audited=audited, allow=allow), self.assertRaises(MODULE.RealProviderFailure):
                MODULE.real_activation_receipts(notifications, "thread-1", "turn-1", workspace, config_path, audited, MODULE.SOL_REVIEW_MODEL, allow)
        notifications.insert(3, fallback)
        with self.assertRaises(MODULE.RealProviderFailure):
            MODULE.real_activation_receipts(notifications, "thread-1", "turn-1", workspace, config_path, True, MODULE.SOL_REVIEW_MODEL, True)

    def test_replacement_digest_is_disarmed_until_exact_review_is_retained(self):
        """Neither a model name nor an arbitrary digest selects a qualification profile."""
        with self.assertRaises(MODULE.RealProviderFailure):
            MODULE.approved_profile("gpt-6.2-sol")
        with mock.patch.object(MODULE, "SOL_REVIEW_DIGEST", "sha256:" + "a" * 64):
            model, artifact = MODULE.approved_profile("sha256:" + "a" * 64)
            self.assertEqual(model, "gpt-6.2-sol")
            self.assertEqual(artifact, MODULE.SOL_REVIEW_ARTIFACT)
            with self.assertRaises(MODULE.RealProviderFailure):
                MODULE.approved_profile("sha256:" + "b" * 64)

    def test_owner_activation_requires_empty_active_flags(self):
        """Reject a stopped-owner sequence that retains hidden native activity."""
        workspace = Path("/tmp/private-workspace")
        notifications = [{
            "method": "thread/started", "params": {"thread": {
                "id": "thread-1", "cwd": str(workspace), "modelProvider": "openai",
                "model": "gpt-5.5", "turns": [],
            }},
        }, {
            "method": "thread/status/changed", "params": {
                "threadId": "thread-1", "status": {"type": "active", "activeFlags": ["waiting"]},
            },
        }]
        with self.assertRaises(MODULE.RealProviderFailure) as raised:
            MODULE.real_activation_receipts(
                notifications,
                "thread-1",
                "turn-1",
                workspace,
                Path("/tmp/private-profile/config.toml"),
                True,
            )
        self.assertEqual(raised.exception.gate, "unexpected-event")


class ControlProtocolTests(unittest.TestCase):
    """Lock the one-use owner-to-model packet handshake."""

    def test_seqpacket_handshake_opens_only_for_exact_stopped_owner(self):
        """Exchange exact canonical packets without newline stream framing."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            path = root / "control.sock"
            server = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            server.bind(str(path))
            path.chmod(0o600)
            server.listen(1)
            observed = []

            def supervise() -> None:
                """Serve one exact offline model-gate transition."""
                connection, _ = server.accept()
                with connection:
                    hello = {"schema": MODULE.CONTROL_SCHEMA, "type": "hello", "nonce": "n" * 48, "reviewDigest": MODULE.APPROVED_REVIEW_DIGEST}
                    connection.send(MODULE.json_bytes(hello))
                    observed.append(json.loads(connection.recv(MODULE.MAX_CONTROL_BYTES)))
                    reply = {"schema": MODULE.CONTROL_SCHEMA, "type": "model-gate-opened", "nonce": "n" * 48, "gateReceiptSha256": "c" * 64}
                    connection.send(MODULE.json_bytes(reply))

            thread = threading.Thread(target=supervise)
            thread.start()
            try:
                receipt = MODULE.open_model_gate(path, "n" * 48, "a" * 64, {"threadId": "thread-1", "ownerReceiptSha256": "b" * 64})
            finally:
                thread.join(timeout=2)
                server.close()
            self.assertEqual(receipt, "c" * 64)
            self.assertEqual(observed[0], {
                "schema": MODULE.CONTROL_SCHEMA, "type": "owner-proved", "nonce": "n" * 48,
                "reviewDigest": MODULE.APPROVED_REVIEW_DIGEST, "runnerPid": os.getpid(),
                "threadId": "thread-1", "ownerState": "stopped",
                "scopeReceiptSha256": "a" * 64, "ownerReceiptSha256": "b" * 64,
            })

    def test_control_packet_rejects_truncation(self):
        """Never accept a truncated packet as a complete supervisor response."""
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with left, right:
            right.send(b"{" + b"x" * (MODULE.MAX_CONTROL_BYTES + 1) + b"}")
            with self.assertRaises(MODULE.RealProviderFailure):
                MODULE.socket_json(left)


class OperatorBindingTests(unittest.TestCase):
    """Require exact explicit stdin answers for native questions."""

    def test_exact_question_and_answer_round_trip(self):
        """Preserve native ids and emit the canonical one-answer wire shape."""
        required = MODULE.validate_question_request(question_request(), "thread-1", "turn-1")
        payload = {
            "type": "answer", "requestId": 17, "threadId": "thread-1", "turnId": "turn-1",
            "itemId": "item-1", "answers": {"label": "Beta"},
        }
        result = MODULE.read_operator_answer(required, io.BytesIO(MODULE.json_bytes(payload) + b"\n"))
        self.assertEqual(result, {"answers": {"label": {"answers": ["Beta"]}}})

    def test_no_default_foreign_id_or_auto_resolution_is_accepted(self):
        """Reject EOF, guessed ids, invalid choices and callback deadlines."""
        required = MODULE.validate_question_request(question_request(), "thread-1", "turn-1")
        with self.assertRaises(MODULE.RealProviderFailure):
            MODULE.read_operator_answer(required, io.BytesIO(b""))
        for change in ({"requestId": 18}, {"answers": {"label": "Gamma"}}, {"answers": {}}):
            payload = {
                "type": "answer", "requestId": 17, "threadId": "thread-1", "turnId": "turn-1",
                "itemId": "item-1", "answers": {"label": "Alpha"}, **change,
            }
            with self.subTest(change=change), self.assertRaises(MODULE.RealProviderFailure):
                MODULE.read_operator_answer(required, io.BytesIO(MODULE.json_bytes(payload) + b"\n"))
        callback = question_request()
        callback["params"]["autoResolutionMs"] = 1000
        with self.assertRaises(MODULE.RealProviderFailure):
            MODULE.validate_question_request(callback, "thread-1", "turn-1")


class DeviceLoginTests(unittest.TestCase):
    """Lock visible fresh device login without credential output."""

    def test_device_login_waits_for_native_completion_and_redacts_account(self):
        """Expose only the device code and retain no account identity."""
        client = mock.Mock()
        client.notifications = [{"method": "preexisting/initialization", "params": {"private": "discard"}}]
        client.request.side_effect = [
            {"type": "chatgptDeviceCode", "loginId": "login-1", "verificationUrl": "https://auth.openai.com/device", "userCode": "ABCD-EFGH"},
            {"account": {"type": "chatgpt", "email": "private@example.test"}, "requiresOpenaiAuth": False},
        ]
        client.read_forever.return_value = {"method": "account/login/completed", "params": {
            "loginId": "login-1", "success": True, "error": None, "onboardingEntrypoint": None,
        }}
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(MODULE, "emit_operator_event") as emit:
            self.assertEqual(
                MODULE.wait_for_device_login(client, "thread-1", private_auth_profile(directory)),
                {"type": "chatgpt", "requiresOpenaiAuth": False},
            )
        emit.assert_called_once_with({
            "schema": MODULE.REPORT_SCHEMA, "type": "device-login-required",
            "verificationUrl": "https://auth.openai.com/device", "userCode": "ABCD-EFGH",
        })
        self.assertEqual(client.notifications, [{"method": "preexisting/initialization", "params": {"private": "discard"}}])

    def test_login_race_allows_known_notifications_and_names_unknown_method_only(self):
        """Handle raced completion while diagnostics never retain payload content."""
        client = mock.Mock()
        client.notifications = []

        def request(method, _params):
            """Publish raced native notifications during login start."""
            if method == "account/login/start":
                client.notifications.extend([
                    {"method": "mcpServer/startupStatus/updated", "params": {
                        "threadId": "thread-1", "name": "internal", "environmentId": None,
                        "status": "ready", "durationMs": 4, "error": None, "failureReason": None,
                    }},
                    {"method": "account/login/completed", "params": {
                        "loginId": "login-1", "success": True, "error": None, "onboardingEntrypoint": None,
                    }},
                ])
                return {"type": "chatgptDeviceCode", "loginId": "login-1", "verificationUrl": "https://auth.openai.com/device", "userCode": "ABCD-EFGH"}
            return {"account": {"type": "chatgpt"}, "requiresOpenaiAuth": False}

        client.request.side_effect = request
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(MODULE, "emit_operator_event"):
            MODULE.wait_for_device_login(client, "thread-1", private_auth_profile(directory))
        self.assertEqual(client.notifications, [])
        client.notifications = []

        def unexpected(method, _params):
            """Publish one unknown method with a payload that must stay redacted."""
            if method == "account/login/start":
                client.notifications.append({"method": "private/newEvent", "params": {"token": "never-report"}})
                return {"type": "chatgptDeviceCode", "loginId": "login-1", "verificationUrl": "https://auth.openai.com/device", "userCode": "ABCD-EFGH"}
            raise AssertionError("unexpected account read")

        client.request.side_effect = unexpected
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(MODULE, "emit_operator_event"), self.assertRaises(MODULE.RealProviderFailure) as raised:
            MODULE.wait_for_device_login(client, "thread-1", private_auth_profile(directory))
        self.assertEqual(raised.exception.reason, "unexpected native event during device login: method=private/newEvent")
        self.assertNotIn("never-report", raised.exception.reason)

    def test_authenticated_model_catalog_keeps_complete_bounded_identity_evidence(self):
        """Distinguish pagination from actual model absence without retaining descriptions."""
        client = mock.Mock()
        client.request.side_effect = [
            {"data": [{"id": "other", "model": "other", "description": "private"}], "nextCursor": "opaque-page"},
            {"data": [{"id": "gpt-5.5", "model": "gpt-5.5", "isDefault": True}], "nextCursor": None},
        ]
        evidence = {}
        models = MODULE.authenticated_model_catalog(client, evidence)
        self.assertEqual(len(models), 2)
        self.assertEqual(evidence["approvedModelMatches"], 1)
        self.assertTrue(evidence["complete"])
        self.assertNotIn("private", json.dumps(evidence))
        self.assertNotIn("opaque-page", json.dumps(evidence))
        self.assertEqual(client.request.call_args_list[1].args[1]["cursor"], "opaque-page")
        client.request.side_effect = [
            {"data": [{"id": "other", "model": "other"}], "nextCursor": "repeat"},
            {"data": [{"id": "other", "model": "other"}], "nextCursor": None},
        ]
        duplicate_evidence = {}
        self.assertEqual(len(MODULE.authenticated_model_catalog(client, duplicate_evidence)), 2)
        self.assertEqual(duplicate_evidence["approvedModelMatches"], 0)
        client.request.side_effect = [
            {"data": [], "nextCursor": "repeat"},
            {"data": [], "nextCursor": "repeat"},
        ]
        with self.assertRaises(MODULE.RealProviderFailure):
            MODULE.authenticated_model_catalog(client, {})

    def test_plan_selection_uses_stock_mask_and_never_substitutes_model(self):
        """Select only an unambiguous native Plan preset and preserve the approved model."""
        preset = {"name": "Plan", "mode": "plan", "model": None, "reasoning_effort": "high"}
        self.assertEqual(MODULE.native_plan_selection({"data": [preset]}, "medium"), {
            "mode": "plan", "settings": {"model": "gpt-5.5", "reasoning_effort": "high", "developer_instructions": None},
        })
        for rows in ([], [preset, preset], [{**preset, "model": "foreign"}], [{**preset, "reasoning_effort": "foreign"}]):
            with self.subTest(rows=rows), self.assertRaises(MODULE.RealProviderFailure):
                MODULE.native_plan_selection({"data": rows}, None)

    def test_real_turn_failure_is_retained_before_missing_question(self):
        """Do not misreport a failed provider turn as a missing native question."""
        client = mock.Mock()
        client.notifications = []
        client.request_with_interleaved.return_value = ({"turn": {"id": "turn-1"}}, [
            {"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {
                "id": "turn-1", "status": "failed", "items": [],
                "error": {"codexErrorInfo": "usageLimitExceeded", "message": "private account message"},
            }}},
        ])
        attempt = {}
        with self.assertRaises(MODULE.RealProviderFailure) as raised:
            MODULE.run_question(client, "thread-1", io.BytesIO(), [{"eventName": "userPromptSubmit", "displayOrder": 1}], Path("/private"), attempt)
        self.assertEqual(raised.exception.gate, "question-turn")
        self.assertEqual(attempt["terminalStatus"], "failed")
        self.assertEqual(attempt["terminalError"]["category"], "usageLimitExceeded")
        self.assertFalse(attempt["nativeQuestionObserved"])
        self.assertNotIn("private account message", json.dumps(attempt))

    def test_clean_turn_without_question_retains_hook_and_item_evidence(self):
        """A verified normal turn with no native callback can be classified separately."""
        client = mock.Mock()
        client.notifications = []
        profile = Path("/private")
        run = {"id": "hook-exact", "eventName": "userPromptSubmit", "displayOrder": 1,
               "source": "user", "sourcePath": str(profile / "hooks.json"),
               "handlerType": "command", "executionMode": "sync"}
        events = [
            {"method": "hook/started", "params": {"threadId": "thread-1", "turnId": "turn-1", "run": {**run, "status": "running"}}},
            {"method": "hook/completed", "params": {"threadId": "thread-1", "turnId": "turn-1", "run": {**run, "status": "completed"}}},
            {"method": "item/completed", "params": {"threadId": "thread-1", "turnId": "turn-1", "item": {"type": "agentMessage", "text": "private text"}}},
            {"method": "turn/completed", "params": {"threadId": "thread-1", "turn": {"id": "turn-1", "status": "completed", "items": [], "error": None}}},
        ]
        client.request_with_interleaved.return_value = ({"turn": {"id": "turn-1"}}, events)
        attempt = {}
        answer = MODULE.run_question(client, "thread-1", io.BytesIO(), [{"eventName": "userPromptSubmit", "displayOrder": 1}], profile, attempt)
        self.assertIsNone(answer["callback"])
        self.assertTrue(answer["omxUserPromptSubmitObserved"])
        self.assertEqual(attempt["completedItems"], {"agentMessage": 1})
        self.assertNotIn("private text", json.dumps(attempt))
        client.respond.assert_not_called()

    def test_native_login_failures_are_classified_without_raw_error_text(self):
        """Separate expiry, exchange, transport, persistence and malformed replies."""
        cases = (
            ("Read-only file system (os error 30)", {"category": "auth-store-read-only"}),
            ("Permission denied (os error 13)", {"category": "auth-store-permission-denied"}),
            ("No space left on device (os error 28)", {"category": "auth-store-capacity-exhausted"}),
            ("Invalid cross-device link (os error 18)", {"category": "auth-store-cross-device-commit"}),
            ("No such file or directory (os error 2)", {"category": "local-path-missing"}),
            ("device auth timed out after 15 minutes", {"category": "device-code-expired"}),
            ("device auth failed with status 403 Forbidden private-body", {"category": "device-token-poll-http-failed", "httpStatus": 403}),
            ("device code exchange failed: token exchange failed with status 502 secret", {"category": "oauth-token-exchange-failed", "httpStatus": 502}),
            ("error sending request for url (https://auth.openai.com/oauth/token)", {"category": "auth-transport-failed"}),
            ("failed to persist credentials in keyring private-account", {"category": "credential-persistence-failed"}),
            ("missing field private_token at line 1", {"category": "malformed-auth-response"}),
            ("Login server error: unknown", {"category": "app-server-login-wrapper-failed"}),
            ("invalid_grant", {"category": "oauth-grant-rejected"}),
            ("access_denied", {"category": "oauth-access-denied"}),
            ("invalid JWT", {"category": "identity-token-invalid"}),
            ("persist task failed", {"category": "credential-persistence-task-failed"}),
            ("auth storage sqlite database failed", {"category": "auth-storage-database-failed"}),
            (None, {"category": "missing-or-malformed-native-error"}),
        )
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(MODULE.classify_login_failure(raw), expected)
        unknown = "private opaque future error"
        self.assertEqual(MODULE.classify_login_failure(unknown), {
            "category": "unclassified-native-login-failure",
            "nativeErrorSha256": MODULE.sha256_hex(unknown.encode()),
            "nativeErrorSizeBucket": 64,
        })

    def test_completion_separates_correlation_failure_from_native_failure(self):
        """Expose only fixed category and safe HTTP status from a failed completion."""
        def client_for(params):
            """Build one completed native login fixture."""
            client = mock.Mock()
            client.notifications = []
            client.request.return_value = {
                "type": "chatgptDeviceCode", "loginId": "login-1",
                "verificationUrl": "https://auth.openai.com/device", "userCode": "ABCD-EFGH",
            }
            client.read_forever.return_value = {"method": "account/login/completed", "params": {
                "error": None, "onboardingEntrypoint": None, **params,
            }}
            return client

        with tempfile.TemporaryDirectory() as directory, mock.patch.object(MODULE, "emit_operator_event"), self.assertRaises(MODULE.RealProviderFailure) as mismatched:
            MODULE.wait_for_device_login(
                client_for({"loginId": "foreign", "success": True}), "thread-1", private_auth_profile(directory),
            )
        self.assertEqual(mismatched.exception.gate, "device-login-correlation")
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(MODULE, "emit_operator_event"), self.assertRaises(MODULE.RealProviderFailure) as failed:
            MODULE.wait_for_device_login(
                client_for({
                    "loginId": "login-1", "success": False,
                    "error": "device auth failed with status 403 never-retain-this-body",
                }),
                "thread-1",
                private_auth_profile(directory),
            )
        self.assertEqual(failed.exception.reason, "native device login failed: category=device-token-poll-http-failed httpStatus=403")
        self.assertNotIn("never-retain", failed.exception.reason)


if __name__ == "__main__":
    unittest.main()
