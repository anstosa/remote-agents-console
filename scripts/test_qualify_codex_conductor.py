"""test the fail-closed codex conductor diagnostic boundary."""

from __future__ import annotations

from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from stock_omx_test_support import load_script


PROBE = load_script("qualify_codex_conductor", "qualify-codex-conductor.py")
FIXTURE_VERSION = b"codex-cli 1.2.3\n"
FIXTURE_SCHEMAS = {
    "threadStartDynamicTools": True,
    "threadResumeDynamicTools": False,
    "turnStartAdditionalContext": True,
    "threadCompactParams": ["threadId"],
    "serverRequestMethods": ["item/tool/call"]
}


def auth_fixture(status="passed", **scenario):
    """build one fixture report without using any real account."""
    return {
        "probe": "private-chatgpt-refresh", "status": status, "detectorControl": True,
        "scenarios": [{
            "profile": "private-file-auth-candidate", "approvedRefreshes": 2,
            "unexpectedRequests": 0, "persistedRotation": True, "postRefreshRequests": 2,
            "completedTurns": 2,
            **scenario
        }]
    }


def context_fixture(status="incomplete", **observations):
    """build a bounded report without replaying transcript contents."""
    return {
        "probe": "native-context-compaction", "status": status,
        "observations": {
            "developerRole": True, "trustedContext": True, "untrustedContext": True,
            "manualAckBeforeCompletion": True, "manualCompletion": True,
            "nativeInlineCompletion": True, "persistedTurn": True, "steerAccepted": True,
            "contextOnlySteerRejected": False, "postCompactionSample": True,
            "freshPostInlineContext": True, "staleBeforeRefresh": False,
            **observations
        }
    }


class QualificationTest(unittest.TestCase):
    """exercise fixed fixtures without enabling a native role."""

    def test_candidate_schema_selects_registered_route_without_enabling_hosting(self):
        """discover the actual capability rather than a version allowlist."""
        schemas = {**FIXTURE_SCHEMAS, "threadStartContextRefresh": True,
                   "serverRequestMethods": ["item/tool/call", "thread/contextRefresh/request"]}
        fields = ("manualBarrier", "manualApplied", "inlineBarrier", "inlineApplied", "sameTurn",
                  "preInlineCurrent", "freshContextOnce", "staleContextAbsent", "stableRole", "untrustedPreserved", "noExtraUserMessage")
        result = {"probe": "native-context-refresh", "status": "passed", "observations": dict.fromkeys(fields, True)}
        with mock.patch.object(PROBE, "run_bounded", side_effect=[FIXTURE_VERSION, json.dumps(schemas).encode(),
                json.dumps(auth_fixture()).encode(), json.dumps(result).encode()]) as run, \
                mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["stages"]["syntheticCompaction"]["status"], "passed")
        self.assertIn("--context-refresh", run.call_args_list[-1].args[0])
        self.assertEqual(report["outcome"], "incomplete")
        self.assertFalse(report["canEnableConductor"])
        # each claimed invariant must be corroborated independently
        for missing in fields:
            with self.subTest(missing=missing), self.assertRaises(PROBE.ProbeError):
                PROBE.refresh_observation(json.dumps({**result, "observations": {**result["observations"], missing: False}}).encode())

    def test_cold_capability_runs_an_independent_restart_fixture(self):
        """a declared resume field adds evidence without replacing the compaction gate."""
        schemas = {**FIXTURE_SCHEMAS, "threadStartContextRefresh": True, "threadResumeContextRefresh": True,
                   "serverRequestMethods": ["item/tool/call", "thread/contextRefresh/request"]}
        refresh_fields = ("manualBarrier", "manualApplied", "inlineBarrier", "inlineApplied", "sameTurn",
                          "preInlineCurrent", "freshContextOnce", "staleContextAbsent", "stableRole", "untrustedPreserved", "noExtraUserMessage")
        cold_fields = ("coldBarrier", "coldAppliedBeforeResume", "coldSameConversation", "coldNoSyntheticTurn",
                       "coldFreshContextOnce", "coldStaleContextAbsent", "coldStableRole", "coldUntrustedPreserved",
                       "coldToolCatalog", "coldToolCallback", "coldFirstTurnCompleted")
        refresh = {"probe": "native-context-refresh", "status": "passed", "observations": dict.fromkeys(refresh_fields, True)}
        cold = {"probe": "native-context-cold-resume", "status": "passed", "observations": dict.fromkeys((*refresh_fields, *cold_fields), True)}
        with mock.patch.object(PROBE, "run_bounded", side_effect=[FIXTURE_VERSION, json.dumps(schemas).encode(),
                json.dumps(auth_fixture()).encode(), json.dumps(refresh).encode(), json.dumps(cold).encode()]) as run, \
                mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["stages"]["syntheticCompaction"]["status"], "passed")
        self.assertEqual(report["stages"]["syntheticColdResume"]["status"], "passed")
        self.assertIn("--cold-resume", run.call_args_list[-1].args[0])
        self.assertFalse(report["canEnableConductor"])
        # a dishonest verdict cannot replace any missing independent invariant
        for missing in cold["observations"]:
            with self.subTest(missing=missing), self.assertRaises(PROBE.ProbeError):
                PROBE.cold_observation(json.dumps({**cold, "observations": {**cold["observations"], missing: False}}).encode())

    def test_historical_verdict_requires_all_lower_trust_and_continuity_observations(self):
        """a valid cold substage does not override missing historical evidence."""
        fields = (*PROBE.COLD_FIELDS, *PROBE.HISTORICAL_FIELDS)
        observations = dict.fromkeys(fields, True)
        good = {"probe": "native-context-historical", "status": "passed", "observations": observations}
        self.assertEqual(PROBE.historical_observation(json.dumps(good).encode())["status"], "passed")
        # each failed independent field yields incomplete and rejects a forged success verdict
        for missing in fields:
            with self.subTest(missing=missing):
                changed = {**good, "observations": {**observations, missing: False}}
                with self.assertRaises(PROBE.ProbeError):
                    PROBE.historical_observation(json.dumps(changed).encode())
                self.assertEqual(PROBE.historical_observation(json.dumps({**changed, "status": "incomplete"}).encode())["status"], "incomplete")

    def setUp(self):
        """create an executable fixture and the three pinned probe sources."""
        self.temp = tempfile.TemporaryDirectory(prefix="rac-conductor-qualification-test-")
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.binary = root / "native"
        self.binary.write_bytes(b"\x7fELF" + b"fixture")
        self.binary.chmod(0o700)
        # mocked subprocesses still receive real disposable descriptor inputs
        for name in ("qualify-codex-conductor.py", "codex-conductor-auth-probe.py", "codex-conductor-context-probe.py"):
            (root / name).touch()
        source = mock.patch.object(PROBE, "__file__", str(root / "qualify-codex-conductor.py"))
        source.start()
        self.addCleanup(source.stop)

    def fake_run(self, auth, context=None):
        """return deterministic stage responses and capture process arguments."""
        return mock.patch.object(PROBE, "run_bounded", side_effect=[
            FIXTURE_VERSION,
            json.dumps(FIXTURE_SCHEMAS).encode(),
            json.dumps(auth).encode(),
            json.dumps(context_fixture() if context is None else context).encode()
        ])

    def test_argument_failures_do_not_echo_input_or_spawn(self):
        """return stable diagnostics for invalid or private inputs."""
        output = io.StringIO()
        with redirect_stdout(output), mock.patch.object(PROBE, "run_bounded") as run:
            result = PROBE.main(["--unknown", "PRIVATE-ARGUMENT"])
        self.assertEqual(result, 2)
        self.assertEqual(json.loads(output.getvalue())["reason"], "invalid_arguments")
        self.assertNotIn("PRIVATE-ARGUMENT", output.getvalue())
        run.assert_not_called()

    def test_relative_shim_and_symlink_are_not_executed(self):
        """require the exact regular direct native executable."""
        symlink = Path(self.temp.name) / "alias"
        symlink.symlink_to(self.binary)
        shim = Path(self.temp.name) / "shim"
        shim.write_bytes(b"#!/bin/sh\nexit 0\n")
        shim.chmod(0o700)
        # reject every unsupported selector before running a child
        for path in ("./native", str(symlink), str(shim)):
            with self.subTest(path=path), mock.patch.object(PROBE, "run_bounded") as run:
                report = PROBE.qualify(path, {})
                self.assertEqual(report["reason"], "invalid_native_executable")
                self.assertFalse(report["canEnableConductor"])
                self.assertNotIn(path, json.dumps(report))
                run.assert_not_called()

    def test_namespace_spec_only_mounts_fixed_readonly_inputs(self):
        """never mount host state or share host networking."""
        command = PROBE.sandbox_command(17, 18, 19, (
            "/usr/bin/python3", "-I", "-B", "/probe/auth-probe.py",
            "--codex", "/runtime/codex", "--root", "/fixture",
            "--outer-net-namespace", "net:[12345]"
        ))
        self.assertEqual(command[0], "/usr/bin/bwrap")
        self.assertIn("--unshare-all", command)
        self.assertIn("--die-with-parent", command)
        self.assertIn("--new-session", command)
        self.assertIn("--clearenv", command)
        self.assertNotIn("--share-net", command)
        self.assertNotIn("--bind", command)
        self.assertNotIn("--dev-bind", command)
        self.assertEqual(command[command.index("--ro-bind") + 1:command.index("--ro-bind") + 3], ["/usr", "/usr"])
        self.assertEqual(command.count("--ro-bind"), 1)
        self.assertEqual(command.count("--ro-bind-fd"), 3)
        self.assertIn(["/usr/bin/python3", "-I", "-B", "/probe/auth-probe.py"], [command[i:i+4] for i in range(len(command))])
        self.assertIn("/fixture", command)
        self.assertNotIn(str(Path.home()), command)

    def test_context_mount_is_exact_and_only_for_that_probe(self):
        """mount one pinned context script without admitting caller paths."""
        command = PROBE.sandbox_command(17, 18, 19, ("/usr/bin/python3",), context_fd=20)
        self.assertEqual(command.count("--ro-bind-fd"), 4)
        slot = command.index("/probe/context-probe.py")
        self.assertEqual(command[slot - 2:slot + 1], ["--ro-bind-fd", "20", "/probe/context-probe.py"])

    def test_approved_refresh_passes_only_the_synthetic_auth_stage(self):
        """record successful rotation without admitting the target holder."""
        fixture = auth_fixture()
        with self.fake_run(fixture), mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["outcome"], "incomplete")
        self.assertEqual(report["reason"], "target_qualification_unproved")
        self.assertFalse(report["canEnableConductor"])
        self.assertEqual(report["stages"]["syntheticAuth"]["status"], "passed")
        self.assertEqual(report["stages"]["syntheticAuth"]["scenarios"][0]["completedTurns"], 2)
        self.assertEqual(report["stages"]["syntheticCompaction"]["status"], "incomplete")
        self.assertEqual(report["stages"]["accountContinuity"]["status"], "not_run")
        self.assertEqual(report["stages"]["effectiveSandbox"]["status"], "not_run")

    def test_context_counterexample_requires_same_turn_observations(self):
        """reject a corroborated stale sample without claiming target compaction proof."""
        context = {**context_fixture("failed", staleBeforeRefresh=True, freshPostInlineContext=False), "reason": "PRIVATE-DETAIL"}
        with self.fake_run(auth_fixture(), context) as run, mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["outcome"], "no-go")
        self.assertEqual(report["reason"], "synthetic_inline_stale_snapshot")
        self.assertEqual(report["stages"]["syntheticCompaction"]["status"], "failed")
        self.assertEqual(report["stages"]["compaction"]["status"], "not_run")
        self.assertNotIn("PRIVATE-DETAIL", json.dumps(report))
        command = run.call_args_list[-1].args[0]
        self.assertEqual(
            command[command.index("--") + 1:-1],
            ["/usr/bin/python3", "-I", "-B", "/probe/context-probe.py",
             "--codex", "/runtime/codex", "--root", "/fixture", "--outer-net-namespace"]
        )
        self.assertRegex(command[-1], r"^net:\[\d+\]$")

    def test_incomplete_auth_does_not_hide_independent_context_failure(self):
        """preserve incomplete rotation evidence alongside a confirmed compaction failure."""
        unproved = auth_fixture("incomplete", completedTurns=1)
        context = context_fixture("failed", staleBeforeRefresh=True, freshPostInlineContext=False)
        with self.fake_run(unproved, context), mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["outcome"], "no-go")
        self.assertEqual(report["reason"], "synthetic_inline_stale_snapshot")
        self.assertEqual(report["stages"]["syntheticAuth"]["status"], "incomplete")
        self.assertEqual(report["stages"]["syntheticCompaction"]["status"], "failed")
        self.assertFalse(report["canEnableConductor"])

    def test_context_claims_do_not_substitute_for_observations(self):
        """refuse claimed success and failures without exact trace evidence."""
        # reject missing timing evidence and mutually exclusive observations
        for claimed in (
            context_fixture("passed"),
            context_fixture("failed", staleBeforeRefresh=True, freshPostInlineContext=False, persistedTurn=False),
            context_fixture("failed", staleBeforeRefresh=True, freshPostInlineContext=False, postCompactionSample=False),
            context_fixture("failed", staleBeforeRefresh=True, freshPostInlineContext=True),
            context_fixture("incomplete", steerAccepted=True, contextOnlySteerRejected=True)
        ):
            with self.subTest(claimed=claimed), self.fake_run(auth_fixture(), claimed), mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
                report = PROBE.qualify(str(self.binary), {})
            self.assertEqual(report["outcome"], "incomplete")
            self.assertFalse(report["canEnableConductor"])
            self.assertEqual(report["reason"], "synthetic_context_report_invalid")

    def test_unexpected_refresh_egress_blocks_without_private_output(self):
        """report an unexpected request and redact raw worker diagnostics."""
        fixture = {**auth_fixture("failed", unexpectedRequests=1), "reason": "dangerously private raw details"}
        with self.fake_run(fixture) as run, mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["outcome"], "no-go")
        self.assertFalse(report["canEnableConductor"])
        self.assertEqual(report["stages"]["syntheticAuth"]["status"], "failed")
        self.assertEqual(report["stages"]["syntheticAuth"]["scenarios"][0]["unexpectedRequests"], 1)
        self.assertEqual(report["stages"]["syntheticCompaction"]["status"], "incomplete")
        self.assertEqual(report["stages"]["targetHolder"]["status"], "not_run")
        self.assertEqual(report["scope"], "direct-host-synthetic-only")
        self.assertNotIn(str(self.binary), json.dumps(report))
        self.assertNotIn("dangerously private", json.dumps(report))
        auth_command = run.call_args_list[2].args[0]
        self.assertEqual(
            auth_command[auth_command.index("--") + 1:-1],
            ["/usr/bin/python3", "-I", "-B", "/probe/auth-probe.py",
             "--codex", "/runtime/codex", "--root", "/fixture", "--outer-net-namespace"]
        )
        self.assertRegex(auth_command[-1], r"^net:\[\d+\]$")

    def test_uncorroborated_fixture_never_qualifies(self):
        """do not turn schema availability or fixture claims into proof."""
        entries = (
            {**auth_fixture("incomplete"), "scenarios": []},
            {**auth_fixture("failed", unexpectedRequests=1), "detectorControl": False},
            auth_fixture(persistedRotation=False),
            auth_fixture(postRefreshRequests=1),
            auth_fixture(approvedRefreshes=1),
            auth_fixture(completedTurns=1),
            auth_fixture(approvedRefreshes=True),
            auth_fixture("ready"),
            # the retired read-only conjecture no longer defines a no-go
            {"probe": "readonly-chatgpt-refresh", "status": "failed",
             "detectorControl": True, "scenarios": [{
                 "profile": "readonly-file-auth-candidate", "recognizedAccount": True,
                 "refreshRequests": 1, "authUnchanged": True, "readOnlyBind": False,
                 "trigger": "expiry-or-rejection"
             }]}
        )
        # exercise incomplete and invalid reports with no live command
        for value in entries:
            with self.subTest(value=value), self.fake_run(value), mock.patch.object(PROBE, "bubblewrap_supported", return_value=True):
                report = PROBE.qualify(str(self.binary), {})
                self.assertEqual(report["outcome"], "incomplete")
                self.assertFalse(report["canEnableConductor"])
                self.assertEqual(report["stages"]["version"]["status"], "passed")
                self.assertEqual(report["stages"]["protocolSchema"]["status"], "passed")
                self.assertEqual(report["stages"]["syntheticAuth"]["status"], "incomplete")
                self.assertEqual(report["stages"]["syntheticCompaction"]["status"], "incomplete")
                self.assertEqual(report["stages"]["compaction"]["status"], "not_run")

    def test_missing_wire_fields_stop_before_auth(self):
        """report observed schema incompatibility without starting the auth fixture."""
        schemas = {**FIXTURE_SCHEMAS, "turnStartAdditionalContext": False}
        with mock.patch.object(PROBE, "bubblewrap_supported", return_value=True), mock.patch.object(
            PROBE, "run_bounded", side_effect=[FIXTURE_VERSION, json.dumps(schemas).encode()]
        ) as run:
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["outcome"], "no-go")
        self.assertEqual(report["reason"], "required_schema_fields_missing")
        self.assertEqual(report["stages"]["protocolSchema"]["status"], "failed")
        self.assertEqual(report["stages"]["syntheticAuth"]["status"], "not_run")
        self.assertEqual(run.call_count, 2)

    def test_native_mutation_discards_observations(self):
        """detect replacement of the pathname behind the pinned descriptor."""
        replacement = Path(self.temp.name) / "replacement"
        replacement.write_bytes(b"\x7fELF" + b"rotated")
        replacement.chmod(0o700)

        def replace_during_probe(*_args, **_kwargs):
            """replace only the disposable fixture path."""
            os.replace(replacement, self.binary)
            return FIXTURE_VERSION

        with mock.patch.object(PROBE, "bubblewrap_supported", return_value=True), mock.patch.object(
            PROBE, "run_bounded", side_effect=replace_during_probe
        ) as run:
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["reason"], "native_identity_changed")
        self.assertNotIn("native", report)
        self.assertEqual(run.call_count, 1)

    def test_native_mutation_during_context_discards_prior_auth_success(self):
        """bind both fixture observations to the same selected executable bytes."""
        responses = iter((FIXTURE_VERSION, json.dumps(FIXTURE_SCHEMAS).encode(), json.dumps(auth_fixture()).encode()))

        def probe(*_args, **_kwargs):
            """change only the disposable executable after earlier stages passed."""
            try:
                return next(responses)
            except StopIteration:
                self.binary.write_bytes(b"\x7fELFchanged-in-place")
                return json.dumps(context_fixture("failed", staleBeforeRefresh=True, freshPostInlineContext=False)).encode()

        with mock.patch.object(PROBE, "bubblewrap_supported", return_value=True), mock.patch.object(PROBE, "run_bounded", side_effect=probe):
            report = PROBE.qualify(str(self.binary), {})
        self.assertEqual(report["reason"], "native_identity_changed")
        self.assertEqual(report["outcome"], "incomplete")
        self.assertNotIn("native", report)
        self.assertEqual(report["stages"]["syntheticAuth"]["status"], "not_run")

    def test_bridge_is_not_a_direct_host_observation(self):
        """do not implicitly qualify the console container."""
        with mock.patch.object(PROBE, "run_bounded") as run:
            report = PROBE.qualify(str(self.binary), {"RAC_HOST_TMUX_DIR": "PRIVATE-HOST-DIR"})
        self.assertEqual(report["reason"], "run_on_target_host")
        self.assertNotIn("PRIVATE-HOST-DIR", json.dumps(report))
        run.assert_not_called()

    def test_bounded_process_refusals_are_redacted_and_reaped(self):
        """kill and wait for each exact probe child on timeout or overflow."""
        python = "/usr/bin/python3"
        pid_record = Path(self.temp.name) / "child-pid"
        command = [python, "-c", "import os, pathlib, sys, time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(10)", str(pid_record)]
        with self.assertRaisesRegex(PROBE.ProbeError, "^process_timeout$"):
            PROBE.run_bounded(command, timeout=0.5)
        pid = int(pid_record.read_text())
        self.assertFalse(Path(f"/proc/{pid}").exists())
        with self.assertRaisesRegex(PROBE.ProbeError, "^process_output_limit$"):
            PROBE.run_bounded([python, "-c", "print('private' * 10000)"], output_limit=1024)
        with self.assertRaisesRegex(PROBE.ProbeError, "^process_failed$"):
            PROBE.run_bounded([python, "-c", "import sys; sys.stderr.write('private'); sys.exit(3)"])


# explicit test invocation is separate from fixture imports
if __name__ == "__main__":
    unittest.main()
