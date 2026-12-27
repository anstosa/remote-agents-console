"""Test exact prepared candidate activation without touching any live profile."""
import fcntl
import importlib.util
import io
import json
import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from contextlib import redirect_stdout
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("rac-managed-omx-activate.py")
SPEC = importlib.util.spec_from_file_location("managed_omx_activation", SCRIPT)
ACTIVATION = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ACTIVATION)
JOB = "a" * 24
PRIOR = "c" * 24
NODE = shutil.which("node")
REAL_PACKAGE = os.environ.get("RAC_MANAGED_OMX_FIXTURE_PACKAGE")


class ManagedOmxActivationTests(unittest.TestCase):
    """Use a disposable candidate, profile and conversation store."""

    # create independent private test coordinates
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="rac-managed-omx-activate-test-")
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.root = self.base / "managed"
        self.prepared = self.base / "prepared"
        self.profile = self.base / "profile"
        self.stage = self.prepared / "generations" / JOB
        self.node = Path(NODE).resolve()
        self.profile.mkdir(mode=0o700)
        self.root.mkdir(mode=0o700)
        self.prepared.mkdir(mode=0o700)
        self.stage.parent.mkdir(mode=0o700)
        self.stage.mkdir(mode=0o700)
        (self.profile / ACTIVATION.CACHE_BASE).mkdir(parents=True)
        self.auth = self.profile / "auth.json"
        self.auth.write_text("fixture-auth", encoding="utf-8")
        self.auth.chmod(0o600)
        self.config = self.profile / "config.toml"
        self.config.write_text(
            '[marketplaces.oh-my-codex-local]\nsource_type="local"\nsource='
            + json.dumps(str(self.root / "current" / ACTIVATION.PACKAGE))
            + '\n[features]\nplugin_hooks=true\n[plugins."oh-my-codex@oh-my-codex-local"]\nenabled=true\n',
            encoding="utf-8"
        )
        self.config.chmod(0o600)
        (self.profile / "sessions").mkdir()
        self.rollout = self.profile / "sessions" / "rollout.jsonl"
        self.rollout.write_text("fixture-thread", encoding="utf-8")
        for name in ("cache", "home", "profile", "tmp"):
            # only the fixture stage receives generated output
            (self.stage / name).mkdir()
        (self.stage / "profile/config.toml").write_text("fixture = true", encoding="utf-8")
        self.entry = self.stage / ACTIVATION.PREPARE.ENTRY
        self.package(self.entry, "1.2.4")
        plugin = self.entry.parent.parent.parent / "plugins/oh-my-codex"
        (plugin / ".codex-plugin").mkdir(parents=True)
        (plugin / "hooks").mkdir()
        (plugin / ".codex-plugin/plugin.json").write_text(
            '{"name":"oh-my-codex","version":"1.2.4","hooks":"./hooks/hooks.json"}', encoding="utf-8"
        )
        (plugin / "hooks/hooks.json").write_text('{"hooks":{}}', encoding="utf-8")
        (plugin / "hooks/codex-native-hook.mjs").write_text("export {};", encoding="utf-8")
        self.receipt = ACTIVATION.PREPARE.output_manifest(self.stage, "1.2.4", JOB)
        ACTIVATION.PREPARE.persist(self.stage / ACTIVATION.PREPARE.MANIFEST, self.receipt)
        (self.prepared / "prepared").symlink_to(f"generations/{JOB}")
        prior_release = self.root / "releases" / PRIOR
        prior_release.mkdir(parents=True, mode=0o700)
        (prior_release / "cache").mkdir()
        self.package(prior_release / ACTIVATION.ENTRY, "1.2.3")
        prior_plugin = prior_release / ACTIVATION.PACKAGE / "plugins/oh-my-codex"
        shutil.copytree(plugin, prior_plugin)
        (prior_plugin / ".codex-plugin/plugin.json").write_text(
            '{"name":"oh-my-codex","version":"1.2.3","hooks":"./hooks/hooks.json"}', encoding="utf-8"
        )
        prior_cache = self.profile / ACTIVATION.CACHE_BASE / "1.2.3"
        shutil.copytree(prior_plugin, prior_cache)
        (prior_cache / "hooks/omx-command.json").write_text(
            json.dumps({"command": str(self.node), "argsPrefix": [str(prior_release / ACTIVATION.ENTRY)]}), encoding="utf-8"
        )
        (self.root / "current").symlink_to(f"releases/{PRIOR}")
        self.lock = self.base / "installer.lock"
        self.lock.touch(mode=0o600)
        self.lock_fd = os.open(self.lock, os.O_RDONLY)
        self.addCleanup(os.close, self.lock_fd)
        fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.lock_identity = ACTIVATION.PREPARE.identity(os.fstat(self.lock_fd))

    # create package evidence for one test-owned release
    def package(self, cli, version):
        cli.parent.mkdir(parents=True)
        cli.write_text("throw new Error('candidate must not execute');", encoding="utf-8")
        cli.chmod(0o700)
        (cli.parent.parent.parent / "package.json").write_text(
            json.dumps({"name": "oh-my-codex", "version": version, "bin": {"omx": "dist/cli/omx.js"}}), encoding="utf-8"
        )

    # assemble bounded exact claim arguments
    def args(self, profile=None):
        return self.prepared, self.root, profile or self.profile, self.node, JOB, self.receipt["manifestSha256"], "1.2.4"

    # inspect the exact receipt and requested stable profile
    def inspect(self):
        return ACTIVATION.inspect_candidate(*self.args())

    # simulate only the contained renderer without touching selected profile state
    def render(self, release, logical, node, deadline, mode, *, renderer):
        self.assertEqual(logical, release.parent / release.name.removeprefix(".activating-"))
        self.assertEqual(mode, "runtime")
        version = "1.2.4"
        pinned = release / "profile" / ACTIVATION.CACHE_BASE / version
        pinned.parent.mkdir(parents=True)
        shutil.copytree(release / ACTIVATION.PACKAGE / "plugins/oh-my-codex", pinned)
        (pinned / "hooks/omx-command.json").write_text(
            json.dumps({"command": str(node), "argsPrefix": [str(logical / ACTIVATION.ENTRY)]}), encoding="utf-8"
        )

    # run only the fixture transaction under its real locked identity
    def publish(self, proof):
        return ACTIVATION.activate(*self.args(), proof["scopeSha256"], int(time.time() * 1000) + 20_000,
                                   self.lock, self.lock_identity, self.lock_fd)

    # no setup or credential writes are needed to qualify a package selection
    def test_exact_prepared_reads_no_live_profile_assets(self):
        # config inspection can update access time without altering its physical content stamp
        before = [ACTIVATION.stamp(path.stat()) for path in (self.profile, self.auth, self.rollout, self.config)]
        auth_access = self.auth.stat().st_atime_ns
        selected = self.inspect()
        self.assertEqual(selected["version"], "1.2.4")
        self.assertEqual(selected["program"], str(self.root / "releases" / JOB / ACTIVATION.ENTRY))
        self.assertEqual(selected["profile"], str(self.profile))
        self.assertEqual(selected["cache"], str(self.root / "releases" / JOB / "cache"))
        self.assertEqual([ACTIVATION.stamp(path.stat()) for path in (self.profile, self.auth, self.rollout, self.config)], before)
        self.assertEqual(self.auth.stat().st_atime_ns, auth_access)
        self.assertEqual(os.readlink(self.root / "current"), f"releases/{PRIOR}")

    # named plans cannot nominate an unrelated or mutated candidate
    def test_rejects_drifted_package_and_wrong_selector(self):
        self.entry.write_text("changed", encoding="utf-8")
        with self.assertRaises(ACTIVATION.Refused):
            self.inspect()
        (self.prepared / "prepared").unlink()
        (self.prepared / "prepared").symlink_to("generations/" + "b" * 24)
        with self.assertRaises(ACTIVATION.Refused):
            self.inspect()

    # the selected stable profile can never alias the managed update root
    def test_rejects_profile_alias_or_overlap(self):
        alias = self.base / "alias"
        alias.symlink_to(self.profile, target_is_directory=True)
        for profile in (alias, self.root, self.stage):
            # invalid profile claims never acquire a candidate receipt
            with self.assertRaises(ACTIVATION.Refused):
                ACTIVATION.inspect_candidate(*self.args(profile))

    # package selection preserves the profile anchor and cannot claim worker activation
    def test_publishes_only_append_only_setup_assets_and_pending_selector(self):
        # compare content stamps rather than read-induced access timestamps
        before = [ACTIVATION.stamp(path.stat()) for path in (self.profile, self.auth, self.rollout, self.config)]
        proof = self.inspect()
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=self.render) as render:
            reply = self.publish(proof)
            render.assert_called_once()
        self.assertEqual(reply["state"], "activation_pending")
        self.assertEqual(os.readlink(self.root / "current"), f"releases/{JOB}")
        self.assertEqual([ACTIVATION.stamp(path.stat()) for path in (self.profile, self.auth, self.rollout, self.config)], before)
        self.assertTrue((self.profile / ACTIVATION.CACHE_BASE / "1.2.4/hooks/omx-command.json").is_file())
        self.assertEqual(ACTIVATION.observe_activation(*self.args(), proof["scopeSha256"]), reply)

    # neither existing cache contents nor a changed profile generation may be overwritten
    def test_rejects_existing_cache_and_stale_preimage(self):
        proof = self.inspect()
        cache = self.profile / ACTIVATION.CACHE_BASE / "1.2.4"
        cache.mkdir()
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=AssertionError("unexpected render")):
            with self.assertRaises(ACTIVATION.Refused):
                self.publish(proof)
        cache.rmdir()
        self.auth.write_text("new-auth-generation", encoding="utf-8")
        with self.assertRaises(ACTIVATION.Refused):
            self.publish(proof)
        self.assertEqual(os.readlink(self.root / "current"), f"releases/{PRIOR}")

    # an old hook may never resolve its wrapper through the mutable current selector
    def test_rejects_incumbent_hook_retargeting(self):
        launcher = self.profile / ACTIVATION.CACHE_BASE / "1.2.3/hooks/omx-command.json"
        launcher.write_text(json.dumps({"command": str(self.node), "argsPrefix": [str(self.root / "current" / ACTIVATION.ENTRY)]}), encoding="utf-8")
        with self.assertRaises(ACTIVATION.Refused):
            self.inspect()

    # the copy must itself match approved prepared bytes even if the source is later restored
    def test_rejects_transient_package_substitution_at_copy(self):
        proof = self.inspect()
        original = self.entry.read_bytes()
        tree = ACTIVATION.PREPARE.bounded_tree
        def changed_copy(path, *args, **options):
            if options.get("copy_subtrees") is None:
                return tree(path, *args, **options)
            self.entry.write_bytes(b"substituted")
            try:
                return tree(path, *args, **options)
            finally:
                self.entry.write_bytes(original)
        with patch.object(ACTIVATION.PREPARE, "bounded_tree", side_effect=changed_copy):
            with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=AssertionError("unexpected render")):
                with self.assertRaises(ACTIVATION.Refused):
                    self.publish(proof)
        self.assertEqual(os.readlink(self.root / "current"), f"releases/{PRIOR}")

    # confirmed renderer failures cannot consume the immutable release retention budget
    def test_sixteen_unpublished_failures_leave_room_for_a_valid_activation(self):
        releases = self.root / "releases"
        for index in range(16):
            # give every refused attempt its own prepared generation and receipt
            job = f"{index:024x}"
            candidate = self.prepared / "generations" / job
            shutil.copytree(self.stage, candidate)
            (candidate / ACTIVATION.PREPARE.MANIFEST).unlink()
            receipt = ACTIVATION.PREPARE.output_manifest(candidate, "1.2.4", job)
            ACTIVATION.PREPARE.persist(candidate / ACTIVATION.PREPARE.MANIFEST, receipt)
            (self.prepared / "prepared").unlink()
            (self.prepared / "prepared").symlink_to(f"generations/{job}")
            common = self.prepared, self.root, self.profile, self.node, job, receipt["manifestSha256"], "1.2.4"
            proof = ACTIVATION.inspect_candidate(*common)
            with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=ACTIVATION.Refused("candidate_runtime_failed")):
                with self.assertRaises(ACTIVATION.Refused):
                    ACTIVATION.activate(*common, proof["scopeSha256"], int(time.time() * 1000) + 20_000,
                                        self.lock, self.lock_identity, self.lock_fd)
            self.assertEqual(sorted(path.name for path in releases.iterdir()), [PRIOR])
            self.assertEqual(os.readlink(self.root / "current"), f"releases/{PRIOR}")
        (self.prepared / "prepared").unlink()
        (self.prepared / "prepared").symlink_to(f"generations/{JOB}")
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=self.render):
            self.assertEqual(self.publish(self.inspect())["state"], "activation_pending")

    # inability to prove resource retirement must retain the exact stage for recovery
    def test_preserves_unsettled_renderer_state_without_publishing(self):
        error = ACTIVATION.Refused("candidate_scope_unsettled")
        error.unsettled = True
        proof = self.inspect()
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=error):
            with self.assertRaises(ACTIVATION.Refused):
                self.publish(proof)
        self.assertTrue((self.root / "releases" / f".activating-{JOB}").is_dir())
        self.assertEqual(os.readlink(self.root / "current"), f"releases/{PRIOR}")

    # a stopped unpublished failure returns exact no-effect evidence to the original controller
    def test_cli_reports_no_dispatch_only_after_verified_unpublished_cleanup(self):
        proof = self.inspect()
        activate = ACTIVATION.activate
        output = io.StringIO()
        args = ["activate", *map(str, self.args()[:4]), JOB, self.receipt["manifestSha256"], "1.2.4",
                proof["scopeSha256"], str(int(time.time() * 1000) + 20_000), str(self.lock), self.lock_identity]
        with patch.object(ACTIVATION, "activate", side_effect=lambda *values: activate(*values, lock_fd=self.lock_fd)):
            with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=ACTIVATION.Refused("candidate_runtime_failed")):
                with redirect_stdout(output):
                    self.assertEqual(ACTIVATION.main(args), 75)
        self.assertEqual(json.loads(output.getvalue()), {"schema": ACTIVATION.RESULT_SCHEMA, "state": "not_dispatched",
                         "job": JOB, "version": "1.2.4", "manifestSha256": self.receipt["manifestSha256"], "scopeSha256": proof["scopeSha256"]})
        self.assertEqual(sorted(path.name for path in (self.root / "releases").iterdir()), [PRIOR])

    # a lost commit receipt is reconciled from physical publication and never executes again
    def test_reconciles_post_publication_failure_without_replay(self):
        proof = self.inspect()
        rename = os.rename
        def rename_then_fail(source, target, **options):
            # the selector can already have changed before the helper returns
            rename(source, target, **options)
            if target == "current":
                raise OSError("receipt interrupted")
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=self.render), patch.object(os, "rename", side_effect=rename_then_fail):
            with self.assertRaises(OSError):
                self.publish(proof)
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=AssertionError("unexpected replay")):
            self.assertEqual(ACTIVATION.observe_activation(*self.args(), proof["scopeSha256"])["state"], "activation_pending")
            with self.assertRaises(ACTIVATION.Refused):
                self.publish(proof)

    # retaining the account files cannot authorize a different profile pathname
    def test_recovery_requires_original_profile_path(self):
        proof = self.inspect()
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=self.render):
            self.publish(proof)
        moved = self.base / "moved-profile"
        self.profile.rename(moved)
        with self.assertRaises(ACTIVATION.Refused):
            ACTIVATION.observe_activation(*self.args(moved), proof["scopeSha256"])

    # bind an exact synthetic native trust postimage to the original verified publication
    def arm_fixture(self):
        proof = self.inspect()
        with patch.object(ACTIVATION.PREPARE, "execute_stage", side_effect=self.render):
            self.publish(proof)
        original = self.config.read_text(encoding="utf-8")
        declaration = "sha256:" + "1" * 64
        content = "sha256:" + "2" * 64
        selection = {"selected hook": f"{declaration}/{content}"}
        expected = original + f'\n[hooks.state."selected hook"]\ntrusted_hash="{declaration}"\ntrusted_content_hash="{content}"\n'
        return proof, selection, expected

    # only the whole armed postimage permits a new physical config stamp
    def test_observe_accepts_exact_one_use_trust_and_rejects_other_changes(self):
        proof, selection, expected = self.arm_fixture()
        scope = proof["scopeSha256"]
        reply = ACTIVATION.arm_trust(*self.args(), scope, selection, self.lock, self.lock_identity, self.lock_fd)
        self.assertEqual(reply["state"], "trust_armed")
        with self.assertRaises(ACTIVATION.Refused):
            ACTIVATION.arm_trust(*self.args(), scope, selection, self.lock, self.lock_identity, self.lock_fd)
        self.config.write_text(expected, encoding="utf-8")
        self.assertEqual(ACTIVATION.observe_activation(*self.args(), scope)["state"], "activation_pending")
        self.config.write_text(expected + "enabled=false\n", encoding="utf-8")
        with self.assertRaises(ACTIVATION.Refused):
            ACTIVATION.observe_activation(*self.args(), scope)
        self.config.write_text(expected, encoding="utf-8")
        self.auth.write_text("foreign-account", encoding="utf-8")
        with self.assertRaises(ACTIVATION.Refused):
            ACTIVATION.observe_activation(*self.args(), scope)

    # normalization of an unselected legacy hash is not part of the authorized write
    def test_trust_arm_rejects_unrelated_compound_or_nonfinite_values(self):
        selection = {"selected": "sha256:" + "1" * 64 + "/sha256:" + "2" * 64}
        with self.assertRaises(ACTIVATION.Refused):
            ACTIVATION.trust_postimage({"hooks": {"state": {"other": {"trusted_hash": "old/compound"}}}}, selection)
        with self.assertRaises(ValueError):
            ACTIVATION.trust_postimage({"temperature": float("nan")}, selection)

    # qualify the actual installed materializer only in a disposable private fixture
    @unittest.skipUnless(REAL_PACKAGE and NODE and shutil.which("bwrap"), "opt-in OMX package fixture requires Node and bubblewrap")
    def test_real_package_renders_and_publishes_credential_free_cache(self):
        package = Path(REAL_PACKAGE).resolve(strict=True)
        version = json.loads((package / "package.json").read_text(encoding="utf-8"))["version"]
        staged_package = self.entry.parent.parent.parent
        shutil.rmtree(staged_package)
        shutil.copytree(package, staged_package, ignore=shutil.ignore_patterns(".bin"))
        prior = self.root / "releases" / PRIOR / ACTIVATION.PACKAGE
        (prior / "package.json").write_text('{"name":"oh-my-codex","version":"0.0.0","bin":{"omx":"dist/cli/omx.js"}}', encoding="utf-8")
        cache_base = self.profile / ACTIVATION.CACHE_BASE
        (cache_base / "1.2.3").rename(cache_base / "0.0.0")
        previous_manifest = '{"name":"oh-my-codex","version":"0.0.0","hooks":"./hooks/hooks.json"}'
        (prior / "plugins/oh-my-codex/.codex-plugin/plugin.json").write_text(previous_manifest, encoding="utf-8")
        (cache_base / "0.0.0/.codex-plugin/plugin.json").write_text(previous_manifest, encoding="utf-8")
        manifest = self.stage / ACTIVATION.PREPARE.MANIFEST
        manifest.unlink()
        receipt = ACTIVATION.PREPARE.output_manifest(self.stage, version, JOB)
        ACTIVATION.PREPARE.persist(manifest, receipt)
        common = self.prepared, self.root, self.profile, self.node, JOB, receipt["manifestSha256"], version
        scope = ACTIVATION.inspect_candidate(*common)
        result = ACTIVATION.activate(*common, scope["scopeSha256"], int(time.time() * 1000) + 60_000,
                                     self.lock, self.lock_identity, self.lock_fd)
        self.assertEqual(ACTIVATION.observe_activation(*common, scope["scopeSha256"]), result)
        self.assertEqual(result["state"], "activation_pending")
        self.assertEqual(self.auth.read_text(encoding="utf-8"), "fixture-auth")
        self.assertEqual(self.rollout.read_text(encoding="utf-8"), "fixture-thread")


if __name__ == "__main__":
    unittest.main()
