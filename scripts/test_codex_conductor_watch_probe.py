import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("codex_conductor_watch_probe", Path(__file__).with_name("codex-conductor-watch-probe.py"))
PROBE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROBE)


def delta(**values):
    """build one known notification projected through the private stream parser."""
    return {"method": "command/exec/outputDelta", "params": {
        "processId": PROBE.PROCESS_ID, "stream": "stdout", "capReached": False, "deltaBase64": "YQo=", **values
    }}


class CodexConductorWatchProbeTest(unittest.TestCase):
    """fix the trust and refusal boundaries without running a live runtime."""

    def test_fixed_native_envelope(self):
        """the profile, clean argv, and stream are explicit and never a legacy override."""
        base = SimpleNamespace(WORK=Path("/fixture/workspace"))
        self.assertEqual(PROBE.params(base, 'printf x\nexit 7', 'rac-conductor'), {
            "command": ["/bin/bash", "--noprofile", "--norc", "-c", "printf x\nexit 7"], "cwd": "/fixture/workspace",
            "permissionProfile": "rac-conductor", "processId": PROBE.PROCESS_ID, "streamStdoutStderr": True,
            "disableOutputCap": True, "disableTimeout": True
        })

    def test_exact_streams_do_not_intermix(self):
        """retain only matching output chunks and preserve stderr separation."""
        self.assertEqual(PROBE.streams([delta(), {"method": "unrelated"}, delta(stream="stderr"), delta()]),
                         {"stdout": b"a\na\n", "stderr": b"a\n"})

    def test_stream_refuses_noncanonical_frames(self):
        """foreign, truncated and noncanonical native chunks cannot become evidence."""
        for fields in ({"processId": "foreign"}, {"capReached": True}, {"stream": "mixed"}, {"deltaBase64": "YR=="},
                       {"deltaBase64": "YQo=" * PROBE.MAX_OUTPUT}):
            with self.subTest(fields=tuple(fields)):
                with self.assertRaises(ValueError):
                    PROBE.streams([delta(**fields)])

    def test_exact_origin_death_not_reader_close(self):
        """the captured birth must independently disappear or change."""
        with patch.object(PROBE, "birth", return_value=(123, 456)):
            self.assertFalse(PROBE.dead(122, 456))
            self.assertTrue(PROBE.dead(122, 455))
        with patch.object(PROBE, "birth", side_effect=FileNotFoundError):
            self.assertTrue(PROBE.dead(122, 455))
        with patch.object(PROBE, "birth", side_effect=PermissionError):
            with self.assertRaises(PermissionError):
                PROBE.dead(122, 455)

    def test_report_enforces_the_fixed_non_authority_scope(self):
        """even every positive result grants no live product authority."""
        observed = dict.fromkeys(PROBE.FIELDS, True)
        observed["synthetic secret text"] = True
        passed = PROBE.report(observed, "a" * 64)
        self.assertEqual(passed["status"], "passed")
        self.assertFalse(passed["canEnableConductor"])
        self.assertNotIn("synthetic secret text", passed["observations"])
        for value in (False, None, "true", 1):
            self.assertEqual(PROBE.report({**observed, "exactOriginCancellation": value})["status"], "incomplete")


# allow selecting only this focused suite
if __name__ == "__main__":
    unittest.main()
