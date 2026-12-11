#!/usr/bin/env python3
"""Offline contract tests for the compiled stock OMX product harness."""

from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from stock_omx_test_support import load_script

MODULE = load_script("verify_stock_omx_product_harness", "verify-stock-omx-product-harness.py")


def fake_scope(root: Path):
    """Build the minimal typed fixture used by pure runner tests."""
    subpaths = {}
    # the outer harness creates the checkout parent through its private data root
    (root / "rac/.data").mkdir(mode=0o700, parents=True)
    (root / "rac").chmod(0o700)
    # mirror only the paths consumed by the tested boundaries
    for key, name in {
        "home": "home", "codexHome": "codex", "workspace": "work", "omxState": "work/.omx",
        "auth": "auth", "logs": "logs", "evidence": "evidence", "browser": "browser", "tmp": "tmp",
    }.items():
        path = root / name
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.chmod(0o700)
        subpaths[key] = path
    provenance = SimpleNamespace(
        node_entrypoint=Path("/stock/bin/node"), omx_entrypoint=Path("/stock/bin/omx"),
        codex_entrypoint=Path("/stock/bin/codex"),
    )
    return SimpleNamespace(root=root, nonce="a" * 32, subpaths=subpaths, provenance=provenance,
                           receipt={"namespaces": {"pid": "pid", "net": "net", "mnt": "mnt", "ipc": "ipc"}})


class ProductHarnessContractTests(unittest.TestCase):
    """Lock the closed inputs, private outputs and no-trust browser contract."""

    def test_parser_accepts_only_standard_scope_arguments(self):
        """Expose no model, trust, command or deployment passthrough."""
        values = ["--fixture-root", "/tmp/s-000000000001", "--scope-receipt", "/tmp/scope.json",
                  "--omx-bin", "/stock/omx", "--codex-bin", "/stock/codex"]
        parsed = MODULE.parse_args(values)
        self.assertEqual(parsed.fixture_root, "/tmp/s-000000000001")
        # an extra execution flag must remain unknown
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            MODULE.parse_args([*values, "--model", "gpt-anything"])

    def test_product_environment_is_private_and_credential_free(self):
        """Map the actual product interfaces without inheriting live authority."""
        with tempfile.TemporaryDirectory() as directory:
            scope = fake_scope(Path(directory))
            paths = SimpleNamespace(home=scope.subpaths["home"], codex_home=scope.subpaths["codexHome"],
                                    workspace=scope.subpaths["workspace"], tmp=scope.subpaths["tmp"])
            outer = json.dumps({"pid": "pid:[1]", "net": "net:[2]", "mnt": "mnt:[3]", "ipc": "ipc:[4]"})
            with mock.patch.dict(os.environ, {"RAC_PROBE_OUTER_NS": outer, "OPENAI_API_KEY": "forbidden"}, clear=True):
                env = MODULE.product_environment(scope, paths)
        self.assertEqual(env["RAC_SERVER_CHECKOUT"], str(scope.root / "rac"))
        self.assertEqual(env["RAC_HOST_REPOSITORY"], str(scope.root / "rac"))
        self.assertEqual(env["RAC_HOST_TMUX_DIR"], str(MODULE.TMUX_SOCKET.parent))
        self.assertEqual(env["RAC_HOST_PATH"], env["PATH"])
        self.assertNotIn("OPENAI_API_KEY", env)
        self.assertNotIn("RAC_SESSION_SECRET", env)
        self.assertNotIn("OMX_ROOT", env)

    def test_compile_commands_write_only_to_private_outdirs(self):
        """Never consume stale live dist or write generated files into source."""
        with tempfile.TemporaryDirectory() as directory:
            scope = fake_scope(Path(directory).resolve())
            paths = SimpleNamespace(workspace=scope.subpaths["workspace"])
            calls = []

            def compiled(argv, **_kwargs):
                """Materialize only the two expected private command outputs."""
                calls.append(list(argv))
                # emulate the compiler output selected by the fixed command
                if "--outDir" in argv and "tsc" in str(argv[1]):
                    output = Path(argv[argv.index("--outDir") + 1])
                    (output / "app.js").write_text("export {};\n")
                # emulate Vite's private index output
                if "--outDir" in argv and "vite" in str(argv[1]):
                    output = Path(argv[argv.index("--outDir") + 1])
                    (output / "index.html").write_text("<!doctype html>")
                return b""

            wrapper = SimpleNamespace(sha256_file=lambda path: "f" * 64)
            with mock.patch.object(MODULE, "run_bounded", side_effect=compiled):
                MODULE.stage_compiled_product(scope, paths, wrapper, {})
        self.assertEqual(len(calls), 2)
        # both tools receive an explicit output below the private checkout
        for call in calls:
            output = Path(call[call.index("--outDir") + 1])
            self.assertTrue(output.is_relative_to(scope.root / "rac"))
            self.assertFalse(output.is_relative_to(MODULE.SOURCE_REPO))
        self.assertIn(str(MODULE.SOURCE_REPO / "apps/server/tsconfig.json"), calls[0])
        self.assertIn(str(MODULE.SOURCE_REPO / "apps/web"), calls[1])

    def test_browser_report_must_prove_untrusted_preview_and_zero_effects(self):
        """Reject partial hook inventories or any turn, model or trust effect."""
        with tempfile.TemporaryDirectory() as directory:
            scope = fake_scope(Path(directory))
            paths = SimpleNamespace(home=scope.subpaths["home"], codex_home=scope.subpaths["codexHome"],
                                    workspace=scope.subpaths["workspace"], tmp=scope.subpaths["tmp"])
            report = {
                "schema": MODULE.BROWSER_SCHEMA, "authenticated": True, "visibleAgentCount": 0,
                "hookPreview": {"count": 10, "pluginCount": 9, "sessionFlagCount": 1,
                                "allUntrusted": True, "digest": "sha256:" + "b" * 64},
                "trustWrites": 0, "threadStartRequests": 0, "turnStartRequests": 0, "modelRequests": 0,
            }
            with mock.patch.object(MODULE, "browser_environment", return_value={}), \
                 mock.patch.object(MODULE, "run_bounded", return_value=json.dumps(report).encode()):
                observed = MODULE.run_browser(scope, paths, "http://127.0.0.1:43123", scope.subpaths["auth"] / "product-password")
                self.assertEqual(observed["hookPreview"]["count"], 10)
                changed = {**report, "trustWrites": 1}
                MODULE.run_bounded.return_value = json.dumps(changed).encode()
                with self.assertRaisesRegex(MODULE.ProductHarnessFailure, "browser-product-check"):
                    MODULE.run_browser(scope, paths, "http://127.0.0.1:43123", scope.subpaths["auth"] / "product-password")

    def test_browser_driver_has_a_closed_mutation_allowlist(self):
        """Keep hook trust, launches, prompts and take-control outside H1."""
        source = (MODULE.SOURCE_REPO / "apps/web/e2e/stock-omx-product-browser.mjs").read_text()
        self.assertIn("new Set(['/api/auth/login', '/api/dashboard/ticket', '/api/launch/hooks/review'])", source)
        self.assertNotIn("fetch('/api/launch/hooks/trust'", source)
        self.assertNotIn("fetch('/api/agents/launch'", source)
        self.assertNotIn("fetch('/api/auth/take-control'", source)


if __name__ == "__main__":
    unittest.main()
