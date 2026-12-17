"""test the synthetic-only codex conductor credential qualification boundary."""

import http.client
import importlib.util
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
import os
from pathlib import Path
import ssl
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.error
import urllib.request


SPEC = importlib.util.spec_from_file_location(
    "conductor_auth_probe", Path(__file__).with_name("codex-conductor-auth-probe.py")
)
PROBE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROBE)


class QualificationAssertions(unittest.TestCase):
    """distinguish complete rotation from partial and unauthorized evidence."""

    def test_synthetic_credentials_are_fixed_and_expired(self):
        """never borrow an ambient credential for the fixture."""
        auth = PROBE.synthetic_auth()
        self.assertEqual(auth["auth_mode"], "chatgpt")
        self.assertEqual(auth["tokens"]["refresh_token"], PROBE.FIXTURE_REFRESH_TOKEN)
        self.assertEqual(auth["tokens"]["account_id"], PROBE.FIXTURE_ACCOUNT)
        self.assertEqual(auth["last_refresh"], "2000-01-01T00:00:00Z")
        self.assertNotIn("OPENAI_API_KEY", auth)

    def test_counters_freeze_only_after_handler_drain(self):
        """a late accepted request must be reflected before the trace can pass."""
        order = []
        fixture = SimpleNamespace(lock=threading.Lock(), refreshes=2, unexpected=0,
                                  post_refreshes=2, current_auth=PROBE.synthetic_auth())

        def shutdown():
            """record listener retirement before accepted worker completion."""
            order.append("stop")

        def close():
            """model a late worker publishing its final unexpected request."""
            order.append("drain")
            fixture.unexpected = 1

        fixture.shutdown = shutdown
        fixture.server_close = close
        observed = PROBE.finish_fixture(fixture)
        self.assertEqual(order, ["stop", "drain"])
        self.assertEqual(observed[1], 1)
        self.assertFalse(PROBE.Fixture.daemon_threads)
        self.assertTrue(PROBE.Fixture.block_on_close)

    def test_synthetic_store_is_bounded_and_rejects_aliases(self):
        """native store corruption cannot cause unbounded or redirected reads."""
        # remove only test-owned temporary synthetic files after each assertion
        with tempfile.TemporaryDirectory(prefix="rac-auth-store-test-") as root:
            store = Path(root) / "auth.json"
            store.write_text(json.dumps(PROBE.synthetic_auth()))
            self.assertEqual(PROBE.synthetic_store(store)["refresh_token"], PROBE.FIXTURE_REFRESH_TOKEN)
            alias = Path(root) / "alias.json"
            alias.symlink_to(store)
            # the final selected credential pathname must not be an alias
            with self.assertRaises(OSError):
                PROBE.synthetic_store(alias)
            store.write_bytes(b"x" * (PROBE.MAX_REQUEST_BYTES + 1))
            # even a regular native file remains subject to the fixed parser bound
            with self.assertRaisesRegex(ValueError, "fixture_auth_store_unavailable"):
                PROBE.synthetic_store(store)

    def test_two_rotations_and_two_completed_native_turns_are_required(self):
        """outbound activity alone never proves continuity."""
        self.assertEqual(PROBE.assess_scenario(2, 0, True, 2, 2)["status"], "passed")
        self.assertEqual(PROBE.assess_scenario(1, 0, True, 2, 2)["status"], "incomplete")
        self.assertEqual(PROBE.assess_scenario(2, 0, True, 2, 1)["status"], "incomplete")
        self.assertEqual(PROBE.assess_scenario(2, 0, False, 2, 2)["status"], "incomplete")
        self.assertEqual(PROBE.assess_scenario(2, 0, True, 1, 2)["status"], "incomplete")

    def test_unapproved_request_overrides_complete_rotation(self):
        """successful synthetic turns cannot excuse an unexpected request."""
        result = PROBE.assess_scenario(2, 1, True, 2, 2)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["unexpectedRequests"], 1)

    def test_probe_result_contains_no_credentials(self):
        """expose only observed counters and booleans."""
        result = json.dumps(PROBE.assess_scenario(2, 0, True, 2, 2))
        self.assertNotIn(PROBE.FIXTURE_REFRESH_TOKEN, result)
        self.assertNotIn("id_token", result)
        self.assertNotIn("access_token", result)

    def test_namespace_identity_requires_a_private_network(self):
        """reject missing or unchanged network namespace evidence."""
        self.assertFalse(PROBE.private_network("net:[12]", "net:[12]", ["lo"]))
        self.assertFalse(PROBE.private_network("bad", "net:[13]", ["lo"]))
        self.assertFalse(PROBE.private_network("net:[12]", "net:[13]", ["lo", "eth0"]))
        self.assertTrue(PROBE.private_network("net:[12]", "net:[13]", ["lo"]))

    def test_uncontained_probe_never_allocates_fixture_credentials_or_tls(self):
        """fail before writing any file or asking an executable to start."""
        # identical network namespace evidence cannot authorize even a synthetic launch
        with mock.patch.object(PROBE.os, "readlink", return_value="net:[12]"), \
                mock.patch.object(PROBE.socket, "if_nameindex", return_value=[(1, "lo")]), \
                mock.patch.object(PROBE, "fixture_tls") as tls:
            # the namespace guard stops before allocation
            with self.assertRaisesRegex(ValueError, "fixture_namespace_unavailable"):
                PROBE.run_probe(Path("/runtime/codex"), Path("/fixture"), "net:[12]")
            tls.assert_not_called()

    def test_child_mount_recipe_uses_only_private_fixture_inputs(self):
        """keep inherited real auth, host root, and untrusted endpoint settings out."""
        command = PROBE.sandbox_view(Path("/runtime/codex"), Path("/fixture/fixture-cert.pem"),
                                     Path("/fixture/work"), 12345)
        self.assertNotIn(["--ro-bind", "/", "/"], [command[i:i+3] for i in range(len(command))])
        self.assertNotIn("--share-net", command)
        self.assertIn("--unshare-pid", command)
        self.assertIn("--clearenv", command)
        self.assertIn("https://127.0.0.1:12345/oauth/token", command)
        self.assertIn("/fixture/trust.pem", command)
        self.assertNotIn(str(Path.home() / ".codex"), command)

    def test_projection_requires_kernel_scope_and_a_replaced_native_inode(self):
        """a successful token exchange cannot substitute for every selected-store check."""
        scenario = PROBE.assess_scenario(2, 0, True, 2, 2)
        self.assertEqual(PROBE.assess_projection(scenario, True, True, True, True)["status"], "passed")
        # withhold each independent observation separately
        for observations in ((False, True, True, True), (True, False, True, True), (True, True, False, True),
                             (True, True, True, False)):
            self.assertEqual(PROBE.assess_projection(scenario, *observations)["status"], "incomplete")
        unexpected = PROBE.assess_scenario(2, 1, True, 2, 2)
        self.assertEqual(PROBE.assess_projection(unexpected, False, False, False)["status"], "failed")

    def test_selected_account_requires_both_user_and_workspace_readback(self):
        """reject anonymous, foreign, and partial native account observations."""
        result = {
            "account": {"type": "chatgpt", "email": "conductor-fixture@example.invalid"},
            "userId": "rac-fixture-user", "workspaceRouting": {"chatgptAccountId": PROBE.FIXTURE_ACCOUNT}
        }
        rpc = mock.Mock()
        rpc.request.return_value = result
        self.assertTrue(PROBE.selected_account(rpc))
        rpc.request.assert_called_once_with("account/read", {"refreshToken": False})
        # either identity mismatch breaks continuity
        for override in ({"userId": "stale"}, {"workspaceRouting": {"chatgptAccountId": "other"}}, {"account": None}):
            rpc.request.return_value = {**result, **override}
            self.assertFalse(PROBE.selected_account(rpc))

    def test_directory_projection_rejects_unadopted_or_visible_descriptor_inputs(self):
        """exercise exact process, generation, and presence checks without credentials."""
        with tempfile.TemporaryDirectory(prefix="rac-auth-proc-test-") as root:
            base = Path(root)
            store = base / "selected"
            store.mkdir()
            (store / "auth.json").write_text("fixture, not actual auth")
            binary = base / "native"
            binary.touch()
            proc = base / "proc" / "42"
            for entry in ("fd", "fdinfo", "ns", "root"):
                # build only the simulated directories read by the proof
                (proc / entry).mkdir(parents=True)
            (proc / "exe").symlink_to(binary)
            (proc / "stat").write_text("42 (fixture native) S " + "0 " * 18 + "11111 0\n")
            (proc / "status").write_text("NSpid:\t42\t1\n")
            (proc / "ns" / "pid").symlink_to("pid:[123]")
            inherited = os.open(store, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
            try:
                descriptor = inherited + 1
                active = proc / "fd" / str(descriptor)
                active.symlink_to(store)
                flags = proc / "fdinfo" / str(descriptor)
                flags.write_text(f"flags:\t{os.O_CLOEXEC:o}\n")
                home = base / "child-home"
                self.assertEqual(PROBE.directory_projection((42, 123), binary, inherited, store, home, proc.parent),
                                 ("11111", descriptor))
                flags.write_text("flags:\t0\n")
                with self.assertRaisesRegex(ValueError, "fixture_credential_descriptor_mismatch"):
                    PROBE.directory_projection((42, 123), binary, inherited, store, home, proc.parent)
                flags.write_text(f"flags:\t{os.O_CLOEXEC:o}\n")
                (proc / "fd" / str(inherited)).symlink_to(store)
                with self.assertRaisesRegex(ValueError, "fixture_credential_descriptor_unadopted"):
                    PROBE.directory_projection((42, 123), binary, inherited, store, home, proc.parent)
                visible = proc / "root" / store.relative_to("/")
                visible.mkdir(parents=True)
                with self.assertRaisesRegex(ValueError, "fixture_credential_child_mismatch"):
                    PROBE.directory_projection((42, 123), binary, inherited, store, home, proc.parent)
            finally:
                os.close(inherited)

    def test_application_egress_is_exact_readonly_and_observed_consumed(self):
        """the fd selector conveys only one tls origin outside the model mounts."""
        with tempfile.TemporaryDirectory(prefix="rac-auth-egress-test-") as root:
            base = Path(root)
            owned = PROBE.application_egress_descriptor(base, 14443)
            try:
                self.assertEqual(fcntl.fcntl(owned, fcntl.F_GETFL) & os.O_ACCMODE, os.O_RDONLY)
                self.assertTrue(fcntl.fcntl(owned, fcntl.F_GETFD) & fcntl.FD_CLOEXEC)
                self.assertEqual(os.fstat(owned).st_nlink, 0)
                self.assertEqual(json.loads(os.read(owned, 8192)), {
                    "schema": "codex-application-egress/v1", "origins": ["https://127.0.0.1:14443", "wss://127.0.0.1:14443"]
                })
                proc = base / "42"
                (proc / "fd").mkdir(parents=True)
                (proc / "stat").write_text("42 (fixture) S " + "0 " * 18 + "12345 0\n")
                self.assertTrue(PROBE.egress_descriptor_consumed((42, 123), "12345", owned, base))
                (proc / "fd" / "19").symlink_to(f"/proc/self/fd/{owned}")
                self.assertFalse(PROBE.egress_descriptor_consumed((42, 123), "12345", owned, base))
                self.assertFalse(PROBE.egress_descriptor_consumed((42, 123), "foreign", owned, base))
            finally:
                os.close(owned)

    def test_concurrent_manager_option_requires_fd_projection(self):
        """never launch a contention fixture against a copied profile credential."""
        with mock.patch.object(PROBE.os, "readlink", return_value="net:[13]"), \
                mock.patch.object(PROBE.socket, "if_nameindex", return_value=[(1, "lo")]), \
                mock.patch.object(PROBE, "fixture_tls") as tls:
            with self.assertRaisesRegex(ValueError, "fixture_namespace_unavailable"):
                PROBE.run_probe(Path("/runtime/codex"), Path("/fixture"), "net:[12]", concurrent_managers=True)
            tls.assert_not_called()

    def test_later_success_does_not_mask_failed_first_native_turn(self):
        """distinct retained accounts and a current store do not excuse original failure."""
        trace = PROBE.SharedRefreshTrace()
        trace.overlap = True
        trace.first_turn_writes.update(("manager-a", "manager-b"))
        trace.first_turn_acks.update(trace.first_turn_writes)
        trace.provider_turns.update({marker: 1 for marker in PROBE.TURN_MARKERS})
        trace.stale_refreshes = 1
        fixture = SimpleNamespace(shared=trace, refreshes=1, unexpected=0, post_refreshes=4)
        managers = [{"firstTurn": "completed", "continuingTurn": "completed", "initialAccount": True,
                     "sameAccountReadback": True, "directoryProjection": True, "applicationEgressDescriptorConsumed": True}
                    for _ in range(2)]
        self.assertEqual(PROBE.assess_shared_store(fixture, managers, True, True, True)["status"], "passed")
        managers[1]["firstTurn"] = "failed"
        observed = PROBE.assess_shared_store(fixture, managers, True, True, True)
        self.assertEqual(observed["status"], "failed")
        self.assertEqual(observed["firstTurnsCompleted"], 1)
        self.assertEqual(observed["continuingTurnsCompleted"], 2)
        self.assertEqual(observed["approvedRefreshAttempts"], 2)
        self.assertEqual(observed["unexpectedRequests"], 0)

    def test_latest_user_prompt_binds_the_provider_sample(self):
        """historical input or metadata cannot impersonate either manager's current turn."""
        marker = PROBE.FIRST_TURNS[0]
        def message(text):
            """render a bounded fixture sample marker."""
            return {"role": "user", "content": [{"type": "input_text", "text": text}]}
        self.assertEqual(PROBE.model_turn_marker({"input": [message(marker)]}), marker)
        self.assertIsNone(PROBE.model_turn_marker({"input": [message(marker), message("other")]}))


class DestinationAssertions(unittest.TestCase):
    """measure only exact requests at a locally authenticated https fixture."""

    def setUp(self):
        """start a disposable exact-trust loopback fixture."""
        temporary = tempfile.TemporaryDirectory(prefix="rac-auth-fixture-test-")
        self.addCleanup(temporary.cleanup)
        server_tls, client_tls, cert = PROBE.fixture_tls(Path(temporary.name))
        self.assertEqual(cert.stat().st_mode & 0o077, 0)
        self.server = PROBE.Fixture(server_tls)
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True)
        self.thread.start()
        self.url = f"https://127.0.0.1:{self.server.server_address[1]}"
        self.client = PROBE.https_client(client_tls)
        self.tls = client_tls

    def tearDown(self):
        """retire this test's server before cleaning private fixture files."""
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def request(self, path, payload=None, token=None):
        """send one synthetic bounded fixture request with explicit auth only."""
        data = None if payload is None else json.dumps(payload).encode()
        headers = {"Content-Type": "application/json"}
        # only the selected fixture access token can be attached
        if token is not None:
            headers["Authorization"] = "Bearer " + token
        return self.client.open(urllib.request.Request(self.url + path, data, headers), timeout=2)

    def rotate(self, token):
        """return only fixture-generated credentials from the exact refresh route."""
        # close the response before the fixture tears down
        with self.request("/oauth/token", {"grant_type": "refresh_token", "refresh_token": token}) as response:
            self.assertEqual(response.status, 200)
            return json.load(response)

    def test_positive_control_checks_exact_fixture_tls_trust(self):
        """the verified control is distinct from a refresh or bypassed tls."""
        # reject the fixture with default system trust
        with self.assertRaises(urllib.error.URLError) as failure:
            PROBE.https_client(ssl.create_default_context()).open(self.url + "/probe/control", timeout=2)
        self.assertIsInstance(failure.exception.reason, ssl.SSLCertVerificationError)
        # trust only the disposable certificate for the actual control
        with self.request("/probe/control") as response:
            self.assertEqual(response.status, 204)
        self.assertEqual(self.server.controls, 1)
        self.assertEqual(self.server.refreshes, 0)

    def test_exact_grants_rotate_and_replay_is_rejected(self):
        """a stale or invented token is not accepted as a normal refresh."""
        first = self.rotate(PROBE.FIXTURE_REFRESH_TOKEN)
        self.assertNotEqual(first["refresh_token"], PROBE.FIXTURE_REFRESH_TOKEN)
        second = self.rotate(first["refresh_token"])
        self.assertNotEqual(second["access_token"], first["access_token"])
        self.assertEqual(self.server.refreshes, 2)
        # an already used refresh token cannot create a successor grant
        with self.assertRaises(urllib.error.HTTPError) as replay:
            self.rotate(first["refresh_token"])
        self.assertEqual(replay.exception.code, 401)
        replay.exception.close()
        self.assertEqual(self.server.unexpected, 1)

    def test_shared_issuer_counts_a_competing_single_use_attempt_but_never_rotates_it(self):
        """a known already-used token is an approved destination attempt, not a new grant."""
        self.server.shared = PROBE.SharedRefreshTrace()
        self.server.shared.admitted.set()
        with ThreadPoolExecutor(max_workers=2) as pool:
            winner = pool.submit(self.rotate, PROBE.FIXTURE_REFRESH_TOKEN)
            self.assertTrue(self.server.shared.first_exchange_started.wait(2))
            with self.assertRaises(urllib.error.HTTPError) as stale:
                self.rotate(PROBE.FIXTURE_REFRESH_TOKEN)
            self.assertEqual(stale.exception.code, 401)
            stale.exception.close()
            self.assertIn("refresh_token", winner.result(timeout=2))
        self.assertEqual(self.server.refreshes, 1)
        self.assertEqual(self.server.shared.stale_refreshes, 1)
        self.assertEqual(self.server.unexpected, 0)
        with self.assertRaises(urllib.error.HTTPError) as unknown:
            self.rotate("not-a-grant-issued-by-this-fixture")
        unknown.exception.close()
        self.assertEqual(self.server.unexpected, 1)

    def test_account_metadata_requires_the_current_synthetic_bearer(self):
        """serve one known account only after exact provider identity matches."""
        grant = self.rotate(PROBE.FIXTURE_REFRESH_TOKEN)
        # only the current token is accepted on the exact account route
        with self.request("/api/codex/accounts/check", token=grant["access_token"]) as response:
            account = json.load(response)["accounts"][0]
        self.assertEqual(account["id"], PROBE.FIXTURE_ACCOUNT)
        self.assertEqual(account["workspace_backend_origin"], "NO_CONSTRAINT")
        # an unauthorized discovery request is observable rather than silently accepted
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            self.request("/api/codex/accounts/check", token="wrong")
        self.assertEqual(rejected.exception.code, 401)
        rejected.exception.close()
        self.assertEqual(self.server.unexpected, 1)

    def test_transport_fallback_requires_an_authenticated_model_upgrade(self):
        """an authenticated upgrade may fall back, but ordinary unexpected requests still fail."""
        grant = self.rotate(PROBE.FIXTURE_REFRESH_TOKEN)
        path = "/backend-api/codex/responses"
        # use client-level headers because urllib replaces the connection upgrade with close
        upgrade = http.client.HTTPSConnection("127.0.0.1", self.server.server_address[1], timeout=2, context=self.tls)
        self.addCleanup(upgrade.close)
        upgrade.request("GET", path, headers={"Authorization": "Bearer " + grant["access_token"],
                                             "Connection": "Upgrade", "Upgrade": "websocket", "Sec-WebSocket-Version": "13",
                                             "Sec-WebSocket-Key": "cmFjLWZpeHR1cmUtd3MtMQ=="})
        # an exact native websocket negotiation receives an explicit transport decline
        with upgrade.getresponse() as response:
            self.assertEqual(response.status, 426)
            response.read()
        # close the keepalive before teardown waits for accepted handlers
        upgrade.close()
        self.assertEqual(self.server.unexpected, 0)
        # a bare read of the same pathname is not an approved transport negotiation
        with self.assertRaises(urllib.error.HTTPError) as unexpected:
            self.request(path, token=grant["access_token"])
        self.assertEqual(unexpected.exception.code, 404)
        unexpected.exception.close()
        self.assertEqual(self.server.unexpected, 1)

    def test_rejection_does_not_turn_into_success_without_rotation(self):
        """same-token retries stay rejected until the fixture observes a new grant."""
        first = self.rotate(PROBE.FIXTURE_REFRESH_TOKEN)
        path = "/backend-api/codex/responses"
        # two same-token requests model native reload followed by retry
        for _ in range(2):
            # an expected fixture rejection does not add an unexpected request
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                self.request(path, payload={}, token=first["access_token"])
            self.assertEqual(rejected.exception.code, 401)
            rejected.exception.close()
        self.assertEqual(self.server.post_refreshes, 0)
        second = self.rotate(first["refresh_token"])
        # a successfully rotated grant can now receive the deterministic fake response
        with self.request(path, payload={}, token=second["access_token"]) as response:
            self.assertEqual(response.headers["Content-Type"], "text/event-stream")
            self.assertIn(b"response.completed", response.read())
        self.assertEqual(self.server.post_refreshes, 1)
        self.assertEqual(self.server.unexpected, 0)

    def test_unsupported_methods_count_as_unexpected_dispatches(self):
        """default http rejection cannot hide an attempted unapproved method."""
        # each unsupported method must be visible even without entering a get or post handler
        for method in ("HEAD", "PUT", "OPTIONS"):
            # retire each independently authenticated fixture connection
            with closing(http.client.HTTPSConnection("127.0.0.1", self.server.server_address[1], timeout=2, context=self.tls)) as connection:
                connection.request(method, "/probe/control")
                # consume the refusal without retaining default html diagnostics
                with connection.getresponse() as response:
                    self.assertEqual(response.status, 501)
                    response.read()
        self.assertEqual(self.server.unexpected, 3)

    def test_control_is_one_shot(self):
        """a repeated detector call is not authorized model or auth traffic."""
        # the first control is independently required before running native code
        with self.request("/probe/control") as response:
            self.assertEqual(response.status, 204)
        # subsequent calls cannot silently remain outside the unexpected counter
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            self.request("/probe/control")
        self.assertEqual(rejected.exception.code, 409)
        rejected.exception.close()
        self.assertEqual(self.server.controls, 1)
        self.assertEqual(self.server.unexpected, 1)


class NativeCompletionAssertions(unittest.TestCase):
    """verify only exact successful native turn results advance lifecycle proof."""

    def test_unrelated_terminal_never_counts(self):
        """ignore foreign turns and reject an exact native failure."""
        def event(thread, turn, state):
            """construct a single explicit terminal observation."""
            return {"method": "turn/completed", "params": {"threadId": thread, "turn": {"id": turn, "status": state}}}

        rpc = PROBE.Rpc.__new__(PROBE.Rpc)
        rpc.notices = [event("wrong-thread", "selected-turn", "completed"),
                       event("selected-thread", "wrong-turn", "completed")]
        # the exact failure arriving after unrelated successes must control the outcome
        with mock.patch.object(rpc, "read", side_effect=[event("selected-thread", "selected-turn", "failed")]) as read:
            self.assertFalse(rpc.wait_turn("selected-thread", "selected-turn", 0))
            read.assert_called_once()
        rpc.notices.append(event("selected-thread", "selected-turn", "completed"))
        # a correlated terminal already buffered before the acknowledgement needs no new read
        with mock.patch.object(rpc, "read") as read:
            self.assertTrue(rpc.wait_turn("selected-thread", "selected-turn", 3))
            read.assert_not_called()


# run only this isolated assertion suite when invoked directly
if __name__ == "__main__":
    unittest.main()
