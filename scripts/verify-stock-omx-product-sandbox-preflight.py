#!/usr/bin/env python3
"""Classify harmless stock native sandbox feasibility without model or policy changes."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCHEMA = "rac-stock-omx-product-sandbox-preflight/v1"
MARKER = b"RAC_NATIVE_SANDBOX_PREFLIGHT\n"


def classify_output(raw):
    """Keep only bounded content-free native setup or file-read error categories."""
    value = raw.decode("utf-8", errors="replace").lower()
    labels = {
        "permissionDenied": ("permission denied", "access denied", "operation not permitted"),
        "sandboxSetup": ("sandbox setup", "sandbox initialization", "failed to initialize sandbox", "failed to launch sandbox", "failed to run sandbox", "failed to start sandbox", "sandbox error", "sandbox failed"),
        "namespaceFailure": ("namespace failed", "namespace: operation not permitted", "creating new namespace", "unshare failed"),
        "bubblewrapFailure": ("bwrap:", "bubblewrap:"),
        "missingFile": ("no such file", "file not found", "not a directory"),
    }
    return {name: any(needle in value for needle in needles) for name, needles in labels.items()}


def run_fixed(scope, paths, wrapper, h1, argv, expected):
    """Execute only one caller-selected compiled-in benign diagnostic under native sandbox."""
    env = h1.fixed_environment(scope, paths)
    process = subprocess.Popen(argv, cwd=scope.subpaths["workspace"], env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True, start_new_session=True)
    stdout = wrapper.BoundedCollector(process.stdout, limit=64 * 1024)
    stderr = wrapper.BoundedCollector(process.stderr, limit=64 * 1024)
    timed_out = False
    try:
        # only machine execution is bounded; there is no human or approval response here
        process.wait(timeout=30)
    except subprocess.TimeoutExpired:
        timed_out = True
        process.terminate()
        process.wait(timeout=5)
    out, out_overflow = stdout.finish()
    err, err_overflow = stderr.finish()
    h1.require(not out_overflow and not err_overflow, "sandbox-preflight-output-bound")
    return {"exitCode": process.returncode, "timedOut": timed_out,
            "expectedOutput": expected(out), "classification": classify_output(out + b"\n" + err)}


def stage_marker(path, scope, h1):
    """Create one fixed harmless private file, never a host or production path."""
    h1.require(path.is_relative_to(scope.root) and path.parent.resolve() == path.parent, "sandbox-preflight-marker-root")
    with path.open("xb") as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(MARKER)
    h1.private_file(path)


def main():
    """Use the exact previously approved private profile and installed stock CLI."""
    from importlib.util import module_from_spec, spec_from_file_location
    spec = spec_from_file_location("sandbox_preflight_activation", Path(__file__).with_name("verify-stock-omx-product-activation.py"))
    activation = module_from_spec(spec)
    sys.modules[spec.name] = activation
    spec.loader.exec_module(activation)
    h1 = activation.load_script("sandbox_preflight_h1", "verify-stock-omx-product-harness.py")
    bootstrap = activation.load_script("sandbox_preflight_bootstrap", "verify-stock-omx-bootstrap.py")
    profile = activation.load_script("sandbox_preflight_profile", "verify-stock-omx-product-profile.py")
    wrapper = bootstrap.load_wrapper()
    try:
        args = activation.parse_args()
        h1.require(args.approved_review_digest == activation.APPROVED_REVIEW_DIGEST
                   and os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1"
                   and os.environ.get("RAC_STOCK_PRODUCT_PROXY") is None, "sandbox-preflight-scope")
        scope = wrapper.validate_scope(args)
        h1.require(scope.root == activation.FIXED_ROOT and scope.provenance.readonly, "sandbox-preflight-scope")
        activation.require_sources_readonly(h1, wrapper)
        h1.require(wrapper.path_is_readonly(Path(__file__)), "sandbox-preflight-source")
        home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
        paths = wrapper.CandidatePaths("stock-product-activation", home, codex, workspace, state, tmp, None, None, {})
        baseline = bootstrap.private_process_census(wrapper)
        bootstrap.validate_activation_notice(scope, wrapper, activation.APPROVED_REVIEW_DIGEST)
        hooks, expected_hooks, credentials = activation.stage_approved_profile(scope, paths, wrapper, bootstrap, profile, h1)
        config_before = h1.sha256_file(codex / "config.toml")
        cli = str(scope.provenance.codex_entrypoint)
        # discover the actual installed host-selected native sandbox invocation, not a version allowlist
        help_result = run_fixed(scope, paths, wrapper, h1, [cli, "sandbox", "--help"],
                                lambda output: b"Usage:" in output and b"sandbox" in output.lower())
        h1.require(help_result["exitCode"] == 0 and help_result["expectedOutput"] is True, "sandbox-preflight-cli-capability")
        # no permission profile, policy, network, approval or environment override is supplied
        pwd = run_fixed(scope, paths, wrapper, h1, [cli, "sandbox", "--", "/usr/bin/pwd"],
                        lambda output: output == str(workspace).encode() + b"\n")
        results = {"nativeSandboxLaunch": pwd}
        if pwd["exitCode"] == 0 and pwd["expectedOutput"]:
            private_file = workspace / "qualification-sandbox-marker.txt"
            stage_marker(private_file, scope, h1)
            results["workspaceRead"] = run_fixed(scope, paths, wrapper, h1, [cli, "sandbox", "--", "/usr/bin/cat", str(private_file)],
                                                  lambda output: output == MARKER)
            # test the exact shared-checkout staging location only if native workspace reads are live
            if results["workspaceRead"]["exitCode"] == 0 and results["workspaceRead"]["expectedOutput"]:
                shared = scope.root / "rac/node_modules/.remote-agent-console/attachments/sandbox-preflight"
                shared.mkdir(mode=0o700, parents=True, exist_ok=False)
                h1.require(shared.resolve() == shared, "sandbox-preflight-shared-root")
                marker = shared / "qualification-marker.txt"
                stage_marker(marker, scope, h1)
                results["sharedAttachmentRead"] = run_fixed(scope, paths, wrapper, h1, [cli, "sandbox", "--", "/usr/bin/cat", str(marker)],
                                                             lambda output: output == MARKER)
        h1.require(h1.sha256_file(codex / "config.toml") == config_before and bootstrap.validate_review_has_no_credentials(codex) == credentials, "sandbox-preflight-profile-changed")
        remaining = bootstrap.verify_private_process_cleanup(wrapper, baseline)
        h1.require(remaining == 0, "sandbox-preflight-process-cleanup")
        wrapper.revalidate_source_digests(scope.provenance)
        feasible = len(results) == 3 and all(result["exitCode"] == 0 and result["expectedOutput"] is True for result in results.values())
        print(json.dumps({"schema": SCHEMA, "status": "complete" if feasible else "sandbox-unavailable",
                          "approvedReviewDigest": activation.APPROVED_REVIEW_DIGEST, "stockCli": True,
                          "nativeSandboxFeasible": feasible, "configuredPolicyOverrides": 0,
                          "modelRequests": 0, "credentials": credentials, "trustWrites": 0,
                          "containedQualificationScope": True, "results": results,
                          "cleanup": {"remainingPrivatePostBaselineProcesses": remaining}, "quarantineCount": 0}, sort_keys=True), flush=True)
        # a sandbox-unavailable result is a completed classification, never an admission pass
        return 0
    except Exception as error:
        gate = getattr(error, "gate", None)
        label = gate if isinstance(gate, str) and len(gate) <= 128 else "sandbox-preflight-diagnostic"
        print(f"stock native sandbox preflight failed: {label}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
