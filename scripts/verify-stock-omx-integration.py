#!/usr/bin/env python3
"""Run bounded no-model stock OMX probes behind a disposable, isolated RAC instance."""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import secrets
import selectors
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
N = Path("/home/ubuntu/n")
STOCK = N / "lib/node_modules"
BROWSER = Path("/home/ubuntu/.cache/ms-playwright/chromium_headless_shell-1228")
BROWSER_MOUNT = Path("/home/ubuntu/rac-probe-browser")
MIB = 1024 * 1024
# all file-backed fixture data shares a stricter no-model ceiling
# reserve four MiB of the evidence budget for redacted external receipts
ACTIVE_LIMIT = 60 * MIB
# compiled product qualification needs both fresh server and web outputs, still below the approved cap
# the fully rendered named browser needs more scratch space than the pre-dashboard fixture
PRODUCT_ACTIVE_LIMIT = 256 * MIB
EVIDENCE_LIMIT = 32 * MIB
MASKS = (".data", ".omx", ".git", "config")
NAMESPACES = ("pid", "net", "mnt", "ipc")
EGRESS_MOUNT = Path("/run/rac-real-provider-egress")
PHASE_SECRET = Path("/tmp/.rac-real-provider-phase-secret")
# explicit operator approval covers this exact new manifest and its stock-marker crosscheck rule
APPROVED_PRODUCT_MANIFEST = "sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f"
PRODUCT_LINEAGE_MODE = "--qualify-product-lineage"
PRODUCT_RECOVERY_MODE = "--qualify-product-recovery"
PRODUCT_SESSION_PREFLIGHT_MODE = "--qualify-product-session-preflight"
PRODUCT_SANDBOX_PREFLIGHT_MODE = "--qualify-product-sandbox-preflight"
PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE = "--qualify-product-native-sandbox-preflight"
PRODUCT_UNSANDBOXED_EXECUTION_MODE = "--qualify-product-unsandboxed-execution"
PRODUCT_ACTIVATION_MODES = {"--activate-product-provider", "--activate-contained-product-provider", PRODUCT_LINEAGE_MODE, PRODUCT_RECOVERY_MODE, PRODUCT_SESSION_PREFLIGHT_MODE, PRODUCT_SANDBOX_PREFLIGHT_MODE, PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE, PRODUCT_UNSANDBOXED_EXECUTION_MODE}
PRODUCT_REAL_MODE = "--qualify-product-provider"
PRODUCT_EXTENDED_MODE = "--qualify-product-extended"
PRODUCT_SESSION_MODE = "--qualify-product-session"
PRODUCT_REAL_MODES = {PRODUCT_REAL_MODE, PRODUCT_EXTENDED_MODE, PRODUCT_SESSION_MODE}
REAL_MODES = {"--qualify-real-provider"} | PRODUCT_REAL_MODES
PRODUCT_MODES = {"--check-product-harness"} | PRODUCT_REAL_MODES | PRODUCT_ACTIVATION_MODES
# these exact bytes are approved only as the disposable qualification dependency
APPROVED_NATIVE_RUNTIME_SHA256 = "05cc2f60c381644827517c9e25947205b9aec95e860160e5c28a03c200b2eefa"
APPROVED_NATIVE_RUNTIME_BYTES = 1469128
APPROVED_NATIVE_RUNTIME = Path("/home/ubuntu/.cache/oh-my-codex/native/0.22.42/linux-x64-musl/omx-runtime/omx-runtime")
NATIVE_RUNTIME_INPUT = Path("/tmp/.rac-approved-native-runtime")
NATIVE_RUNTIME_RECEIPT = "product-fresh-native-runtime-provisioned.json"
NATIVE_RUNTIME_PROVISION_SCHEMA = "rac-stock-omx-fresh-native-runtime-provision/v1"
NATIVE_RUNTIME_PROVISION_STAGES = frozenset({"arguments", "fresh-profile", "scope", "source",
                                           "runtime-publication", "schema", "lease", "cleanup", "receipt"})


def approved_native_runtime_fd():
    """Freeze only the explicitly approved installed executable into a sealed transfer."""
    source = APPROVED_NATIVE_RUNTIME
    try:
        before = source.lstat()
    except OSError as exc:
        raise RuntimeError("approved native runtime unavailable") from exc
    # neither a link nor a writable or replaced artifact can provide the executable
    if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or before.st_nlink != 1
            or before.st_mode & 0o022 or not before.st_mode & stat.S_IXUSR
            or before.st_size != APPROVED_NATIVE_RUNTIME_BYTES or source.resolve(strict=True) != source):
        raise RuntimeError("approved native runtime identity differs")

    def unchanged(current):
        """Bind content reads to the same metadata as the initial path check."""
        fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")
        return all(getattr(before, field) == getattr(current, field) for field in fields)

    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        # reject an inode swap before reading any content
        if not unchanged(os.fstat(stream.fileno())):
            raise RuntimeError("approved native runtime changed")
        payload = stream.read(APPROVED_NATIVE_RUNTIME_BYTES + 1)
        # require the reviewed content and a stable source throughout the bounded read
        if (len(payload) != APPROVED_NATIVE_RUNTIME_BYTES or hashlib.sha256(payload).hexdigest() != APPROVED_NATIVE_RUNTIME_SHA256
                or not unchanged(os.fstat(stream.fileno())) or not unchanged(source.lstat()) or source.resolve(strict=True) != source):
            raise RuntimeError("approved native runtime content differs")
    fd = os.memfd_create("rac-approved-native-runtime", flags=os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    try:
        # a sealed anonymous file transfers only the approved bytes across the private mount boundary
        if os.write(fd, payload) != len(payload):
            raise RuntimeError("approved native runtime transfer incomplete")
        seals = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS, seals)
        # prove the anonymous input is now immutable
        if fcntl.fcntl(fd, fcntl.F_GET_SEALS) != seals:
            raise RuntimeError("approved native runtime transfer not sealed")
        os.lseek(fd, 0, os.SEEK_SET)
        return fd
    except BaseException:
        os.close(fd)
        raise


def native_runtime_refusal_stage(result):
    """Extract only the fixed bounded diagnostic of a failed fresh provision."""
    # a successful exit or oversized response has no admissible diagnostic
    if result.returncode == 0 or len(result.stdout) > 4096:
        return None
    try:
        report = json.loads(result.stdout)
    except ValueError:
        return None
    # reject additional fields and every caller-controlled string
    if (isinstance(report, dict) and set(report) == {"schema", "status", "stage"}
            and report["schema"] == NATIVE_RUNTIME_PROVISION_SCHEMA and report["status"] == "refused"
            and isinstance(report["stage"], str) and report["stage"] in NATIVE_RUNTIME_PROVISION_STAGES):
        return report["stage"]
    return None


def provision_fresh_native_runtime(root, nonce, approved_digest):
    """Stage the fixed dependency before starting any native product or provider relay."""
    # no alternative fixture coordinate or hook approval can select this route
    if root != Path("/tmp/s-000000000001") or approved_digest != APPROVED_PRODUCT_MANIFEST:
        raise RuntimeError("native runtime provisioning scope differs")
    env = {"HOME": str(root / "home"), "PATH": f"{N}/bin:/usr/bin:/bin", "TMPDIR": str(root / "tmp"),
           "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "OMX_NATIVE_AUTO_FETCH": "0"}
    command = [str(N / "bin/node"), str(REPO / "scripts/provision-stock-omx-qualified-native-runtime.mjs")]
    refusal_stage = None
    try:
        result = subprocess.run(command, cwd=root, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45, check=False)
        refusal_stage = native_runtime_refusal_stage(result)
        expected = {"schema": NATIVE_RUNTIME_PROVISION_SCHEMA, "nonce": nonce,
                    "approvedReviewDigest": approved_digest, "sha256": APPROVED_NATIVE_RUNTIME_SHA256,
                    "bytes": APPROVED_NATIVE_RUNTIME_BYTES, "relativePath": "home/.cache/oh-my-codex/native/0.22.42/linux-x64/omx-runtime/omx-runtime",
                    "verifiedResolver": True, "schemaProbePassed": True, "leaseProbePassed": True,
                    "stockPublisher": True, "modelRequests": 0, "credentialReads": 0}
        # require the exact content-free report and a separately retained private receipt
        if (result.returncode != 0 or result.stderr or len(result.stdout) > 4096
                or json.dumps(json.loads(result.stdout), sort_keys=True) != json.dumps(expected, sort_keys=True)
                or os.path.lexists(NATIVE_RUNTIME_INPUT)):
            raise RuntimeError("native runtime provisioning refused")
        receipt = root / "evidence" / NATIVE_RUNTIME_RECEIPT
        info = receipt.lstat()
        # no symlink, foreign owner or extra payload can substitute the persisted staging proof
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 4096 or receipt.resolve(strict=True) != receipt):
            raise RuntimeError("native runtime provisioning receipt differs")
        with os.fdopen(os.open(receipt, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            # the persisted report must be exactly the one just returned by the closed source helper
            if os.fstat(stream.fileno()) != info or stream.read(4097) != result.stdout:
                raise RuntimeError("native runtime provisioning receipt differs")
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        # uncertain native lease subprocesses are settled by the enclosing kernel namespace
        suffix = f" at {refusal_stage}" if refusal_stage is not None else ""
        raise NamespaceAbort("fresh native runtime provisioning failed" + suffix) from exc
    print(json.dumps({"freshNativeRuntime": "verified", "sha256": APPROVED_NATIVE_RUNTIME_SHA256,
                      "schemaProbePassed": True, "leaseProbePassed": True, "modelRequests": 0}), flush=True)


def active_limit(mode):
    """Allow the narrowly scoped compiled product boot within the approved storage envelope."""
    return PRODUCT_ACTIVE_LIMIT if mode in PRODUCT_MODES else ACTIVE_LIMIT


def load_private_egress():
    """Load the source-owned relay without opening any socket on import."""
    path = REPO / "scripts/stock-omx-private-egress.py"
    spec = importlib.util.spec_from_file_location("stock_omx_private_egress", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("private egress module unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def consume_phase_secret(path):
    """Consume one exact supervisor secret before starting any disposable child."""
    metadata = path.lstat()
    if path.is_symlink() or not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o600:
        raise RuntimeError("real-provider phase secret identity mismatch")
    secret = path.read_text()
    if len(secret) != 64 or any(char not in "0123456789abcdef" for char in secret):
        raise RuntimeError("real-provider phase secret is malformed")
    current = path.lstat()
    if (current.st_dev, current.st_ino) != (metadata.st_dev, metadata.st_ino):
        raise RuntimeError("real-provider phase secret changed")
    path.unlink()
    return secret


def namespaces():
    """Capture kernel namespace identities, not environment ownership labels."""
    return {name: os.readlink(f"/proc/self/ns/{name}") for name in NAMESPACES}


def storage_preflight():
    """Require margin on both the active WSL and Windows backing filesystems."""
    free = {}
    for name, path in (("guest", Path("/")), ("backing", Path("/mnt/c"))):
        free[name] = shutil.disk_usage(path).free
        if free[name] < 1024 * MIB:
            raise RuntimeError(f"{name} free space below one GiB")
    return free


def shared_root_inventory():
    """Observe only identity metadata; never read records, sockets or credentials."""
    uid = os.getuid()
    roots = [
        *(REPO / name for name in MASKS),
        REPO / ".env", REPO / "compose.override.yaml",
        Path("/home/ubuntu/.codex"), Path("/home/ubuntu/.omx"),
        Path(f"/tmp/remote-agent-console-{uid}"), Path(f"/tmp/tmux-{uid}"),
        Path(f"/run/user/{uid}"), Path("/run"),
    ]
    inventory = []
    for path in roots:
        # a missing root is explicit and distinct from a changed existing root
        try:
            metadata = path.lstat()
            inventory.append((metadata.st_dev, metadata.st_ino, metadata.st_uid, stat.S_IFMT(metadata.st_mode)))
        except FileNotFoundError:
            inventory.append(None)
    return inventory


def run_isolated(mode, approved_digest=None):
    """Make production state invisible and writable storage kernel-bounded."""
    free = storage_preflight()
    if not BROWSER.is_dir():
        raise RuntimeError("installed Playwright headless shell unavailable")
    runtime_fd = None
    if mode in PRODUCT_REAL_MODES:
        # refuse missing or changed stock bytes before creating a relay, browser or native login
        if approved_digest != APPROVED_PRODUCT_MANIFEST:
            raise RuntimeError("native runtime provisioning requires the approved profile")
        runtime_fd = approved_native_runtime_fd()
    try:
        return run_isolated_scope(mode, approved_digest, free, runtime_fd)
    finally:
        # release only the anonymous transfer created for this fixture
        if runtime_fd is not None:
            os.close(runtime_fd)


def run_isolated_scope(mode, approved_digest, free, runtime_fd):
    """Launch the closed fixture with an already sealed optional runtime transfer."""
    # the legacy real-provider route and no-model probes cannot carry the new input
    if (runtime_fd is not None) != (mode in PRODUCT_REAL_MODES):
        raise RuntimeError("native runtime transfer scope differs")
    outer = namespaces()
    relay = None
    gate = None
    relay_thread = None
    gate_thread = None
    gate_result = []
    egress_evidence = None
    secret_fd = None
    supervisor_dir = None
    # real-provider authority is created only for the exact closed qualification route
    if mode in REAL_MODES:
        egress = load_private_egress()
        supervisor_dir = Path(tempfile.mkdtemp(prefix="rac-real-provider-egress-"))
        supervisor_dir.chmod(0o700)
        phase_nonce = secrets.token_hex(32)
        relay = egress.PrivateEgress(supervisor_dir / "relay.sock")
        gate = egress.OwnerProofGate(supervisor_dir / "control.sock", phase_nonce, approved_digest)
        relay_thread = threading.Thread(target=relay.serve_forever, name="private-egress-relay")

        def serve_gate():
            """Retain the exact one-use phase result for final qualification."""
            gate_result.append(gate.serve_once(relay))

        gate_thread = threading.Thread(target=serve_gate, name="private-egress-owner-gate")
        relay_thread.start()
        secret_fd = os.memfd_create("rac-real-provider-phase", flags=os.MFD_CLOEXEC)
        os.write(secret_fd, phase_nonce.encode("ascii"))
        os.lseek(secret_fd, 0, os.SEEK_SET)
    argv = [
        "/usr/bin/bwrap", "--unshare-net", "--unshare-pid", "--unshare-ipc",
        "--die-with-parent", "--new-session", "--ro-bind", "/", "/",
        "--proc", "/proc", "--dev", "/dev",
        "--size", str(active_limit(mode)), "--tmpfs", "/tmp",
        "--size", str(16 * MIB), "--tmpfs", "/dev/shm",
        "--tmpfs", "/run",
        "--tmpfs", "/mnt", "--remount-ro", "/mnt",
        "--tmpfs", "/home", "--dir", "/home/ubuntu",
        "--ro-bind", str(N), str(N),
        "--ro-bind", str(REPO), str(REPO),
        "--dir", str(BROWSER_MOUNT),
        "--ro-bind", str(BROWSER), str(BROWSER_MOUNT / BROWSER.name),
    ]
    # mount only the two owned Unix sockets and copy one finite secret into private tmpfs
    if mode in REAL_MODES:
        argv += [
            "--dir", str(EGRESS_MOUNT),
            "--ro-bind", str(supervisor_dir), str(EGRESS_MOUNT),
            "--perms", "0600", "--file", str(secret_fd), str(PHASE_SECRET),
        ]
    # copy only this anonymous finite input into private tmpfs, never bind a host cache
    if runtime_fd is not None:
        argv += ["--perms", "0600", "--file", str(runtime_fd), str(NATIVE_RUNTIME_INPUT)]
    argv += ["--remount-ro", "/run"]
    # hide every known live repository state root even from read-only consumers
    for name in MASKS:
        path = str(REPO / name)
        argv += ["--tmpfs", path, "--remount-ro", path]
    for name in (".env", "compose.override.yaml"):
        if (REPO / name).exists():
            argv += ["--ro-bind", "/dev/null", str(REPO / name)]
    argv += [
        "--remount-ro", "/home", "--clearenv",
        "--setenv", "PATH", f"{N}/bin:/usr/bin:/bin",
        "--setenv", "LANG", "C.UTF-8",
        "--setenv", "RAC_PROBE_OUTER_NS", json.dumps(outer, separators=(",", ":")),
        "--setenv", "RAC_PROBE_FREE", json.dumps(free, separators=(",", ":")),
        "--chdir", "/tmp", "/usr/bin/python3", str(Path(__file__).resolve()),
        "--inside",
    ]
    # only the fixed read-only reviewer or prior classifier may enter the namespace
    if mode is not None:
        argv.append(mode)
        # approved routes carry only their exact reviewed digest
        if mode in {"--activate-bootstrap", "--qualify-lineage"} | REAL_MODES | PRODUCT_ACTIVATION_MODES:
            argv.append(approved_digest)
    # bounded runtime readiness/probe deadlines are not operator-question deadlines
    before = shared_root_inventory()
    result_code = 1
    stable = False
    try:
        pass_fds = tuple(fd for fd in (secret_fd, runtime_fd) if fd is not None)
        process = subprocess.Popen(argv, pass_fds=pass_fds)
        if gate is not None:
            gate.bind_runner_scope(process.pid, REPO / ("scripts/verify-stock-omx-product-real-provider.py" if mode in PRODUCT_REAL_MODES else "scripts/verify-stock-omx-real-provider.py"))
            gate_thread.start()
        result_code = process.wait()
        after = shared_root_inventory()
        stable = before == after
        print(json.dumps({"sharedRootIdentityCount": len(before), "sharedRootIdentitiesUnchanged": stable}), flush=True)
    finally:
        # close the copied source descriptor before settling its exact socket fixture
        if secret_fd is not None:
            os.close(secret_fd)
        if gate is not None:
            gate.close_fixture()
            if gate_thread.ident is not None:
                gate_thread.join()
        if relay is not None:
            relay.close_fixture()
            relay_thread.join()
            # report only settled aggregate categories after every relay worker exits
            if gate_result == [True]:
                terminal_gate = "opened"
            elif gate is not None and gate.connection_seen:
                terminal_gate = "rejected"
            else:
                terminal_gate = "not-attempted"
            egress_evidence = relay.budget.terminal_evidence(terminal_gate)
            print(json.dumps({"egressEvidence": egress_evidence}, sort_keys=True), flush=True)
        if supervisor_dir is not None:
            supervisor_dir.rmdir()
    # unexplained replacement or an unproved owner transition never qualifies
    owner_qualified = mode not in REAL_MODES or gate_result == [True]
    # an actual product question needs both authenticated and gated model traffic within the fixed relay limits
    if mode in PRODUCT_REAL_MODES:
        owner_qualified = owner_qualified and egress_evidence is not None and egress_evidence["authConnectAccepted"] > 0 and egress_evidence["modelConnectAccepted"] > 0
    return result_code if stable and owner_qualified else 1


def make_root(mode=None):
    """Create distinct canonical private paths; no symlink or live alias allowed."""
    # product review uses a repeatable absolute hook coordinate inside a fresh private tmpfs
    root = Path("/tmp") / ("s-000000000001" if mode in PRODUCT_MODES | {"--review-product-provider"} else f"s-{secrets.token_hex(6)}")
    root.mkdir(mode=0o700)
    relative = {
        "home": "home", "codexHome": "codex", "workspace": "work",
        "omxState": "work/.omx", "racData": "rac/.data", "auth": "auth",
        "sessions": "sessions", "answers": "answers", "holders": "holders",
        "listeners": "listeners", "logs": "logs", "evidence": "evidence",
        "browser": "browser", "tmp": "tmp",
    }
    paths = {}
    for key, name in relative.items():
        path = root / name
        path.mkdir(mode=0o700, parents=True, exist_ok=False)
        if path.resolve() != path or path.stat().st_uid != os.getuid():
            raise RuntimeError("private path identity mismatch")
        paths[key] = str(path)
    # separate bounded raw log/evidence capture from active state
    for name in ("xdg-config", "xdg-cache", "xdg-data", "xdg-state", "xdg-runtime"):
        (root / name).mkdir(mode=0o700)
    return root, paths


def stock_paths():
    """Resolve the installed public entrypoints and their packaged executable."""
    omx, codex = N / "bin/omx", N / "bin/codex"
    omx_root, codex_root = STOCK / "oh-my-codex", STOCK / "@openai/codex"
    native = codex_root / "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
    return {key: str(value) for key, value in {
        "omxEntrypoint": omx, "omxRealpath": omx.resolve(strict=True),
        "codexEntrypoint": codex, "codexRealpath": codex.resolve(strict=True),
        "omxPackageRoot": omx_root.resolve(strict=True),
        "codexPackageRoot": codex_root.resolve(strict=True),
        "codexNativeRealpath": native.resolve(strict=True),
    }.items()}


def wait_receipt(path, process, seconds=60):
    """Wait only for bounded fixture startup, never on a human question."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if process.poll() is not None:
            raise RuntimeError(f"RAC fixture exited ({process.returncode})")
        # a newly created receipt may not have completed its write yet
        if path.is_file():
            try:
                return json.loads(path.read_text())
            except json.JSONDecodeError:
                pass
        time.sleep(0.05)
    raise RuntimeError("private RAC startup receipt missing")


def used_bytes(root):
    """Count allocated private files without following symlinks outside the fixture."""
    total = 0
    for directory, _, files in os.walk(root, followlinks=False):
        for name in files:
            total += (Path(directory) / name).lstat().st_blocks * 512
    return total


def sample_peak(stop, highwater, pressure_root=None, pressure_limit=None):
    """Measure the private tmpfs periodically; the mount ceilings bound unsampled peaks."""
    thresholds = iter((128 * MIB, 192 * MIB, 240 * MIB)) if pressure_root is not None else iter(())
    threshold = next(thresholds, None)
    while not stop.is_set():
        tmp_used, shm_used = (shutil.disk_usage(path).used for path in ("/tmp", "/dev/shm"))
        used = tmp_used + shm_used
        highwater[0] = max(highwater[0], used)
        # classify pressure while allocations still exist, not only after browser teardown
        if threshold is not None and used >= threshold:
            try:
                observation = product_storage_categories(pressure_root)
                observation.update(private_tmpfs_fds(pressure_root))
                print(json.dumps({"privateProductPressure": {"tmpfsBytes": tmp_used, "shmBytes": shm_used, **observation}}, sort_keys=True), flush=True)
            except Exception:
                print(json.dumps({"privateProductPressure": {"tmpfsBytes": tmp_used, "shmBytes": shm_used, "complete": False}}), flush=True)
            threshold = next(thresholds, None)
            # never spend a full machine deadline against a nearly exhausted disposable mount
            if threshold is None and pressure_limit is not None:
                pressure_limit.set()
        stop.wait(0.05)


def assert_isolated(mode):
    """Fail before process launch if any live scope is still accessible."""
    outer = json.loads(os.environ["RAC_PROBE_OUTER_NS"])
    inner = namespaces()
    if any(inner[name] == outer[name] for name in NAMESPACES):
        raise RuntimeError("required kernel namespace was not isolated")
    if set(os.listdir("/home/ubuntu")) != {"n", "remoteagents", "rac-probe-browser"}:
        raise RuntimeError("unexpected host home visibility")
    for name in MASKS:
        if any((REPO / name).iterdir()):
            raise RuntimeError("production repository state visible")
    expected_run = [EGRESS_MOUNT.name] if mode in REAL_MODES else []
    if os.listdir("/mnt") or os.listdir("/run") != expected_run:
        raise RuntimeError("host mount or runtime socket visible")
    # the real-provider mount contains only the exact supervisor-owned sockets
    if mode in REAL_MODES and set(os.listdir(EGRESS_MOUNT)) != {"relay.sock", "control.sock"}:
        raise RuntimeError("private egress socket inventory mismatch")
    return inner


class NamespaceAbort(RuntimeError):
    """An uncertain descendant lifetime must be settled by the enclosing namespace."""


def product_storage_categories(root):
    """Report bounded allocated-byte categories only from the exact private fixture."""
    categories = {name: 0 for name in ("browser", "codex", "home", "rac", "tmp", "logs", "evidence", "other")}
    seen = set()
    count = 0
    # no content or paths are retained and symlinks are never followed
    for directory, subdirs, files in os.walk(root, followlinks=False):
        relative = Path(directory).relative_to(root)
        category = relative.parts[0] if relative.parts and relative.parts[0] in categories else "other"
        for name in subdirs + files:
            count += 1
            if count > 100_000:
                return {"allocatedBytesByCategory": categories, "complete": False}
            try:
                entry = (Path(directory) / name).lstat()
            except OSError:
                continue
            identity = (entry.st_dev, entry.st_ino)
            if identity not in seen:
                seen.add(identity)
                entry_category = name if not relative.parts and name in categories else category
                categories[entry_category] += entry.st_blocks * 512
    return {"allocatedBytesByCategory": categories, "complete": True}


def private_tmpfs_fds(root):
    """Count only private tmpfs file metadata, including unlinked allocations."""
    device = Path("/tmp").stat().st_dev
    named = 0
    seen = set()
    # the entire /tmp mount belongs to this already-proved disposable namespace
    for directory, _, files in os.walk("/tmp", followlinks=False):
        for name in files:
            path = Path(directory) / name
            try:
                entry = path.lstat()
                identity = (entry.st_dev, entry.st_ino)
                if entry.st_dev == device and identity not in seen:
                    seen.add(identity)
                    named += entry.st_blocks * 512
            except OSError:
                continue
            if len(seen) > 100_000:
                return {"namedTmpfsBytes": named, "fdCensusComplete": False}
    allocations = {name: 0 for name in ("chromium", "node", "codex", "python", "tmux", "other")}
    # only numeric processes in this private PID namespace are visible
    for process in Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            command = (process / "comm").read_text()[:64].lower()
            category = "chromium" if "chrome" in command or "chromium" in command else next((name for name in ("node", "codex", "python", "tmux") if command.startswith(name)), "other")
            for descriptor in (process / "fd").iterdir():
                try:
                    entry = descriptor.stat()
                    identity = (entry.st_dev, entry.st_ino)
                    if entry.st_dev == device and stat.S_ISREG(entry.st_mode) and identity not in seen:
                        seen.add(identity)
                        allocations[category] += entry.st_blocks * 512
                except OSError:
                    continue
                if len(seen) > 100_000:
                    return {"namedTmpfsBytes": named, "unlinkedFdBytesByProcess": allocations, "fdCensusComplete": False}
        except OSError:
            continue
    return {"namedTmpfsBytes": named, "unlinkedFdBytesByProcess": allocations, "fdCensusComplete": True}


def valid_v1_execution_prerequisite(report, approved_digest):
    """Require actual compiled stock-owner execution, exact trust and complete no-model disposal."""
    # refuse alternate schemas and unproved startup policy without interpreting standalone controls
    if not isinstance(report, dict) or approved_digest != APPROVED_PRODUCT_MANIFEST or (
            report.get("schema") != "rac-stock-omx-product-unsandboxed-execution-preflight-report/v1"
            or report.get("status") != "complete" or report.get("provider") != "stock-omx"
            or report.get("approvedReviewDigest") != approved_digest or report.get("compiledProduct") is not True
            or report.get("contained") is not True or report.get("sameStoppedOwner") is not True
            or report.get("nativeExecutionFeasible") is not True or report.get("toolSandboxEnabled") is not False
            or report.get("effectiveSandbox") != "danger-full-access"):
        return False
    native, credentials, trust, retained, cleanup, disposal, roots, build = (
        report.get(key) for key in ("nativeExecution", "credentials", "trust", "retainedSession", "cleanup", "disposal", "sharedRoots", "build")
    )
    # missing or malformed evidence cannot qualify any real provider route
    if not all(isinstance(group, dict) for group in (native, credentials, trust, retained, cleanup, disposal, roots, build)):
        return False
    flags = {"permissionDenied", "sandboxSetup", "namespaceFailure", "bubblewrapFailure", "missingFile"}
    classification = native.get("classification")
    # only the exact redacted successful fixed command can establish feasibility
    if (set(native) != {"status", "category", "exitCode", "expectedOutput", "classification", "effectiveSandbox"}
            or native.get("status") != "passed" or native.get("category") != "exact-pwd"
            or type(native.get("exitCode")) is not int or native["exitCode"] != 0
            or native.get("expectedOutput") is not True or native.get("effectiveSandbox") != "danger-full-access"
            or not isinstance(classification, dict) or set(classification) != flags
            or any(value is not False for value in classification.values())):
        return False
    # standalone diagnostics are not receipt substitutes
    if any(report.get(key) is not None for key in ("standaloneNativeControl", "standaloneOmxControl", "pidIsolatedNativeControl")):
        return False
    # exact numeric evidence excludes booleans and missing counts
    def counts(record, expected):
        return all(type(record.get(key)) is int and record[key] == value for key, value in expected.items())

    # check digest shape without imposing a binary or release pin
    def digest(value):
        return isinstance(value, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", value) is not None

    return (counts(report, {"modelRequests": 0, "quarantineCount": 0})
            and counts(credentials, {"credentialFilesObserved": 0, "credentialEnvironmentObserved": 0})
            and counts(trust, {"writes": 10, "extraTrustedRows": 0}) and trust.get("nativeExactReadback") is True
            and digest(trust.get("stateDigest")) and digest(retained.get("sameOwnerReceipt"))
            and digest(build.get("server")) and digest(build.get("web"))
            and retained.get("sameAgentThreadAndProcessGeneration") is True and retained.get("sameBrowserDevice") is True
            and retained.get("noRepeatedLoginTrustOrLaunch") is True
            and counts(retained, {"separateBrowserProcesses": 3, "inspectMutationCount": 0,
                                  "closeMutationCount": 1, "ordinaryPromptAdmissions": 0})
            and counts(cleanup, {"remainingPrivatePostBaselineProcesses": 0, "remainingAgentRecords": 0, "quarantineCount": 0})
            and cleanup.get("listenerClosed") is True and cleanup.get("tmuxClosed") is True
            and cleanup.get("productClosedReceipt") is True
            and disposal.get("fixtureRemoved") is True and disposal.get("gracefulRacClose") is True
            and counts(disposal, {"retainedRawBytes": 0, "quarantineBytes": 0})
            and roots.get("sharedRootIdentitiesUnchanged") is True and counts(roots, {"sharedRootIdentityCount": 12}))


def completed_execution_refusal(result, mode, report):
    """Admit only a classified execution failure with exact successful product cleanup."""
    # no other qualifier or unclassified failure may use this cleanup path
    if result != 2 or mode != PRODUCT_UNSANDBOXED_EXECUTION_MODE or not isinstance(report, dict):
        return False
    cleanup, native = report.get("cleanup"), report.get("nativeExecution")
    return (report.get("schema") == "rac-stock-omx-product-unsandboxed-execution-preflight-report/v1"
            and report.get("status") == "execution-unavailable" and report.get("nativeExecutionFeasible") is False
            and report.get("toolSandboxEnabled") is False and report.get("effectiveSandbox") == "danger-full-access"
            and report.get("sameStoppedOwner") is True and report.get("modelRequests") == 0
            and report.get("quarantineCount") == 0 and isinstance(native, dict)
            and native.get("status") == "failed" and native.get("effectiveSandbox") == "danger-full-access"
            and isinstance(cleanup, dict) and cleanup.get("remainingPrivatePostBaselineProcesses") == 0
            and cleanup.get("remainingAgentRecords") == 0 and cleanup.get("quarantineCount") == 0
            and cleanup.get("listenerClosed") is True and cleanup.get("tmuxClosed") is True
            and cleanup.get("productClosedReceipt") is True)


def bounded_classification(command, root, env, private_values, timeout_seconds=180, pressure_limit=None, mode=None):
    """Capture only a finite redacted receipt; no raw process output is retained."""
    process = subprocess.Popen(command, cwd=root, env=env, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, start_new_session=True)
    selector = selectors.DefaultSelector()
    buffers = {"stdout": bytearray(), "stderr": bytearray()}
    deadline = time.monotonic() + timeout_seconds
    try:
        # the wrapper's own protocol/diagnostic collectors enforce their tighter caps
        for name in buffers:
            stream = getattr(process, name)
            selector.register(stream, selectors.EVENT_READ, name)
        while selector.get_map():
            if pressure_limit is not None and pressure_limit.is_set():
                print("classification failed: private-product-memory-pressure", file=sys.stderr)
                raise NamespaceAbort("private product tmpfs pressure limit")
            remaining = deadline - time.monotonic()
            # this deadline is solely for the no-model subprocess
            if remaining <= 0:
                raise RuntimeError("classification deadline exceeded")
            for key, _ in selector.select(min(remaining, 0.25)):
                block = os.read(key.fileobj.fileno(), 65536)
                # EOF closes only this capture stream
                if not block:
                    selector.unregister(key.fileobj)
                    continue
                if sum(map(len, buffers.values())) + len(block) > MIB:
                    raise RuntimeError("classification receipt exceeds one MiB")
                buffers[key.data].extend(block)
        result = process.wait(timeout=max(0.1, deadline - time.monotonic()))
        # the reviewed helper emits bounded JSON, never raw transcript output
        if result == 0 or result == 2 and mode == PRODUCT_UNSANDBOXED_EXECUTION_MODE:
            report = json.loads(buffers["stdout"])
            # only a completed explicit execution refusal may retain its nonzero status with ordinary cleanup
            if result != 0 and not completed_execution_refusal(result, mode, report):
                raise NamespaceAbort("failed classification did not prove exact private cleanup")
            # a missing or ambiguous exact cleanup receipt requires namespace disposal
            if report.get("quarantineCount") != 0:
                raise NamespaceAbort("classifier did not prove exact private cleanup")
            serialized = json.dumps(report, sort_keys=True)
            for value in private_values:
                serialized = serialized.replace(value, "<private>")
            print(serialized, flush=True)
        else:
            # diagnostics are source-owned failure summaries, not native output
            diagnostic = buffers["stderr"].decode("utf-8", errors="replace")[:1024]
            for value in private_values:
                diagnostic = diagnostic.replace(value, "<private>")
            print(f"classification failed: {diagnostic}", file=sys.stderr)
            raise NamespaceAbort("classifier exited without an exact cleanup receipt")
        return result
    except BaseException as error:
        # do not attempt filesystem cleanup while an unproved child may still own it
        if timeout_seconds > 180:
            print(json.dumps({"privateProductStorage": product_storage_categories(root)}, sort_keys=True), flush=True)
        raise NamespaceAbort("classifier scope requires kernel namespace disposal") from error
    finally:
        selector.close()
        # the enclosing bwrap namespace owns any additionally spawned descendants
        if process.poll() is None:
            process.kill()
            process.wait()


def streamed_qualification(command, root, env):
    """Stream operator-visible auth and questions without any response deadline."""
    process = subprocess.Popen(command, cwd=root, env=env)
    try:
        # explicit operator responses and device authentication may wait indefinitely
        return process.wait()
    except BaseException:
        # settle only the exact fixed runner before the namespace supervisor exits
        if process.poll() is None:
            process.terminate()
            process.wait()
        raise


def inside(mode, approved_digest=None):
    """Start the real private RAC app, authenticate, then run fixed probes."""
    inner = assert_isolated(mode)
    free = json.loads(os.environ["RAC_PROBE_FREE"])
    # consume host authority before the disposable RAC or stock processes exist
    phase_secret = consume_phase_secret(PHASE_SECRET) if mode in REAL_MODES else None
    root, paths = make_root(mode)
    nonce = secrets.token_hex(16)
    env = {
        "PATH": f"{N}/bin:/usr/bin:/bin", "LANG": "C.UTF-8",
        "HOME": paths["home"], "CODEX_HOME": paths["codexHome"],
        "TMPDIR": paths["tmp"], "RAC_SERVER_CHECKOUT": str(root / "rac"),
        "RAC_HOST_TMUX_SOURCE": str(root / "holders"), "RAC_TMUX_BIN": "/bin/false",
        "RAC_STOCK_FIXTURE_ROOT": str(root), "RAC_STOCK_FIXTURE_NONCE": nonce,
        "PLAYWRIGHT_BROWSERS_PATH": str(BROWSER_MOUNT),
    }
    # the compiled product helper independently proves the actual outer namespace identities
    if mode in PRODUCT_MODES:
        env["RAC_PROBE_OUTER_NS"] = os.environ["RAC_PROBE_OUTER_NS"]
    # containment qualification is independently selected and does not change the reviewed hook bytes
    if mode in {"--activate-contained-product-provider", PRODUCT_LINEAGE_MODE, PRODUCT_RECOVERY_MODE, PRODUCT_SESSION_PREFLIGHT_MODE, PRODUCT_SANDBOX_PREFLIGHT_MODE, PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE, PRODUCT_UNSANDBOXED_EXECUTION_MODE} | PRODUCT_REAL_MODES:
        env["RAC_STOCK_PRODUCT_CONTAINED"] = "1"
    # give every freedesktop path a private home, including transient state
    for name in ("config", "cache", "data", "state", "runtime"):
        env[f"XDG_{name.upper()}_HOME" if name != "runtime" else "XDG_RUNTIME_DIR"] = str(root / f"xdg-{name}")
    process = None
    log = Path(paths["logs"]) / "rac.log"
    ready_file = Path(paths["evidence"]) / "ready.json"
    auth_file = Path(paths["evidence"]) / "auth.json"
    peak = 0
    status = 1
    instance_id = None
    namespace_only_cleanup = False
    highwater = [0]
    stop_sampling = threading.Event()
    pressure_limit = threading.Event() if mode in PRODUCT_ACTIVATION_MODES else None
    sampler = threading.Thread(target=sample_peak, args=(stop_sampling, highwater, root if pressure_limit is not None else None, pressure_limit), daemon=True)
    sampler.start()
    bridge = None
    bridge_thread = None
    runner_secret_file = None
    try:
        # file-size ceiling applies to the private RAC fixture and its browser children
        with log.open("xb") as output:
            process = subprocess.Popen(
                ["/usr/bin/prlimit", f"--fsize={EVIDENCE_LIMIT}:{EVIDENCE_LIMIT}", "--", str(N / "bin/node"), str(REPO / "apps/server/node_modules/tsx/dist/cli.mjs"),
                 str(REPO / "apps/server/test/helpers/stock-omx-disposable-rac.ts")],
                cwd=root, env=env, stdout=output, stderr=subprocess.STDOUT,
            )
        ready = wait_receipt(ready_file, process)
        auth = wait_receipt(auth_file, process)
        if ready["nonce"] != nonce or auth["nonce"] != nonce or ready["instanceId"] != auth["instanceId"] or auth["visibleAgentCount"] != 0 or not auth["authenticated"]:
            raise RuntimeError("disposable RAC receipt mismatch")
        instance_id = ready["instanceId"]
        issued = int(time.time() * 1000)
        receipt = {
            "schema": "rac-stock-omx-probe-scope/v1", "nonce": nonce,
            "issuedAtMs": issued, "expiresAtMs": issued + 15 * 60 * 1000,
            "uid": os.getuid(), "bootId": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
            "fixtureRoot": str(root), "namespaces": inner, "subpaths": paths,
            "rac": {"baseUrl": f"http://127.0.0.1:{ready['port']}", "instanceId": ready["instanceId"],
                    "readyReceipt": str(ready_file), "authenticatedReceipt": str(auth_file),
                    "visibleAgentCount": 0, "productionDiscoveryDisabled": True},
            "stock": stock_paths(),
            "storage": {
                "hostBackingFreeBytes": free["backing"],
                "guest": {"status": "verified", "reason": "WSL guest filesystem checked", "freeBytes": free["guest"]},
                "limits": {"activeBytes": 384 * MIB, "logsEvidenceBytes": 64 * MIB,
                           "quarantineBytes": 64 * MIB, "totalBytes": 512 * MIB,
                           "retainedEvidenceBytes": 16 * MIB},
            },
        }
        # publish a distinct visible activation phase before the child may submit a turn
        if mode in {"--activate-bootstrap", "--qualify-lineage"} | REAL_MODES | PRODUCT_ACTIVATION_MODES:
            notice_file = Path(paths["evidence"]) / "activation-notice.json"
            notice_message = "Visible OMX initialization turn: no model inference, no ordinary prompt admission."
            print(json.dumps({"activationNotice": notice_message, "reviewDigest": approved_digest}), flush=True)
            notice = {"schema": "rac-bootstrap-notice/v1", "nonce": nonce, "instanceId": instance_id,
                      "reviewDigest": approved_digest, "message": notice_message,
                      "delivery": "supervisor-stdout-flushed", "issuedAtMs": int(time.time() * 1000)}
            # issue the private receipt only after the actual supervisor output write succeeds
            with notice_file.open("x") as output:
                os.fchmod(output.fileno(), 0o600)
                json.dump(notice, output)
            receipt["activationNotice"] = str(notice_file)
        receipt_file = Path(paths["evidence"]) / "scope.json"
        receipt_file.write_text(json.dumps(receipt))
        receipt_file.chmod(0o600)
        # provision before the native product runner exists, using only the closed private scope
        if mode in PRODUCT_REAL_MODES:
            provision_fresh_native_runtime(root, nonce, approved_digest)
        peak = used_bytes(root)
        print(json.dumps({"harness": "ready", "browserAuthenticated": True, "visibleAgents": 0,
                          "privateNamespaces": list(inner), "freeBytes": free, "activeBytesAtReady": peak}), flush=True)
        if mode is not None:
            # no generic argument, transport or operator-answer passthrough
            if mode in REAL_MODES:
                script = "verify-stock-omx-product-real-provider.py" if mode in PRODUCT_REAL_MODES else "verify-stock-omx-real-provider.py"
            elif mode == "--review-product-provider":
                # the plugin profile reviewer is strictly metadata-only, with no relay
                script = "verify-stock-omx-product-profile.py"
            elif mode == "--check-product-harness":
                # the compiled product preflight has no model authority or hook trust writes
                script = "verify-stock-omx-product-harness.py"
            elif mode == PRODUCT_UNSANDBOXED_EXECUTION_MODE:
                # the v1 tool policy is explicitly unsandboxed, not a sandbox qualification
                script = "verify-stock-omx-product-unsandboxed-execution-preflight.py"
            elif mode == PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE:
                # exact native configured-policy probe on the proved product holder, still no egress
                script = "verify-stock-omx-product-native-sandbox-preflight.py"
            elif mode == PRODUCT_SANDBOX_PREFLIGHT_MODE:
                # native sandbox feasibility uses only fixed harmless commands and no egress
                script = "verify-stock-omx-product-sandbox-preflight.py"
            elif mode == PRODUCT_SESSION_PREFLIGHT_MODE:
                # retained browser test-session preflight has no external egress or native login
                script = "verify-stock-omx-product-session-preflight.py"
            elif mode == PRODUCT_RECOVERY_MODE:
                # exact contained controller and owner recovery still has no egress
                script = "verify-stock-omx-product-recovery.py"
            elif mode == PRODUCT_LINEAGE_MODE:
                # no-model lineage uses the identical contained reviewed product profile
                script = "verify-stock-omx-product-lineage.py"
            elif mode in PRODUCT_ACTIVATION_MODES:
                # the approved product activation still has no external egress or model authority
                script = "verify-stock-omx-product-activation.py"
            else:
                script = "verify-stock-omx-bootstrap.py" if mode in {"--review-bootstrap", "--review-real-provider", "--review-real-provider-sol", "--activate-bootstrap", "--qualify-lineage", "--diagnose-bootstrap-warning"} else "verify-stock-omx-wrapper.py"
            # the activation route carries only the explicitly approved review digest
            if mode == "--activate-bootstrap":
                flags = ["--activate-approved-bootstrap", approved_digest]
            elif mode == "--qualify-lineage":
                flags = ["--qualify-approved-lineage", approved_digest]
            elif mode == "--review-bootstrap":
                flags = ["--review-hooks"]
            elif mode == "--review-real-provider":
                flags = ["--review-real-provider-hooks"]
            elif mode == "--review-real-provider-sol":
                flags = ["--review-real-provider-sol-hooks"]
            elif mode in {"--review-product-provider", "--check-product-harness"}:
                flags = []
            elif mode in PRODUCT_ACTIVATION_MODES:
                flags = ["--approved-review-digest", approved_digest]
            elif mode == "--diagnose-bootstrap-warning":
                flags = ["--diagnose-startup-warning"]
            elif mode in REAL_MODES:
                egress = load_private_egress()
                bridge = egress.LocalUnixEgressBridge(EGRESS_MOUNT / "relay.sock")
                bridge_thread = threading.Thread(target=bridge.serve_forever, name="private-egress-loopback")
                bridge_thread.start()
                proxy_url = bridge.proxy_environment()["HTTPS_PROXY"]
                runner_secret_file = Path(paths["answers"]) / f"phase-{secrets.token_hex(12)}"
                with runner_secret_file.open("x") as output:
                    os.fchmod(output.fileno(), 0o600)
                    output.write(phase_secret)
                flags = [
                    "--approved-review-digest", approved_digest,
                    "--egress-control-socket", str(EGRESS_MOUNT / "control.sock"),
                    "--egress-phase-secret-file", str(runner_secret_file),
                    "--egress-proxy-url", proxy_url,
                ]
                # only the fixed extended phase runner receives this internal mode flag
                if mode == PRODUCT_EXTENDED_MODE:
                    flags.append("--extended-qualification")
                elif mode == PRODUCT_SESSION_MODE:
                    flags.append("--session-qualification")
            else:
                flags = ["--classify-all", "--no-model", "--actual-disposable"]
            command = ["/usr/bin/python3", "-B", str(REPO / "scripts" / script),
                       "--fixture-root", str(root), "--scope-receipt", str(receipt_file),
                       "--omx-bin", receipt["stock"]["omxEntrypoint"], "--codex-bin", receipt["stock"]["codexEntrypoint"], *flags]
            # real auth and operator interaction remain visible and have no human deadline
            if mode in REAL_MODES:
                status = streamed_qualification(command, root, env | bridge.proxy_environment())
                # the fixed runner must consume its capability before any real turn
                if runner_secret_file.exists():
                    status = 1
            else:
                # the compiled product's separate browser readiness bound includes rendered navigation
                timeout_seconds = 360 if mode in PRODUCT_ACTIVATION_MODES else 180
                status = bounded_classification(command, root, env, (str(root), nonce, nonce[:8], instance_id), timeout_seconds, pressure_limit, mode)
        else:
            status = 0
    except NamespaceAbort as exc:
        namespace_only_cleanup = True
        print(f"disposable classification failed: {exc}", file=sys.stderr)
    except Exception as exc:  # noqa: BLE001 -- suppress untrusted private fixture diagnostics
        # never publish raw process logs, session data or private error payloads
        message = str(exc) if isinstance(exc, RuntimeError) else "private diagnostic suppressed"
        print(f"disposable harness failed: {type(exc).__name__}: {message}", file=sys.stderr)
    finally:
        # settle the namespace-local bridge before removing its private fixture
        if bridge is not None:
            bridge.close_fixture()
            bridge_thread.join()
        # exiting the main process makes bwrap tear down the exact private PID namespace
        # leave its mounts untouched until every possibly alive descendant is gone
        if namespace_only_cleanup:
            stop_sampling.set()
            sampler.join()
            print(json.dumps({"fixtureDisposal": "kernel-namespace", "gracefulRacClose": False,
                              "sampledTmpfsPeakBytes": highwater[0], "retainedRawBytes": 0}), flush=True)
            status, graceful, evidence_bytes = 1, False, 0
        else:
            # cleanup only the process started by the disposable supervisor
            if process is not None and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            # correlate the app's own close receipt with the actual startup generation
            closed_file = Path(paths["evidence"]) / "closed.json"
            closed = json.loads(closed_file.read_text()) if closed_file.is_file() else {}
            graceful = closed.get("nonce") == nonce and closed.get("instanceId") == instance_id and closed.get("closed") is True
            evidence_bytes = used_bytes(Path(paths["evidence"])) + used_bytes(Path(paths["logs"]))
            final = used_bytes(root)
            stop_sampling.set()
            sampler.join()
            # the enclosing namespace additionally discards every private tmpfs page
            shutil.rmtree(root)
            print(json.dumps({"fixtureRemoved": not root.exists(), "allocatedBytesAtReady": peak,
                              "allocatedBytesRemoved": final, "retainedRawBytes": 0, "quarantineBytes": 0,
                              "gracefulRacClose": graceful, "sampledTmpfsPeakBytes": highwater[0],
                              "evidenceBytesRemoved": evidence_bytes,
                              "kernelActiveCeilingBytes": active_limit(mode) + 16 * MIB}), flush=True)
    # an incomplete close or evidence allowance violation is never a successful run
    return status if graceful and evidence_bytes <= 64 * MIB else 1


def main():
    """Run only H1, classification, exact review, or explicit one-fixture activation."""
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--classify-all", action="store_const", const="--classify-all", dest="mode")
    modes.add_argument("--review-bootstrap", action="store_const", const="--review-bootstrap", dest="mode")
    modes.add_argument("--review-real-provider", action="store_const", const="--review-real-provider", dest="mode")
    modes.add_argument("--review-real-provider-sol", action="store_const", const="--review-real-provider-sol", dest="mode")
    modes.add_argument("--review-product-provider", action="store_const", const="--review-product-provider", dest="mode")
    modes.add_argument("--check-product-harness", action="store_const", const="--check-product-harness", dest="mode")
    modes.add_argument("--activate-product-provider", metavar="REVIEW_DIGEST")
    modes.add_argument("--activate-contained-product-provider", metavar="REVIEW_DIGEST")
    modes.add_argument("--diagnose-bootstrap-warning", action="store_const", const="--diagnose-bootstrap-warning", dest="mode")
    modes.add_argument("--activate-bootstrap", metavar="REVIEW_DIGEST")
    modes.add_argument("--qualify-lineage", metavar="REVIEW_DIGEST")
    modes.add_argument("--qualify-real-provider", metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_REAL_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_EXTENDED_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_SESSION_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_SESSION_PREFLIGHT_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_SANDBOX_PREFLIGHT_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_UNSANDBOXED_EXECUTION_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_LINEAGE_MODE, metavar="REVIEW_DIGEST")
    modes.add_argument(PRODUCT_RECOVERY_MODE, metavar="REVIEW_DIGEST")
    parser.add_argument("--inside", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    # select only the one parser-proven explicit mode and its paired digest
    if args.activate_bootstrap is not None:
        mode, approved_digest = "--activate-bootstrap", args.activate_bootstrap
    elif args.qualify_lineage is not None:
        mode, approved_digest = "--qualify-lineage", args.qualify_lineage
    elif args.qualify_real_provider is not None:
        mode, approved_digest = "--qualify-real-provider", args.qualify_real_provider
    elif args.qualify_product_recovery is not None:
        mode, approved_digest = PRODUCT_RECOVERY_MODE, args.qualify_product_recovery
    elif args.qualify_product_lineage is not None:
        mode, approved_digest = PRODUCT_LINEAGE_MODE, args.qualify_product_lineage
    # the explicit unsandboxed execution route never opens real-model egress
    elif args.qualify_product_unsandboxed_execution is not None:
        mode, approved_digest = PRODUCT_UNSANDBOXED_EXECUTION_MODE, args.qualify_product_unsandboxed_execution
    elif args.qualify_product_native_sandbox_preflight is not None:
        mode, approved_digest = PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE, args.qualify_product_native_sandbox_preflight
    elif args.qualify_product_sandbox_preflight is not None:
        mode, approved_digest = PRODUCT_SANDBOX_PREFLIGHT_MODE, args.qualify_product_sandbox_preflight
    elif args.qualify_product_session_preflight is not None:
        mode, approved_digest = PRODUCT_SESSION_PREFLIGHT_MODE, args.qualify_product_session_preflight
    elif args.qualify_product_session is not None:
        mode, approved_digest = PRODUCT_SESSION_MODE, args.qualify_product_session
    elif args.qualify_product_extended is not None:
        mode, approved_digest = PRODUCT_EXTENDED_MODE, args.qualify_product_extended
    elif args.qualify_product_provider is not None:
        mode, approved_digest = PRODUCT_REAL_MODE, args.qualify_product_provider
    elif args.activate_product_provider is not None:
        mode, approved_digest = "--activate-product-provider", args.activate_product_provider
    elif args.activate_contained_product_provider is not None:
        mode, approved_digest = "--activate-contained-product-provider", args.activate_contained_product_provider
    else:
        mode, approved_digest = args.mode, None
    # the current stock product intentionally has no native tool sandbox
    if mode == PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE:
        parser.error("native holder sandbox qualification is deferred; use explicit unsandboxed execution qualification")
    # reject a stale or unrelated digest before allocating a disposable scope
    if mode in {"--activate-bootstrap", "--qualify-lineage"}:
        review = json.loads((REPO / "docs/native-omx-bootstrap-hook-review.json").read_text())
        if approved_digest != review.get("reviewDigest"):
            parser.error("activation digest does not match the exact reviewed inventory")
    # legacy real-provider qualification is closed unless the exact separate review matches
    if mode == "--qualify-real-provider":
        # fixed artifact names are the only possible qualification profiles
        artifacts = [REPO / "docs/native-omx-stock-real-provider-review.json", REPO / "docs/native-omx-stock-real-provider-gpt-6-2-sol-review.json"]
        matches = [path for path in artifacts if path.is_file() and json.loads(path.read_text()).get("reviewDigest") == approved_digest]
        if len(matches) != 1:
            parser.error("real-provider digest does not match the exact reviewed inventory")
    # the portable manifest is never a native trust value; the runner must verify fresh raw hashes
    if mode in PRODUCT_ACTIVATION_MODES | PRODUCT_REAL_MODES:
        artifact = json.loads((REPO / "docs/native-omx-stock-product-profile-review.json").read_text())
        actual = "sha256:" + hashlib.sha256(json.dumps(artifact["review"], sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()
        if approved_digest != APPROVED_PRODUCT_MANIFEST or actual != approved_digest or artifact.get("reviewDigest") != actual:
            parser.error("product manifest differs from the exact approved review")
    # require actual contained new qualification before extending the product lifecycle
    if mode in PRODUCT_REAL_MODES | {PRODUCT_LINEAGE_MODE, PRODUCT_RECOVERY_MODE, PRODUCT_SESSION_PREFLIGHT_MODE, PRODUCT_SANDBOX_PREFLIGHT_MODE, PRODUCT_NATIVE_SANDBOX_PREFLIGHT_MODE, PRODUCT_UNSANDBOXED_EXECUTION_MODE}:
        evidence = REPO / "docs/native-omx-stock-parked-product-activation-receipt.json"
        if not evidence.is_file():
            parser.error("contained no-model product activation qualification is not yet proved")
        proof = json.loads(evidence.read_text())
        if (proof.get("status") != "complete" or proof.get("approvedReviewDigest") != approved_digest
                or proof.get("contained") is not True or proof.get("liveOwnerVerified") is not True or proof.get("renderedAgentPanel") is not True or proof.get("browserParkedAndRestored") is not True or proof.get("new", {}).get("genuine") is not True
                or proof.get("modelRequests") != 0 or proof.get("cleanup", {}).get("remainingPrivatePostBaselineProcesses") != 0
                or proof.get("sharedRootIdentitiesUnchanged") is not True or proof.get("fixtureRemoved") is not True):
            parser.error("contained no-model product activation receipt is incomplete")
    # recovery proceeds only after the real no-model lineage and retirement gates have qualified
    if mode == PRODUCT_RECOVERY_MODE:
        evidence = REPO / "docs/native-omx-stock-product-lineage-receipt.json"
        if not evidence.is_file():
            parser.error("actual contained lineage qualification is not yet proved")
        proof = json.loads(evidence.read_text())
        lineage = proof.get("lineage", {})
        if (proof.get("status") != "complete" or proof.get("approvedReviewDigest") != approved_digest
                or proof.get("contained") is not True or proof.get("modelRequests") != 0
                or lineage.get("sameThreadAndRoot") is not True or lineage.get("distinctForkThreadAndRoot") is not True
                or lineage.get("sourceStillLive") is not True or lineage.get("gracefulRetirements") != 3
                or proof.get("cleanup", {}).get("remainingPrivatePostBaselineProcesses") != 0
                or proof.get("disposal", {}).get("fixtureRemoved") is not True
                or proof.get("sharedRoots", {}).get("sharedRootIdentitiesUnchanged") is not True):
            parser.error("actual contained lineage receipt is incomplete")
    # an extended real fixture may start only after the original actual question has qualified
    if mode in {PRODUCT_EXTENDED_MODE, PRODUCT_SESSION_MODE}:
        evidence = REPO / "docs/native-omx-stock-product-real-provider-question-receipt.json"
        if not evidence.is_file():
            parser.error("actual real product question qualification is not yet proved")
        proof = json.loads(evidence.read_text())
        question = proof.get("question", {})
        if (proof.get("status") != "complete" or proof.get("reviewDigest") != approved_digest
                or proof.get("contained") is not True or question.get("journalState") != "resolved"
                or question.get("explicitUiAnswer") is not True or question.get("nativeTurnStatus") != "completed"
                or proof.get("sharedRootIdentitiesUnchanged") is not True or proof.get("fixtureRemoved") is not True):
            parser.error("actual real product question receipt is incomplete")
    # verify corrected controller proof without requiring the deferred native tool sandbox
    if mode in {PRODUCT_SESSION_MODE, PRODUCT_UNSANDBOXED_EXECUTION_MODE}:
        evidence = REPO / "docs/native-omx-stock-product-session-preflight-corrected-receipt.json"
        # retain the exact independent controller receipt gate
        if not evidence.is_file() or hashlib.sha256(evidence.read_bytes()).hexdigest() != "78125779f8c0605e365933bdb5bd9ab09bbdb71485d40cee2321ffd6e7386ed1":
            parser.error("actual corrected controller prerequisite is missing")
        proof = json.loads(evidence.read_text())
        # retain its original cleanup and no-model requirements
        if (proof.get("status") != "complete" or proof.get("approvedReviewDigest") != approved_digest
                or proof.get("modelRequests") != 0 or proof.get("cleanup", {}).get("remainingPrivatePostBaselineProcesses") != 0
                or proof.get("disposal", {}).get("fixtureRemoved") is not True
                or proof.get("sharedRoots", {}).get("sharedRootIdentitiesUnchanged") is not True):
            parser.error("corrected no-model prerequisite is incomplete")
    # separate real login is admitted only after actual no-model retained browser preflight
    if mode == PRODUCT_SESSION_MODE:
        evidence = REPO / "docs/native-omx-stock-product-session-preflight-receipt.json"
        if not evidence.is_file() or hashlib.sha256(evidence.read_bytes()).hexdigest() != "a75a7f9e657160ef091a44d9a1cfee844de2474d16cff933825b4347c74620b2":
            parser.error("exact retained-session preflight receipt is not yet proved")
        proof = json.loads(evidence.read_text())
        retained = proof.get("retainedSession", {})
        if (proof.get("status") != "complete" or proof.get("approvedReviewDigest") != approved_digest
                or proof.get("contained") is not True or proof.get("modelRequests") != 0
                or retained.get("sameBrowserDevice") is not True or retained.get("sameAgentThreadAndProcessGeneration") is not True
                or retained.get("separateBrowserProcesses") != 3 or retained.get("inspectMutationCount") != 0
                or retained.get("closeMutationCount") != 1 or retained.get("ordinaryPromptAdmissions") != 0
                or retained.get("noRepeatedLoginTrustOrLaunch") is not True
                or proof.get("cleanup", {}).get("remainingPrivatePostBaselineProcesses") != 0
                or proof.get("disposal", {}).get("fixtureRemoved") is not True
                or proof.get("sharedRoots", {}).get("sharedRootIdentitiesUnchanged") is not True):
            parser.error("retained-session preflight receipt is incomplete")
    # every real product mode requires actual execution through the stopped stock owner before any egress
    if mode in PRODUCT_REAL_MODES:
        evidence = REPO / "docs/native-omx-stock-product-unsandboxed-execution-preflight-receipt.json"
        try:
            proof = json.loads(evidence.read_text()) if evidence.is_file() else None
        except (OSError, ValueError):
            proof = None
        # a missing or unqualified receipt cannot reach either supervisor
        if not valid_v1_execution_prerequisite(proof, approved_digest):
            parser.error("actual stock-owner unsandboxed execution qualification is missing or incomplete")
    return inside(mode, approved_digest) if args.inside else run_isolated(mode, approved_digest)


if __name__ == "__main__":
    sys.exit(main())
