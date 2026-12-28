#!/usr/bin/env python3
"""Classify stock OMX direct-wrapper app-server transports without model turns."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import urlsplit

SCOPE_SCHEMA = "rac-stock-omx-probe-scope/v1"
READY_SCHEMA = "rac-disposable-ready/v1"
AUTH_SCHEMA = "rac-disposable-auth/v1"
REPORT_SCHEMA = "rac-stock-omx-wrapper-report/v1"
AUDITED_CODEX_VERSION = "0.174.0"
AUDITED_CODEX_NATIVE_SHA256 = "3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f"
SUBPATH_KEYS = (
    "home",
    "codexHome",
    "workspace",
    "omxState",
    "racData",
    "auth",
    "sessions",
    "answers",
    "holders",
    "listeners",
    "logs",
    "evidence",
    "browser",
    "tmp",
)
NAMESPACE_KEYS = ("pid", "net", "mnt", "ipc")
MAX_SCOPE_BYTES = 64 * 1024
MAX_PROTOCOL_LINE_BYTES = 4 * 1024 * 1024
MAX_PROTOCOL_BYTES = 16 * 1024 * 1024
MAX_DIAGNOSTIC_BYTES = 2 * 1024 * 1024
MIN_HOST_FREE_BYTES = 1024 * 1024 * 1024
ACTIVE_LIMIT_BYTES = 384 * 1024 * 1024
LOG_EVIDENCE_LIMIT_BYTES = 64 * 1024 * 1024
QUARANTINE_LIMIT_BYTES = 64 * 1024 * 1024
TOTAL_LIMIT_BYTES = 512 * 1024 * 1024
RETAINED_EVIDENCE_LIMIT_BYTES = 16 * 1024 * 1024
RPC_TIMEOUT_SECONDS = 10.0
PROCESS_START_TIMEOUT_SECONDS = 12.0
SHUTDOWN_TIMEOUT_SECONDS = 12.0
SCOPE_MAX_LIFETIME_MS = 15 * 60 * 1000
SOCKET_PATH_LIMIT_BYTES = 100


class ProbeFailure(RuntimeError):
    """Report a bounded candidate contradiction or missing proof."""

    def __init__(self, disposition: str, gate: str, reason: str) -> None:
        """Initialize one fail-closed candidate result."""
        super().__init__(reason)
        self.disposition = disposition
        self.gate = gate
        self.reason = reason


class HarnessFailure(RuntimeError):
    """Report an invalid disposable harness before a stock launch."""


@dataclass(frozen=True)
class FileIdentity:
    """Identify one filesystem object without trusting its path alone."""

    dev: int
    ino: int
    mode: int
    uid: int


@dataclass(frozen=True)
class ProcessBirth:
    """Bind one Linux PID to its boot-qualified process birth."""

    pid: int
    ppid: int
    pgrp: int
    session: int
    start_ticks: int
    boot_id: str
    exe_identity: FileIdentity
    exe_path: str
    argv: tuple[str, ...]


@dataclass(frozen=True)
class StockProvenance:
    """Hold the exact read-only stock distribution closure under test."""

    omx_entrypoint: Path
    omx_realpath: Path
    omx_package_root: Path
    omx_version: str
    codex_entrypoint: Path
    codex_realpath: Path
    codex_package_root: Path
    codex_version: str
    codex_native_realpath: Path
    node_entrypoint: Path
    source_digests: Mapping[str, str]
    readonly: bool


@dataclass(frozen=True)
class ValidatedScope:
    """Hold one independently validated private disposable scope."""

    root: Path
    receipt_path: Path
    nonce: str
    instance_id: str
    subpaths: Mapping[str, Path]
    receipt: Mapping[str, Any]
    provenance: StockProvenance


@dataclass(frozen=True)
class CandidatePaths:
    """Hold exact disposable paths created for one candidate."""

    token: str
    home: Path
    codex_home: Path
    workspace: Path
    omx_state: Path
    tmp: Path
    listener_dir: Path | None
    socket_path: Path | None
    identities: Mapping[Path, FileIdentity]


def require(condition: bool, message: str) -> None:
    """Raise a harness failure when a required invariant is false."""
    # fail closed on every harness ambiguity
    if not condition:
        raise HarnessFailure(message)


def candidate_require(condition: bool, disposition: str, gate: str, message: str) -> None:
    """Raise a classified candidate failure when a gate is false."""
    # classify instead of converting a route failure into harness success
    if not condition:
        raise ProbeFailure(disposition, gate, message)


def parse_args() -> argparse.Namespace:
    """Parse the closed probe interface without arbitrary launch passthrough."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture-root", required=True)
    parser.add_argument("--scope-receipt", required=True)
    parser.add_argument("--omx-bin", required=True)
    parser.add_argument("--codex-bin", required=True)
    parser.add_argument("--classify-all", action="store_true")
    parser.add_argument("--no-model", action="store_true")
    parser.add_argument("--actual-disposable", action="store_true")
    return parser.parse_args()


def read_limited_json(path: Path, limit: int = MAX_SCOPE_BYTES) -> dict[str, Any]:
    """Read one exact regular JSON object within a fixed byte ceiling."""
    metadata = path.lstat()
    require(stat.S_ISREG(metadata.st_mode), f"JSON receipt is not a regular file: {path}")
    require(not stat.S_ISLNK(metadata.st_mode), f"JSON receipt is a symlink: {path}")
    require(metadata.st_size <= limit, f"JSON receipt exceeds {limit} bytes: {path}")
    raw = path.read_bytes()
    # reject growth between the metadata check and read
    require(len(raw) <= limit, f"JSON receipt grew beyond {limit} bytes: {path}")
    try:
        value = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise HarnessFailure(f"JSON receipt is invalid at {path}: {error}") from error
    require(isinstance(value, dict), f"JSON receipt is not an object: {path}")
    return value


def canonical_existing_directory(path: Path, label: str) -> Path:
    """Resolve and validate one existing owned private directory."""
    metadata = path.lstat()
    require(stat.S_ISDIR(metadata.st_mode), f"{label} is not a directory: {path}")
    require(not stat.S_ISLNK(metadata.st_mode), f"{label} is a symlink: {path}")
    require(metadata.st_uid == os.getuid(), f"{label} has the wrong owner: {path}")
    require(stat.S_IMODE(metadata.st_mode) == 0o700, f"{label} is not mode 0700: {path}")
    resolved = path.resolve(strict=True)
    require(resolved == path.absolute(), f"{label} is not canonical: {path}")
    return resolved


def is_within(path: Path, root: Path) -> bool:
    """Return whether one canonical path is strictly below a canonical root."""
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return path != root


def file_identity(path: Path, follow_symlinks: bool = True) -> FileIdentity:
    """Capture one exact filesystem identity."""
    metadata = path.stat() if follow_symlinks else path.lstat()
    return FileIdentity(metadata.st_dev, metadata.st_ino, metadata.st_mode, metadata.st_uid)


def same_file_identity(path: Path, expected: FileIdentity) -> bool:
    """Return whether an existing path still names one exact object."""
    try:
        observed = file_identity(path)
    except FileNotFoundError:
        return False
    return observed == expected


def sha256_file(path: Path) -> str:
    """Hash one regular source file without following mutable content later."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        # stream large native executables without allocating their size
        while True:
            block = handle.read(1024 * 1024)
            # stop only at the exact end of file
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def package_metadata(package_root: Path, expected_name: str) -> tuple[str, Path]:
    """Validate exact npm package identity and return its version and manifest."""
    manifest_path = package_root / "package.json"
    manifest = read_limited_json(manifest_path, 1024 * 1024)
    require(manifest.get("name") == expected_name, f"unexpected package name at {manifest_path}")
    version = manifest.get("version")
    require(isinstance(version, str) and bool(version), f"package version is missing at {manifest_path}")
    return version, manifest_path


def derive_package_root(realpath: Path, expected_name: str) -> Path:
    """Find the nearest exact npm package root for one entrypoint."""
    # walk only lexical ancestors of the source-proved realpath
    for candidate in (realpath.parent, *realpath.parents):
        manifest = candidate / "package.json"
        # ignore ancestors without npm metadata
        if not manifest.is_file():
            continue
        try:
            parsed = read_limited_json(manifest, 1024 * 1024)
        except HarnessFailure:
            continue
        # accept only the expected package identity
        if parsed.get("name") == expected_name:
            return candidate.resolve(strict=True)
    raise HarnessFailure(f"could not derive {expected_name} package root from {realpath}")


def derive_codex_native(codex_root: Path) -> Path:
    """Resolve the one supported stock Codex native executable for this platform."""
    require(sys.platform == "linux", "the disposable OMX probe currently requires Linux")
    machine = os.uname().machine
    target_map = {
        "x86_64": ("codex-linux-x64", "x86_64-unknown-linux-musl"),
        "aarch64": ("codex-linux-arm64", "aarch64-unknown-linux-musl"),
    }
    require(machine in target_map, f"unsupported Codex native architecture: {machine}")
    package_name, target = target_map[machine]
    native = (
        codex_root
        / "node_modules"
        / "@openai"
        / package_name
        / "vendor"
        / target
        / "bin"
        / "codex"
    ).resolve(strict=True)
    require(native.is_file() and os.access(native, os.X_OK), f"Codex native executable is invalid: {native}")
    return native


def path_is_readonly(path: Path) -> bool:
    """Return whether the containing filesystem is mounted read-only."""
    flags = os.statvfs(path).f_flag
    return bool(flags & getattr(os, "ST_RDONLY", 1))


def validate_stock_provenance(
    receipt: Mapping[str, Any], omx_argument: Path, codex_argument: Path
) -> StockProvenance:
    """Validate exact stock entrypoints, packages, native binary, and source closure."""
    stock = receipt.get("stock")
    require(isinstance(stock, dict), "scope receipt omitted stock provenance")
    omx_entrypoint = omx_argument.absolute()
    codex_entrypoint = codex_argument.absolute()
    require(str(omx_entrypoint) == stock.get("omxEntrypoint"), "OMX argument differs from scope receipt")
    require(str(codex_entrypoint) == stock.get("codexEntrypoint"), "Codex argument differs from scope receipt")
    require(omx_entrypoint.exists() and os.access(omx_entrypoint, os.X_OK), "OMX entrypoint is not executable")
    require(codex_entrypoint.exists() and os.access(codex_entrypoint, os.X_OK), "Codex entrypoint is not executable")
    omx_realpath = omx_entrypoint.resolve(strict=True)
    codex_realpath = codex_entrypoint.resolve(strict=True)
    require(str(omx_realpath) == stock.get("omxRealpath"), "OMX realpath differs from scope receipt")
    require(str(codex_realpath) == stock.get("codexRealpath"), "Codex realpath differs from scope receipt")
    omx_root = derive_package_root(omx_realpath, "oh-my-codex")
    codex_root = derive_package_root(codex_realpath, "@openai/codex")
    require(str(omx_root) == stock.get("omxPackageRoot"), "OMX package root differs from scope receipt")
    require(str(codex_root) == stock.get("codexPackageRoot"), "Codex package root differs from scope receipt")
    require(omx_realpath == omx_root / "dist" / "cli" / "omx.js", "OMX entrypoint is not the stock package CLI")
    require(codex_realpath == codex_root / "bin" / "codex.js", "Codex entrypoint is not the stock package CLI")
    omx_version, omx_manifest = package_metadata(omx_root, "oh-my-codex")
    codex_version, codex_manifest = package_metadata(codex_root, "@openai/codex")
    codex_native = derive_codex_native(codex_root)
    require(str(codex_native) == stock.get("codexNativeRealpath"), "Codex native path differs from scope receipt")
    require(omx_entrypoint.parent == codex_entrypoint.parent, "stock OMX and Codex must share one frozen bin directory")
    node_entrypoint = (omx_entrypoint.parent / "node").resolve(strict=True)
    require(node_entrypoint.is_file() and os.access(node_entrypoint, os.X_OK), "stock Node executable is unavailable")
    critical_files = {
        "omx/package.json": omx_manifest,
        "omx/dist/cli/omx.js": omx_realpath,
        "omx/dist/cli/index.js": omx_root / "dist" / "cli" / "index.js",
        "omx/dist/hooks/session.js": omx_root / "dist" / "hooks" / "session.js",
        "omx/dist/hooks/extensibility/dispatcher.js": omx_root
        / "dist"
        / "hooks"
        / "extensibility"
        / "dispatcher.js",
        "omx/dist/utils/paths.js": omx_root / "dist" / "utils" / "paths.js",
        "omx/plugin/manifest": omx_root / "plugins" / "oh-my-codex" / ".codex-plugin" / "plugin.json",
        "omx/plugin/hooks": omx_root / "plugins" / "oh-my-codex" / "hooks" / "hooks.json",
        "omx/plugin/launcher": omx_root
        / "plugins"
        / "oh-my-codex"
        / "hooks"
        / "codex-native-hook.mjs",
        "codex/package.json": codex_manifest,
        "codex/bin/codex.js": codex_realpath,
        "codex/native": codex_native,
    }
    source_digests: dict[str, str] = {}
    # freeze every lifecycle-critical file used by the bounded hypothesis
    for label, path in critical_files.items():
        require(path.is_file(), f"lifecycle-critical stock file is missing: {label}")
        source_digests[label] = sha256_file(path)
    readonly_paths = (
        omx_entrypoint,
        codex_entrypoint,
        node_entrypoint,
        omx_root,
        codex_root,
        codex_native,
    )
    readonly = all(path_is_readonly(path) for path in readonly_paths)
    return StockProvenance(
        omx_entrypoint=omx_entrypoint,
        omx_realpath=omx_realpath,
        omx_package_root=omx_root,
        omx_version=omx_version,
        codex_entrypoint=codex_entrypoint,
        codex_realpath=codex_realpath,
        codex_package_root=codex_root,
        codex_version=codex_version,
        codex_native_realpath=codex_native,
        node_entrypoint=node_entrypoint,
        source_digests=source_digests,
        readonly=readonly,
    )


def current_boot_id() -> str:
    """Read the kernel boot identifier used in process birth receipts."""
    return Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()


def current_namespaces() -> dict[str, str]:
    """Read the exact namespace identities for the current disposable process."""
    return {name: os.readlink(f"/proc/self/ns/{name}") for name in NAMESPACE_KEYS}


def validate_storage_receipt(receipt: Mapping[str, Any]) -> None:
    """Validate the approved fixed storage envelope and host free-space evidence."""
    storage = receipt.get("storage")
    require(isinstance(storage, dict), "scope receipt omitted storage evidence")
    host_free = storage.get("hostBackingFreeBytes")
    require(isinstance(host_free, int) and host_free >= MIN_HOST_FREE_BYTES, "host backing free space is below 1 GiB")
    guest = storage.get("guest")
    require(isinstance(guest, dict), "scope receipt omitted guest applicability")
    require(guest.get("status") in {"not-applicable", "verified"}, "guest storage status is invalid")
    require(isinstance(guest.get("reason"), str) and bool(guest["reason"]), "guest storage reason is missing")
    limits = storage.get("limits")
    expected = {
        "activeBytes": ACTIVE_LIMIT_BYTES,
        "logsEvidenceBytes": LOG_EVIDENCE_LIMIT_BYTES,
        "quarantineBytes": QUARANTINE_LIMIT_BYTES,
        "totalBytes": TOTAL_LIMIT_BYTES,
        "retainedEvidenceBytes": RETAINED_EVIDENCE_LIMIT_BYTES,
    }
    require(limits == expected, "scope receipt storage limits differ from the reviewed envelope")


def validate_rac_receipts(receipt: Mapping[str, Any], root: Path, evidence: Path) -> tuple[str, str]:
    """Validate disposable loopback RAC ready/auth correlation receipts."""
    rac = receipt.get("rac")
    require(isinstance(rac, dict), "scope receipt omitted disposable RAC evidence")
    base_url = rac.get("baseUrl")
    require(isinstance(base_url, str), "disposable RAC base URL is missing")
    parsed = urlsplit(base_url)
    require(parsed.scheme == "http" and parsed.hostname == "127.0.0.1", "disposable RAC is not loopback HTTP")
    require(parsed.port is not None, "disposable RAC URL omitted an exact port")
    require(parsed.username is None and parsed.password is None, "disposable RAC URL contains credentials")
    require(parsed.path in {"", "/"} and not parsed.query and not parsed.fragment, "disposable RAC URL contains extra routing")
    instance_id = rac.get("instanceId")
    require(isinstance(instance_id, str) and bool(instance_id), "disposable RAC instance ID is missing")
    require(rac.get("visibleAgentCount") == 0, "disposable RAC exposed an existing Agent")
    require(rac.get("productionDiscoveryDisabled") is True, "production discovery was not disabled")
    ready_path = Path(str(rac.get("readyReceipt", ""))).absolute()
    auth_path = Path(str(rac.get("authenticatedReceipt", ""))).absolute()
    # receipts must stay inside the private evidence root
    for label, path in (("ready", ready_path), ("auth", auth_path)):
        require(is_within(path, evidence), f"disposable RAC {label} receipt is outside evidence")
        require(path.resolve(strict=True) == path, f"disposable RAC {label} receipt is not canonical")
    ready = read_limited_json(ready_path)
    auth = read_limited_json(auth_path)
    nonce = receipt.get("nonce")
    require(
        ready
        == {
            "schema": READY_SCHEMA,
            "nonce": nonce,
            "instanceId": instance_id,
            "bindHost": "127.0.0.1",
            "port": parsed.port,
            "ready": True,
        },
        "disposable RAC ready receipt does not match the scope",
    )
    require(auth.get("schema") == AUTH_SCHEMA, "disposable RAC auth receipt schema is invalid")
    require(auth.get("nonce") == nonce and auth.get("instanceId") == instance_id, "disposable RAC auth receipt is foreign")
    require(auth.get("authenticated") is True, "disposable RAC browser was not authenticated")
    require(auth.get("visibleAgentCount") == 0, "authenticated browser exposed an existing Agent")
    require(auth.get("productionDiscoveryDisabled") is True, "authenticated browser did not prove discovery isolation")
    return base_url, instance_id


def retained_admission_time(args, receipt, pid, start_ticks):
    """Prove the original admitted supervisor still owns this retained fixture."""
    require(type(pid) is int and pid > 1 and type(start_ticks) is int and start_ticks > 0,
            "retained supervisor identity is invalid")
    directory = Path(f"/proc/{pid}")
    require(directory.stat().st_uid == os.getuid(), "retained supervisor UID differs")
    before = (directory / "stat").read_text()
    fields = before.rsplit(")", 1)[1].split()
    require(fields[0] not in {"Z", "X"} and int(fields[19]) == start_ticks,
            "retained supervisor birth changed")
    argv = (directory / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    expected = [b"/usr/bin/python3", b"-B", str(Path(__file__).with_name("verify-stock-omx-product-real-provider.py")).encode()]
    require(argv[:3] == expected and argv[-1:] == [b"--session-qualification"],
            "retained supervisor command differs")
    # each exact scope coordinate must occur once in the original fixed runner command
    for flag, value in (("--fixture-root", args.fixture_root), ("--scope-receipt", args.scope_receipt),
                        ("--omx-bin", args.omx_bin), ("--codex-bin", args.codex_bin)):
        encoded = flag.encode()
        require(argv.count(encoded) == 1 and argv.index(encoded) + 1 < len(argv)
                and argv[argv.index(encoded) + 1] == str(value).encode(), "retained supervisor scope differs")
    # namespaces bind continuity to the still-running original supervisor, not a new launch
    for name in NAMESPACE_KEYS:
        require(os.readlink(directory / "ns" / name) == receipt["namespaces"][name],
                "retained supervisor namespace differs")
    boot_seconds = next(int(line.split()[1]) for line in Path("/proc/stat").read_text().splitlines()
                        if line.startswith("btime "))
    admitted_ms = boot_seconds * 1000 + start_ticks * 1000 // os.sysconf("SC_CLK_TCK")
    require(receipt["issuedAtMs"] - 5000 <= admitted_ms < receipt["expiresAtMs"],
            "retained supervisor was not originally admitted")
    final = (directory / "stat").read_text().rsplit(")", 1)[1].split()
    require(final[19] == str(start_ticks) and final[0] not in {"Z", "X"},
            "retained supervisor changed during validation")
    return admitted_ms


def validate_retained_scope(args, supervisor_pid, supervisor_start_ticks):
    """Revalidate an already admitted live session for controller-only recovery."""
    return _validate_scope(args, (supervisor_pid, supervisor_start_ticks))


def validate_scope(args: argparse.Namespace) -> ValidatedScope:
    """Require a fresh scope before any new stock launch or owner admission."""
    return _validate_scope(args)


def _validate_scope(args: argparse.Namespace, retained_supervisor=None) -> ValidatedScope:
    """Validate H1-H3 without launching stock OMX or Codex."""
    root = canonical_existing_directory(Path(args.fixture_root).absolute(), "fixture root")
    receipt_path = Path(args.scope_receipt).absolute()
    receipt = read_limited_json(receipt_path)
    require(receipt.get("schema") == SCOPE_SCHEMA, "scope receipt schema is invalid")
    nonce = receipt.get("nonce")
    require(isinstance(nonce, str) and re.fullmatch(r"[0-9a-f]{32}", nonce) is not None, "scope nonce is invalid")
    require(receipt.get("uid") == os.getuid(), "scope receipt UID differs from the probe")
    require(receipt.get("bootId") == current_boot_id(), "scope receipt belongs to another boot")
    require(receipt.get("fixtureRoot") == str(root), "scope receipt fixture root differs")
    issued_at = receipt.get("issuedAtMs")
    expires_at = receipt.get("expiresAtMs")
    now_ms = int(time.time() * 1000)
    require(isinstance(issued_at, int) and isinstance(expires_at, int), "scope receipt lifetime is invalid")
    require(issued_at <= now_ms + 5_000, "scope receipt is from the future")
    require(expires_at <= issued_at + SCOPE_MAX_LIFETIME_MS and expires_at > issued_at,
            "scope receipt is too long-lived")
    # expiry still blocks new admissions; only the original live supervisor proves retention
    if retained_supervisor is None:
        require(now_ms < expires_at, "scope receipt is expired or too long-lived")
    namespaces = receipt.get("namespaces")
    require(namespaces == current_namespaces(), "scope receipt belongs to different PID/net/mount/IPC namespaces")
    # retained recovery never changes the receipt, its expiry or its original network grant
    if retained_supervisor is not None:
        retained_admission_time(args, receipt, *retained_supervisor)
    raw_subpaths = receipt.get("subpaths")
    require(isinstance(raw_subpaths, dict), "scope receipt omitted private subpaths")
    require(set(raw_subpaths) == set(SUBPATH_KEYS), "scope receipt private subpath keys differ")
    subpaths: dict[str, Path] = {}
    # validate every configured persistence owner independently
    for key in SUBPATH_KEYS:
        value = raw_subpaths.get(key)
        require(isinstance(value, str), f"private subpath {key} is invalid")
        path = canonical_existing_directory(Path(value).absolute(), f"private subpath {key}")
        require(is_within(path, root), f"private subpath {key} is outside the fixture root")
        subpaths[key] = path
    require(len(set(subpaths.values())) == len(subpaths), "private subpaths alias each other")
    require(is_within(receipt_path, subpaths["evidence"]), "scope receipt is outside private evidence")
    require(receipt_path.resolve(strict=True) == receipt_path, "scope receipt path is not canonical")
    validate_storage_receipt(receipt)
    _, instance_id = validate_rac_receipts(receipt, root, subpaths["evidence"])
    provenance = validate_stock_provenance(receipt, Path(args.omx_bin), Path(args.codex_bin))
    return ValidatedScope(
        root=root,
        receipt_path=receipt_path,
        nonce=nonce,
        instance_id=instance_id,
        subpaths=subpaths,
        receipt=receipt,
        provenance=provenance,
    )


def validate_run_gates(args: argparse.Namespace, scope: ValidatedScope) -> None:
    """Require every explicit actual-stock no-model launch gate together."""
    gate_values = (args.classify_all, args.no_model, args.actual_disposable)
    # partial gate combinations are always ambiguous and therefore refused
    if any(gate_values) and not all(gate_values):
        raise HarnessFailure(
            "actual classification requires --classify-all --no-model --actual-disposable together"
        )
    # actual launch requires source bytes frozen by the outer namespace
    if all(gate_values):
        require(scope.provenance.readonly, "stock package/entrypoint filesystems are not read-only")


def fixed_environment(scope: ValidatedScope, paths: CandidatePaths) -> dict[str, str]:
    """Build a credential-free allowlisted environment for one stock launch."""
    stock_bin = scope.provenance.omx_entrypoint.parent
    return {
        "PATH": f"{stock_bin}:/usr/bin:/bin",
        "HOME": str(paths.home),
        "CODEX_HOME": str(paths.codex_home),
        "XDG_CONFIG_HOME": str(paths.home / "xdg-config"),
        "XDG_CACHE_HOME": str(paths.home / "xdg-cache"),
        "XDG_DATA_HOME": str(paths.home / "xdg-data"),
        "TMPDIR": str(paths.tmp),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "OMX_ROOT": str(paths.omx_state),
        "OMX_STATE_ROOT": str(paths.omx_state),
        "OMX_AUTO_UPDATE": "0",
        "OMX_NOTIFY_FALLBACK": "0",
        "OMX_HOOK_DERIVED_SIGNALS": "0",
    }


def mkdir_private(path: Path) -> FileIdentity:
    """Create one new mode-0700 directory and capture its identity."""
    path.mkdir(mode=0o700)
    os.chmod(path, 0o700)
    return file_identity(path)


def create_candidate_paths(scope: ValidatedScope, candidate_id: str, unix: bool) -> CandidatePaths:
    """Create fresh private per-candidate roots without aliasing another run."""
    token = f"{candidate_id.lower().replace('-', '_')}-{scope.nonce[:8]}-{os.getpid()}"
    identities: dict[Path, FileIdentity] = {}
    paths_by_root = {
        "home": scope.subpaths["home"] / token,
        "codex_home": scope.subpaths["codexHome"] / token,
        "workspace": scope.subpaths["workspace"] / token,
        "omx_state": scope.subpaths["omxState"] / token,
        "tmp": scope.subpaths["tmp"] / token,
    }
    # allocate only exact children below the independently validated roots
    for path in paths_by_root.values():
        require(not path.exists() and not path.is_symlink(), f"candidate path already exists: {path}")
        identities[path] = mkdir_private(path)
    # create fixed XDG children before the allowlisted child starts
    for name in ("xdg-config", "xdg-cache", "xdg-data"):
        child = paths_by_root["home"] / name
        identities[child] = mkdir_private(child)
    listener_dir: Path | None = None
    socket_path: Path | None = None
    # Unix uses a fresh unpredictable directory under the exact listener root
    if unix:
        listener_dir = Path(tempfile.mkdtemp(prefix="u-", dir=scope.subpaths["listeners"]))
        os.chmod(listener_dir, 0o700)
        identities[listener_dir] = file_identity(listener_dir)
        socket_path = listener_dir / "a.sock"
        require(len(os.fsencode(socket_path)) < SOCKET_PATH_LIMIT_BYTES, "Unix socket path is too long")
        require(not socket_path.exists() and not socket_path.is_symlink(), "Unix socket path is pre-existing")
    return CandidatePaths(
        token=token,
        home=paths_by_root["home"],
        codex_home=paths_by_root["codex_home"],
        workspace=paths_by_root["workspace"],
        omx_state=paths_by_root["omx_state"],
        tmp=paths_by_root["tmp"],
        listener_dir=listener_dir,
        socket_path=socket_path,
        identities=identities,
    )


def prepare_private_codex_home(paths: CandidatePaths) -> None:
    """Create only the reviewed no-model private Codex configuration."""
    require(list(paths.codex_home.iterdir()) == [], "candidate CODEX_HOME was not empty")
    config_path = paths.codex_home / "config.toml"
    descriptor = os.open(config_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(descriptor, b"[analytics]\nenabled = false\n")
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    require(not (paths.codex_home / "plugins").exists(), "private profile unexpectedly contains plugins")
    require(not (paths.codex_home / "hooks.json").exists(), "private profile unexpectedly contains trusted hooks")


def build_fixed_argv(scope: ValidatedScope, paths: CandidatePaths, transport: str) -> list[str]:
    """Build the one reviewed ordinary option-led stock OMX invocation."""
    # expose no caller-controlled Codex flags or policy settings
    if transport == "stdio":
        listen = "stdio://"
    elif transport == "unix":
        require(paths.socket_path is not None, "Unix candidate omitted its socket path")
        listen = f"unix://{paths.socket_path}"
    else:
        raise HarnessFailure(f"unknown compiled transport: {transport}")
    return [
        str(scope.provenance.omx_entrypoint),
        "--direct",
        "app-server",
        "--listen",
        listen,
    ]


def parse_proc_stat(raw: str) -> tuple[int, int, int, int]:
    """Parse PPID, process group, session, and start ticks from Linux proc stat."""
    close = raw.rfind(")")
    require(close > 0, "process stat omitted command terminator")
    fields = raw[close + 2 :].split()
    require(len(fields) >= 20, "process stat omitted required fields")
    return int(fields[1]), int(fields[2]), int(fields[3]), int(fields[19])


def read_process_birth(pid: int) -> ProcessBirth:
    """Capture and revalidate one exact Linux process birth."""
    proc = Path("/proc") / str(pid)
    raw_stat = (proc / "stat").read_text(encoding="ascii")
    ppid, pgrp, session, start_ticks = parse_proc_stat(raw_stat)
    exe_path = os.readlink(proc / "exe")
    exe_metadata = (proc / "exe").stat()
    raw_argv = (proc / "cmdline").read_bytes()
    argv = tuple(part.decode("utf-8", errors="surrogateescape") for part in raw_argv.split(b"\0") if part)
    birth = ProcessBirth(
        pid=pid,
        ppid=ppid,
        pgrp=pgrp,
        session=session,
        start_ticks=start_ticks,
        boot_id=current_boot_id(),
        exe_identity=FileIdentity(
            exe_metadata.st_dev,
            exe_metadata.st_ino,
            exe_metadata.st_mode,
            exe_metadata.st_uid,
        ),
        exe_path=exe_path,
        argv=argv,
    )
    raw_stat_after = (proc / "stat").read_text(encoding="ascii")
    _, _, _, start_ticks_after = parse_proc_stat(raw_stat_after)
    require(start_ticks_after == start_ticks, f"process {pid} changed birth during inspection")
    return birth


def process_birth_matches(expected: ProcessBirth) -> bool:
    """Return whether a PID still identifies the exact observed process birth."""
    try:
        observed = read_process_birth(expected.pid)
    except (FileNotFoundError, ProcessLookupError, PermissionError, HarnessFailure):
        return False
    return (
        observed.start_ticks == expected.start_ticks
        and observed.boot_id == expected.boot_id
    )


def wait_for_stable_wrapper(
    process: subprocess.Popen[bytes], provenance: StockProvenance, deadline: float
) -> ProcessBirth:
    """Wait through the shebang exec until the exact stock Node wrapper is stable."""
    node_identity = file_identity(provenance.node_entrypoint)
    # an exec transition retains birth but may replace executable identity
    while time.monotonic() < deadline:
        return_code = process.poll()
        if return_code is not None:
            raise ProbeFailure(
                "invalidated",
                "launcher-prerequisite-or-argv",
                f"stock OMX exited before stable wrapper birth (code {return_code})",
            )
        try:
            birth = read_process_birth(process.pid)
        except FileNotFoundError:
            time.sleep(0.01)
            continue
        executable_matches = (
            birth.exe_identity.dev == node_identity.dev
            and birth.exe_identity.ino == node_identity.ino
        )
        argv_matches = (
            str(provenance.omx_entrypoint) in birth.argv
            or str(provenance.omx_realpath) in birth.argv
        )
        # accept only the stable Node execution of the exact OMX entrypoint
        if executable_matches and argv_matches:
            return birth
        time.sleep(0.01)
    raise ProbeFailure(
        "blocked-on-named-evidence",
        "exact-wrapper",
        "stock OMX did not reach a stable source-proved Node wrapper exec",
    )


def direct_child_pids(pid: int) -> tuple[int, ...]:
    """Read only the kernel child list for one exact owned process."""
    path = Path("/proc") / str(pid) / "task" / str(pid) / "children"
    try:
        raw = path.read_text(encoding="ascii").strip()
    except FileNotFoundError:
        return ()
    # an empty kernel child list is a normal leaf
    if not raw:
        return ()
    return tuple(int(value) for value in raw.split())


def snapshot_owned_tree(root: ProcessBirth) -> dict[int, ProcessBirth]:
    """Snapshot only descendants reached through the exact wrapper child relation."""
    candidate_require(
        process_birth_matches(root),
        "invalidated",
        "exact-child",
        "wrapper process exited or changed birth before child inspection",
    )
    observed: dict[int, ProcessBirth] = {root.pid: root}
    pending = [root.pid]
    # traverse only kernel-declared children of already owned births
    while pending:
        parent_pid = pending.pop()
        # freeze each direct child before accepting its lineage
        for child_pid in direct_child_pids(parent_pid):
            if child_pid in observed:
                continue
            try:
                child = read_process_birth(child_pid)
            except FileNotFoundError:
                continue
            require(child.ppid == parent_pid, f"process {child_pid} is no longer a direct child of {parent_pid}")
            observed[child_pid] = child
            pending.append(child_pid)
    return observed


def wait_for_native_child(
    wrapper: ProcessBirth, provenance: StockProvenance, deadline: float
) -> tuple[ProcessBirth, dict[int, ProcessBirth]]:
    """Wait for an exact stock Codex native descendant and its owned lineage."""
    native_identity = file_identity(provenance.codex_native_realpath)
    last_tree: dict[int, ProcessBirth] = {wrapper.pid: wrapper}
    # poll only the owned wrapper's kernel child tree
    while time.monotonic() < deadline:
        last_tree = snapshot_owned_tree(wrapper)
        # compare executable identity instead of command text
        for birth in last_tree.values():
            if (
                birth.pid != wrapper.pid
                and birth.exe_identity.dev == native_identity.dev
                and birth.exe_identity.ino == native_identity.ino
            ):
                return birth, last_tree
        time.sleep(0.025)
    raise ProbeFailure(
        "invalidated",
        "exact-child",
        "stock OMX did not produce the source-proved Codex native child",
    )


class BoundedCollector:
    """Drain one diagnostic pipe while retaining only a fixed prefix."""

    def __init__(self, stream: BinaryIO, limit: int = MAX_DIAGNOSTIC_BYTES) -> None:
        """Start a bounded diagnostic drain thread."""
        self._stream = stream
        self._limit = limit
        self._buffer = bytearray()
        self._overflow = False
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        """Drain diagnostics and mark, but never retain, overflow bytes."""
        # keep draining so an overflowing child cannot deadlock on its pipe
        while True:
            block = self._stream.read(64 * 1024)
            # EOF ends the bounded collector
            if not block:
                return
            remaining = self._limit - len(self._buffer)
            # retain only bytes inside the fixed ceiling
            if remaining > 0:
                self._buffer.extend(block[:remaining])
            # mark any discarded bytes as a candidate failure
            if len(block) > remaining:
                self._overflow = True

    def finish(self) -> tuple[bytes, bool]:
        """Join the drain thread and return bounded bytes plus overflow state."""
        self._thread.join(timeout=3)
        return bytes(self._buffer), self._overflow


class StrictJsonlClient:
    """Exchange byte-zero-strict bounded JSONL over inherited stdio."""

    def __init__(
        self,
        reader_fd: int,
        writer: Callable[[bytes], None],
        label: str,
    ) -> None:
        """Initialize strict protocol state."""
        self.reader_fd = reader_fd
        self.writer = writer
        self.label = label
        self.buffer = bytearray()
        self.total_bytes = 0
        self.next_id = 1
        self.responses: dict[int, dict[str, Any]] = {}
        self.notifications: list[dict[str, Any]] = []

    def _write(self, message: Mapping[str, Any]) -> None:
        """Write one compact JSONL object."""
        encoded = json.dumps(message, separators=(",", ":")).encode("utf-8") + b"\n"
        self.writer(encoded)

    def notify(self, method: str, params: Mapping[str, Any] | None = None) -> None:
        """Send one JSON-RPC notification."""
        message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        # add params only when the fixed call supplies them
        if params is not None:
            message["params"] = dict(params)
        self._write(message)

    def request_raw(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        timeout: float = RPC_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Send one JSON-RPC request and wait for its exact response."""
        request_id = self.next_id
        self.next_id += 1
        message: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id, "method": method}
        # add params only when the fixed call supplies them
        if params is not None:
            message["params"] = dict(params)
        self._write(message)
        deadline = time.monotonic() + timeout
        # retain unrelated notifications while waiting for the matching response
        while request_id not in self.responses:
            received = self.read_message(deadline)
            response_id = received.get("id")
            # no reviewed no-model probe is authorized to answer a server callback
            if "id" in received and "method" in received:
                raise ProbeFailure("invalidated", "unexpected-callback", "native server requested operator or tool input")
            if type(response_id) is int:
                candidate_require(response_id == request_id, "invalidated", "protocol", "native response id did not match the exact request")
                self.responses[response_id] = received
            else:
                candidate_require("id" not in received and isinstance(received.get("method"), str), "invalidated", "protocol", "unexpected native response")
                self.notifications.append(received)
        return self.responses.pop(request_id)

    def request(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        timeout: float = RPC_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Send one request and require an object result without an RPC error."""
        response = self.request_raw(method, params, timeout)
        candidate_require("error" not in response, "invalidated", "protocol", f"{method} returned {response.get('error')!r}")
        result = response.get("result")
        candidate_require(isinstance(result, dict), "invalidated", "protocol", f"{method} omitted an object result")
        return result

    def read_message(self, deadline: float) -> dict[str, Any]:
        """Read one unmodified strict JSONL object from byte zero."""
        # accumulate until one full raw frame is available
        while b"\n" not in self.buffer:
            remaining = deadline - time.monotonic()
            # silence is never success, answer, or protocol evidence
            if remaining <= 0:
                raise ProbeFailure("blocked-on-named-evidence", "protocol", f"{self.label} timed out")
            readable, _, _ = select.select([self.reader_fd], [], [], remaining)
            # select timeout is the same bounded missing evidence
            if not readable:
                raise ProbeFailure("blocked-on-named-evidence", "protocol", f"{self.label} timed out")
            block = os.read(self.reader_fd, 64 * 1024)
            candidate_require(bool(block), "invalidated", "protocol", f"{self.label} closed before a response")
            self.total_bytes += len(block)
            candidate_require(
                self.total_bytes <= MAX_PROTOCOL_BYTES,
                "invalidated",
                "bounded-output",
                f"{self.label} exceeded {MAX_PROTOCOL_BYTES} protocol bytes",
            )
            self.buffer.extend(block)
            candidate_require(
                len(self.buffer) <= MAX_PROTOCOL_LINE_BYTES,
                "invalidated",
                "bounded-output",
                f"{self.label} emitted an oversized JSONL frame",
            )
        raw_line, _, remainder = self.buffer.partition(b"\n")
        self.buffer = bytearray(remainder)
        candidate_require(bool(raw_line), "invalidated", "byte-zero-jsonl", f"{self.label} emitted a blank frame")
        candidate_require(
            raw_line.startswith(b"{") and raw_line.endswith(b"}"),
            "invalidated",
            "byte-zero-jsonl",
            f"{self.label} emitted a non-JSON prefix/suffix",
        )
        candidate_require(
            raw_line == raw_line.strip(),
            "invalidated",
            "byte-zero-jsonl",
            f"{self.label} emitted surrounding whitespace",
        )
        try:
            message = json.loads(raw_line)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ProbeFailure("invalidated", "byte-zero-jsonl", f"{self.label} emitted invalid JSONL: {error}") from error
        candidate_require(isinstance(message, dict), "invalidated", "protocol", f"{self.label} frame was not an object")
        candidate_require(
            isinstance(message.get("id"), int) or isinstance(message.get("method"), str),
            "invalidated",
            "protocol",
            f"{self.label} frame was not a JSON-RPC response or notification",
        )
        return message


def pipe_writer(stream: BinaryIO) -> Callable[[bytes], None]:
    """Build a flushing writer for one owned stdin pipe."""
    def write(payload: bytes) -> None:
        """Write and flush one bounded protocol frame."""
        stream.write(payload)
        stream.flush()

    return write


def initialize_client(client: StrictJsonlClient) -> dict[str, Any]:
    """Complete fixed no-model app-server initialization."""
    initialized = client.request(
        "initialize",
        {
            "clientInfo": {
                "name": "remote-agent-console-stock-omx-probe",
                "title": "RAC stock OMX no-model probe",
                "version": "1.0.0",
            },
            "capabilities": {"experimentalApi": True, "requestAttestation": False},
        },
    )
    client.notify("initialized")
    return initialized


def pointer_path(paths: CandidatePaths) -> Path:
    """Return the one exact wrapper-owned pointer path."""
    return paths.omx_state / ".omx" / "state" / "session.json"


def lifecycle_logs_dir(paths: CandidatePaths) -> Path:
    """Return the one exact wrapper lifecycle log directory."""
    return paths.omx_state / ".omx" / "logs"


def wait_for_json_file(path: Path, deadline: float) -> dict[str, Any]:
    """Wait for one bounded regular JSON file inside the private fixture."""
    # poll only the exact expected private path
    while time.monotonic() < deadline:
        try:
            return read_limited_json(path)
        except FileNotFoundError:
            time.sleep(0.025)
    raise ProbeFailure("invalidated", "wrapper-owner", f"wrapper owner evidence did not appear at {path.name}")


def read_history_events(path: Path) -> list[dict[str, Any]]:
    """Read bounded private lifecycle JSONL without treating it as sole authority."""
    metadata = path.lstat()
    candidate_require(stat.S_ISREG(metadata.st_mode), "invalidated", "wrapper-owner", "lifecycle history is not regular")
    candidate_require(metadata.st_size <= MAX_DIAGNOSTIC_BYTES, "invalidated", "bounded-output", "lifecycle history exceeded its bound")
    events: list[dict[str, Any]] = []
    # parse every raw lifecycle line inside the fixed ceiling
    for raw_line in path.read_bytes().splitlines():
        candidate_require(raw_line.startswith(b"{") and raw_line.endswith(b"}"), "invalidated", "wrapper-owner", "lifecycle history contains a non-JSON record")
        value = json.loads(raw_line)
        candidate_require(isinstance(value, dict), "invalidated", "wrapper-owner", "lifecycle history record is not an object")
        events.append(value)
    return events


def read_lifecycle_events(paths: CandidatePaths) -> list[dict[str, Any]]:
    """Read bounded daily OMX lifecycle logs from the exact private root."""
    logs_dir = lifecycle_logs_dir(paths)
    try:
        entries = tuple(logs_dir.iterdir())
    except FileNotFoundError:
        return []
    lifecycle_files = sorted(
        path
        for path in entries
        if re.fullmatch(r"omx-\d{4}-\d{2}-\d{2}\.jsonl", path.name)
    )
    events: list[dict[str, Any]] = []
    # parse every exact daily lifecycle file inside the private root
    for path in lifecycle_files:
        events.extend(read_history_events(path))
    return events


def wait_for_lifecycle_events(
    paths: CandidatePaths,
    predicate: Callable[[list[dict[str, Any]]], bool],
    deadline: float,
) -> list[dict[str, Any]]:
    """Wait for one exact lifecycle predicate in private daily OMX logs."""
    # poll only the compiled private lifecycle directory
    while time.monotonic() < deadline:
        events = read_lifecycle_events(paths)
        # return only when the exact lifecycle condition is present
        if predicate(events):
            return events
        time.sleep(0.025)
    raise ProbeFailure("invalidated", "wrapper-owner", "required wrapper lifecycle event did not appear")


def prove_wrapper_owner(paths: CandidatePaths, wrapper: ProcessBirth) -> dict[str, Any]:
    """Correlate, but do not elevate, the wrapper pointer and lifecycle receipt."""
    state = wait_for_json_file(pointer_path(paths), time.monotonic() + PROCESS_START_TIMEOUT_SECONDS)
    candidate_require(state.get("pid") == wrapper.pid, "invalidated", "wrapper-owner", "pointer PID differs from wrapper")
    candidate_require(state.get("cwd") == str(paths.workspace), "invalidated", "wrapper-owner", "pointer cwd differs")
    expected_state_root = paths.omx_state / ".omx" / "state"
    candidate_require(state.get("state_root") == str(expected_state_root), "invalidated", "wrapper-owner", "pointer state root differs")
    identity = state.get("process_identity")
    candidate_require(isinstance(identity, dict), "invalidated", "wrapper-owner", "pointer omitted process identity")
    candidate_require(identity.get("platform") == "linux", "invalidated", "wrapper-owner", "pointer platform differs")
    candidate_require(identity.get("birth") == str(wrapper.start_ticks), "invalidated", "wrapper-owner", "pointer birth differs")
    session_id = state.get("session_id")
    candidate_require(isinstance(session_id, str) and bool(session_id), "invalidated", "wrapper-owner", "pointer session ID is missing")
    events = wait_for_lifecycle_events(
        paths,
        lambda rows: any(
            event.get("event") == "session_start"
            and event.get("session_id") == session_id
            for event in rows
        ),
        time.monotonic() + PROCESS_START_TIMEOUT_SECONDS,
    )
    candidate_require(
        any(event.get("event") == "session_start" and event.get("session_id") == session_id for event in events),
        "invalidated",
        "wrapper-owner",
        "wrapper session_start history is missing",
    )
    return {"sessionId": session_id, "state": state, "eventCount": len(events)}


def prove_native_session_start(
    paths: CandidatePaths,
    wrapper_owner: Mapping[str, Any],
    native: ProcessBirth,
    deadline: float,
) -> dict[str, Any]:
    """Require native SessionStart reconciliation before creating any thread."""
    session_id = wrapper_owner["sessionId"]
    # wait only for exact pointer evolution under the private owner root
    while time.monotonic() < deadline:
        state = read_limited_json(pointer_path(paths))
        native_session_id = state.get("native_session_id")
        owner_session_id = state.get("owner_omx_session_id")
        identity = state.get("process_identity")
        events = read_lifecycle_events(paths)
        reconciled = any(
            event.get("event") == "session_start_reconciled"
            and event.get("session_id") == session_id
            and event.get("native_session_id") == native_session_id
            for event in events
        )
        # native proof requires independent child birth plus reconciled lifecycle evidence
        if (
            isinstance(native_session_id, str)
            and bool(native_session_id)
            and owner_session_id == session_id
            and state.get("pid") == native.pid
            and isinstance(identity, dict)
            and identity.get("platform") == "linux"
            and identity.get("birth") == str(native.start_ticks)
            and reconciled
        ):
            return {
                "sessionId": session_id,
                "nativeSessionId": native_session_id,
                "nativePid": native.pid,
                "nativeStartTicks": native.start_ticks,
                "event": "session_start_reconciled",
            }
        time.sleep(0.025)
    raise ProbeFailure(
        "blocked-on-named-evidence",
        "native-session-start",
        "wrapper preLaunch pointer exists, but no trusted native SessionStart reconciliation for the exact child was observed before a turn; private hook trust was not changed",
    )


def summarize_birth(birth: ProcessBirth, fixture_root: Path) -> dict[str, Any]:
    """Return redacted process evidence without private-root or raw environment data."""
    redacted_argv = []
    # redact the entire disposable root in every observed argument
    for argument in birth.argv:
        # model instruction paths embed the private OMX session ID and stay digest-only
        if "model_instructions_file" in argument:
            prefix = argument.split("=", 1)[0]
            redacted_argv.append(f"{prefix}=<private-model-instructions>")
            continue
        redacted_argv.append(argument.replace(str(fixture_root), "<fixture>"))
    raw_argv = b"\0".join(
        argument.encode("utf-8", errors="surrogateescape") for argument in birth.argv
    )
    return {
        "pid": birth.pid,
        "ppid": birth.ppid,
        "pgrp": birth.pgrp,
        "session": birth.session,
        "startTicks": birth.start_ticks,
        "bootIdSha256": hashlib.sha256(birth.boot_id.encode("ascii")).hexdigest(),
        "executable": Path(birth.exe_path).name,
        "argv": redacted_argv,
        "argvSha256": hashlib.sha256(raw_argv).hexdigest(),
    }


def launch_candidate(
    scope: ValidatedScope, paths: CandidatePaths, transport: str, *, profile_prepared: bool = False
) -> tuple[subprocess.Popen[bytes], ProcessBirth, BoundedCollector, BoundedCollector | None]:
    """Launch the one fixed ordinary direct OMX wrapper and freeze its birth."""
    # the bootstrap reviewer supplies its exact private profile, never a caller path
    if profile_prepared:
        config = paths.codex_home / "config.toml"
        require(config.is_file() and not config.is_symlink(), "prepared private config is missing")
    else:
        prepare_private_codex_home(paths)
    argv = build_fixed_argv(scope, paths, transport)
    environment = fixed_environment(scope, paths)
    process = subprocess.Popen(
        argv,
        cwd=paths.workspace,
        env=environment,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        close_fds=True,
        start_new_session=True,
    )
    require(process.stdin is not None and process.stdout is not None and process.stderr is not None, "wrapper pipes were not created")
    stderr_collector = BoundedCollector(process.stderr)
    stdout_collector: BoundedCollector | None = None
    # Unix diagnostics never carry protocol authority
    if transport == "unix":
        stdout_collector = BoundedCollector(process.stdout)
    wrapper = wait_for_stable_wrapper(
        process, scope.provenance, time.monotonic() + PROCESS_START_TIMEOUT_SECONDS
    )
    candidate_require(wrapper.pgrp == wrapper.pid and wrapper.session == wrapper.pid, "invalidated", "exact-wrapper", "wrapper did not create an isolated process group/session")
    candidate_require(
        str(scope.provenance.omx_entrypoint) in wrapper.argv
        or str(scope.provenance.omx_realpath) in wrapper.argv,
        "invalidated",
        "exact-wrapper",
        "wrapper argv omitted the source-proved OMX entrypoint",
    )
    return process, wrapper, stderr_collector, stdout_collector


def stop_owned_process(
    process: subprocess.Popen[bytes], wrapper: ProcessBirth, transport: str
) -> dict[str, Any]:
    """Close only the exact wrapper process group and wait for finite settlement."""
    # stdio EOF is the first graceful closure mechanism
    if process.stdin is not None and not process.stdin.closed:
        process.stdin.close()
    try:
        return_code = process.wait(timeout=SHUTDOWN_TIMEOUT_SECONDS)
        return {"mechanism": "stdin-eof", "returnCode": return_code}
    except subprocess.TimeoutExpired:
        pass
    candidate_require(process_birth_matches(wrapper), "invalidated", "exact-cleanup", "wrapper birth changed before shutdown")
    # SIGINT reaches only the exact isolated process group and allows OMX postLaunch
    os.killpg(wrapper.pgrp, signal.SIGINT)
    try:
        return_code = process.wait(timeout=SHUTDOWN_TIMEOUT_SECONDS)
        return {"mechanism": "exact-process-group-sigint", "returnCode": return_code}
    except subprocess.TimeoutExpired:
        pass
    candidate_require(process_birth_matches(wrapper), "invalidated", "exact-cleanup", "wrapper birth changed before termination")
    # SIGTERM is bounded exact-tree cleanup, never a broad scan or force kill
    os.killpg(wrapper.pgrp, signal.SIGTERM)
    try:
        return_code = process.wait(timeout=3)
        return {"mechanism": "exact-process-group-sigterm", "returnCode": return_code}
    except subprocess.TimeoutExpired as error:
        raise ProbeFailure(
            "blocked-on-named-evidence",
            "exact-cleanup",
            f"exact {transport} wrapper process group did not terminate without force",
        ) from error


def read_finalization_history(paths: CandidatePaths) -> list[dict[str, Any]]:
    """read bounded private finalization rows from one stable file."""
    path = lifecycle_logs_dir(paths) / "session-history.jsonl"
    try:
        parent = path.parent.lstat()
        candidate_require(
            stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.getuid()
            and parent.st_mode & 0o022 == 0 and path.parent.resolve() == path.parent,
            "invalidated", "session-finalization", "finalization directory is not private"
        )
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as stream:
            metadata = os.fstat(stream.fileno())
            candidate_require(
                stat.S_ISREG(metadata.st_mode) and metadata.st_uid == os.getuid()
                and metadata.st_mode & 0o022 == 0 and metadata.st_size <= MAX_DIAGNOSTIC_BYTES,
                "invalidated", "session-finalization", "finalization file is not private bounded evidence"
            )
            raw = stream.read(MAX_DIAGNOSTIC_BYTES + 1)
            final = path.lstat()
            candidate_require(
                len(raw) <= MAX_DIAGNOSTIC_BYTES and metadata.st_dev == final.st_dev
                and metadata.st_ino == final.st_ino and metadata.st_mode == final.st_mode
                and metadata.st_uid == final.st_uid and metadata.st_size == final.st_size
                and metadata.st_mtime_ns == final.st_mtime_ns and metadata.st_ctime_ns == final.st_ctime_ns
                and file_identity(path.parent, follow_symlinks=False)
                == FileIdentity(parent.st_dev, parent.st_ino, parent.st_mode, parent.st_uid),
                "invalidated", "session-finalization", "finalization history changed during capture"
            )
        rows = []
        # every nonempty row must be complete valid json
        for line in raw.splitlines():
            # blank separators carry no owner evidence
            if not line:
                continue
            row = json.loads(line)
            candidate_require(isinstance(row, dict), "invalidated", "session-finalization", "finalization row is not an object")
            rows.append(row)
        return rows
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ProbeFailure("invalidated", "session-finalization", "finalization history is missing or malformed") from error


def prove_post_launch_cleanup(
    paths: CandidatePaths,
    wrapper_owner: Mapping[str, Any] | None,
    observed_tree: Mapping[int, ProcessBirth],
    socket_identity: FileIdentity | None,
    *,
    native_owner: Mapping[str, Any] | None = None
) -> dict[str, Any]:
    """prove exact session finalization, child exit and socket cleanup."""
    # no observed owned birth may remain live
    remaining = [birth.pid for birth in observed_tree.values() if process_birth_matches(birth)]
    candidate_require(remaining == [], "invalidated", "exact-cleanup", f"owned process births remain live: {remaining}")
    candidate_require(not pointer_path(paths).exists(), "invalidated", "session-end", "wrapper pointer remains after close")
    session_end = False
    # only a wrapper that reached owner publication owes SessionEnd history
    if wrapper_owner is not None:
        events = read_lifecycle_events(paths)
        session_end = any(
            event.get("event") == "session_end"
            and event.get("session_id") == wrapper_owner["sessionId"]
            for event in events
        )
        candidate_require(session_end, "invalidated", "session-end", "exact SessionEnd history is missing")
        # native-qualified wrappers owe the artifact required by crash recovery
        if native_owner is not None:
            ends = [event for event in events if event.get("event") == "session_end"
                    and event.get("session_id") == wrapper_owner["sessionId"]]
            candidate_require(
                len(ends) == 1 and ends[0].get("native_session_id") == native_owner["nativeSessionId"]
                and isinstance(ends[0].get("timestamp"), str) and bool(ends[0]["timestamp"]),
                "invalidated", "session-finalization", "exact native SessionEnd history is ambiguous or missing"
            )
            rows = read_finalization_history(paths)
            owned = [row for row in rows if row.get("session_id") == wrapper_owner["sessionId"]]
            started_at = wrapper_owner["state"].get("started_at")
            candidate_require(
                len(owned) == 1 and isinstance(started_at, str) and bool(started_at)
                and owned[0].get("native_session_id") == native_owner["nativeSessionId"]
                and owned[0].get("pid") == native_owner["nativePid"]
                and owned[0].get("cwd") == str(paths.workspace)
                and owned[0].get("started_at") == started_at
                and owned[0].get("ended_at") == ends[0]["timestamp"],
                "invalidated", "session-finalization", "exact native finalization history is missing or mismatched"
            )
    socket_status = "not-applicable"
    # never unlink a replaced or foreign socket path
    if paths.socket_path is not None and socket_identity is not None:
        try:
            current = file_identity(paths.socket_path, follow_symlinks=False)
        except FileNotFoundError:
            socket_status = "removed-by-owned-child"
        else:
            if current == socket_identity:
                raise ProbeFailure("invalidated", "exact-cleanup", "owned Unix socket inode remains after child exit")
            raise ProbeFailure("blocked-on-named-evidence", "exact-cleanup", "Unix socket path was replaced; foreign path was preserved")
    return {"sessionEnd": session_end, "socket": socket_status, "remainingOwnedPids": remaining}


def directory_size(path: Path, limit: int = ACTIVE_LIMIT_BYTES) -> int:
    """Measure one private candidate tree without crossing symlinks or its quota."""
    total = 0
    # walk only exact task-owned roots and never follow links
    for root, directories, files in os.walk(path, followlinks=False):
        directories[:] = [name for name in directories if not (Path(root) / name).is_symlink()]
        # count regular file bytes only
        for name in files:
            item = Path(root) / name
            metadata = item.lstat()
            candidate_require(not stat.S_ISLNK(metadata.st_mode), "blocked-on-named-evidence", "storage-accounting", "candidate tree contains a symlink")
            total += metadata.st_size
            candidate_require(total <= limit, "invalidated", "storage-accounting", "candidate active data exceeded 384 MiB")
    return total


def remove_candidate_paths(paths: CandidatePaths) -> int:
    """Remove only unchanged top-level directories created for this candidate."""
    roots = [paths.home, paths.codex_home, paths.workspace, paths.omx_state, paths.tmp]
    # listener directory is an independent exact owned root
    if paths.listener_dir is not None:
        roots.append(paths.listener_dir)
    removed = 0
    # validate all root identities before the first destructive operation
    for root in roots:
        expected = paths.identities[root]
        require(same_file_identity(root, expected), f"candidate cleanup root identity changed: {root}")
        removed += directory_size(root)
    # delete only the exact validated disposable roots
    for root in roots:
        shutil.rmtree(root)
    return removed


def diagnostic_category(payload: bytes) -> str:
    """Classify bounded diagnostics using only reviewed non-secret categories."""
    lowered = payload.lower()
    # distinguish a stock argv-parser contradiction from missing setup
    if any(
        marker in lowered
        for marker in (
            b"unexpected argument",
            b"unknown argument",
            b"unrecognized option",
            b"usage:",
        )
    ):
        return "argv-parser"
    # keep prerequisite details redacted while naming their evidence class
    if any(
        marker in lowered
        for marker in (
            b"not found",
            b"missing",
            b"plugin",
            b"hook",
            b"config",
            b"enoent",
        )
    ):
        return "stock-prerequisite"
    return "empty" if not payload else "other-redacted"


def check_diagnostic_collectors(
    stderr_collector: BoundedCollector,
    stdout_collector: BoundedCollector | None,
) -> dict[str, Any]:
    """Finish bounded diagnostic drains and fail on any discarded bytes."""
    stderr, stderr_overflow = stderr_collector.finish()
    stdout = b""
    stdout_overflow = False
    # Unix has a distinct diagnostic stdout collector
    if stdout_collector is not None:
        stdout, stdout_overflow = stdout_collector.finish()
    candidate_require(not stderr_overflow and not stdout_overflow, "invalidated", "bounded-output", "wrapper diagnostics exceeded the fixed ceiling")
    return {
        "stderrBytes": len(stderr),
        "stdoutDiagnosticBytes": len(stdout),
        "stderrSha256": hashlib.sha256(stderr).hexdigest(),
        "stdoutDiagnosticSha256": hashlib.sha256(stdout).hexdigest(),
        "stderrCategory": diagnostic_category(stderr),
        "stdoutDiagnosticCategory": diagnostic_category(stdout),
    }


def no_model_evidence(client: StrictJsonlClient) -> dict[str, Any]:
    """Prove the probe never issued a turn and observed no turn-start notification."""
    turn_notifications = [
        event
        for event in client.notifications
        if isinstance(event.get("method"), str) and "turn" in event["method"].lower()
    ]
    candidate_require(turn_notifications == [], "invalidated", "no-model", "a turn notification appeared during no-model admission")
    return {"turnStartRequests": 0, "modelRequests": 0, "turnNotifications": 0}


def audited_codex_binary(scope: ValidatedScope) -> bool:
    """Apply source contradictions to exact audited bytes, never a version ceiling."""
    return (
        scope.provenance.codex_version == AUDITED_CODEX_VERSION
        and scope.provenance.source_digests["codex/native"] == AUDITED_CODEX_NATIVE_SHA256
    )


def classify_stdio_failure(scope: ValidatedScope, error: ProbeFailure) -> dict[str, Any]:
    """Separate an unobserved hook from the exact stock timing contradiction."""
    result = {"disposition": error.disposition, "gate": error.gate, "reason": error.reason}
    # proof cannot arrive before a turn on the exact audited runtime
    if error.gate == "native-session-start" and audited_codex_binary(scope):
        result.update({
            "disposition": "invalidated",
            "reason": "actual native SessionStart was not observed, and the audited Codex source invokes it only inside the first accepted turn; private hook trust cannot satisfy the reviewed pre-turn gate",
            "source": {
                "repository": "openai/codex",
                "revision": "2d42293d1d32079068f1e4ed8aa70fdbf146ec01",
                "path": "codex-rs/core/src/session/turn.rs",
                "lines": "347-438",
                "nativeSha256": AUDITED_CODEX_NATIVE_SHA256,
            },
        })
    return result


def run_stdio(scope: ValidatedScope) -> dict[str, Any]:
    """Run the bounded C-direct-stdio no-model classification."""
    candidate_id = "C-direct-stdio"
    paths = create_candidate_paths(scope, candidate_id, unix=False)
    process: subprocess.Popen[bytes] | None = None
    wrapper: ProcessBirth | None = None
    stderr_collector: BoundedCollector | None = None
    wrapper_owner: dict[str, Any] | None = None
    native_owner: dict[str, Any] | None = None
    observed_tree: dict[int, ProcessBirth] = {}
    result: dict[str, Any] = {"candidateId": candidate_id, "evidenceClass": "no-model actual stock"}
    try:
        process, wrapper, stderr_collector, _ = launch_candidate(scope, paths, "stdio")
        native, observed_tree = wait_for_native_child(
            wrapper, scope.provenance, time.monotonic() + PROCESS_START_TIMEOUT_SECONDS
        )
        result["wrapper"] = summarize_birth(wrapper, scope.root)
        result["nativeChild"] = summarize_birth(native, scope.root)
        require(process.stdin is not None and process.stdout is not None, "stdio process pipes disappeared")
        client = StrictJsonlClient(process.stdout.fileno(), pipe_writer(process.stdin), "wrapper stdout")
        initialized = initialize_client(client)
        # transport purity and initialization are decisive before owner qualification
        result["transport"] = {
            "kind": "strict-jsonl-stdio",
            "initialize": "passed",
            "initializeKeys": sorted(initialized),
            "protocolBytes": client.total_bytes,
        }
        result["noModel"] = no_model_evidence(client)
        wrapper_owner = prove_wrapper_owner(paths, wrapper)
        result["wrapperOwnerCorrelation"] = {
            "sessionIdSha256": hashlib.sha256(
                wrapper_owner["sessionId"].encode("utf-8")
            ).hexdigest(),
            "eventCount": wrapper_owner["eventCount"],
            "pointerPid": wrapper_owner["state"].get("pid"),
        }
        native_owner = prove_native_session_start(
            paths,
            wrapper_owner,
            native,
            time.monotonic() + PROCESS_START_TIMEOUT_SECONDS,
        )
        result.update(
            {
                "disposition": "probe-viable",
                "gate": "wp1-owner-transport",
                "nativeOwner": native_owner,
                "threadOperations": "not-run-in-wp1",
            }
        )
    except ProbeFailure as error:
        result.update(classify_stdio_failure(scope, error))
    finally:
        cleanup_error: ProbeFailure | HarnessFailure | None = None
        # settle only the exact process this candidate created
        if process is not None and wrapper is not None:
            try:
                result["shutdown"] = stop_owned_process(process, wrapper, "stdio")
                observed_tree.update(snapshot_owned_tree(wrapper) if process_birth_matches(wrapper) else {})
            except (ProbeFailure, HarnessFailure) as error:
                cleanup_error = error
        # finish diagnostic capture after the process closes
        if stderr_collector is not None:
            try:
                result["diagnostics"] = check_diagnostic_collectors(stderr_collector, None)
            except ProbeFailure as error:
                cleanup_error = cleanup_error or error
        # prove closure before deleting any candidate data
        if process is not None and wrapper is not None and cleanup_error is None:
            try:
                result["cleanup"] = prove_post_launch_cleanup(
                    paths, wrapper_owner, observed_tree, None, native_owner=native_owner
                )
            except ProbeFailure as error:
                cleanup_error = error
        # retain a failed exact fixture for outer quarantine instead of broad deletion
        if cleanup_error is None:
            result["removedBytes"] = remove_candidate_paths(paths)
        else:
            result.update(
                {
                    "disposition": getattr(cleanup_error, "disposition", "blocked-on-named-evidence"),
                    "gate": getattr(cleanup_error, "gate", "exact-cleanup"),
                    "reason": str(cleanup_error),
                    "quarantineCandidate": paths.token,
                }
            )
    return result


def classify_unix_source(scope: ValidatedScope) -> dict[str, Any]:
    """Classify Unix from the audited stock symlink and multi-client implementation."""
    source = {
        "repository": "openai/codex",
        "revision": "2d42293d1d32079068f1e4ed8aa70fdbf146ec01",
        "path": "codex-rs/app-server-transport/src/transport/unix_socket.rs",
        "rendezvousLines": "62-137,335-349",
        "clientLines": "139-236",
        "transport": "websocket-over-unix-domain-socket",
        "rendezvous": "requested path is a symlink to a hashed physical socket under the runtime directory",
        "connectionModel": "accept loop spawns one client task per connection",
    }
    native_sha256 = scope.provenance.source_digests["codex/native"]
    audited_binary = audited_codex_binary(scope)
    # only the exact source-bound binary has two decisive contradictions
    if audited_binary:
        return {
            "candidateId": "C-direct-unix",
            "evidenceClass": "source contradiction",
            "disposition": "invalidated",
            "gate": "unix-listener-and-second-client",
            "reason": "audited stock Unix transport deliberately publishes a rendezvous symlink and admits multiple simultaneous WebSocket clients; both contradict the reviewed private-listener contract",
            "contradictions": [
                "generated listener path is a symlink rather than the exact physical socket inode",
                "multiple simultaneous clients are accepted and independently initialized",
            ],
            "source": source,
            "binaryBinding": {
                "version": scope.provenance.codex_version,
                "nativeSha256": native_sha256,
            },
            "actualProbe": "the prior disposable lstat observed a non-socket path but did not record its mode; exact source establishes the generated-symlink explanation, and no alias was followed or adopted",
            "modelRequests": 0,
        }
    return {
        "candidateId": "C-direct-unix",
        "evidenceClass": "source refresh required",
        "disposition": "blocked-on-named-evidence",
        "gate": "unix-listener-and-second-client",
        "reason": "installed Codex differs from the audited source; refresh its documented Unix rendezvous and connection model before probing",
        "observedBinary": {
            "version": scope.provenance.codex_version,
            "nativeSha256": native_sha256,
        },
        "auditedBinary": {
            "version": AUDITED_CODEX_VERSION,
            "nativeSha256": AUDITED_CODEX_NATIVE_SHA256,
        },
        "auditedSource": source,
        "modelRequests": 0,
    }


def revalidate_source_digests(provenance: StockProvenance) -> None:
    """Rehash the exact critical closure after execution to detect source drift."""
    paths = {
        "omx/package.json": provenance.omx_package_root / "package.json",
        "omx/dist/cli/omx.js": provenance.omx_realpath,
        "omx/dist/cli/index.js": provenance.omx_package_root / "dist" / "cli" / "index.js",
        "omx/dist/hooks/session.js": provenance.omx_package_root / "dist" / "hooks" / "session.js",
        "omx/dist/hooks/extensibility/dispatcher.js": provenance.omx_package_root
        / "dist"
        / "hooks"
        / "extensibility"
        / "dispatcher.js",
        "omx/dist/utils/paths.js": provenance.omx_package_root / "dist" / "utils" / "paths.js",
        "omx/plugin/manifest": provenance.omx_package_root / "plugins" / "oh-my-codex" / ".codex-plugin" / "plugin.json",
        "omx/plugin/hooks": provenance.omx_package_root / "plugins" / "oh-my-codex" / "hooks" / "hooks.json",
        "omx/plugin/launcher": provenance.omx_package_root / "plugins" / "oh-my-codex" / "hooks" / "codex-native-hook.mjs",
        "codex/package.json": provenance.codex_package_root / "package.json",
        "codex/bin/codex.js": provenance.codex_realpath,
        "codex/native": provenance.codex_native_realpath,
    }
    # every source digest must remain byte-identical throughout the probe
    for label, expected in provenance.source_digests.items():
        require(sha256_file(paths[label]) == expected, f"stock source changed during probe: {label}")


def public_provenance(provenance: StockProvenance) -> dict[str, Any]:
    """Return reviewable stock identity without exposing private fixture data."""
    return {
        "omx": {
            "version": provenance.omx_version,
            "entrypoint": str(provenance.omx_entrypoint),
            "realpath": str(provenance.omx_realpath),
            "packageRoot": str(provenance.omx_package_root),
        },
        "codex": {
            "version": provenance.codex_version,
            "entrypoint": str(provenance.codex_entrypoint),
            "realpath": str(provenance.codex_realpath),
            "packageRoot": str(provenance.codex_package_root),
            "nativeRealpath": str(provenance.codex_native_realpath),
        },
        "readOnlyMounts": provenance.readonly,
        "criticalSourceDigests": dict(sorted(provenance.source_digests.items())),
    }


def validation_report(scope: ValidatedScope, actual: bool) -> dict[str, Any]:
    """Build the dry validation or actual classification report envelope."""
    return {
        "schema": REPORT_SCHEMA,
        "status": "classified" if actual else "validated-no-launch",
        "fixture": {
            "root": "<private-fixture>",
            "nonceSha256": hashlib.sha256(scope.nonce.encode("ascii")).hexdigest(),
            "racInstanceId": scope.instance_id,
            "visibleAgentCount": 0,
            "namespaces": dict(scope.receipt["namespaces"]),
        },
        "storage": dict(scope.receipt["storage"]),
        "stock": public_provenance(scope.provenance),
        "launchContract": {
            "argv": ["<stock-omx>", "--direct", "app-server", "--listen", "<compiled-stdio-or-unix>"],
            "environment": "credential-free allowlist",
            "modelTurns": 0,
            "operatorAnswers": 0,
            "trustOrSetupMutation": False,
        },
        "pluginRequirement": {
            "wrapperPreLaunchPointer": "correlation-only",
            "nativeSessionStart": "required before any thread",
            "currentPrivateProfile": "no plugin cache and no trusted hooks",
            "missingEvidenceOutcome": "invalidated" if audited_codex_binary(scope) else "blocked-on-named-evidence",
            "auditedStockBoundary": "native SessionStart is first-turn-only on the exact audited binary",
            "trustAction": "not-attempted",
        },
    }


def main() -> int:
    """Validate the private scope and optionally classify both stock transports."""
    args = parse_args()
    try:
        scope = validate_scope(args)
        validate_run_gates(args, scope)
        actual = args.classify_all and args.no_model and args.actual_disposable
        report = validation_report(scope, actual)
        # dry validation is the default and launches no stock process
        if not actual:
            print(json.dumps(report, indent=2, sort_keys=True))
            return 0
        candidates = [run_stdio(scope), classify_unix_source(scope)]
        revalidate_source_digests(scope.provenance)
        report["candidates"] = candidates
        report["quarantineCount"] = sum(
            1 for candidate in candidates if "quarantineCandidate" in candidate
        )
        require(report["quarantineCount"] <= 1, "more than one candidate requested quarantine")
        print(json.dumps(report, indent=2, sort_keys=True))
        return 0
    except (HarnessFailure, OSError, subprocess.SubprocessError) as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1


# run only when invoked as the closed probe command
if __name__ == "__main__":
    raise SystemExit(main())
