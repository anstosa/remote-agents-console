"""Offline checks for the exact immutable runtime transfer and pre-login admission."""

import fcntl
import hashlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from stock_omx_test_support import load_script

MODULE = load_script("fresh_native_runtime", "verify-stock-omx-integration.py")


class FreshRuntimeTests(unittest.TestCase):
    """Exercise fixed dispatch and file validation with inert bytes and mocked subprocesses."""

    def test_host_transfer_seals_exact_bytes_and_rejects_mutation(self):
        """The descriptor contains only the reviewed bytes and cannot be altered after admission."""
        payload = b'inert test executable'
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'runtime'
            source.write_bytes(payload)
            source.chmod(0o700)
            with patch.object(MODULE, 'APPROVED_NATIVE_RUNTIME', source), \
                 patch.object(MODULE, 'APPROVED_NATIVE_RUNTIME_BYTES', len(payload)), \
                 patch.object(MODULE, 'APPROVED_NATIVE_RUNTIME_SHA256', hashlib.sha256(payload).hexdigest()):
                fd = MODULE.approved_native_runtime_fd()
                try:
                    self.assertEqual(os.read(fd, len(payload) + 1), payload)
                    self.assertEqual(fcntl.fcntl(fd, fcntl.F_GET_SEALS), fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE)
                    with self.assertRaises(OSError):
                        os.write(fd, b'changed')
                    with self.assertRaises(OSError):
                        os.ftruncate(fd, 0)
                finally:
                    os.close(fd)
                # a valid filename and permissions do not admit altered content
                source.write_bytes(b'X' * len(payload))
                with self.assertRaisesRegex(RuntimeError, 'content differs'):
                    MODULE.approved_native_runtime_fd()
                source.write_bytes(payload)
                source.chmod(0o722)
                with self.assertRaisesRegex(RuntimeError, 'identity differs'):
                    MODULE.approved_native_runtime_fd()
                source.chmod(0o700)
                alias = Path(directory) / 'hardlink'
                os.link(source, alias)
                with self.assertRaisesRegex(RuntimeError, 'identity differs'):
                    MODULE.approved_native_runtime_fd()
                alias.unlink()
                source.rename(alias)
                source.symlink_to(alias)
                with self.assertRaisesRegex(RuntimeError, 'identity differs'):
                    MODULE.approved_native_runtime_fd()

    def test_only_approved_real_product_routes_prepare_runtime_before_supervisor(self):
        """Do not read the host asset for legacy or no-model routes, or on changed hook approval."""
        free = {'guest': 2**32, 'backing': 2**32}
        digest = MODULE.APPROVED_PRODUCT_MANIFEST
        with patch.object(MODULE, 'storage_preflight', return_value=free), patch.object(MODULE, 'BROWSER', Mock(is_dir=lambda: True)), \
             patch.object(MODULE, 'approved_native_runtime_fd', return_value=123) as transfer, \
             patch.object(MODULE, 'run_isolated_scope', return_value=0) as supervisor, patch.object(MODULE.os, 'close') as close:
            for mode in MODULE.PRODUCT_REAL_MODES:
                transfer.reset_mock()
                supervisor.reset_mock()
                close.reset_mock()
                self.assertEqual(MODULE.run_isolated(mode, digest), 0)
                transfer.assert_called_once_with()
                supervisor.assert_called_once_with(mode, digest, free, 123)
                close.assert_called_once_with(123)
            for mode in ('--qualify-real-provider', MODULE.PRODUCT_LINEAGE_MODE, None):
                transfer.reset_mock()
                supervisor.reset_mock()
                close.reset_mock()
                self.assertEqual(MODULE.run_isolated(mode, digest), 0)
                supervisor.assert_called_once_with(mode, digest, free, None)
                transfer.assert_not_called()
                close.assert_not_called()
            supervisor.reset_mock()
            with self.assertRaisesRegex(RuntimeError, 'approved profile'):
                MODULE.run_isolated(MODULE.PRODUCT_SESSION_MODE, 'foreign')
            supervisor.assert_not_called()
            transfer.assert_not_called()
            transfer.side_effect = RuntimeError('missing runtime')
            with self.assertRaisesRegex(RuntimeError, 'missing runtime'):
                MODULE.run_isolated(MODULE.PRODUCT_SESSION_MODE, digest)
            supervisor.assert_not_called()

    def test_transfer_descriptor_cannot_enter_unapproved_mode(self):
        """The lower-level supervisor itself refuses a mismatched route before touching any relay."""
        with patch.object(MODULE, 'namespaces') as namespaces:
            with self.assertRaisesRegex(RuntimeError, 'scope differs'):
                MODULE.run_isolated_scope('--qualify-real-provider', MODULE.APPROVED_PRODUCT_MANIFEST, {}, 123)
            with self.assertRaisesRegex(RuntimeError, 'scope differs'):
                MODULE.run_isolated_scope(MODULE.PRODUCT_SESSION_MODE, MODULE.APPROVED_PRODUCT_MANIFEST, {}, None)
            namespaces.assert_not_called()

    def test_closed_provision_command_rejects_unverified_report(self):
        """No generic source or credentials enter the helper environment and refusal aborts the fixture."""
        root = Path('/tmp/s-000000000001')
        result = SimpleNamespace(returncode=1, stdout=b'{"status":"refused"}', stderr=b'')
        with patch.object(MODULE.subprocess, 'run', return_value=result) as run:
            with self.assertRaisesRegex(MODULE.NamespaceAbort, 'provisioning failed'):
                MODULE.provision_fresh_native_runtime(root, 'a' * 32, MODULE.APPROVED_PRODUCT_MANIFEST)
            args, kwargs = run.call_args
            self.assertEqual(args[0], [str(MODULE.N / 'bin/node'), str(MODULE.REPO / 'scripts/provision-stock-omx-qualified-native-runtime.mjs')])
            self.assertEqual(kwargs['cwd'], root)
            self.assertEqual(kwargs['env'], {'HOME': str(root / 'home'), 'PATH': str(MODULE.N / 'bin') + ':/usr/bin:/bin',
                'TMPDIR': str(root / 'tmp'), 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8', 'OMX_NATIVE_AUTO_FETCH': '0'})
            self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
            run.reset_mock()
            with self.assertRaisesRegex(RuntimeError, 'scope differs'):
                MODULE.provision_fresh_native_runtime(Path('/tmp/foreign'), 'a' * 32, MODULE.APPROVED_PRODUCT_MANIFEST)
            run.assert_not_called()

    def test_only_fixed_bounded_refusal_stages_cross_diagnostic_boundary(self):
        """An unknown stage, additional text or malformed result never reaches an operator."""
        root = Path('/tmp/s-000000000001')
        report = {'schema': MODULE.NATIVE_RUNTIME_PROVISION_SCHEMA, 'status': 'refused', 'stage': 'lease'}
        result = SimpleNamespace(returncode=1, stdout=json.dumps(report).encode(), stderr=b'private detail')
        self.assertEqual(MODULE.native_runtime_refusal_stage(result), 'lease')
        with patch.object(MODULE.subprocess, 'run', return_value=result):
            with self.assertRaisesRegex(MODULE.NamespaceAbort, '^fresh native runtime provisioning failed at lease$'):
                MODULE.provision_fresh_native_runtime(root, 'a' * 32, MODULE.APPROVED_PRODUCT_MANIFEST)
        for changed in (report | {'stage': '/private/path'}, report | {'message': 'private'}, report | {'status': 'passed'},
                        report | {'stage': ['lease']}, report | {'schema': 'unknown'}):
            result.stdout = json.dumps(changed).encode()
            self.assertIsNone(MODULE.native_runtime_refusal_stage(result))
        result.stdout = b'x' * 4097
        self.assertIsNone(MODULE.native_runtime_refusal_stage(result))
        result.stdout = json.dumps(report).encode()
        result.returncode = 0
        self.assertIsNone(MODULE.native_runtime_refusal_stage(result))

    def test_failed_provision_aborts_after_scope_before_real_runner_or_bridge(self):
        """A failure on the fresh source-owned dependency check cannot cause a device login or model dispatch."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = {name: str(root / name) for name in ('home', 'codexHome', 'workspace', 'tmp', 'logs', 'evidence')}
            for value in paths.values():
                Path(value).mkdir()
            nonce = 'a' * 32
            ready = {'nonce': nonce, 'instanceId': 'local', 'port': 7777}
            auth = {'nonce': nonce, 'instanceId': 'local', 'visibleAgentCount': 0, 'authenticated': True}
            app = Mock()

            def refuse(current_root, current_nonce, digest):
                """Require the fresh scope and actual supervisor notice to have been published first."""
                self.assertEqual(current_root, root)
                self.assertEqual(current_nonce, nonce)
                self.assertEqual(digest, MODULE.APPROVED_PRODUCT_MANIFEST)
                scope = json.loads((root / 'evidence/scope.json').read_text())
                self.assertEqual(scope['nonce'], nonce)
                self.assertTrue(Path(scope['activationNotice']).is_file())
                raise MODULE.NamespaceAbort('provision refused')

            with patch.dict(os.environ, {'RAC_PROBE_FREE': '{"guest":4294967296,"backing":4294967296}', 'RAC_PROBE_OUTER_NS': '{}'}, clear=True), \
                 patch.object(MODULE, 'assert_isolated', return_value={'pid': 'private'}), \
                 patch.object(MODULE, 'consume_phase_secret', return_value='inert'), patch.object(MODULE, 'make_root', return_value=(root, paths)), \
                 patch.object(MODULE.secrets, 'token_hex', return_value=nonce), patch.object(MODULE, 'sample_peak'), \
                 patch.object(MODULE, 'stock_paths', return_value={}), patch.object(MODULE.subprocess, 'Popen', return_value=app), \
                 patch.object(MODULE, 'wait_receipt', side_effect=[ready, auth]), \
                 patch.object(MODULE, 'provision_fresh_native_runtime', side_effect=refuse) as provision, \
                 patch.object(MODULE, 'load_private_egress') as bridge, patch.object(MODULE, 'streamed_qualification') as runner, \
                 redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(MODULE.inside(MODULE.PRODUCT_SESSION_MODE, MODULE.APPROVED_PRODUCT_MANIFEST), 1)
                provision.assert_called_once()
                bridge.assert_not_called()
                runner.assert_not_called()
