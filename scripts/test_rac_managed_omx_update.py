"""Exercise the managed OMX transaction with test-owned artifacts only."""
import fcntl
import importlib.util
import json
import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from managed_omx_test_scope import managed_test_scope

SCRIPT = Path(__file__).with_name("rac-managed-omx-update.py")
SPEC = importlib.util.spec_from_file_location("managed_omx", SCRIPT)
MANAGED = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MANAGED)
NODE = shutil.which("node")
JOB = "a" * 24


# prepare one exact test-only delegation before exercising kernel containment
def setUpModule():
    unittest.enterModuleContext(managed_test_scope())


class ManagedOmxTests(unittest.TestCase):
    """Preserve host state and prove durable candidate publication."""

    def setUp(self):
        """Build a credential-free candidate and independent protected sentinel."""
        temporary = tempfile.TemporaryDirectory(prefix="rac-managed-omx-test-")
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.root = self.base / "installed"
        self.root.mkdir(mode=0o700)
        self.candidate = self.base / "candidate"
        self.candidate.mkdir(mode=0o700)
        self.package = self.candidate / "node_modules/oh-my-codex"
        self.cli = self.package / "dist/cli/omx.js"
        self.cli.parent.mkdir(parents=True)
        self.protected = self.base / "auth.json"
        self.protected.write_text("protected-fixture", encoding="utf-8")
        self.lock = self.base / "installer.lock"
        self.lock.touch(mode=0o600)
        self.lock_fd = os.open(self.lock, os.O_RDONLY)
        self.addCleanup(os.close, self.lock_fd)
        fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        info = os.fstat(self.lock_fd)
        self.identity = f"{info.st_dev}:{info.st_ino}"
        (self.package / "package.json").write_text(json.dumps({
            "name": "oh-my-codex", "version": "1.2.4", "type": "module"
        }), encoding="utf-8")
        self.candidate_script()
        runtime = self.package / "dist/runtime"
        runtime.mkdir()
        (runtime / "bridge.js").write_text(
            'export function resolveRuntimeBinaryPath() { return process.env.XDG_CACHE_HOME + "/omx-runtime"; }',
            encoding="utf-8")
        cache = self.candidate / "cache"
        cache.mkdir()
        binary = cache / "omx-runtime"
        binary.write_text("#!/usr/bin/python3\nprint('{\"protocol\":1}')\n", encoding="utf-8")
        binary.chmod(0o700)

    def candidate_script(self, setup=None, version="1.2.4"):
        """Write a portable fixture whose only setup output is config."""
        setup = setup or 'fs.writeFileSync(process.env.CODEX_HOME + "/config.toml", "fixture=true\\n");'
        self.cli.write_text(
            'import fs from "node:fs";\n'
            f'if (process.argv[2] === "version") {{ console.log("oh-my-codex v{version}"); }}\n'
            'else if (process.argv[2] === "setup") {\n'
            f'if (fs.existsSync({json.dumps(str(self.protected))})) process.exit(91);\n'
            'if (process.env.TMUX || process.env.NODE_OPTIONS || process.env.OPENAI_API_KEY) process.exit(92);\n'
            f'{setup}\n'
            '} else process.exit(93);\n', encoding="utf-8")

    def run_update(self, *, minimum="1.2.3", identity=None, job=JOB):
        """Run the exact private transaction with the fixture's pinned lock."""
        return MANAGED.transact(self.root, self.candidate, Path(NODE).resolve(), job, minimum,
                                int(time.time() * 1000) + 20_000, self.lock,
                                identity or self.identity, self.lock_fd)

    def test_mount_evidence_rejects_writable_nested_system_mounts(self):
        """A readonly ancestor does not hide a writable child."""
        self.assertTrue(MANAGED.allowed_mounts([("/", "ro", "tmpfs"), ("/job", "rw", "ext4"),
            ("/usr/bin", "ro", "ext4"), ("/proc", "rw", "proc")], "/job", ["/usr/bin"]))
        self.assertFalse(MANAGED.allowed_mounts([("/", "ro", "tmpfs"), ("/job", "rw", "ext4"),
            ("/usr/bin", "ro", "ext4"), ("/usr/bin/cache", "rw", "tmpfs")], "/job", ["/usr/bin"]))

    # accept newer stable releases throughout the shared semver parser domain
    def test_publishes_stable_release_above_legacy_numeric_ceiling(self):
        version = '1000000000.0.0'
        (self.package / 'package.json').write_text(json.dumps({
            'name': 'oh-my-codex', 'version': version, 'type': 'module'
        }), encoding='utf-8')
        self.candidate_script(version=version)
        self.assertEqual(self.run_update(minimum='999999999.0.0')['version'], version)
        self.assertEqual(MANAGED.version('9007199254740991.0.0'), (9007199254740991, 0, 0))
        # reject prereleases and values outside exact integer representation
        for unsupported in ('9007199254740992.0.0', '1000000000.0.0-rc.1', '01.0.0', '1.٢.0'):
            with self.subTest(unsupported=unsupported), self.assertRaises(MANAGED.Refused):
                MANAGED.version(unsupported)

    # a compact fixture exceeds only its own capped private filesystem
    def test_setup_cannot_exceed_kernel_scratch_quota(self):
        self.candidate_script('fs.writeFileSync(process.env.TMPDIR + "/oversized", Buffer.alloc(2 * 1024 * 1024, 1));')
        with patch.object(MANAGED, 'MAX_BYTES', 1024 * 1024):
            with self.assertRaisesRegex(MANAGED.Refused, 'contained_setup_failed'):
                self.run_update()
        self.assertFalse(os.path.lexists(self.root / 'prepared'))

    @unittest.skipUnless(NODE and shutil.which("bwrap"), "node and bubblewrap required")
    def test_publication_is_pending_activation_and_not_replayed(self):
        """An isolated setup may publish only the exact managed selector."""
        receipt = self.run_update()
        self.assertEqual(receipt["state"], "activation_pending")
        self.assertEqual(receipt["version"], "1.2.4")
        self.assertEqual(os.readlink(self.root / "prepared"), f"generations/{JOB}")
        self.assertFalse(os.path.lexists(self.root / "current"))
        self.assertEqual(self.protected.read_text(encoding="utf-8"), "protected-fixture")
        self.assertEqual(self.run_update(), receipt)

    @unittest.skipUnless(NODE and shutil.which("bwrap"), "node and bubblewrap required")
    def test_setup_failure_cannot_publish_even_after_version_upgrade(self):
        """A newer package is not setup or activation evidence."""
        self.candidate_script("process.exit(37);")
        with self.assertRaises(MANAGED.Refused):
            self.run_update()
        self.assertFalse(os.path.lexists(self.root / "prepared"))
        self.assertFalse(os.path.lexists(self.root / "current"))
        with self.assertRaises(MANAGED.Refused):
            self.run_update()

    # failed stopped work must not consume immutable generation slots
    def test_sixteen_unpublished_failures_allow_a_later_valid_preparation(self):
        with patch.object(MANAGED, "execute_stage", side_effect=MANAGED.Refused("contained_setup_failed")):
            for index in range(16):
                # each original job has an independent confirmed prepublication refusal
                with self.assertRaises(MANAGED.Refused):
                    self.run_update(job=f"{index:024x}")
                self.assertEqual(list((self.root / "generations").iterdir()), [])
                self.assertFalse(os.path.lexists(self.root / "prepared"))
        self.assertEqual(self.run_update()["state"], "activation_pending")

    # an unconfirmed child scope cannot authorize deletion of the only recovery evidence
    def test_preserves_unsettled_preparation_without_publishing(self):
        with patch.object(MANAGED, "execute_stage", side_effect=MANAGED.ManagedResourceUnsettled("unconfirmed scope")):
            with self.assertRaises(MANAGED.ManagedResourceUnsettled):
                self.run_update()
        self.assertTrue((self.root / "generations" / f".preparing-{JOB}").is_dir())
        self.assertFalse(os.path.lexists(self.root / "prepared"))

    @unittest.skipUnless(NODE and shutil.which("bwrap"), "node and bubblewrap required")
    def test_new_setup_cannot_write_outside_stage(self):
        """The guest cannot mutate or traverse the host credential directory."""
        self.candidate_script(f'fs.writeFileSync({json.dumps(str(self.protected))}, "overwrite");')
        with self.assertRaises(MANAGED.Refused):
            self.run_update()
        self.assertEqual(self.protected.read_text(encoding="utf-8"), "protected-fixture")
        self.assertFalse(os.path.lexists(self.root / "prepared"))

    @unittest.skipUnless(NODE and shutil.which("bwrap"), "node and bubblewrap required")
    def test_native_runtime_is_required_before_publication(self):
        """Successful setup alone cannot attest the candidate runtime."""
        (self.candidate / "cache/omx-runtime").unlink()
        with self.assertRaisesRegex(MANAGED.Refused, "contained_runtime_failed"):
            self.run_update()
        self.assertFalse(os.path.lexists(self.root / "prepared"))

    @unittest.skipUnless(NODE and shutil.which("bwrap"), "node and bubblewrap required")
    def test_setup_never_inherits_host_descriptors_or_retains_children(self):
        """The staged child cannot keep the lock or mutate after namespace exit."""
        child = 'setTimeout(()=>require("fs").writeFileSync(process.env.CODEX_HOME+"/config.toml","late"),200)'
        self.candidate_script(
            f'const lockFd = {self.lock_fd}; ' +
            'let outside=false; try { outside=fs.readlinkSync("/proc/self/fd/"+lockFd).includes("installer.lock"); } catch {}\n'
            'if (outside || Object.keys(process.env).some(key => key.includes("SECRET"))) process.exit(94);\n'
            'const { spawn } = await import("node:child_process");\n'
            f'const child=spawn("/runtime/bin/node",["-e",{json.dumps(child)}],'
            '{detached:true,stdio:"ignore"}); child.unref();\n'
            'fs.writeFileSync(process.env.CODEX_HOME + "/config.toml", "original");')
        receipt = self.run_update()
        time.sleep(0.25)
        self.assertEqual((self.root / "prepared/profile/config.toml").read_text(encoding="utf-8"), "original")
        self.assertEqual(self.run_update(), receipt)

    @unittest.skipUnless(NODE and shutil.which("bwrap"), "node and bubblewrap required")
    def test_lost_confirmation_never_replays_candidate_execution(self):
        """A failed readback after rename leaves an inert, observable generation."""
        read_prepared = MANAGED.read_prepared

        def lose_confirmation(stage, job):
            """Inject uncertainty only after the prepared selector becomes visible."""
            if os.path.lexists(self.root / "prepared"):
                raise OSError("lost prepared receipt readback")
            return read_prepared(stage, job)

        with patch.object(MANAGED, "read_prepared", side_effect=lose_confirmation):
            with self.assertRaises(OSError):
                self.run_update()
        self.assertFalse(os.path.lexists(self.root / "current"))
        with patch.object(MANAGED, "execute_stage", side_effect=AssertionError("unexpected candidate replay")):
            self.assertEqual(self.run_update()["state"], "activation_pending")

    @unittest.skipUnless(NODE, "node required")
    def test_existing_current_selector_excludes_live_destination(self):
        """Preparation never accepts an enrolled root."""
        (self.root / "current").symlink_to("generations/unrelated")
        with self.assertRaisesRegex(MANAGED.Refused, "managed_root_not_exclusive"):
            self.run_update()
        self.assertFalse(os.path.lexists(self.root / "prepared"))
        self.assertEqual(os.readlink(self.root / "current"), "generations/unrelated")

    @unittest.skipUnless(NODE, "node required")
    def test_existing_credential_profile_never_becomes_managed_storage(self):
        """A directory containing unrelated files is not a managed destination."""
        (self.root / "auth.json").write_text("credential-sentinel", encoding="utf-8")
        with self.assertRaisesRegex(MANAGED.Refused, "managed_root_not_exclusive"):
            self.run_update()
        self.assertFalse((self.root / "generations").exists())
        self.assertEqual((self.root / "auth.json").read_text(encoding="utf-8"), "credential-sentinel")

    @unittest.skipUnless(NODE, "node required")
    def test_alias_and_wrong_lock_reject_before_publication(self):
        """A linked input or unrelated lock cannot authorize the transaction."""
        with self.assertRaises(MANAGED.Refused):
            self.run_update(identity="9:9")
        (self.package / "auth.json").hardlink_to(self.protected)
        with self.assertRaises(MANAGED.Refused):
            self.run_update()
        self.assertFalse(os.path.lexists(self.root / "prepared"))


if __name__ == "__main__":
    unittest.main()
