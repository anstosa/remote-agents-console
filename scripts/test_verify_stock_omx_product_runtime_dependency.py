"""Dependency failures must precede private authentication and model transport."""
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from stock_omx_test_support import load_script

MODULE = load_script("product_dependency_test", "verify-stock-omx-product-real-provider.py")


def require(ok, gate):
    """Expose only the dependency gate in synthetic fixtures."""
    if not ok:
        raise ValueError(gate)


class DependencyTests(unittest.TestCase):
    """A missing helper cannot create another expensive interactive device login."""

    def test_missing_runtime_precedes_browser_auth_and_model_gate(self):
        """No browser, native authentication or OpenAI gate is opened on dependency refusal."""
        auth = Mock()
        real = Mock()
        with patch.object(MODULE, 'require_runtime_dependency', side_effect=ValueError('missing dependency')), \
             patch.object(MODULE.subprocess, 'Popen') as spawn:
            with self.assertRaisesRegex(ValueError, 'missing dependency'):
                MODULE.run_browser(None, None, None, None, real, None, None, auth, None, None, None, None, None, None)
            spawn.assert_not_called()
            auth.authenticate_proved_holder.assert_not_called()
            real.open_model_gate.assert_not_called()

    def test_cache_preflight_has_closed_no_credential_environment_and_no_hydration(self):
        """Only a read-only dependency report can admit the subsequent browser."""
        scope = SimpleNamespace(root=Path('/tmp/s-000000000001'), subpaths={'home': Path('/tmp/s-000000000001/home'),
            'tmp': Path('/tmp/s-000000000001/tmp')}, provenance=SimpleNamespace(node_entrypoint=Path('/home/ubuntu/n/bin/node')))
        report = {'schema': 'rac-stock-omx-native-runtime-dependency/v1', 'nativeRuntimeAvailable': True,
                  'approvedAsset': True, 'stockResolver': True, 'modelRequests': 0, 'credentialReads': 0}
        run = Mock(return_value=json.dumps(report).encode())
        h1 = SimpleNamespace(require=require, run_bounded=run)
        MODULE.require_runtime_dependency(scope, SimpleNamespace(path_is_readonly=lambda path: True), h1)
        args, values = run.call_args
        self.assertEqual(args[0][0], '/home/ubuntu/n/bin/node')
        self.assertTrue(args[0][1].endswith('/check-stock-omx-qualified-native-runtime.mjs'))
        self.assertEqual(set(values['env']), {'HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'OMX_NATIVE_AUTO_FETCH'})
        self.assertEqual(values['env']['OMX_NATIVE_AUTO_FETCH'], '0')
        run.return_value = json.dumps(report | {'nativeRuntimeAvailable': False}).encode()
        with self.assertRaisesRegex(ValueError, 'product-native-runtime-dependency'):
            MODULE.require_runtime_dependency(scope, SimpleNamespace(path_is_readonly=lambda path: True), h1)
