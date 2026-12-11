#!/usr/bin/env python3
"""Boot the compiled product against one untrusted stock OMX profile without a model turn."""

from __future__ import annotations

import argparse
import errno
import hashlib
import importlib.util
import json
import os
import re
import signal
import socket
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib.parse import urlsplit

FIXED_ROOT = Path("/tmp/s-000000000001")
SOURCE_REPO = Path(__file__).resolve().parents[1]
PRODUCT_SCHEMA = "rac-stock-omx-product-harness-report/v1"
READY_SCHEMA = "rac-disposable-stock-omx-product-ready/v1"
CLOSED_SCHEMA = "rac-disposable-stock-omx-product-closed/v1"
BROWSER_SCHEMA = "rac-stock-omx-product-browser/v1"
# match the kernel-bounded product scratch ceiling within the approved 512 MiB total
ACTIVE_LIMIT_BYTES = 256 * 1024 * 1024
OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024
PRODUCT_LOG_LIMIT_BYTES = 4 * 1024 * 1024
PRODUCT_START_SECONDS = 90.0
PRODUCT_STOP_SECONDS = 20.0
TMUX_SOCKET = FIXED_ROOT / "tmux/default"
TMUX_SESSION = "rac-product-h1"


class ProductHarnessFailure(RuntimeError):
    """Identify one redacted product qualification gate."""

    def __init__(self, gate: str) -> None:
        """Retain only the fixed gate label, never private diagnostics."""
        super().__init__(gate)
        self.gate = gate


def require(condition: bool, gate: str) -> None:
    """Fail closed with one content-free gate label."""
    # private child output is never part of the operator receipt
    if not condition:
        raise ProductHarnessFailure(gate)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse only the standard disposable scope coordinates."""
    parser = argparse.ArgumentParser(description=__doc__)
    # every input is an existing outer-harness coordinate, not command passthrough
    for name in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin"):
        parser.add_argument(f"--{name}", required=True)
    return parser.parse_args(argv)


def load_script(name: str, filename: str):
    """Load one fixed sibling source module without searching user paths."""
    path = Path(__file__).with_name(filename)
    spec = importlib.util.spec_from_file_location(name, path)
    require(spec is not None and spec.loader is not None, "source-module")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def private_directory(path: Path, create: bool = False) -> Path:
    """Create or validate one canonical owner-only fixture directory."""
    # only the runner may create new directories below the proved fixture
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=False)
    metadata = path.lstat()
    require(stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), "private-directory")
    require(metadata.st_uid == os.getuid(), "private-directory")
    os.chmod(path, 0o700)
    metadata = path.lstat()
    require(stat.S_IMODE(metadata.st_mode) == 0o700, "private-directory")
    require(path.resolve(strict=True) == path, "private-directory")
    return path


def private_file(path: Path) -> None:
    """Require one canonical owner-only regular file."""
    metadata = path.lstat()
    require(stat.S_ISREG(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode), "private-file")
    require(metadata.st_uid == os.getuid() and stat.S_IMODE(metadata.st_mode) & 0o177 == 0, "private-file")
    require(path.resolve(strict=True) == path, "private-file")


def sha256_file(path: Path) -> str:
    """Hash one bounded trust-sensitive profile file."""
    private_file(path)
    metadata = path.stat()
    require(metadata.st_size <= OUTPUT_LIMIT_BYTES, "profile-file-size")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def digest_json(value: Any) -> str:
    """Hash one canonical in-memory evidence object."""
    raw = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return f"sha256:{hashlib.sha256(raw).hexdigest()}"


def fixed_environment(scope, paths) -> dict[str, str]:
    """Build a no-credential environment for source builds and browser checks."""
    stock_bins = {scope.provenance.node_entrypoint.parent, scope.provenance.omx_entrypoint.parent, scope.provenance.codex_entrypoint.parent}
    return {
        "PATH": ":".join([*(str(path) for path in sorted(stock_bins)), "/usr/bin", "/bin"]),
        "HOME": str(paths.home),
        "CODEX_HOME": str(paths.codex_home),
        "TMPDIR": str(paths.tmp),
        "XDG_CONFIG_HOME": str(scope.root / "xdg-config"),
        "XDG_CACHE_HOME": str(scope.root / "xdg-cache"),
        "XDG_DATA_HOME": str(scope.root / "xdg-data"),
        "XDG_STATE_HOME": str(scope.root / "xdg-state"),
        "XDG_RUNTIME_DIR": str(scope.root / "xdg-runtime"),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }


def run_bounded(argv: Sequence[str], *, cwd: Path, env: Mapping[str, str], timeout: float, gate: str) -> bytes:
    """Run one fixed child in its own process group with bounded captured output."""
    process = subprocess.Popen(
        list(argv), cwd=cwd, env=dict(env), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        start_new_session=True, close_fds=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired as error:
        # terminate only this child group, never the outer preflight RAC
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()
        # retain only the fixed last browser machine milestone, not captured diagnostic text
        if gate == "browser-activation-check" and isinstance(error.stderr, bytes):
            stages = re.findall(rb"^\[stock product activation stage\] ([a-z0-9-]{1,64})$", error.stderr, re.MULTILINE)
            if stages:
                raise ProductHarnessFailure(f"browser-activation-timeout-{stages[-1].decode('ascii')}") from error
        raise ProductHarnessFailure(gate) from error
    # only a browser fixture's own content-free phase/status diagnostic may refine its gate
    diagnostic_prefix = {
        "browser-product-check": rb"stock product browser failed",
        "browser-activation-check": rb"stock product activation browser failed",
    }.get(gate)
    if process.returncode != 0 and diagnostic_prefix is not None:
        # an actual no-model rendered-navigation failure identifies only its fixed machine stage
        if gate == "browser-activation-check":
            navigation = re.search(rb"^stock product live owner checkpoint failed: (question-(?:agent-navigation|agent-origin|agent-panel|panel-transcript|manual-input|panel-multiple|panel-hidden|panel-javascript|panel-dashboard-missing|panel-dashboard-http|panel-dashboard-agent-missing|panel-agent-not-rendered|dashboard-outage|browser-park|resume-panel))$", stderr, re.MULTILINE)
            if navigation is not None:
                raise ProductHarnessFailure(navigation.group(1).decode("ascii"))
        diagnostic = re.search(rb"^" + diagnostic_prefix + rb": ([a-z0-9_-]{1,100}(?::[0-9]{3})?)$", stderr, re.MULTILINE)
        if diagnostic is not None:
            raise ProductHarnessFailure(f"{gate}-{diagnostic.group(1).decode('ascii')}")
    require(process.returncode == 0, gate)
    require(len(stdout) <= OUTPUT_LIMIT_BYTES and len(stderr) <= OUTPUT_LIMIT_BYTES, gate)
    return stdout


def require_readonly_sources(wrapper) -> None:
    """Bind builds and runtime helpers to the exact read-only source checkout."""
    sources = (
        SOURCE_REPO,
        SOURCE_REPO / "apps/server/src",
        SOURCE_REPO / "apps/server/tsconfig.json",
        SOURCE_REPO / "apps/server/package.json",
        SOURCE_REPO / "apps/server/node_modules",
        SOURCE_REPO / "apps/server/node_modules/typescript/bin/tsc",
        SOURCE_REPO / "apps/server/node_modules/tsx/dist/cli.mjs",
        SOURCE_REPO / "apps/server/test/helpers/stock-omx-product-rac.ts",
        SOURCE_REPO / "apps/web/src",
        SOURCE_REPO / "apps/web/index.html",
        SOURCE_REPO / "apps/web/vite.config.ts",
        SOURCE_REPO / "apps/web/node_modules",
        SOURCE_REPO / "apps/web/node_modules/vite/bin/vite.js",
        SOURCE_REPO / "apps/web/e2e/stock-omx-product-browser.mjs",
    )
    # every source and dependency coordinate must be frozen by the outer namespace
    for path in sources:
        require(path.exists() and wrapper.path_is_readonly(path), "readonly-source")


def copy_private_file(source: Path, target: Path) -> None:
    """Copy one small read-only source asset into the private checkout."""
    require(source.is_file() and not source.is_symlink(), "source-asset")
    raw = source.read_bytes()
    require(len(raw) <= OUTPUT_LIMIT_BYTES, "source-asset")
    with target.open("xb") as handle:
        os.fchmod(handle.fileno(), 0o600)
        handle.write(raw)


def stage_compiled_product(scope, paths, wrapper, env: Mapping[str, str]) -> dict[str, str]:
    """Compile server and web sources only into the private product checkout."""
    checkout = private_directory(scope.root / "rac")
    apps = private_directory(checkout / "apps", create=True)
    server = private_directory(apps / "server", create=True)
    server_dist = private_directory(server / "dist", create=True)
    web = private_directory(apps / "web", create=True)
    web_dist = private_directory(web / "dist", create=True)
    copy_private_file(SOURCE_REPO / "apps/server/package.json", server / "package.json")
    server_modules = server / "node_modules"
    os.symlink(str(SOURCE_REPO / "apps/server/node_modules"), server_modules, target_is_directory=True)
    require(server_modules.is_symlink() and os.readlink(server_modules) == str(SOURCE_REPO / "apps/server/node_modules"), "dependency-link")
    node = str(scope.provenance.node_entrypoint)
    run_bounded(
        [node, str(SOURCE_REPO / "apps/server/node_modules/typescript/bin/tsc"),
         "-p", str(SOURCE_REPO / "apps/server/tsconfig.json"), "--outDir", str(server_dist)],
        cwd=paths.workspace, env=env, timeout=120.0, gate="server-compile",
    )
    run_bounded(
        # the runner loader avoids Vite's bundled config temp file in read-only node_modules
        [node, str(SOURCE_REPO / "apps/web/node_modules/vite/bin/vite.js"), "build", str(SOURCE_REPO / "apps/web"), "--configLoader", "runner",
         "--outDir", str(web_dist), "--emptyOutDir"],
        cwd=paths.workspace, env={**env, "NODE_ENV": "production"}, timeout=120.0, gate="web-build",
    )
    require((server_dist / "app.js").is_file() and (web_dist / "index.html").is_file(), "compiled-product")
    return {"server": digest_json({"app": wrapper.sha256_file(server_dist / "app.js")}),
            "web": digest_json({"index": wrapper.sha256_file(web_dist / "index.html")})}


def fixture_bytes(root: Path) -> int:
    """Count logical private fixture bytes without following dependency links."""
    total = 0
    entries = 0
    pending = [root]
    # bound traversal and ignore symlink targets outside the fixture
    while pending:
        current = pending.pop()
        with os.scandir(current) as children:
            # inspect each private entry exactly once
            for child in children:
                entries += 1
                require(entries <= 20_000, "fixture-entry-limit")
                metadata = child.stat(follow_symlinks=False)
                # descend only into real private directories
                if stat.S_ISDIR(metadata.st_mode) and not stat.S_ISLNK(metadata.st_mode):
                    pending.append(Path(child.path))
                elif stat.S_ISREG(metadata.st_mode):
                    total += metadata.st_size
        require(total <= ACTIVE_LIMIT_BYTES, "fixture-size-limit")
    return total


def tmux_birth(pid: int) -> tuple[str, str] | None:
    """Read only the one captured disposable tmux process lifetime."""
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
    except FileNotFoundError:
        return None
    fields = raw[raw.rfind(")") + 2:].split()
    require(len(fields) >= 20 and fields[19].isdigit(), "tmux-birth")
    return fields[19], fields[0]


def start_tmux(scope, env: Mapping[str, str]) -> tuple[int, int, int, str]:
    """Start one fixed idle session on the private product socket."""
    tmux_directory = private_directory(scope.root / "tmux", create=True)
    require(tmux_directory == TMUX_SOCKET.parent, "tmux-coordinate")
    require(not TMUX_SOCKET.exists(), "tmux-coordinate")
    try:
        result = run_bounded(
            ["/usr/bin/tmux", "-f", "/dev/null", "-S", str(TMUX_SOCKET), "new-session", "-d", "-s", TMUX_SESSION,
             "-x", "80", "-y", "24", "/usr/bin/sleep", "600"],
            cwd=scope.root, env=env, timeout=10.0, gate="tmux-start",
        )
        require(result == b"", "tmux-start")
        metadata = TMUX_SOCKET.lstat()
        require(stat.S_ISSOCK(metadata.st_mode) and metadata.st_uid == os.getuid(), "tmux-socket")
        raw_pid = run_bounded(["/usr/bin/tmux", "-S", str(TMUX_SOCKET), "display-message", "-p", "#{pid}"], cwd=scope.root, env=env, timeout=5.0, gate="tmux-birth").strip()
        require(raw_pid.isdigit() and int(raw_pid) > 1, "tmux-birth")
        pid = int(raw_pid)
        birth = tmux_birth(pid)
        require(birth is not None and birth[1] not in {"Z", "X"}, "tmux-birth")
        return metadata.st_dev, metadata.st_ino, pid, birth[0]
    except Exception:
        # the coordinate was proved absent immediately before this one fixed creation
        if TMUX_SOCKET.exists():
            subprocess.run(["/usr/bin/tmux", "-S", str(TMUX_SOCKET), "kill-server"], cwd=scope.root, env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
        raise


def stop_tmux(scope, identity: tuple[int, int, int, str], env: Mapping[str, str]) -> bool:
    """Stop only the exact private tmux server created by this runner."""
    metadata = TMUX_SOCKET.lstat()
    require(stat.S_ISSOCK(metadata.st_mode) and (metadata.st_dev, metadata.st_ino) == identity[:2], "tmux-identity")
    birth = tmux_birth(identity[2])
    require(birth is not None and birth[0] == identity[3] and birth[1] not in {"Z", "X"}, "tmux-identity")
    run_bounded(
        ["/usr/bin/tmux", "-S", str(TMUX_SOCKET), "kill-server"],
        cwd=scope.root, env=env, timeout=10.0, gate="tmux-stop",
    )
    # stock tmux can leave its socket inode after an exact successful server exit
    for _ in range(100):
        birth = tmux_birth(identity[2])
        if birth is None or birth[0] != identity[3] or birth[1] in {"Z", "X"}:
            # an absent socket is the usual clean terminal result
            if not TMUX_SOCKET.exists():
                return True
            current = TMUX_SOCKET.lstat()
            require(stat.S_ISSOCK(current.st_mode) and (current.st_dev, current.st_ino) == identity[:2], "tmux-identity")
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(0.1)
                refused = client.connect_ex(str(TMUX_SOCKET))
            require(refused in {errno.ECONNREFUSED, errno.ENOENT}, "tmux-stop")
            # remove only the frozen stale socket after kernel terminal and listener proof
            frozen = TMUX_SOCKET.lstat()
            require((frozen.st_dev, frozen.st_ino) == identity[:2], "tmux-identity")
            TMUX_SOCKET.unlink()
            return True
        time.sleep(0.02)
    raise ProductHarnessFailure("tmux-stop")


def product_environment(scope, paths) -> dict[str, str]:
    """Build the product helper's closed no-credential environment."""
    outer = os.environ.get("RAC_PROBE_OUTER_NS")
    require(outer is not None, "namespace-receipt")
    try:
        parsed = json.loads(outer)
    except json.JSONDecodeError as error:
        raise ProductHarnessFailure("namespace-receipt") from error
    require(isinstance(parsed, dict) and set(parsed) == {"pid", "net", "mnt", "ipc"}, "namespace-receipt")
    env = fixed_environment(scope, paths)
    env.update({
        "RAC_STOCK_FIXTURE_ROOT": str(scope.root),
        "RAC_STOCK_FIXTURE_NONCE": scope.nonce,
        "RAC_PROBE_OUTER_NS": outer,
        "RAC_SERVER_CHECKOUT": str(scope.root / "rac"),
        "RAC_HOST_REPOSITORY": str(scope.root / "rac"),
        "RAC_STOCK_WORKSPACE": str(paths.workspace),
        "RAC_HOST_TMUX_DIR": str(TMUX_SOCKET.parent),
        "RAC_HOST_TMUX_SOURCE": str(TMUX_SOCKET.parent),
        "RAC_ADAPTER_FILES_DIR": str(scope.root / "rac/.data/adapters"),
        "RAC_HOST_NODE_BIN": str(scope.provenance.node_entrypoint),
        # the host login shell must restore the exact stock PATH, not an inherited live profile
        "RAC_HOST_PATH": env["PATH"],
        # a fresh home must not invoke zsh's first-run interactive configuration prompt
        "RAC_HOST_INTERACTIVE_SHELL": "/bin/bash",
        "RAC_TMUX_BIN": "/usr/bin/tmux",
        "RAC_STOCK_CODEX_BIN": str(scope.provenance.codex_entrypoint),
        "RAC_STOCK_OMX_BIN": str(scope.provenance.omx_entrypoint),
    })
    # only the explicitly selected private containment qualification changes launch topology
    if os.environ.get("RAC_STOCK_PRODUCT_CONTAINED") == "1":
        env["RAC_STOCK_PRODUCT_CONTAINED"] = "1"
    # the fixed native sandbox check is a separate no-model qualification mode
    if os.environ.get("RAC_STOCK_PRODUCT_SANDBOX_PROBE") == "1":
        require(os.environ.get("RAC_STOCK_PRODUCT_PROXY") is None, "product-sandbox-probe-scope")
        env["RAC_STOCK_PRODUCT_SANDBOX_PROBE"] = "1"
    # explicit relay coordinates are added only by the gated real-provider runner
    proxy = os.environ.get("RAC_STOCK_PRODUCT_PROXY")
    if proxy is not None:
        require(re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}", proxy) is not None and int(proxy.rsplit(":", 1)[1]) <= 65535, "product-proxy")
        env["RAC_STOCK_PRODUCT_PROXY"] = proxy
    return env


def start_product(scope, env: Mapping[str, str]) -> tuple[subprocess.Popen[bytes], Any]:
    """Start the existing source helper which imports only the private compiled product."""
    log_path = scope.subpaths["logs"] / "product-harness.log"
    log = log_path.open("xb")
    os.fchmod(log.fileno(), 0o600)
    argv = [
        "/usr/bin/prlimit", f"--fsize={PRODUCT_LOG_LIMIT_BYTES}:{PRODUCT_LOG_LIMIT_BYTES}", "--",
        str(scope.provenance.node_entrypoint), str(SOURCE_REPO / "apps/server/node_modules/tsx/dist/cli.mjs"),
        str(SOURCE_REPO / "apps/server/test/helpers/stock-omx-product-rac.ts"),
    ]
    try:
        process = subprocess.Popen(
            argv, cwd=scope.root, env=dict(env), stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True, close_fds=True,
        )
    except Exception:
        # a failed spawn never transfers ownership of the private log descriptor
        log.close()
        raise
    return process, log


def wait_receipt(path: Path, process: subprocess.Popen[bytes], wrapper, timeout: float):
    """Wait for one bounded private receipt while the exact product remains alive."""
    deadline = time.monotonic() + timeout
    # readiness has a technical deadline and never waits on operator input
    while time.monotonic() < deadline:
        if path.is_file():
            return wrapper.read_limited_json(path)
        if process.poll() is not None:
            raise ProductHarnessFailure("product-start")
        time.sleep(0.05)
    raise ProductHarnessFailure("product-start")


def validate_ready(scope, ready: Mapping[str, Any]) -> tuple[str, Path]:
    """Validate the product helper's actual initial listener receipt."""
    required_routes = {
        "launch": "/api/agents/launch", "prompt": "/api/agents/:id/prompt",
        "question": "/api/agents/:id/question", "reconnect": "/api/agents/:id/reconnect-holder",
        "close": "/api/agents/:id",
    }
    require(ready.get("schema") == READY_SCHEMA and ready.get("nonce") == scope.nonce, "product-ready")
    require(isinstance(ready.get("instanceId"), str) and re.fullmatch(r"[0-9a-f-]{36}", ready["instanceId"]) is not None, "product-ready")
    require(isinstance(ready.get("bootId"), str) and re.fullmatch(r"[a-f0-9]{32}", ready["bootId"]) is not None, "product-ready")
    require(ready.get("namespaces") == scope.receipt.get("namespaces"), "product-ready")
    require(ready.get("bootMode") == "initial" and ready.get("provider") == "stock-omx" and ready.get("providerSelected") is True, "product-ready")
    require(ready.get("persistedAgentCount") == 0 and ready.get("qualification") == "pending-operator", "product-ready")
    require(ready.get("trustCommittedByHarness") is False and ready.get("modelRequestIssuedByHarness") is False, "product-ready")
    require(ready.get("compiledCheckout") == str(scope.root / "rac") and ready.get("tmuxSocket") == str(TMUX_SOCKET), "product-ready")
    require(ready.get("workspace") == str(scope.subpaths["workspace"]) and ready.get("home") == str(scope.subpaths["home"]), "product-ready")
    require(ready.get("codexHome") == str(scope.subpaths["codexHome"]) and ready.get("operatorRoutes") == required_routes, "product-ready")
    base_url = ready.get("baseUrl")
    parsed = urlsplit(base_url) if isinstance(base_url, str) else None
    require(parsed is not None and parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port is not None and parsed.path == "", "product-ready")
    credential = Path(str(ready.get("credentialFile")))
    require(credential == scope.subpaths["auth"] / "product-password", "product-ready")
    private_file(credential)
    return base_url, credential


def browser_environment(scope, paths) -> dict[str, str]:
    """Build the private browser environment without adding credentials."""
    env = fixed_environment(scope, paths)
    browser = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    require(browser is not None and Path(browser).is_dir(), "browser-runtime")
    env["PLAYWRIGHT_BROWSERS_PATH"] = browser
    return env


def run_browser(scope, paths, base_url: str, credential: Path) -> dict[str, Any]:
    """Authenticate through the built web app and request only an untrusted preview."""
    output = run_bounded(
        [str(scope.provenance.node_entrypoint), str(SOURCE_REPO / "apps/web/e2e/stock-omx-product-browser.mjs"),
         "--base-url", base_url, "--password-file", str(credential), "--profile-path", str(scope.subpaths["browser"])],
        cwd=scope.root, env=browser_environment(scope, paths), timeout=90.0, gate="browser-product-check",
    )
    require(len(output.splitlines()) == 1, "browser-product-check")
    try:
        report = json.loads(output)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ProductHarnessFailure("browser-product-check") from error
    require(isinstance(report, dict) and report.get("schema") == BROWSER_SCHEMA, "browser-product-check")
    require(report.get("authenticated") is True and report.get("visibleAgentCount") == 0, "browser-product-check")
    require(report.get("trustWrites") == 0 and report.get("threadStartRequests") == 0, "browser-product-check")
    require(report.get("turnStartRequests") == 0 and report.get("modelRequests") == 0, "browser-product-check")
    preview = report.get("hookPreview")
    require(isinstance(preview, dict) and preview.get("count") == 10 and preview.get("pluginCount") == 9, "browser-product-check")
    require(preview.get("sessionFlagCount") == 1 and preview.get("allUntrusted") is True, "browser-product-check")
    require(isinstance(preview.get("digest"), str) and re.fullmatch(r"sha256:[a-f0-9]{64}", preview["digest"]) is not None, "browser-product-check")
    return report


def stop_product(process: subprocess.Popen[bytes], closed_path: Path, wrapper, ready: Mapping[str, Any]) -> Mapping[str, Any]:
    """Gracefully stop only the exact product helper process group."""
    # a live helper owns the listener and understands SIGTERM as graceful close
    if process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=PRODUCT_STOP_SECONDS)
    except subprocess.TimeoutExpired as error:
        # an unresponsive product loses qualification after its own group is stopped
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()
        raise ProductHarnessFailure("product-stop") from error
    require(process.returncode == 0, "product-stop")
    require(closed_path.is_file(), "product-stop")
    closed = wrapper.read_limited_json(closed_path)
    require(closed.get("schema") == CLOSED_SCHEMA and closed.get("closed") is True, "product-stop")
    require(closed.get("nonce") == ready.get("nonce") and closed.get("instanceId") == ready.get("instanceId"), "product-stop")
    require(closed.get("bootId") == ready.get("bootId"), "product-stop")
    require(closed.get("remainingAgentRecords") == 0 and closed.get("qualificationCleanupComplete") is True, "product-stop")
    return closed


def listener_closed(base_url: str) -> bool:
    """Prove the exact loopback listener no longer accepts connections."""
    parsed = urlsplit(base_url)
    require(parsed.hostname == "127.0.0.1" and parsed.port is not None, "listener-stop")
    # allow the kernel a short interval to retire the listener
    for _ in range(100):
        try:
            connection = socket.create_connection(("127.0.0.1", parsed.port), timeout=0.05)
        except OSError:
            return True
        else:
            connection.close()
        time.sleep(0.02)
    raise ProductHarnessFailure("listener-stop")


def quarantine_count(scope) -> int:
    """Require the generated stock metadata pool to have no retained roots."""
    root = scope.root / "rac/.data/structured/stock-omx-metadata"
    require(root.is_dir() and not root.is_symlink(), "metadata-cleanup")
    entries = list(root.iterdir())
    require(entries == [], "metadata-cleanup")
    return 0


def private_holder_diagnostic(scope, env, identity):
    """Classify only the exact fixture's tagged diagnostic holder failure."""
    # a replaced socket never grants authority to inspect a pane
    metadata = TMUX_SOCKET.lstat()
    if (metadata.st_dev, metadata.st_ino) != identity[:2]:
        return "socket-changed"
    rows = run_bounded(["/usr/bin/tmux", "-S", str(TMUX_SOCKET), "list-panes", "-a", "-F", "#{pane_id} #{@rac_role} #{@rac_agent} #{pane_dead} #{pane_current_command}"], cwd=scope.root, env=env, timeout=5, gate="tmux-diagnostic")
    panes = [row.split() for row in rows.decode().splitlines() if re.fullmatch(r"%[0-9]+ holder stock-hook-review-[a-f0-9-]{36} [01] [^\s]+", row)]
    if len(panes) != 1:
        return "no-unique-diagnostic-pane"
    pane, _, _, dead, command = panes[0]
    raw = run_bounded(["/usr/bin/tmux", "-S", str(TMUX_SOCKET), "capture-pane", "-p", "-J", "-t", pane, "-S", "-20"], cwd=scope.root, env=env, timeout=5, gate="tmux-diagnostic")
    # emit categories only, not native or shell output
    categories = {"missing-executable": rb"not found|No such file or directory|ENOENT", "read-only-path": rb"Read-only file system|EROFS", "permission": rb"Permission denied|EACCES", "node-module": rb"ERR_MODULE_NOT_FOUND|Cannot find module|SyntaxError", "socket": rb"cannot serve|EADDRINUSE", "holder-usage": rb"usage: holder", "child-exited": rb"\[holder\].*exited"}
    category = next((label for label, pattern in categories.items() if re.search(pattern, raw, flags=re.IGNORECASE)), "blank" if not raw.strip() else "unclassified")
    command_category = command if command in {"zsh", "bash", "sh", "node", "env", "omx", "sleep", "codex"} else "other"
    holders = scope.root / "rac/.data/structured/holders"
    count = sum(stat.S_ISSOCK(path.lstat().st_mode) for path in holders.iterdir()) if holders.is_dir() else 0
    return f"{category}-{command_category}-dead{dead}-sockets{count}"


def run(args: argparse.Namespace) -> dict[str, Any]:
    """Execute the source-only H1 product boot and return redacted evidence."""
    bootstrap = load_script("stock_product_bootstrap", "verify-stock-omx-bootstrap.py")
    wrapper = bootstrap.load_wrapper()
    profile = load_script("stock_product_profile", "verify-stock-omx-product-profile.py")
    scope = wrapper.validate_scope(args)
    require(scope.root == FIXED_ROOT and scope.provenance.readonly, "fixed-product-scope")
    require_readonly_sources(wrapper)
    home, codex, workspace, state, tmp = [scope.subpaths[key] for key in ("home", "codexHome", "workspace", "omxState", "tmp")]
    paths = wrapper.CandidatePaths("stock-product-h1", home, codex, workspace, state, tmp, None, None, {})
    # the H1 fixture starts with no credentials or pre-existing profile bytes
    require(not any(codex.iterdir()), "fresh-product-profile")
    for name in ("xdg-config", "xdg-cache", "xdg-data"):
        private_directory(home / name, create=True)
    credentials = bootstrap.validate_review_has_no_credentials(codex)
    require(credentials == {"credentialEnvironmentObserved": 0, "credentialFilesObserved": 0}, "credential-fence")
    baseline = bootstrap.private_process_census(wrapper)
    assets, _plugin, cache, _stopper = profile.stage_profile(scope, paths, wrapper, bootstrap)
    require(bootstrap.validate_review_has_no_credentials(codex) == credentials, "credential-fence")
    profile_digest = digest_json(assets)
    config_before = sha256_file(codex / "config.toml")
    hooks_before = sha256_file(cache / "hooks/hooks.json")
    env = fixed_environment(scope, paths)
    build = stage_compiled_product(scope, paths, wrapper, env)
    fixture_bytes(scope.root)
    tmux_identity = start_tmux(scope, env)
    product = None
    product_log = None
    base_url = None
    closed = None
    tmux_closed = False
    try:
        product, product_log = start_product(scope, product_environment(scope, paths))
        ready_path = scope.subpaths["evidence"] / "product-ready-initial.json"
        closed_path = scope.subpaths["evidence"] / "product-closed-initial.json"
        ready = wait_receipt(ready_path, product, wrapper, PRODUCT_START_SECONDS)
        base_url, credential = validate_ready(scope, ready)
        try:
            browser = run_browser(scope, paths, base_url, credential)
        except ProductHarnessFailure as error:
            # preserve only the source-owned stock metadata stage, never native output
            log_path = scope.subpaths["logs"] / "product-harness.log"
            diagnostic = re.search(rb"\[native (?:stock OMX )?hook review\] ([a-z0-9_]{1,100})\b", log_path.read_bytes()[:PRODUCT_LOG_LIMIT_BYTES])
            if diagnostic is not None:
                suffix = diagnostic.group(1).decode('ascii')
                if suffix.startswith(("holder_launch", "holder_connect", "holder_child_birth", "process_identity", "prelaunch_baseline")):
                    try:
                        suffix += "-" + private_holder_diagnostic(scope, env, tmux_identity)
                    except Exception:
                        suffix += "-diagnostic-unavailable"
                raise ProductHarnessFailure(f"{error.gate}-{suffix}") from error
            # a failure outside the host client is distinguished by exact retained metadata roots
            pool = scope.root / "rac/.data/structured/stock-omx-metadata"
            root_count = len(list(pool.iterdir())) if pool.is_dir() else 0
            raise ProductHarnessFailure(f"{error.gate}-metadata_roots{root_count}") from error
        require(sha256_file(codex / "config.toml") == config_before, "trust-write-fence")
        require(sha256_file(cache / "hooks/hooks.json") == hooks_before, "trust-write-fence")
        closed = stop_product(product, closed_path, wrapper, ready)
        tmux_closed = stop_tmux(scope, tmux_identity, env)
        require(listener_closed(base_url), "listener-stop")
        quarantine = quarantine_count(scope)
        remaining = bootstrap.verify_private_process_cleanup(wrapper, baseline)
        require(remaining == 0, "process-cleanup")
        wrapper.revalidate_source_digests(scope.provenance)
        active_bytes = fixture_bytes(scope.root)
        return {
            "schema": PRODUCT_SCHEMA,
            "status": "complete",
            "provider": "stock-omx",
            "compiledProduct": True,
            "productBoot": "initial",
            "browserAuthenticated": True,
            "visibleAgentCount": 0,
            "hookPreview": browser["hookPreview"],
            "profileDigest": profile_digest,
            "build": build,
            "trustWrites": 0,
            "threadStartRequests": 0,
            "turnStartRequests": 0,
            "modelRequests": 0,
            "cleanup": {
                "listenerClosed": True,
                "tmuxClosed": tmux_closed,
                "productClosedReceipt": closed.get("closed") is True,
                "remainingAgentRecords": closed.get("remainingAgentRecords"),
                "remainingPrivatePostBaselineProcesses": remaining,
            },
            "activeBytes": active_bytes,
            "quarantineCount": quarantine,
        }
    finally:
        # close the product before the tmux server, preserving graceful receipt order
        if product is not None and product.poll() is None:
            product.terminate()
            try:
                product.wait(timeout=PRODUCT_STOP_SECONDS)
            except subprocess.TimeoutExpired:
                os.killpg(product.pid, signal.SIGKILL)
                product.wait()
        # close the runner-owned log descriptor after the child exits
        if product_log is not None:
            product_log.close()
        # stop only the originally observed private socket when normal cleanup did not
        if not tmux_closed and TMUX_SOCKET.exists():
            metadata = TMUX_SOCKET.lstat()
            if stat.S_ISSOCK(metadata.st_mode) and (metadata.st_dev, metadata.st_ino) == tmux_identity[:2]:
                subprocess.run(["/usr/bin/tmux", "-S", str(TMUX_SOCKET), "kill-server"], cwd=scope.root, env=env,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)


def main(argv: Sequence[str] | None = None) -> int:
    """Print one redacted terminal receipt or one fixed failure gate."""
    try:
        report = run(parse_args(argv))
    except ProductHarnessFailure as error:
        print(f"stock product harness failed: {error.gate}", file=sys.stderr)
        return 1
    except Exception:
        # unclassified private diagnostics stay inside the disposable fixture
        print("stock product harness failed: private-diagnostic", file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


# execute only as the fixed standalone product runner
if __name__ == "__main__":
    raise SystemExit(main())
