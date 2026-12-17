#!/usr/bin/env python3
"""Inspect the selected native package without loading any installation credential."""

from contextlib import ExitStack
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys


FILES = (
    "qualify-codex-conductor.py", "codex-conductor-auth-probe.py", "codex-conductor-context-probe.py",
    "codex-conductor-sandbox-probe.py", "codex-conductor-codemode-probe.py", "codex-conductor-question-probe.py",
    "codex-conductor-watch-probe.py",
)
STAGES = ("version", "protocolSchema", "syntheticAuth", "syntheticCompaction", "syntheticColdResume", "syntheticHistoricalContext")
TARGET = ("targetHolder", "effectiveSandbox", "accountContinuity", "toolChannel", "commandWatches", "compaction")
HERE = Path(__file__).resolve(strict=True).parent


def require(condition):
    """No partial pass can release a real credential."""
    if not condition:
        raise RuntimeError("synthetic target unavailable")


def load(name, file):
    """Import only packaged materialized siblings, never ambient modules."""
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    require(spec is not None and spec.loader is not None)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def digest(value):
    """Retain only a compact commitment to actual isolated fixture facts."""
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def positive_map(value, names):
    """Check positive detectors rather than a fixture's headline verdict alone."""
    return isinstance(value, dict) and all(value.get(name) is True for name in names)


def run(native, helper, native_sha, helper_sha):
    """Run fixed, isolated probe fixtures against the same verified package."""
    q = load("rac_target_qualify", FILES[0])
    sandbox = load("rac_target_sandbox", FILES[3])
    code = load("rac_target_codemode", FILES[4])
    question = load("rac_target_question", FILES[5])
    watch = load("rac_target_watch", FILES[6])
    outer = os.readlink("/proc/self/ns/net")
    require(q.bubblewrap_supported() and q.NET_NAMESPACE.fullmatch(outer))
    with ExitStack() as pins:
        native_fd, native_info = pins.enter_context(q.pinned_file(native, "invalid_native_executable"))
        helper_fd, helper_info = pins.enter_context(q.pinned_file(helper, "invalid_native_executable"))
        qfd, _ = pins.enter_context(q.pinned_file(HERE / FILES[0], "probe_source_unavailable"))
        afd, _ = pins.enter_context(q.pinned_file(HERE / FILES[1], "probe_source_unavailable"))
        require(q.binary_digest(native, native_fd, native_info) == native_sha)
        require(q.binary_digest(helper, helper_fd, helper_info) == helper_sha)

        def current():
            """Reject even a same-path changed package between the fixed observations."""
            q.require_current(native, native_fd, native_info)
            q.require_current(helper, helper_fd, helper_info)

        top = q.qualify(str(native), {})
        current()
        require(top["native"]["sha256"] == native_sha and top["canEnableConductor"] is False
                and top["outcome"] == "incomplete" and top["reason"] == "target_qualification_unproved"
                and all(top["stages"][name]["status"] == "passed" for name in STAGES)
                and all(top["stages"][name]["status"] == "not_run" for name in TARGET)
                and top["stages"]["syntheticAuth"]["detectorControl"] is True)
        fds = (native_fd, qfd, afd)
        raw = q.run_bounded(q.sandbox_command(*fds, (
            q.PYTHON, "-I", "-S", "-B", q.AUTH_FIXTURE, "--codex", q.NATIVE, "--root", "/fixture",
            "--outer-net-namespace", outer, "--credential-fd", "--concurrent-managers",
        )), pass_fds=fds, timeout=95)
        current()
        fd_auth = q.json_object(raw, "synthetic_report_invalid")
        require(fd_auth.get("probe") == "private-chatgpt-refresh" and fd_auth.get("status") == "passed"
                and fd_auth.get("detectorControl") is True and len(fd_auth["scenarios"]) == 2)
        first, shared = fd_auth["scenarios"]
        require(first.get("profile") == "inherited-file-auth-candidate" and first.get("unexpectedRequests") == 0
                and first.get("approvedRefreshes") == 2 and first.get("completedTurns") == 2
                and positive_map(first, ("applicationEgressDescriptorConsumed", "directoryProjection", "atomicFileReplacement",
                                         "persistedRotation", "sameAccountReadback")))
        require(shared.get("profile") == "shared-inherited-file-auth-candidate" and shared.get("approvedRefreshAttempts") == 1
                and shared.get("approvedRefreshes") == 1 and shared.get("unexpectedRequests") == 0
                and shared.get("rejectedSingleUseAttempts") == 0 and shared.get("unauthenticatedApprovedRouteRequests") == 0
                and shared.get("firstTurnsCompleted") == 2 and shared.get("continuingTurnsCompleted") == 2
                and positive_map(shared, ("distinctManagers", "firstExchangeOverlapObserved", "persistedRotation", "atomicFileReplacement",
                                          "sameAccountReadback", "bothManagersSampledContinuingTurn")))
        direct = sandbox.qualify(str(native), True)
        current()
        code_mode = code.outer(str(native), str(helper), True)
        current()
        questions = question.qualify(str(native), str(helper), True)
        current()
        watches = watch.qualify(str(native))
        current()
        for result in (direct, code_mode, questions, watches):
            require(result.get("status") == "passed" and result.get("canEnableConductor") is False and result.get("binarySha256") == native_sha)
        require(code_mode.get("helperSha256") == helper_sha and questions.get("helperSha256") == helper_sha)
        for result in (direct, code_mode):
            require(positive_map(result.get("observations"), ("privateFixture", "nativeCredentialFdAdopted", "fileCredentialFdDenied",
                           "shellCredentialFdDenied", "shellDirectNetworkDenied", "shellNetworkAllowed", "shellNetworkDenied",
                           "shellWriteAllowed", "shellWriteDenied")))
        require(positive_map(code_mode.get("observations"), ("codeModeCredentialFdNotInherited", "missingHelperNoToolEffects",
                        "grpcStdioHelper", "pinnedNativeHelper")))
        require(set(questions.get("routes", {})) == {"direct", "codeMode"})
        for route in questions["routes"].values():
            require(positive_map(route.get("observations"), ("noNativeDeadline", "readonlyWhilePending", "sameTurnWaited",
                            "explicitFixtureAnswer", "callbackResolved", "answerOnlyInCorrelatedToolOutput")))
        require(positive_map(watches.get("observations"), ("authStoreAndFdAbsent", "exactOriginCancellation",
                        "namedProfileStreamAndExit", "wrongProfileNoEffect")))
        start = Path("/proc/self/stat").read_text().rsplit(") ", 1)[-1].split()[19]
        return {
            "schema": "rac-codex-conductor-target-synthetic/v1",
            "canEnableConductor": False,
            "runnerPid": os.getpid(),
            "runnerStartTime": start,
            "outerNetworkNamespace": outer,
            "nativeSha256": native_sha,
            "helperSha256": helper_sha,
            "stageSha256": {"versionSchemaAuthContext": digest(top), "credentialFdContention": digest(fd_auth),
                            "directSandbox": digest(direct), "codeModeSandbox": digest(code_mode),
                            "questions": digest(questions), "watches": digest(watches)},
        }


if __name__ == "__main__":
    # this entry belongs only to the fixed sealed host source and receives no real account or fd
    try:
        require(len(sys.argv) == 5 and set(os.environ).issubset({"PATH", "LANG", "HOME", "TMPDIR"}))
        result = run(Path(sys.argv[1]), Path(sys.argv[2]), *sys.argv[3:])
        print(json.dumps(result, separators=(",", ":")), flush=True)
    except Exception:
        # neither script errors nor any fixture bytes reach an operator-facing log
        raise SystemExit(2) from None
