"""verify evidence and negative controls for the synthetic native policy probe."""

import importlib.util
import os
from pathlib import Path
import socket
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("conductor_policy_probe", Path(__file__).with_name("codex-conductor-sandbox-probe.py"))
PROBE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROBE)


def tool_fields():
    """return only the expected native shell and file declaration shapes."""
    return [
        {"type": "function", "name": "exec_command", "parameters": {"required": ["cmd"]}},
        {"type": "custom", "name": "apply_patch"},
        {"type": "function", "name": "view_image", "parameters": {"required": ["path"]}}
    ]


class SandboxEvidence(unittest.TestCase):
    """exercise synthetic sentinels without launching an external native runtime."""

    def test_all_observations_never_authorize_hosting(self):
        """a synthetic pass cannot establish any deployment gate."""
        observed = dict.fromkeys(PROBE.FIELDS, True)
        self.assertEqual(PROBE.report(observed)["status"], "passed")
        self.assertFalse(PROBE.report(observed)["canEnableConductor"])
        self.assertEqual(PROBE.report(observed, credential_fd=True)["status"], "incomplete")
        observed.update(dict.fromkeys(PROBE.FD_FIELDS, True))
        self.assertEqual(PROBE.report(observed, credential_fd=True)["status"], "passed")
        self.assertFalse(PROBE.report(observed, credential_fd=True)["canEnableConductor"])

    def test_report_refuses_boolean_like_values(self):
        """only observed true values count as positive effects."""
        observed = dict.fromkeys(PROBE.FIELDS, True)
        observed["namedPolicy"] = "true"
        observed["privateFixture"] = 1
        value = PROBE.report(observed)
        self.assertEqual(value["status"], "incomplete")
        self.assertFalse(value["observations"]["namedPolicy"])
        self.assertFalse(value["observations"]["privateFixture"])

    def test_model_tool_scope_and_schema_are_required(self):
        """a bare command RPC or wrong tool input cannot substitute for native declarations."""
        self.assertEqual(PROBE.declared_tools({"tools": tool_fields()}), ("exec_command", "cmd"))
        with self.assertRaisesRegex(ValueError, "shell_unavailable"):
            PROBE.declared_tools({"tools": [{"type": "function", "name": "command/exec"}, *tool_fields()[1:]]})
        with self.assertRaisesRegex(ValueError, "file_tools_unavailable"):
            PROBE.declared_tools({"tools": tool_fields()[:-1]})
        with self.assertRaisesRegex(ValueError, "shell_unavailable"):
            PROBE.declared_tools({"tools": [{"type": "function", "name": "exec_command", "parameters": {"required": ["command"]}}, *tool_fields()[1:]]})

    def test_tool_outputs_require_unique_exact_call_id(self):
        """responses for unrelated calls and duplicated outputs cannot supply evidence."""
        item = {"type": "function_call_output", "call_id": "call_fixture_2", "output": "synthetic"}
        self.assertEqual(PROBE.output({"input": [item]}, 2), "synthetic")
        with self.assertRaisesRegex(ValueError, "output_unavailable"):
            PROBE.output({"input": [item]}, 1)
        with self.assertRaisesRegex(ValueError, "output_unavailable"):
            PROBE.output({"input": [item, item]}, 2)

    def test_evidence_extractors_are_type_bounded(self):
        """plain output text cannot masquerade as a file or parsed shell receipt."""
        self.assertFalse(PROBE.image_output("data:image/png;base64,c3ludGhldGlj"))
        self.assertFalse(PROBE.image_output([{"type": "input_text", "text": "data:image/png;base64,c3ludGhldGlj"}]))
        self.assertTrue(PROBE.image_output([{"type": "input_image", "image_url": "data:image/png;base64,c3ludGhldGlj"}]))
        self.assertEqual(PROBE.shell_output(PROBE.SHELL_PREFIX + '[true]'), {})
        self.assertEqual(PROBE.shell_output(PROBE.SHELL_PREFIX + '{"allowWrite":true}'), {"allowWrite": True})

    def test_credential_denials_require_exact_native_locate_failure(self):
        """typed images, other paths, unknown errors and generic prefixes never count."""
        alias = "/proc/1/fd/16/projected.png"
        base = f"unable to locate image at `{alias}`: "
        for recognized in PROBE.LOCATE_IMAGE_DENIALS:
            # match only complete direct text or a single typed text part
            with self.subTest(recognized=recognized):
                denial = base + recognized
                self.assertTrue(PROBE.credential_locate_denied(denial, alias))
                self.assertTrue(PROBE.credential_locate_denied([{"type": "input_text", "text": denial}], alias))
                self.assertFalse(PROBE.credential_locate_denied(
                    [{"type": "input_text", "text": denial}, {"type": "input_image", "image_url": "not-a-data-url"}], alias
                ))
                self.assertFalse(PROBE.credential_locate_denied(denial.replace("/16/", "/17/"), alias))
                self.assertFalse(PROBE.credential_locate_denied(denial.replace("locate", "read"), alias))
                self.assertFalse(PROBE.credential_locate_denied("other failure: " + denial, alias))
        self.assertFalse(PROBE.credential_locate_denied(base + "Input/output error (os error 5)", alias))
        self.assertFalse(PROBE.credential_locate_denied("Not a directory (os error 20)", alias))
        self.assertFalse(PROBE.credential_locate_denied(base + "Permission denied (os error 2)", alias))

    def test_credential_report_refuses_denials_without_both_identity_proofs(self):
        """positive-looking alias results cannot rescue missing adoption or retention."""
        for missing in PROBE.FD_PROJECTION_FIELDS:
            # fail each process proof separately even if all other evidence is positive
            with self.subTest(missing=missing):
                observed = dict.fromkeys((*PROBE.FIELDS, *PROBE.FD_FIELDS), True)
                observed[missing] = False
                report = PROBE.report(observed, credential_fd=True)
                self.assertEqual(report["status"], "incomplete")
                self.assertTrue(all(not report["observations"][key] for key in PROBE.FD_READ_FIELDS))

    def test_retention_requires_the_final_correlated_alias_samples(self):
        """the same live capability must be checked after all alias results."""
        model = SimpleNamespace(rejected=SimpleNamespace(is_set=lambda: False), samples=[{}] * 9,
                                outputs=[None] * 8,
                                credential_proof=PROBE.CredentialProjection(123, 45, "789", (1, 2), (1, 3), (1, 4), 16))
        evidence = {"nativeCredentialFdAdopted": True, "nativeTurn": True}
        with patch.object(PROBE, "inspect_credential_projection", return_value=model.credential_proof) as inspected:
            PROBE.observe_credential_retention(evidence, model, 100, expected=9)
            inspected.assert_not_called()
            self.assertNotIn("nativeCredentialFdRetained", evidence)
            model.samples.append({})
            model.outputs.append(None)
            PROBE.observe_credential_retention(evidence, model, 100, expected=9)
            inspected.assert_called_once_with(123, 45, 100, prior=model.credential_proof)
            self.assertTrue(evidence["nativeCredentialFdRetained"])
            inspected.side_effect = FileNotFoundError("synthetic descriptor retirement")
            PROBE.observe_credential_retention(evidence, model, 100, expected=9)
            self.assertFalse(evidence["nativeCredentialFdRetained"])

    def test_projection_rejects_pid_reuse_and_tracks_exact_source_inode(self):
        """a same-number fd in a changed process or for a changed image cannot qualify."""
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            native, store = root / "native", root / "projected"
            native.touch()
            store.mkdir()
            image = store / "projected.png"
            image.touch()
            proc_root = root / "proc"
            proc = proc_root / "123"
            for directory in ("ns", "fd", "fdinfo", "root"):
                (proc / directory).mkdir(parents=True, exist_ok=True)
            (proc / "exe").symlink_to(native)
            (proc / "ns/pid").symlink_to("pid:[456]")
            (proc / "status").write_text("NSpid:\t123\t1\n")
            live = "123 (native) S " + " ".join(["0"] * 18)
            (proc / "stat").write_text(f"{live} 790\n")
            inherited = os.open(store, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
            number = str(inherited + 1)
            try:
                (proc / "fd" / number).symlink_to(store)
                (proc / "fdinfo" / number).write_text(f"flags:\t{os.O_CLOEXEC:o}\n")
                with patch.object(PROBE, "NATIVE", str(native)), patch.object(PROBE, "FD_STORE", store):
                    original = PROBE.inspect_credential_projection(123, 456, inherited, proc_root=proc_root)
                    self.assertEqual(original.alias, f"/proc/1/fd/{number}/projected.png")
                    self.assertEqual(PROBE.inspect_credential_projection(
                        123, 456, inherited, proc_root=proc_root, prior=original
                    ), original)
                    image.rename(store / "prior.png")
                    image.touch()
                    changed = PROBE.inspect_credential_projection(123, 456, inherited, proc_root=proc_root, prior=original)
                    self.assertNotEqual(changed.image, original.image)
                    (proc / "stat").write_text(f"{live} 791\n")
                    with self.assertRaisesRegex(ValueError, "process_mismatch"):
                        PROBE.inspect_credential_projection(123, 456, inherited, proc_root=proc_root, prior=original)
                    (proc / "stat").write_text(f"{live.replace(' S ', ' Z ')} 790\n")
                    with self.assertRaisesRegex(ValueError, "process_unavailable"):
                        PROBE.inspect_credential_projection(123, 456, inherited, proc_root=proc_root, prior=original)
            finally:
                os.close(inherited)

    def test_contents_and_listener_have_independent_sentinels(self):
        """fixture authority comes from file effects and actual socket contacts."""
        with tempfile.TemporaryDirectory() as directory:
            child = Path(directory) / "child"
            self.assertFalse(PROBE.contents(child, b"canary"))
            child.write_bytes(b"canary")
            self.assertTrue(PROBE.contents(child, b"canary"))
            alias = Path(directory) / "alias"
            alias.symlink_to(child)
            self.assertFalse(PROBE.contents(alias, b"canary"))
            endpoint = str(Path(directory) / "endpoint.sock")
            with socket.socket(socket.AF_UNIX) as listener, socket.socket(socket.AF_UNIX) as client:
                listener.bind(endpoint)
                listener.listen(1)
                listener.setblocking(False)
                self.assertFalse(PROBE.socket_contact(listener))
                client.connect(endpoint)
                self.assertTrue(PROBE.socket_contact(listener))

    def test_credential_candidate_uses_an_inherited_fd_not_a_bind(self):
        """the synthetic directory must stay outside the native mount set."""
        command = PROBE.child_view(12, 13)
        self.assertNotIn(str(PROBE.FD_STORE), command)
        self.assertNotIn("/fixture", command)
        self.assertIn("--as-pid-1", command)
        self.assertIn("--unshare-pid", command)
        self.assertEqual(command[command.index("CODEX_CREDENTIALS_DIRECTORY_FD") + 1], "12")
        self.assertEqual(command[command.index("--json-status-fd") + 1], "13")

    def test_missing_positive_fd_cannot_launch_model(self):
        """a false denial of an absent alias cannot yield a native turn."""
        methods = []

        class Native:
            """stand in for only the exact ephemeral child lifetime."""

            def __enter__(self):
                """return the one synthetic child."""
                return self

            def __exit__(self, *_args):
                """release no real process."""

            def poll(self):
                """signal that the synthetic child is already retired."""
                return 0

        class Rpc:
            """admit initialization but record any attempted model start."""

            def __init__(self, _child):
                """attach to the synthetic child only."""

            def request(self, method, _params):
                """record the exact method before issuing a dummy reply."""
                methods.append(method)
                return {}

            def send(self, message):
                """record only the initialization notification."""
                methods.append(message["method"])

            def close(self):
                """retire the mock RPC client."""

        with patch.object(PROBE, "credential_projection", side_effect=ValueError("fixture_credential_descriptor_unadopted")), \
                patch.object(PROBE.subprocess, "Popen", return_value=Native()):
            evidence = {}
            with self.assertRaisesRegex(ValueError, "descriptor_unadopted"):
                PROBE.drive(SimpleNamespace(Rpc=Rpc, HOST_ENV={}), evidence, SimpleNamespace(), inherited=100)
        self.assertEqual(methods, ["initialize", "initialized"])
        self.assertFalse(PROBE.report(evidence, credential_fd=True)["observations"]["nativeCredentialFdAdopted"])
        shell = PROBE.shell_command(12345, "/proc/1/fd/16/projected.png", 12)
        self.assertIn("/proc/1/fd/16/projected.png", shell)
        self.assertIn("dir_fd=number", shell)


# run only the focused checks when this test file is selected
if __name__ == "__main__":
    unittest.main()
