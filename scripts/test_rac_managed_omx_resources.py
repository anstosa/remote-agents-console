"""Prove resource refusal and enforcement in disposable candidate groups."""
import errno
import importlib.util
import os
import shutil
import signal
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from managed_omx_test_scope import managed_test_scope


SCRIPT = Path(__file__).with_name('rac-managed-omx-update.py')
SPEC = importlib.util.spec_from_file_location('rac_managed_omx_resource_test_update', SCRIPT)
UPDATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(UPDATE)
RESOURCES = UPDATE.RESOURCES


# exercise real cgroup controllers and filesystem quotas on the fixture host
def setUpModule():
    unittest.enterModuleContext(managed_test_scope())


class ManagedResourceTests(unittest.TestCase):
    # the caller's normal cgroup cannot implicitly grant an execution scope
    def test_requires_explicit_delegated_ancestor(self):
        current = RESOURCES._cgroup_path()
        with patch.object(RESOURCES, '_DELEGATED_SLICE', 'unprovisioned-fixture.slice'):
            with self.assertRaisesRegex(RuntimeError, 'resource subtree unavailable'):
                RESOURCES.create_managed_resource_scope()
        self.assertEqual(RESOURCES._cgroup_path(), current)

    # put only the sacrificial child into an independently bounded test scope
    def run_candidate(self, operation, limits):
        with patch.object(RESOURCES, '_LIMITS', RESOURCES._LIMITS | limits):
            scope = RESOURCES.create_managed_resource_scope()
        try:
            child = os.fork()
            # exit the fixture process even when a tested kernel operation fails
            if child == 0:
                try:
                    RESOURCES.enter_managed_resource_scope(scope, 5)
                    operation()
                except BaseException:
                    os._exit(1)
                os._exit(0)
            deadline = time.monotonic() + 8
            # the fixture leaves no candidate beyond its short test budget
            while time.monotonic() < deadline:
                pid, status = os.waitpid(child, os.WNOHANG)
                if pid == child:
                    return status
                time.sleep(0.02)
            os.kill(child, signal.SIGKILL)
            os.waitpid(child, 0)
            self.fail('candidate did not exit within its test budget')
        finally:
            RESOURCES.settle_managed_resource_scope(scope)
            self.assertFalse(scope[0].exists())

    # a small leaf permits only the configured number of simultaneous tasks
    def test_task_limit_and_exact_descendant_cleanup(self):
        # leave capped children behind so only the resource lease can report cleanup
        def allocate_children():
            for attempt in range(6):
                try:
                    child = os.fork()
                except OSError as error:
                    if error.errno != errno.EAGAIN or attempt != 5:
                        raise
                    return
                if child == 0:
                    time.sleep(5)
                    os._exit(0)
            raise AssertionError('cgroup task limit did not apply')

        status = self.run_candidate(allocate_children, {'pids.max': '6'})
        self.assertEqual(os.waitstatus_to_exitcode(status), 0)

    # making one bounded allocation cannot exceed the candidate's own memory quota
    def test_memory_limit_interrupts_candidate(self):
        # the exact leaf's memory controller should stop this worker on physical page allocation
        def allocate_memory():
            assert bytearray(b'x') * (96 * 1024 ** 2)

        status = self.run_candidate(allocate_memory, {'memory.max': str(64 * 1024 ** 2)})
        self.assertEqual(os.waitstatus_to_exitcode(status), -signal.SIGKILL)

    # the real renderer path exports only validated profile contents from its capped tmpfs
    def test_activation_renderer_exports_profile_and_discards_other_scratch(self):
        with tempfile.TemporaryDirectory(prefix='rac-managed-renderer-test-') as name:
            root = Path(name).resolve()
            stage, release = root / 'stage', root / 'release'
            stage.mkdir(mode=0o700)
            for directory in ('lib', 'home', 'profile', 'cache', 'tmp'):
                (stage / directory).mkdir(mode=0o700)
            node = Path(shutil.which('node')).resolve()
            renderer = """import fs from 'node:fs';
const root = process.argv[1];
const scratch = fs.statfsSync(root);
if (scratch.type !== 0x01021994 || scratch.bsize * scratch.blocks > 512 * 1024 ** 2) process.exit(75);
fs.writeFileSync(root + '/profile/rendered', 'selected output');
fs.writeFileSync(root + '/cache/discarded', 'disposable output');
"""
            UPDATE.execute_stage(stage, release, node, int(time.time() * 1000) + 10_000, 'runtime', renderer=renderer)
            self.assertEqual((stage / 'profile/rendered').read_text(encoding='utf-8'), 'selected output')
            self.assertEqual(list((stage / 'cache').iterdir()), [])
            self.assertFalse(release.exists())
