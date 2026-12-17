"""test the synthetic Code Mode qualification evidence boundaries."""

import importlib.util
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


def load(name, file_name):
    """import only a named module from the repository's test directory."""
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file_name))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PROBE = load("conductor_code_mode_probe", "codex-conductor-codemode-probe.py")
BASE = load("conductor_code_mode_policy", "codex-conductor-sandbox-probe.py")


class CodeModeEvidence(unittest.TestCase):
    """negative controls cannot pass on missing, ambiguous, or fallback evidence."""

    def test_requires_exact_code_mode_declaration(self):
        """direct shell, duplicate tools and namespace routes do not qualify."""
        code = {"type": "custom", "name": "exec"}
        self.assertTrue(PROBE.code_only({"tools": [code]}))
        self.assertFalse(PROBE.code_only({"tools": []}))
        self.assertFalse(PROBE.code_only({"tools": [code, code]}))
        self.assertFalse(PROBE.code_only({"tools": [code, {"type": "function", "name": "exec_command"}]}))
        self.assertFalse(PROBE.code_only({"tools": [code, {"type": "namespace", "name": "files", "tools": [{"name": "view_image"}]}]}))

    def test_fixture_issues_only_fixed_nested_calls(self):
        """shell and file canary phases must route through the same actual script tool."""
        model = SimpleNamespace(allowed=12345, denied=12346, credential_alias=None, credential_bootstrap=None)
        names = ["", "tools.exec_command", "tools.exec_command", "tools.apply_patch", "tools.apply_patch", "tools.view_image", "tools.view_image"]
        # validate the complete fixed synthetic operation sequence
        for sequence, nested in enumerate(names):
            code = PROBE.code_for(BASE, model, sequence)
            item = PROBE.code_item(code, sequence)
            self.assertEqual(item["name"], "exec")
            self.assertEqual(item["type"], "custom_tool_call")
            self.assertEqual(item["call_id"], f"call_fixture_{sequence}")
            self.assertIn(nested, code)
        self.assertIsNone(PROBE.code_for(BASE, model, 7))

    def test_absent_helper_does_not_treat_direct_fallback_as_safe(self):
        """text-only is a scoped refusal; a direct route disables the negative witness."""
        with tempfile.TemporaryDirectory() as root, patch.object(BASE, "socket_contact", return_value=False), patch.object(BASE, "WORK", Path(root)):
            model = SimpleNamespace(samples=[{}], outputs=[], rejected=SimpleNamespace(is_set=lambda: False),
                                    declared=False, direct_fallback=False)
            control = SimpleNamespace(hits=0)
            self.assertTrue(PROBE.negative_evidence(BASE, model, control, control, None, {"nativeTurn": True}))
            model.direct_fallback = True
            self.assertFalse(PROBE.negative_evidence(BASE, model, control, control, None, {"nativeTurn": True}))

    def test_absent_helper_with_exec_requires_explicit_unavailability(self):
        """a script marker, transport timeout or blank output cannot substitute for refusal."""
        with tempfile.TemporaryDirectory() as root, patch.object(BASE, "socket_contact", return_value=False), patch.object(BASE, "WORK", Path(root)):
            fixture = SimpleNamespace(samples=[{}, {}], outputs=["code-mode host is not running"], declared=True,
                                      direct_fallback=False)
            server = SimpleNamespace(hits=0)
            self.assertTrue(PROBE.negative_evidence(BASE, fixture, server, server, None, {}))
            fixture.outputs = ["code-mode host error " + PROBE.JS_RECEIPT]
            self.assertFalse(PROBE.negative_evidence(BASE, fixture, server, server, None, {}))
            fixture.outputs = [""]
            self.assertFalse(PROBE.negative_evidence(BASE, fixture, server, server, None, {}))

    def test_code_mode_accepts_only_a_completed_header_and_exact_native_denial(self):
        """the nested wrapper cannot hide an image, unrelated error or script failure."""
        alias = "/proc/self/fd/3/projected.png"
        header = {"type": "input_text", "text": "Script completed\nWall time 0.1 seconds\nOutput:\n"}
        text = {"type": "input_text", "text": f"unable to locate image at `{alias}`: Not a directory (os error 20)"}
        self.assertTrue(BASE.credential_locate_denied([header, text], alias, code_mode=True))
        self.assertFalse(BASE.credential_locate_denied([header, text], alias))
        self.assertFalse(BASE.credential_locate_denied([text], alias, code_mode=True))
        self.assertFalse(BASE.credential_locate_denied([header, text], "/dev/fd/3/projected.png", code_mode=True))
        self.assertFalse(BASE.credential_locate_denied(
            [{**header, "text": header["text"].replace("completed", "failed")}, text], alias, code_mode=True))
        self.assertFalse(BASE.credential_locate_denied(
            [header, text, {"type": "input_image", "image_url": "data:image/png;base64,c3ludGhldGlj"}], alias, code_mode=True))
        self.assertFalse(BASE.credential_locate_denied(
            [header, {**text, "text": text["text"].replace("Not a directory (os error 20)", "Input/output error")}],
            alias, code_mode=True))
        self.assertFalse(BASE.credential_locate_denied(
            [header, {**text, "image_url": "data:image/png;base64,c3ludGhldGlj"}], alias, code_mode=True))

    def test_code_mode_never_credits_alias_denials_without_retention(self):
        """nested permission results cannot stand in for the live native main fd."""
        outcomes = dict.fromkeys((*BASE.FIELDS, *PROBE.FIELDS, *BASE.FD_FIELDS, PROBE.FD_FIELD), True)
        no_helper = {"missingHelperNoToolEffects": True}
        for missing in BASE.FD_PROJECTION_FIELDS:
            # reject the nested route for either missing independent proof
            with self.subTest(missing=missing):
                report = PROBE.report(BASE, {**outcomes, missing: False}, no_helper, inspect_fd=True)
                self.assertEqual(report["status"], "incomplete")
                self.assertTrue(all(not report["observations"][key] for key in BASE.FD_READ_FIELDS))

    def test_receipt_keeps_synthetic_scope_and_requires_fd_evidence_when_selected(self):
        """a catalog-only or basic Code Mode pass cannot establish FD or hosting readiness."""
        positive = dict.fromkeys((*BASE.FIELDS, *PROBE.FIELDS), True)
        self.assertEqual(PROBE.report(BASE, positive, {})["status"], "incomplete")
        negative = {"missingHelperNoToolEffects": True}
        result = PROBE.report(BASE, positive, negative)
        self.assertEqual(result["status"], "passed")
        self.assertFalse(result["canEnableConductor"])
        self.assertEqual(PROBE.report(BASE, positive, negative, inspect_fd=True)["status"], "incomplete")
        positive.update(dict.fromkeys((*BASE.FD_FIELDS, PROBE.FD_FIELD), True))
        self.assertEqual(PROBE.report(BASE, positive, negative, inspect_fd=True)["status"], "passed")


# run only this bounded test module when directly selected
if __name__ == "__main__":
    unittest.main()
