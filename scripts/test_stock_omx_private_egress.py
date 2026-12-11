#!/usr/bin/env python3
"""Offline regression checks for the fixed disposable TLS relay boundary."""
import json
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from stock_omx_test_support import load_script

MODULE = load_script("stock_omx_private_egress", "stock-omx-private-egress.py")


class ClosedEgressTests(unittest.TestCase):
    """Keep the actual model endpoint fenced and reject arbitrary proxy targets."""

    def test_only_reviewed_tls_destinations(self):
        """Authentication is independent of the later model gate."""
        def request(host):
            """Build one ordinary CONNECT request for an exact host."""
            return f"CONNECT {host} HTTP/1.1\r\nHost: {host}\r\n\r\n".encode("ascii")
        self.assertEqual(MODULE.connect_destination(request("auth.openai.com:443"), False), "auth.openai.com")
        self.assertIsNone(MODULE.connect_destination(request("chatgpt.com:443"), False))
        self.assertEqual(MODULE.connect_destination(request("chatgpt.com:443"), True), "chatgpt.com")
        for host in ("chatgpt.com:80", "example.com:443", "127.0.0.1:443", "chatgpt.com.evil.com:443", "user@chatgpt.com:443"):
            self.assertIsNone(MODULE.connect_destination(request(host), True))
        self.assertIsNone(MODULE.connect_destination(b"CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: other.example\r\n\r\n", True))
        self.assertIsNone(MODULE.connect_destination(b"GET https://chatgpt.com/ HTTP/1.1\r\n\r\n", True))

    def test_dns_results_never_use_private_addresses(self):
        """Do not turn a permitted hostname into a local/private network route."""
        rows = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.1", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443)),
        ]
        with mock.patch.object(MODULE.socket, "getaddrinfo", return_value=rows):
            self.assertEqual(list(MODULE.public_tls_destination("chatgpt.com")), [(socket.AF_INET, socket.SOCK_STREAM, 6, ("8.8.8.8", 443))])

    def test_aggregate_budget_and_exact_connection_limit(self):
        """Refuse additional network work rather than exceed the reviewed limits."""
        budget = MODULE.EgressBudget()
        for _ in range(MODULE.MAX_CONNECTIONS):
            self.assertTrue(budget.reserve())
        self.assertFalse(budget.reserve())
        budget.release()
        self.assertTrue(budget.reserve())
        self.assertTrue(budget.charge(MODULE.MAX_RELAY_BYTES))
        self.assertFalse(budget.charge(1))
        budget.accept_destination(MODULE.AUTH_HOST)
        budget.accept_destination(MODULE.MODEL_HOST)
        budget.deny_connect(b"CONNECT auth.openai.com:443 HTTP/1.1\r\nHost: invalid\r\n\r\n", False)
        budget.deny_connect(b"CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n", False)
        budget.deny_connect(b"CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n", True)
        budget.deny_connect(b"CONNECT example.com:443 HTTP/1.1\r\n\r\n", False)
        evidence = budget.terminal_evidence("rejected")
        self.assertEqual(evidence["authConnectAccepted"], 1)
        self.assertEqual(evidence["authConnectDenied"], 1)
        self.assertEqual(evidence["modelConnectAccepted"], 1)
        self.assertEqual(evidence["modelConnectRefusedBeforeGate"], 1)
        self.assertEqual(evidence["modelConnectDeniedAfterGate"], 1)
        self.assertEqual(evidence["otherConnectDenied"], 1)
        self.assertEqual(evidence["connectDeniedTotal"], 4)
        self.assertEqual(evidence["totalTransferBytes"], MODULE.MAX_RELAY_BYTES)
        self.assertEqual(evidence["maxObservedConnections"], MODULE.MAX_CONNECTIONS)
        self.assertEqual(evidence["ownerGateResult"], "rejected")
        budget.stop()
        self.assertFalse(budget.reserve())

    def test_local_bridge_refuses_without_any_outbound_connection(self):
        """Exercise exact local socket cleanup; DNS and external connect are forbidden."""
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "egress.sock"
            egress = MODULE.PrivateEgress(path)
            bridge = MODULE.LocalUnixEgressBridge(path)
            threads = [threading.Thread(target=server.serve_forever) for server in (egress, bridge)]
            for thread in threads:
                thread.start()
            try:
                with mock.patch.object(MODULE.socket, "getaddrinfo", side_effect=AssertionError("unexpected DNS")), socket.socket(socket.AF_INET, socket.SOCK_STREAM) as client:
                    client.settimeout(2)
                    client.connect(bridge.server_address)
                    client.sendall(b"CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n")
                    self.assertTrue(client.recv(1024).startswith(b"HTTP/1.1 403"))
                self.assertEqual(egress.budget.denied, 1)
                self.assertEqual(egress.budget.bytes, 0)
                evidence = egress.budget.terminal_evidence("not-attempted")
                self.assertEqual(evidence["modelConnectRefusedBeforeGate"], 1)
                self.assertEqual(evidence["modelConnectAccepted"], 0)
                self.assertEqual(evidence["authConnectAccepted"], 0)
            finally:
                bridge.close_fixture()
                egress.close_fixture()
                for thread in threads:
                    thread.join()
            self.assertFalse(path.exists())

    def test_owner_gate_opens_model_only_after_exact_stopped_receipt(self):
        """Use a local packet exchange to prove the one-use phase transition."""
        with tempfile.TemporaryDirectory() as directory:
            relay_path = Path(directory) / "relay.sock"
            control_path = Path(directory) / "control.sock"
            egress = MODULE.PrivateEgress(relay_path)
            gate = MODULE.OwnerProofGate(control_path, "a" * 64, "sha256:" + "b" * 64)
            relay_thread = threading.Thread(target=egress.serve_forever)
            gate_result = []

            def serve_gate():
                """Retain the closed local result for the test thread."""
                gate_result.append(gate.serve_once(egress))

            gate._fixed_runner_peer = mock.Mock(return_value=7)
            gate_thread = threading.Thread(target=serve_gate)
            relay_thread.start()
            gate_thread.start()
            try:
                self.assertFalse(egress.budget.model_allowed)
                with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as client:
                    client.connect(str(control_path))
                    hello = json.loads(client.recv(MODULE.MAX_CONTROL_MESSAGE))
                    self.assertEqual(hello, {
                        "nonce": "a" * 64, "reviewDigest": "sha256:" + "b" * 64,
                        "schema": MODULE.CONTROL_SCHEMA, "type": "hello",
                    })
                    client.sendall(json.dumps({
                        "schema": MODULE.CONTROL_SCHEMA, "type": "owner-proved",
                        "nonce": "a" * 64, "reviewDigest": "sha256:" + "b" * 64,
                        "runnerPid": 7, "threadId": "thread-1", "ownerState": "stopped",
                        "scopeReceiptSha256": "c" * 64, "ownerReceiptSha256": "d" * 64,
                    }, sort_keys=True, separators=(",", ":")).encode())
                    ack = json.loads(client.recv(MODULE.MAX_CONTROL_MESSAGE))
                    self.assertEqual(ack["type"], "model-gate-opened")
                    self.assertEqual(ack["nonce"], "a" * 64)
                gate_thread.join(2)
                self.assertEqual(gate_result, [True])
                self.assertTrue(egress.budget.model_allowed)
            finally:
                gate.close_fixture()
                egress.close_fixture()
                relay_thread.join()

    def test_owner_gate_fails_closed_on_wrong_capability(self):
        """A local forged receipt cannot activate the reviewed model destination."""
        with tempfile.TemporaryDirectory() as directory:
            relay_path = Path(directory) / "relay.sock"
            control_path = Path(directory) / "control.sock"
            egress = MODULE.PrivateEgress(relay_path)
            gate = MODULE.OwnerProofGate(control_path, "a" * 64, "sha256:" + "b" * 64)
            relay_thread = threading.Thread(target=egress.serve_forever)
            gate_result = []

            def serve_gate():
                """Retain the refused local result for the test thread."""
                gate_result.append(gate.serve_once(egress))

            gate._fixed_runner_peer = mock.Mock(return_value=7)
            gate_thread = threading.Thread(target=serve_gate)
            relay_thread.start()
            gate_thread.start()
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as client:
                    client.connect(str(control_path))
                    client.recv(MODULE.MAX_CONTROL_MESSAGE)
                    client.sendall(json.dumps({
                        "schema": MODULE.CONTROL_SCHEMA, "type": "owner-proved",
                        "nonce": "f" * 64, "reviewDigest": "sha256:" + "b" * 64,
                        "runnerPid": 7, "threadId": "thread-1", "ownerState": "stopped",
                        "scopeReceiptSha256": "c" * 64, "ownerReceiptSha256": "d" * 64,
                    }, sort_keys=True, separators=(",", ":")).encode())
                    self.assertEqual(client.recv(MODULE.MAX_CONTROL_MESSAGE), b"")
                gate_thread.join(2)
                self.assertEqual(gate_result, [False])
                self.assertFalse(egress.budget.model_allowed)
            finally:
                gate.close_fixture()
                egress.close_fixture()
                relay_thread.join()


if __name__ == "__main__":
    unittest.main()
