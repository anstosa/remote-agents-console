#!/usr/bin/env python3
"""collect bounded, non-authoritative codex conductor diagnostics on the host."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from contextlib import ExitStack, contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import stat
import subprocess
import sys
import time


BWRAP = "/usr/bin/bwrap"
PYTHON = "/usr/bin/python3"
NATIVE = "/runtime/codex"
AUTH_FIXTURE = "/probe/auth-probe.py"
SELF_FIXTURE = "/probe/qualify.py"
CONTEXT_FIXTURE = "/probe/context-probe.py"
HOST_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
FIXTURE_ENV = {
    **HOST_ENV, "HOME": "/fixture", "CODEX_HOME": "/fixture",
    "XDG_CONFIG_HOME": "/fixture/xdg-config", "XDG_CACHE_HOME": "/fixture/xdg-cache",
    "XDG_DATA_HOME": "/fixture/xdg-data", "TMPDIR": "/tmp"
}
MAX_NATIVE_BYTES = 1024 * 1024 * 1024
MAX_OUTPUT_BYTES = 32 * 1024
SCHEMA_ROOT = Path("/fixture/schema")
VERSION = re.compile(rb"codex-cli ([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?)\n?")
NET_NAMESPACE = re.compile(r"net:\[\d+\]")
SCHEMA_KEY = re.compile(r"[A-Za-z][A-Za-z0-9_/-]{0,127}")

REFRESH_FIELDS = ("manualBarrier", "manualApplied", "inlineBarrier", "inlineApplied", "sameTurn",
              "preInlineCurrent", "freshContextOnce", "staleContextAbsent", "stableRole", "untrustedPreserved", "noExtraUserMessage")
COLD_FIELDS = ("manualBarrier", "manualApplied", "inlineBarrier", "inlineApplied", "sameTurn",
              "preInlineCurrent", "freshContextOnce", "staleContextAbsent", "stableRole", "untrustedPreserved", "noExtraUserMessage",
              "coldBarrier", "coldAppliedBeforeResume", "coldSameConversation", "coldNoSyntheticTurn",
              "coldFreshContextOnce", "coldStaleContextAbsent", "coldStableRole", "coldUntrustedPreserved",
              "coldToolCatalog", "coldToolCallback", "coldFirstTurnCompleted")
HISTORICAL_FIELDS = ("historicalManualUntrusted", "historicalReplacedInline", "historicalNeverPrivileged", "historicalPreservedCold")


class ProbeError(RuntimeError):
    """only fixed diagnostic codes cross the output boundary."""


def identity(value: os.stat_result) -> tuple[int, ...]:
    """project stable file coordinates without disclosing paths."""
    return (value.st_dev, value.st_ino, value.st_mode, value.st_uid,
            value.st_size, value.st_nlink, value.st_mtime_ns, value.st_ctime_ns)


@contextmanager
def pinned_file(path: Path, invalid_reason: str):
    """open an exact regular file without following an alias or waiting on a pipe."""
    try:
        # reject aliases before opening the single selected file
        if not path.is_absolute() or path.resolve(strict=True) != path:
            raise ProbeError(invalid_reason)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except (OSError, RuntimeError, ValueError):
        raise ProbeError(invalid_reason) from None
    try:
        metadata = os.fstat(fd)
        # never bind a special file in the probe view
        if not stat.S_ISREG(metadata.st_mode):
            raise ProbeError(invalid_reason)
        yield fd, metadata
    finally:
        os.close(fd)


def require_current(path: Path, fd: int, expected: os.stat_result) -> None:
    """reject observations if the pinned binary or original path changed."""
    try:
        pinned = os.fstat(fd)
        selected = path.stat(follow_symlinks=False)
        # refuse both inode replacement and change to the same inode
        if path.resolve(strict=True) != path or identity(pinned) != identity(expected) or identity(selected) != identity(expected):
            raise ProbeError("native_identity_changed")
    except (OSError, RuntimeError, ValueError):
        raise ProbeError("native_identity_changed") from None


def binary_digest(path: Path, fd: int, metadata: os.stat_result) -> str:
    """hash the same bounded executable inode that will be mounted."""
    # install shims or privileged programs cannot stand in for native codex
    if (not os.access(path, os.X_OK) or metadata.st_mode & (stat.S_ISUID | stat.S_ISGID)
            or metadata.st_nlink != 1 or not 4 < metadata.st_size <= MAX_NATIVE_BYTES
            or os.pread(fd, 4, 0) != b"\x7fELF"):
        raise ProbeError("invalid_native_executable")
    digest = hashlib.sha256()
    # read no more than the observed length and preserve the descriptor offset
    for offset in range(0, metadata.st_size, 1024 * 1024):
        expected = min(1024 * 1024, metadata.st_size - offset)
        chunk = os.pread(fd, expected, offset)
        # a disappearing range invalidates the identity
        if len(chunk) != expected:
            raise ProbeError("native_identity_changed")
        digest.update(chunk)
    require_current(path, fd, metadata)
    return digest.hexdigest()


def bubblewrap_supported() -> bool:
    """admit only the fixed non-writable linux sandbox launcher."""
    try:
        launcher = Path(BWRAP)
        metadata = launcher.stat(follow_symlinks=False)
        return (sys.platform == "linux" and launcher.resolve(strict=True) == launcher
                and stat.S_ISREG(metadata.st_mode) and not metadata.st_mode & (stat.S_ISUID | stat.S_ISGID)
                and os.access(launcher, os.X_OK) and not os.access(launcher, os.W_OK))
    except (OSError, RuntimeError):
        return False


def sandbox_command(binary_fd: int, self_fd: int, auth_fd: int, command: tuple[str, ...], *, context_fd: int | None = None) -> list[str]:
    """build the fixed, host-network-free view with bounded disposable storage."""
    result = [
        BWRAP, "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
        "--ro-bind", "/usr", "/usr",
        "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--proc", "/proc", "--dev", "/dev",
        "--size", str(32 * 1024 * 1024), "--tmpfs", "/fixture",
        "--size", str(8 * 1024 * 1024), "--tmpfs", "/tmp",
        "--ro-bind-fd", str(binary_fd), NATIVE,
        "--ro-bind-fd", str(self_fd), SELF_FIXTURE,
        "--ro-bind-fd", str(auth_fd), AUTH_FIXTURE
    ]
    # only the context stage mounts its additional source
    if context_fd is not None:
        result.extend(["--ro-bind-fd", str(context_fd), CONTEXT_FIXTURE])
    # no caller environment or host account directory enters the fixture
    for key, value in FIXTURE_ENV.items():
        result.extend(["--setenv", key, value])
    return [*result, "--chdir", "/fixture", "--", *command]


def run_bounded(command: list[str], *, pass_fds: tuple[int, ...] = (),
                timeout: float = 20, output_limit: int = MAX_OUTPUT_BYTES,
                environment: dict[str, str] = HOST_ENV) -> bytes:
    """run one fixed process with bounded deadlines, pipes, and redacted errors."""
    try:
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, env=environment, pass_fds=pass_fds,
                                 start_new_session=True)
    except OSError:
        raise ProbeError("process_unavailable") from None
    with child, selectors.DefaultSelector() as ready:
        try:
            ready.register(child.stdout, selectors.EVENT_READ, True)
            ready.register(child.stderr, selectors.EVENT_READ, False)
            end = time.monotonic() + timeout
            output = bytearray()
            total = 0
            # bound both streams without ever publishing raw stderr
            while ready.get_map():
                events = ready.select(max(0, end - time.monotonic()))
                # pipe closure cannot turn a timeout into positive evidence
                if not events or time.monotonic() >= end:
                    raise ProbeError("process_timeout")
                # retire each pipe individually at eof
                for key, _mask in events:
                    chunk = os.read(key.fd, 4096)
                    # end this stream without affecting the other pipe
                    if not chunk:
                        ready.unregister(key.fileobj)
                        continue
                    total += len(chunk)
                    # an output flood invalidates the whole observation
                    if total > output_limit:
                        raise ProbeError("process_output_limit")
                    # only structured stdout reaches the parser
                    if key.data:
                        output.extend(chunk)
            try:
                code = child.wait(timeout=max(0, end - time.monotonic()))
            except subprocess.TimeoutExpired:
                raise ProbeError("process_timeout") from None
            # process diagnostics stay content-free
            if code != 0:
                raise ProbeError("process_failed")
            return bytes(output)
        finally:
            # retire only this child; outer bwrap tears down its private namespace
            if child.poll() is None:
                child.kill()


def json_object(raw: bytes, reason: str) -> dict:
    """require one json object and redact all decode diagnostics."""
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        raise ProbeError(reason) from None
    # a report must have the expected top-level shape
    if not isinstance(value, dict):
        raise ProbeError(reason)
    return value


def bounded_schema_names(values: object) -> list[str]:
    """accept only bounded api names and never raw schema text."""
    # reject unexpected free-text schema contents
    if (not isinstance(values, list) or len(values) > 128
            or any(not isinstance(item, str) or SCHEMA_KEY.fullmatch(item) is None for item in values)):
        raise ProbeError("invalid_schema_report")
    return sorted(set(values))


def schema_document(name: str) -> dict:
    """read one bounded document emitted by the exact installed binary."""
    with (SCHEMA_ROOT / name).open("rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    # bound the size of any individual reported schema
    if len(raw) > 1024 * 1024:
        raise ProbeError("invalid_schema_report")
    return json_object(raw, "invalid_schema_report")


def schema_probe() -> None:
    """export a small schema projection from inside the disposable namespace."""
    run_bounded([NATIVE, "app-server", "generate-json-schema", "--experimental", "--out", str(SCHEMA_ROOT)],
                timeout=15, environment=FIXTURE_ENV)
    start = schema_document("v2/ThreadStartParams.json")["properties"]
    resume = schema_document("v2/ThreadResumeParams.json")["properties"]
    turn = schema_document("v2/TurnStartParams.json")["properties"]
    compact = schema_document("v2/ThreadCompactStartParams.json")["properties"]
    methods = []
    # keep only explicit wire method names from generated request variants
    for request in schema_document("ServerRequest.json")["oneOf"]:
        methods.extend(request["properties"]["method"]["enum"])
    response = SCHEMA_ROOT / "ContextRefreshResponse.json"
    historical = response.is_file() and "historicalContext" in schema_document(response.name).get("properties", {})
    print(json.dumps({
        "threadRefreshHistorical": historical,
        "threadStartDynamicTools": "dynamicTools" in start,
        "threadResumeDynamicTools": "dynamicTools" in resume,
        "turnStartAdditionalContext": "additionalContext" in turn,
        "threadStartContextRefresh": "contextRefreshSource" in start,
        "threadResumeContextRefresh": "contextRefreshSource" in resume,
        "threadCompactParams": bounded_schema_names(list(compact)),
        "serverRequestMethods": bounded_schema_names(methods)
    }))


def schema_observation(raw: bytes) -> dict:
    """normalize the selected installed-runtime schema metadata."""
    value = json_object(raw, "invalid_schema_report")
    flags = ("threadStartDynamicTools", "threadResumeDynamicTools", "turnStartAdditionalContext")
    # validate the inner driver's output independently of its exit status
    if any(type(value.get(name)) is not bool for name in flags):
        raise ProbeError("invalid_schema_report")
    # absent candidate support keeps the stock diagnostic route unchanged
    refresh = value.get("threadStartContextRefresh", False)
    cold = value.get("threadResumeContextRefresh", False)
    historical = value.get("threadRefreshHistorical", False)
    if any(type(flag) is not bool for flag in (refresh, cold, historical)):
        raise ProbeError("invalid_schema_report")
    return {
        **{name: value[name] for name in flags},
        "threadStartContextRefresh": refresh,
        "threadResumeContextRefresh": cold,
        "threadRefreshHistorical": historical,
        "threadCompactParams": bounded_schema_names(value.get("threadCompactParams")),
        "serverRequestMethods": bounded_schema_names(value.get("serverRequestMethods"))
    }


def auth_observation(raw: bytes) -> dict:
    """accept only corroborated synthetic counters and discard arbitrary strings."""
    value = json_object(raw, "synthetic_report_invalid")
    scenarios = value.get("scenarios")
    detector = value.get("detectorControl")
    # synthetic rotation never certifies continuity with a real account
    if (value.get("probe") != "private-chatgpt-refresh" or value.get("status") not in ("passed", "failed", "incomplete")
            or type(detector) is not bool or not isinstance(scenarios, list) or len(scenarios) > 1):
        raise ProbeError("synthetic_report_invalid")
    checks = []
    counters = ("approvedRefreshes", "unexpectedRequests", "postRefreshRequests")
    # copy only a content-free subset of observed fixture results
    for scenario in scenarios:
        # name the candidate primitive rather than claiming an implemented holder or helper
        if (not isinstance(scenario, dict) or scenario.get("profile") != "private-file-auth-candidate"
                or type(scenario.get("persistedRotation")) is not bool
                or type(scenario.get("completedTurns")) is not int or not 0 <= scenario["completedTurns"] <= 2
                or any(type(scenario.get(field)) is not int or not 0 <= scenario[field] <= 128 for field in counters)):
            raise ProbeError("synthetic_report_invalid")
        checks.append({field: scenario[field] for field in ("profile", "persistedRotation", "completedTurns", *counters)})
    status = "incomplete"
    reason = "synthetic_refresh_unproved"
    # an operational detector must corroborate either terminal stage verdict
    if detector and checks:
        check = checks[0]
        # a known unexpected request always takes priority over successful rotation
        if check["unexpectedRequests"] > 0:
            status, reason = "failed", "synthetic_unexpected_egress"
        # both expiry and rejection must rotate and keep native turns completing
        elif (check["approvedRefreshes"] >= 2 and check["persistedRotation"]
              and check["postRefreshRequests"] >= 2 and check["completedTurns"] == 2):
            status, reason = "passed", "synthetic_refresh_rotated"
    # prose or a worker verdict cannot substitute for these observations
    if value["status"] != status:
        raise ProbeError("synthetic_report_invalid")
    return {"status": status, "reason": reason, "detectorControl": detector, "scenarios": checks}


def context_observation(raw: bytes) -> dict:
    """classify an exact synthetic trace without qualifying target compaction."""
    value = json_object(raw, "synthetic_context_report_invalid")
    observations = value.get("observations")
    fields = (
        "developerRole", "trustedContext", "untrustedContext", "manualAckBeforeCompletion",
        "manualCompletion", "nativeInlineCompletion", "persistedTurn", "steerAccepted",
        "contextOnlySteerRejected", "postCompactionSample", "freshPostInlineContext", "staleBeforeRefresh"
    )
    # no positive trace is sufficient to establish the required pre-sample barrier
    if (value.get("probe") != "native-context-compaction" or value.get("status") not in ("failed", "incomplete")
            or not isinstance(observations, dict) or any(type(observations.get(field)) is not bool for field in fields)):
        raise ProbeError("synthetic_context_report_invalid")
    checked = {field: observations[field] for field in fields}
    # refuse contradictory observations rather than treating either branch as evidence
    if ((checked["freshPostInlineContext"] and checked["staleBeforeRefresh"])
            or (checked["steerAccepted"] and checked["contextOnlySteerRejected"])):
        raise ProbeError("synthetic_context_report_invalid")
    stale = (checked["nativeInlineCompletion"] and checked["persistedTurn"] and checked["postCompactionSample"]
             and checked["staleBeforeRefresh"] and not checked["freshPostInlineContext"])
    # a failed verdict needs a stale exact same-turn sample after native compaction
    if stale != (value["status"] == "failed"):
        raise ProbeError("synthetic_context_report_invalid")
    return {
        "status": "failed" if stale else "incomplete",
        "reason": "synthetic_inline_stale_snapshot" if stale else "synthetic_inline_context_unproved",
        "observations": checked
    }


def refresh_observation(raw: bytes) -> dict:
    """accept a complete candidate trace without granting target hosting readiness."""
    value = json_object(raw, "synthetic_refresh_report_invalid")
    fields = REFRESH_FIELDS
    observations = value.get("observations")
    # every claimed invariant needs its own observed boolean
    if (value.get("probe") != "native-context-refresh" or not isinstance(observations, dict)
            or any(type(observations.get(field)) is not bool for field in fields)):
        raise ProbeError("synthetic_refresh_report_invalid")
    checked = {field: observations[field] for field in fields}
    status = "passed" if all(checked.values()) else "incomplete"
    # a worker verdict cannot substitute for missing model-wire or lifecycle evidence
    if value.get("status") != status:
        raise ProbeError("synthetic_refresh_report_invalid")
    return {"status": status, "reason": "synthetic_refresh_observed" if status == "passed" else "synthetic_refresh_unproved",
            "observations": checked}


def cold_observation(raw: bytes) -> dict:
    """validate the fresh native process and first resumed model sample independently."""
    value = json_object(raw, "synthetic_cold_report_invalid")
    fields = COLD_FIELDS
    observed = value.get("observations")
    # one missing or mistyped independent check prevents a passed cold verdict
    if (value.get("probe") != "native-context-cold-resume" or not isinstance(observed, dict)
            or any(type(observed.get(field)) is not bool for field in fields)):
        raise ProbeError("synthetic_cold_report_invalid")
    checked = {field: observed[field] for field in fields}
    status = "passed" if all(checked.values()) else "incomplete"
    # never trust a worker verdict that disagrees with the individual observations
    if value.get("status") != status:
        raise ProbeError("synthetic_cold_report_invalid")
    return {"status": status, "reason": "synthetic_cold_resume_observed" if status == "passed" else "synthetic_cold_resume_unproved",
            "observations": checked}


def historical_observation(raw: bytes) -> dict:
    """require classified historical replacement in addition to independent cold proof."""
    value = json_object(raw, "synthetic_historical_report_invalid")
    observed = value.get("observations")
    # a malformed observation map cannot be classified as any candidate success
    if not isinstance(observed, dict):
        raise ProbeError("synthetic_historical_report_invalid")
    # derive only the cold sub-verdict before validating the historical worker verdict
    cold_status = "passed" if all(observed.get(field) is True for field in COLD_FIELDS) else "incomplete"
    checked = cold_observation(json.dumps({**value, "probe": "native-context-cold-resume", "status": cold_status}).encode())
    fields = HISTORICAL_FIELDS
    # historical flags cannot be coerced from strings or inferred from context acknowledgement
    if (value.get("probe") != "native-context-historical" or not isinstance(observed, dict)
            or any(type(observed.get(field)) is not bool for field in fields)):
        raise ProbeError("synthetic_historical_report_invalid")
    projected = {**checked["observations"], **{field: observed[field] for field in fields}}
    status = "passed" if all(projected.values()) else "incomplete"
    # forged overall success must not override a missing source-classification invariant
    if value.get("status") != status:
        raise ProbeError("synthetic_historical_report_invalid")
    return {"status": status, "reason": "synthetic_historical_restore_observed" if status == "passed" else "synthetic_historical_restore_unproved",
            "observations": projected}


def initial_report() -> dict:
    """state the diagnostic scope and all untested qualification gates."""
    return {
        "schema": "rac-codex-conductor-diagnostic/v1",
        "scope": "direct-host-synthetic-only",
        "canEnableConductor": False,
        "outcome": "incomplete",
        "reason": "target_qualification_unproved",
        "stages": {name: {"status": "not_run"} for name in (
            "version", "protocolSchema", "syntheticAuth", "syntheticCompaction", "syntheticColdResume", "syntheticHistoricalContext", "targetHolder",
            "effectiveSandbox", "accountContinuity", "toolChannel", "commandWatches", "compaction"
        )}
    }


def qualify(raw_path: str, env: Mapping[str, str]) -> dict:
    """collect bounded evidence or return a specific fail-closed stop."""
    report = initial_report()
    # a direct test of the container cannot stand in for its host bridge
    if "RAC_HOST_TMUX_DIR" in env:
        return {**report, "reason": "run_on_target_host"}
    path = Path(raw_path)
    # preserve the literal selector rather than normalizing aliases away
    if not path.is_absolute() or str(path) != raw_path:
        return {**report, "reason": "invalid_native_executable"}
    stage = None
    try:
        with ExitStack() as owned:
            binary_fd, binary_info = owned.enter_context(pinned_file(path, "invalid_native_executable"))
            digest = binary_digest(path, binary_fd, binary_info)
            # never start a candidate outside the fixed installed namespace boundary
            if not bubblewrap_supported():
                raise ProbeError("isolated_launcher_unavailable")
            outer_net = os.readlink("/proc/self/ns/net")
            # the helper requires an independent host namespace comparison
            if NET_NAMESPACE.fullmatch(outer_net) is None:
                raise ProbeError("isolated_launcher_unavailable")
            source = Path(__file__).resolve(strict=True)
            self_fd, _self_info = owned.enter_context(pinned_file(source, "probe_source_unavailable"))
            auth_fd, _auth_info = owned.enter_context(pinned_file(
                source.with_name("codex-conductor-auth-probe.py"), "probe_source_unavailable"
            ))
            fds = (binary_fd, self_fd, auth_fd)

            def probe(command: tuple[str, ...], timeout: float = 20, *, context_fd: int | None = None) -> bytes:
                """run the same pinned executable in a fresh sandbox for each stage."""
                require_current(path, binary_fd, binary_info)
                try:
                    invocation_fds = fds if context_fd is None else (*fds, context_fd)
                    return run_bounded(sandbox_command(*fds, command, context_fd=context_fd), pass_fds=invocation_fds, timeout=timeout)
                finally:
                    require_current(path, binary_fd, binary_info)

            stage = "version"
            version = VERSION.fullmatch(probe((NATIVE, "--version")))
            # verify observed identity rather than assuming the chosen executable is codex
            if version is None:
                raise ProbeError("invalid_native_version")
            report["native"] = {"version": version[1].decode("ascii"), "sha256": digest}
            report["stages"][stage] = {"status": "passed"}
            stage = "protocolSchema"
            metadata = schema_observation(probe((
                PYTHON, "-I", "-B", "-c",
                f"import runpy; runpy.run_path({SELF_FIXTURE!r})['schema_probe']()"
            )))
            # missing required wire fields falsify this chosen implementation path
            supported = (metadata["threadStartDynamicTools"] and metadata["turnStartAdditionalContext"]
                         and "threadId" in metadata["threadCompactParams"]
                         and "item/tool/call" in metadata["serverRequestMethods"])
            report["stages"][stage] = {"status": "passed" if supported else "failed", "metadata": metadata}
            # stop before auth when this installed schema cannot support the chosen path
            if not supported:
                return {**report, "outcome": "no-go", "reason": "required_schema_fields_missing"}
            def fixture(name: str, program: str, observe: Callable[[bytes], dict], source_name: str | None = None,
                        extra: tuple[str, ...] = ()) -> dict:
                """run independent credential and context fixtures without sharing state."""
                try:
                    context_fd = None
                    # only the local context driver adds another pinned script
                    if source_name is not None:
                        context_fd, _info = owned.enter_context(pinned_file(source.with_name(source_name), "probe_source_unavailable"))
                    result = observe(probe((
                        PYTHON, "-I", "-B", program, "--codex", NATIVE, "--root", "/fixture",
                        "--outer-net-namespace", outer_net, *extra
                    ), timeout=65, context_fd=context_fd))
                except (OSError, ValueError, RuntimeError) as error:
                    reason = str(error) if isinstance(error, ProbeError) else "qualification_unavailable"
                    # changing the common executable invalidates both candidate runs
                    if reason == "native_identity_changed":
                        raise
                    result = {"status": "incomplete", "reason": reason}
                report["stages"][name] = result
                return result

            auth = fixture("syntheticAuth", AUTH_FIXTURE, auth_observation)
            refresh = (metadata["threadStartContextRefresh"]
                       and "thread/contextRefresh/request" in metadata["serverRequestMethods"])
            context = fixture("syntheticCompaction", CONTEXT_FIXTURE,
                              refresh_observation if refresh else context_observation, "codex-conductor-context-probe.py",
                              ("--context-refresh",) if refresh else ())
            cold = None
            # only a runtime declaring the opt-in resume field enters the cold fixture
            if refresh and metadata["threadResumeContextRefresh"]:
                cold = fixture("syntheticColdResume", CONTEXT_FIXTURE, cold_observation,
                               "codex-conductor-context-probe.py", ("--context-refresh", "--cold-resume"))
            historical = None
            # unknown or absent response capability never selects the extended fixture by version
            if cold is not None and metadata["threadRefreshHistorical"]:
                historical = fixture("syntheticHistoricalContext", CONTEXT_FIXTURE, historical_observation,
                                     "codex-conductor-context-probe.py", ("--context-refresh", "--cold-resume", "--historical-context"))
            results = [result for result in (auth, context, cold, historical) if result is not None]
            # either corroborated failure is a no-go and never a readiness receipt
            for result in results:
                # preserve both stage outcomes even when one fails
                if result["status"] == "failed":
                    return {**report, "outcome": "no-go", "reason": result["reason"]}
            # identify the earliest inconclusive fixture without claiming target parity
            for result in results:
                # a bounded context trace still leaves the target unproved
                if result["status"] == "incomplete" and result["reason"] != "synthetic_inline_context_unproved":
                    return {**report, "reason": result["reason"]}
            return report
    except (OSError, ValueError, RuntimeError) as error:
        reason = str(error) if isinstance(error, ProbeError) else "qualification_unavailable"
        # a changed binary invalidates all preceding observations
        if reason == "native_identity_changed":
            return {**initial_report(), "reason": reason}
        # retain trusted observations from earlier stages only
        if stage is not None:
            report["stages"][stage] = {"status": "incomplete", "reason": reason}
        return {**report, "reason": reason}


def main(args: list[str] | None = None) -> int:
    """print one sanitized diagnostic without taking runtime authority."""
    args = sys.argv[1:] if args is None else args
    # avoid echoing unrecognized arguments or supplied paths
    if len(args) != 2 or args[0] != "--codex":
        report = {**initial_report(), "reason": "invalid_arguments"}
    else:
        report = qualify(args[1], os.environ)
    print(json.dumps(report, separators=(",", ":")))
    return 1 if report["outcome"] == "no-go" else 2


# only the public entrypoint parses arbitrary arguments
if __name__ == "__main__":
    raise SystemExit(main())
