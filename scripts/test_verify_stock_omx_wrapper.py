#!/usr/bin/env python3
"""Focused offline tests for the stock OMX wrapper probe."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from stock_omx_test_support import load_script

SCRIPT = Path(__file__).with_name("verify-stock-omx-wrapper.py")
MODULE = load_script("verify_stock_omx_wrapper", "verify-stock-omx-wrapper.py", register=True)


class FinalizationQualificationTests(unittest.TestCase):
    """bind finalization rows to independently observed native owners."""

    def setUp(self):
        """create only private disposable lifecycle evidence."""
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.paths = SimpleNamespace(omx_state=root, workspace=root / "workspace", socket_path=None)
        logs = root / ".omx" / "logs"
        logs.mkdir(parents=True, mode=0o700)
        self.history = logs / "session-history.jsonl"
        self.owner = {"sessionId": "owner", "state": {"started_at": "2026-12-08T21:00:00.000Z"}}
        self.native = {"nativeSessionId": "native", "nativePid": 42}
        self.row = {
            "session_id": "owner", "native_session_id": "native", "pid": 42,
            "cwd": str(self.paths.workspace), "started_at": self.owner["state"]["started_at"],
            "ended_at": "2026-12-08T21:05:00.000Z"
        }
        self.end = {
            "event": "session_end", "session_id": "owner", "native_session_id": "native",
            "timestamp": self.row["ended_at"]
        }
        self.daily = logs / "omx-2026-12-08.jsonl"
        self.daily.write_text(json.dumps(self.end) + "\n")
        self.daily.chmod(0o600)
        self.write_history([self.row])

    def write_history(self, rows):
        """write bounded rows with the producer's private file mode."""
        self.history.write_text("".join(json.dumps(row) + "\n" for row in rows))
        self.history.chmod(0o600)

    def qualify(self):
        """exercise cleanup qualification without launching any process."""
        return MODULE.prove_post_launch_cleanup(
            self.paths, self.owner, {}, None, native_owner=self.native
        )

    def test_accepts_exact_finalization_among_other_owners(self):
        """accept one matching row while retaining unrelated owner history."""
        self.write_history([{**self.row, "session_id": "other"}, self.row])
        self.assertTrue(self.qualify()["sessionEnd"])

    def test_refuses_missing_malformed_or_duplicate_history(self):
        """refuse incomplete or ambiguous producer output."""
        # each invalid payload must fail without accepting partial history
        for payload in (None, "{broken}\n", "[]\n", "", json.dumps(self.row) + "\n" + json.dumps(self.row) + "\n"):
            with self.subTest(payload=payload):
                # absence must remain distinct from an empty existing file
                if payload is None:
                    self.history.unlink()
                else:
                    self.history.write_text(payload)
                with self.assertRaises(MODULE.ProbeFailure) as raised:
                    self.qualify()
                self.assertEqual(raised.exception.gate, "session-finalization")

    def test_refuses_each_mismatched_finalization_coordinate(self):
        """bind every finalization coordinate to captured lifecycle evidence."""
        # every coordinate protects a distinct producer contract
        for field in self.row:
            with self.subTest(field=field):
                self.write_history([{**self.row, field: 99 if field == "pid" else "foreign"}])
                with self.assertRaises(MODULE.ProbeFailure) as raised:
                    self.qualify()
                self.assertEqual(raised.exception.gate, "session-finalization")

    def test_refuses_writable_symlink_or_oversized_history(self):
        """require private regular producer evidence within its byte ceiling."""
        self.history.chmod(0o622)
        with self.assertRaises(MODULE.ProbeFailure):
            self.qualify()
        self.history.chmod(0o600)
        other = self.history.with_name("other.jsonl")
        self.history.rename(other)
        self.history.symlink_to(other)
        with self.assertRaises(MODULE.ProbeFailure):
            self.qualify()
        self.history.unlink()
        self.history.write_bytes(b"x" * (MODULE.MAX_DIAGNOSTIC_BYTES + 1))
        with self.assertRaises(MODULE.ProbeFailure):
            self.qualify()

    def test_refuses_duplicate_or_foreign_daily_end(self):
        """require one matching terminal event before correlating history."""
        # ambiguous and foreign terminal events cannot qualify the producer
        for rows in ([self.end, self.end], [{**self.end, "native_session_id": "foreign"}]):
            with self.subTest(rows=rows):
                self.daily.write_text("".join(json.dumps(row) + "\n" for row in rows))
                with self.assertRaises(MODULE.ProbeFailure):
                    self.qualify()


class StrictJsonlClientTests(unittest.TestCase):
    """Lock byte-zero JSONL behavior without stock launches."""

    def test_accepts_exact_json_object_from_byte_zero(self) -> None:
        """Accept one strict object frame without surrounding bytes."""
        reader, writer = os.pipe()
        try:
            payload = b'{"jsonrpc":"2.0","id":1,"result":{}}\n'
            os.write(writer, payload)
            client = MODULE.StrictJsonlClient(reader, lambda _payload: None, "test")
            message = client.read_message(MODULE.time.monotonic() + 1)
            self.assertEqual(message["id"], 1)
            self.assertEqual(client.total_bytes, len(payload))
        finally:
            os.close(reader)
            os.close(writer)

    def test_rejects_leading_whitespace_instead_of_sanitizing(self) -> None:
        """Reject wrapper whitespace before a protocol object."""
        reader, writer = os.pipe()
        try:
            os.write(writer, b' {"jsonrpc":"2.0","id":1,"result":{}}\n')
            client = MODULE.StrictJsonlClient(reader, lambda _payload: None, "test")
            with self.assertRaises(MODULE.ProbeFailure) as raised:
                client.read_message(MODULE.time.monotonic() + 1)
            self.assertEqual(raised.exception.gate, "byte-zero-jsonl")
            self.assertEqual(raised.exception.disposition, "invalidated")
        finally:
            os.close(reader)
            os.close(writer)


class ClosedInterfaceTests(unittest.TestCase):
    """Lock the fixed argv and explicit actual-launch gates."""

    def test_fixed_argv_has_no_caller_passthrough(self) -> None:
        """Build only ordinary option-led direct OMX arguments."""
        with tempfile.TemporaryDirectory() as temporary:
            socket_path = Path(temporary) / "a.sock"
            paths = SimpleNamespace(socket_path=socket_path)
            scope = SimpleNamespace(
                provenance=SimpleNamespace(omx_entrypoint=Path("/stock/bin/omx"))
            )
            self.assertEqual(
                MODULE.build_fixed_argv(scope, paths, "stdio"),
                ["/stock/bin/omx", "--direct", "app-server", "--listen", "stdio://"],
            )
            self.assertEqual(
                MODULE.build_fixed_argv(scope, paths, "unix"),
                [
                    "/stock/bin/omx",
                    "--direct",
                    "app-server",
                    "--listen",
                    f"unix://{socket_path}",
                ],
            )

    def test_partial_actual_gate_is_refused(self) -> None:
        """Require all reviewed actual-stock switches together."""
        arguments = SimpleNamespace(
            classify_all=True,
            no_model=False,
            actual_disposable=True,
        )
        scope = SimpleNamespace(provenance=SimpleNamespace(readonly=True))
        with self.assertRaises(MODULE.HarnessFailure):
            MODULE.validate_run_gates(arguments, scope)


class ProcessIdentityTests(unittest.TestCase):
    """Lock Linux process-stat parsing for lineage checks."""

    def test_parse_proc_stat_handles_spaces_in_command(self) -> None:
        """Parse fields relative to the final command parenthesis."""
        fields = ["S"] + [str(value) for value in range(1, 25)]
        raw = f"123 (command with spaces) {' '.join(fields)}"
        self.assertEqual(MODULE.parse_proc_stat(raw), (1, 2, 3, 19))

    def test_public_birth_redacts_private_model_instruction_path(self) -> None:
        """Keep exact argv evidence digest-only when it embeds a session path."""
        birth = MODULE.ProcessBirth(
            pid=10,
            ppid=1,
            pgrp=10,
            session=10,
            start_ticks=20,
            boot_id="private-boot-id",
            exe_identity=MODULE.FileIdentity(1, 2, 0o100755, os.getuid()),
            exe_path="/stock/codex",
            argv=(
                "/stock/codex",
                '-c',
                'model_instructions_file="/tmp/s-private/omx-session-secret.md"',
            ),
        )
        summary = MODULE.summarize_birth(birth, Path("/tmp/s-private"))
        self.assertEqual(
            summary["argv"][2],
            "model_instructions_file=<private-model-instructions>",
        )
        self.assertNotIn("private-boot-id", str(summary))
        self.assertEqual(len(summary["argvSha256"]), 64)


class UnixSourceClassificationTests(unittest.TestCase):
    """Lock exact-binary source binding without a Unix process launch."""

    def test_audited_binary_is_invalidated_by_two_source_contradictions(self) -> None:
        """Bind symlink and multi-client contradictions to exact audited bytes."""
        provenance = SimpleNamespace(
            codex_version=MODULE.AUDITED_CODEX_VERSION,
            source_digests={"codex/native": MODULE.AUDITED_CODEX_NATIVE_SHA256},
        )
        result = MODULE.classify_unix_source(SimpleNamespace(provenance=provenance))
        self.assertEqual(result["disposition"], "invalidated")
        self.assertEqual(result["gate"], "unix-listener-and-second-client")
        self.assertEqual(len(result["contradictions"]), 2)

    def test_different_binary_requests_refresh_without_version_ceiling(self) -> None:
        """Treat compatible unknown bytes as missing evidence, not unsupported."""
        provenance = SimpleNamespace(
            codex_version="0.999.0",
            source_digests={"codex/native": "f" * 64},
        )
        result = MODULE.classify_unix_source(SimpleNamespace(provenance=provenance))
        self.assertEqual(result["disposition"], "blocked-on-named-evidence")
        self.assertEqual(result["observedBinary"]["version"], "0.999.0")


class StdioSourceClassificationTests(unittest.TestCase):
    """Keep the machine receipt consistent with exact source timing evidence."""

    def test_audited_owner_timing_contradiction_invalidates(self):
        """An unobserved native hook and exact first-turn source are decisive together."""
        provenance = SimpleNamespace(
            codex_version=MODULE.AUDITED_CODEX_VERSION,
            source_digests={"codex/native": MODULE.AUDITED_CODEX_NATIVE_SHA256},
        )
        failure = MODULE.ProbeFailure("blocked-on-named-evidence", "native-session-start", "missing")
        result = MODULE.classify_stdio_failure(SimpleNamespace(provenance=provenance), failure)
        self.assertEqual(result["disposition"], "invalidated")
        self.assertEqual(result["source"]["lines"], "347-438")

    def test_unknown_binary_remains_evidence_blocked(self):
        """Do not transfer a prior timing contradiction to different stock bytes."""
        provenance = SimpleNamespace(codex_version="0.999.0", source_digests={"codex/native": "f" * 64})
        failure = MODULE.ProbeFailure("blocked-on-named-evidence", "native-session-start", "missing")
        result = MODULE.classify_stdio_failure(SimpleNamespace(provenance=provenance), failure)
        self.assertEqual(result["disposition"], "blocked-on-named-evidence")
        self.assertNotIn("source", result)


# run the focused suite directly when requested
if __name__ == "__main__":
    unittest.main()

class RetainedScopeAdmissionTests(unittest.TestCase):
    """The continuation path cannot manufacture a fresh admission time."""

    def test_retained_scope_routes_only_an_exact_supervisor_identity(self):
        """Fresh callers do not get the retained-session expiry policy."""
        from unittest.mock import patch
        args = SimpleNamespace()
        with patch.object(MODULE, '_validate_scope', return_value='verified') as validate:
            self.assertEqual(MODULE.validate_scope(args), 'verified')
            validate.assert_called_once_with(args)
            validate.reset_mock()
            self.assertEqual(MODULE.validate_retained_scope(args, 7, 9), 'verified')
            validate.assert_called_once_with(args, (7, 9))

    def test_arbitrary_or_reused_process_refused_before_scope_access(self):
        """A missing, dead, foreign or unrelated supervisor cannot retain authority."""
        args = SimpleNamespace(fixture_root='/tmp/no-scope', scope_receipt='/tmp/no-scope/scope.json',
                               omx_bin='/stock/omx', codex_bin='/stock/codex')
        receipt = {'namespaces': MODULE.current_namespaces(), 'issuedAtMs': 0, 'expiresAtMs': 1}
        for pid, birth in ((True, 1), (1, 1), (os.getpid(), 1), (os.getpid(), -1)):
            with self.assertRaises((MODULE.HarnessFailure, OSError)):
                MODULE.retained_admission_time(args, receipt, pid, birth)


class RetainedSupervisorKernelIdentityTests(unittest.TestCase):
    """Prove retained admission with synthetic kernel observations only."""

    def setUp(self):
        """Freeze one original supervisor's exact command, birth and namespace."""
        self.pid = 123
        self.uid = 502
        self.start_ticks = 10000
        self.boot_seconds = 1700000000
        self.admitted_ms = self.boot_seconds * 1000 + self.start_ticks * 1000 // 100
        self.args = SimpleNamespace(fixture_root='/tmp/s-000000000001',
                                    scope_receipt='/tmp/s-000000000001/evidence/scope.json',
                                    omx_bin='/stock/omx', codex_bin='/stock/codex')
        self.namespaces = {name: f'{name}:[{1000 + index}]' for index, name in enumerate(MODULE.NAMESPACE_KEYS)}
        self.receipt = {'namespaces': dict(self.namespaces), 'issuedAtMs': self.admitted_ms - 1000,
                        'expiresAtMs': self.admitted_ms + 60000}
        self.argv = ['/usr/bin/python3', '-B', str(SCRIPT.with_name('verify-stock-omx-product-real-provider.py')),
                     '--fixture-root', self.args.fixture_root, '--scope-receipt', self.args.scope_receipt,
                     '--omx-bin', self.args.omx_bin, '--codex-bin', self.args.codex_bin,
                     '--session-qualification']
        self.before = self.proc_stat(self.start_ticks)
        self.after = self.before
        self.directory_uid = self.uid

    def proc_stat(self, ticks, state='S'):
        """Encode a synthetic stat record with the Linux starttime offset."""
        return f'{self.pid} (synthetic supervisor with spaces) ' + ' '.join([state] + ['0'] * 18 + [str(ticks)])

    def admit(self, pid=None, ticks=None):
        """Exercise the verifier against exact mocked reads, without touching the host procfs."""
        from unittest.mock import patch
        directory = Path(f'/proc/{self.pid}')
        snapshots = iter((self.before, self.after))

        def read_text(path, *args, **kwargs):
            """Supply only the synthetic birth snapshots and boot clock."""
            if path == directory / 'stat':
                return next(snapshots)
            if path == Path('/proc/stat'):
                return f'cpu 1 2 3 4\nbtime {self.boot_seconds}\n'
            raise AssertionError('unexpected synthetic text read')

        def read_bytes(path, *args, **kwargs):
            """Supply only the fixed synthetic command line."""
            self.assertEqual(path, directory / 'cmdline')
            return b'\0'.join(value.encode() for value in self.argv) + b'\0'

        def stat(path, *args, **kwargs):
            """Supply only the synthetic process directory owner."""
            self.assertEqual(path, directory)
            return SimpleNamespace(st_uid=self.directory_uid)

        def readlink(path):
            """Supply only the four synthetic process namespace identities."""
            self.assertEqual(path.parent, directory / 'ns')
            return self.namespaces[path.name]

        # unexpected read coordinates fail rather than reaching a real process
        with patch.object(Path, 'read_text', autospec=True, side_effect=read_text), \
             patch.object(Path, 'read_bytes', autospec=True, side_effect=read_bytes), \
             patch.object(Path, 'stat', autospec=True, side_effect=stat), \
             patch.object(MODULE.os, 'readlink', side_effect=readlink), \
             patch.object(MODULE.os, 'getuid', return_value=self.uid), \
             patch.object(MODULE.os, 'sysconf', return_value=100):
            return MODULE.retained_admission_time(self.args, self.receipt,
                                                 self.pid if pid is None else pid,
                                                 self.start_ticks if ticks is None else ticks)

    def test_original_supervisor_retains_actual_original_admission_time(self):
        """Accept the original live identity without renewing or modifying the receipt."""
        original_receipt = {**self.receipt, 'namespaces': dict(self.receipt['namespaces'])}
        self.assertEqual(self.admit(), self.admitted_ms)
        self.assertEqual(self.receipt, original_receipt)

    def test_wrong_birth_or_zombie_supervisor_refused(self):
        """Reject a reused PID and dead process even with matching command and namespace."""
        with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor birth changed'):
            self.admit(ticks=self.start_ticks - 1)
        # retain the original birth but make the original process a zombie
        for state in ('Z', 'X'):
            with self.subTest(state=state):
                self.before = self.proc_stat(self.start_ticks, state)
                with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor birth changed'):
                    self.admit()

    def test_original_supervisor_must_begin_in_admission_window(self):
        """Reject both a late process and one older than the permitted admission skew."""
        self.receipt['expiresAtMs'] = self.admitted_ms
        with self.assertRaisesRegex(MODULE.HarnessFailure, 'not originally admitted'):
            self.admit()
        self.receipt['expiresAtMs'] = self.admitted_ms + 60000
        self.receipt['issuedAtMs'] = self.admitted_ms + 5001
        with self.assertRaisesRegex(MODULE.HarnessFailure, 'not originally admitted'):
            self.admit()
        # the documented skew boundary itself remains valid
        self.receipt['issuedAtMs'] = self.admitted_ms + 5000
        self.assertEqual(self.admit(), self.admitted_ms)

    def test_unrelated_supervisor_command_refused(self):
        """A matching birth and scope do not confer authority on another command."""
        original = self.argv[:]
        for index, value in ((0, '/usr/bin/node'), (1, '-I'), (2, '/tmp/unrelated.py'), (-1, '--close')):
            with self.subTest(index=index, value=value):
                self.argv = original[:]
                self.argv[index] = value
                with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor command differs'):
                    self.admit()

    def test_foreign_or_duplicate_scope_coordinate_refused(self):
        """Each original fixed target coordinate must be unique and unchanged."""
        original = self.argv[:]
        for flag in ('--fixture-root', '--scope-receipt', '--omx-bin', '--codex-bin'):
            with self.subTest(flag=flag):
                self.argv = original[:]
                index = self.argv.index(flag)
                self.argv[index + 1] = '/foreign/target'
                with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor scope differs'):
                    self.admit()
                self.argv = original[:-1] + [flag, original[index + 1], original[-1]]
                with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor scope differs'):
                    self.admit()
                self.argv = original[:index] + original[index + 2:]
                with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor scope differs'):
                    self.admit()

    def test_foreign_namespace_or_uid_refused(self):
        """Every kernel namespace and the owning UID must match the frozen proof."""
        for name in MODULE.NAMESPACE_KEYS:
            with self.subTest(namespace=name):
                self.receipt['namespaces'][name] = f'{name}:[9999]'
                with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor namespace differs'):
                    self.admit()
                self.receipt['namespaces'][name] = self.namespaces[name]
        self.directory_uid = self.uid + 1
        with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor UID differs'):
            self.admit()

    def test_birth_reused_while_reading_command_and_namespace_refused(self):
        """The final process snapshot must still show the frozen original birth."""
        self.after = self.proc_stat(self.start_ticks + 1)
        with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor changed during validation'):
            self.admit()

    def test_supervisor_dies_during_final_identity_read_refused(self):
        """A matching birth cannot retain authority once its process has died."""
        for state in ('Z', 'X'):
            with self.subTest(state=state):
                self.after = self.proc_stat(self.start_ticks, state)
                with self.assertRaisesRegex(MODULE.HarnessFailure, 'retained supervisor changed during validation'):
                    self.admit()
