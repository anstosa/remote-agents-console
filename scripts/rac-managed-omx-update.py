#!/usr/bin/python3
"""Prepare a credential-free, versioned OMX bundle behind the host installer lock."""
import fcntl
import ctypes
import hashlib
import importlib.util
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

_resource_spec = importlib.util.spec_from_file_location('rac_managed_omx_resources', Path(__file__).with_name('rac-managed-omx-resources.py'))
RESOURCES = importlib.util.module_from_spec(_resource_spec)
_resource_spec.loader.exec_module(RESOURCES)
ManagedResourceUnsettled = RESOURCES.ManagedResourceUnsettled

SCHEMA = "rac-managed-omx-prepared/v1"
JOB = re.compile(r"[a-f0-9]{24}\Z")
VERSION = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\Z")
CURRENT = re.compile(r"generations/([a-f0-9]{24})\Z")
SAFE_NAME = re.compile(r"[A-Za-z0-9_@.+-]{1,255}\Z")
PRIVATE_NAMES = {".npmrc", ".netrc", ".ssh", ".gnupg", ".env", "auth.json", "credentials.json", "session_index.jsonl"}
MAX_FILES = 24_000
MAX_BYTES = 512 * 1024 * 1024
MANIFEST = "prepared.json"
ENTRY = Path("node_modules/oh-my-codex/dist/cli/omx.js")
PROFILE = {"config.toml", "AGENTS.md", "agents", "skills", "prompts", "plugins", ".omx", "hooks.json"}


class Refused(Exception):
    """Represent a bounded preparation refusal without exposing host paths."""


# reject unproved mount scopes before starting candidate code
def allowed_mounts(rows, writable, readonly):
    """Permit only the exact job and the explicitly projected system paths."""
    indexed = {}
    for path, mode, filesystem in rows:
        if path in indexed:
            return False
        indexed[path] = mode
        if path == writable:
            if mode != "rw":
                return False
        elif path == "/" or path in readonly:
            if mode != "ro":
                return False
        elif path == "/proc" and filesystem == "proc":
            continue
        elif path in {"/dev", "/dev/pts", "/dev/shm"} and filesystem in {"tmpfs", "devpts"}:
            continue
        elif path in {"/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty"} and filesystem in {"tmpfs", "devtmpfs"}:
            continue
        else:
            return False
    return indexed.get("/") == "ro" and indexed.get(writable) == "rw" and all(indexed.get(path) == "ro" for path in readonly)


# run only trusted namespace verification until all mounts and descriptors are sealed
GATE = """
import json,os,re,resource,stat,subprocess,sys
""" + __import__("inspect").getsource(allowed_mounts) + """
job, readonly_json, identity, cli, mode, runtime, node = sys.argv[1:]
rows=[]
with open("/proc/self/mountinfo",encoding="utf-8") as mountinfo:
    content=mountinfo.read(1048577)
if not content.endswith("\\n") or len(content)>1048576: sys.exit(72)
for row in content.splitlines():
    left,right=row.split(" - ",1)
    fields=left.split()
    path=re.sub(r"\\\\([0-7]{3})",lambda m:chr(int(m[1],8)),fields[4])
    rows.append((path, "ro" if "ro" in fields[5].split(",") else "rw", right.split()[0]))
st=os.stat(job,follow_symlinks=False)
if not allowed_mounts(rows,job,json.loads(readonly_json)) or f"{st.st_dev}:{st.st_ino}"!=identity:
    sys.exit(72)
for fd in os.listdir("/proc/self/fd"):
    if int(fd)>2: os.closerange(int(fd),int(fd)+1)
resource.setrlimit(resource.RLIMIT_FSIZE,(134217728,134217728))
resource.setrlimit(resource.RLIMIT_CORE,(0,0))
os.umask(0o077)
command=[node,cli]
if mode=="setup":
    os.execv(command[0],command+["setup","--scope","user","--plugin","--no-mcp","--disable-hooks"])
if mode=="runtime":
    os.execv(command[0],[command[0],"--input-type=module","-e",runtime,job])
os.execv(command[0],command+["version"])
"""


# exercise the actual candidate resolver and its executable inside the same namespace
RUNTIME = """
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const root = process.argv[1];
const pkg = path.join(root, 'node_modules/oh-my-codex');
const cli = await import(pathToFileURL(path.join(pkg, 'dist/runtime/bridge.js')).href);
const executable = cli.resolveRuntimeBinaryPath();
if (typeof executable !== 'string' || ![pkg, path.join(root, 'cache')].some(base => executable.startsWith(base + '/'))
    || fs.realpathSync(executable) !== executable || fs.lstatSync(executable).nlink !== 1) process.exit(73);
const result = spawnSync(executable, ['schema', '--json'], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
if (result.error || result.status !== 0) process.exit(73);
const schema = JSON.parse(result.stdout);
if (schema === null || typeof schema !== 'object' || Array.isArray(schema) || Object.keys(schema).length === 0) process.exit(73);
"""


# accept only stable semantic versions without imposing a release ceiling
def version(value):
    """Convert a supported version to an ordered semantic tuple."""
    match = VERSION.fullmatch(value) if isinstance(value, str) and len(value) <= 50 else None
    # use the same stable numeric domain as the node semver parser
    if match is None:
        raise Refused("candidate_version_unavailable")
    components = tuple(map(int, match.groups()))
    # reject arithmetic outside the shared exact integer domain
    if max(components) > (1 << 53) - 1:
        raise Refused("candidate_version_unavailable")
    return components


# compare the named root, owner and actual opened directory identity
def named_directory(path, direct=False):
    """Pin a canonical owner-private directory."""
    if not path.is_absolute() or path.resolve(strict=True) != path or path == Path("/"):
        raise Refused("directory_unproved")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
    info = os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        os.close(fd)
        raise Refused("directory_unproved")
    if direct:
        try:
            parsed = [row.split(" - ", 1) for row in Path("/proc/self/mountinfo").read_text(encoding="utf-8").splitlines()]
            selected = [(left.split()[3], right.split()[0]) for left, right in parsed if left.split()[0] == mount_id(fd)]
            if len(selected) != 1 or selected[0][0] != "/" or selected[0][1] not in {"ext4", "xfs", "tmpfs"}:
                raise Refused("backing_unproved")
        except BaseException:
            os.close(fd)
            raise
    return fd


# bind identity observations to the already open object
def identity(info):
    """Produce the exact device/inode comparison token."""
    return f"{info.st_dev}:{info.st_ino}"


# inspect kernel fd metadata rather than trusting the path prefix
def mount_id(fd):
    """Return the actual mount containing the selected opened object."""
    value = Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="ascii")
    match = re.search(r"^mnt_id:\s*([1-9]\d*)$", value, re.MULTILINE)
    if match is None:
        raise Refused("backing_unproved")
    return match[1]


# include no alternate file kinds or mutable links in the copyable tree
def bounded_tree(path, copy_to=None, skip_manifest=False, expected_backing=None, *, copy_subtrees=None, skip_root=None):
    """Hash regular single-link objects and optionally copy their exact bytes."""
    count = 0
    size = 0
    digest = hashlib.sha256()
    top = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    backing = mount_id(top)
    if expected_backing is not None and backing != expected_backing:
        os.close(top)
        raise Refused("backing_unproved")

    # walk by pinned parent descriptors and reject crossings at every depth
    def walk(parent, relative, output):
        """Traverse one directory without following names to a different source."""
        nonlocal count, size
        if len(relative.parts) > 24:
            raise Refused("stage_bounds_exceeded")
        for name in sorted(os.listdir(parent)):
            # copy writable trees without duplicating the separately pinned package mount
            if not relative.parts and (name == skip_root or skip_manifest and name == MANIFEST):
                continue
            if not SAFE_NAME.fullmatch(name) or name in PRIVATE_NAMES or name.startswith(".env."):
                raise Refused("unexpected_stage_entry")
            count += 1
            if count > MAX_FILES:
                raise Refused("stage_bounds_exceeded")
            named = os.stat(name, dir_fd=parent, follow_symlinks=False)
            directory = stat.S_ISDIR(named.st_mode)
            if not (directory or stat.S_ISREG(named.st_mode)) or named.st_uid != os.getuid() or named.st_mode & 0o7022:
                raise Refused("unexpected_stage_entry")
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_DIRECTORY if directory else 0)
            fd = os.open(name, flags, dir_fd=parent)
            try:
                before = os.fstat(fd)
                if before != named or mount_id(fd) != backing or not directory and before.st_nlink != 1:
                    raise Refused("stage_entry_changed")
                child = relative / name
                digest.update(f"{child}:{stat.S_IMODE(before.st_mode):o}:{before.st_size if not directory else 0}\0".encode())
                if directory:
                    destination = None if output is None else output / name
                    # selectively export only reviewed subtrees while still hashing the whole source view
                    if not relative.parts and copy_subtrees is not None:
                        destination = copy_subtrees.get(name)
                    if destination is not None:
                        destination.mkdir(mode=stat.S_IMODE(before.st_mode))
                    walk(fd, child, destination)
                else:
                    size += before.st_size
                    if size > MAX_BYTES:
                        raise Refused("stage_bounds_exceeded")
                    target = None if output is None else output / name
                    with os.fdopen(os.dup(fd), "rb") as source:
                        expected = before.st_size
                        with (open(target, "xb") if target is not None else open("/dev/null", "wb")) as destination:
                            if target is not None:
                                os.fchmod(destination.fileno(), stat.S_IMODE(before.st_mode))
                            while expected:
                                data = source.read(min(expected, 1024 * 1024))
                                if not data:
                                    raise Refused("stage_entry_changed")
                                expected -= len(data)
                                digest.update(data)
                                destination.write(data)
                            if source.read(1):
                                raise Refused("stage_entry_changed")
                            if target is not None:
                                destination.flush()
                                os.fsync(destination.fileno())
                after = os.fstat(fd)
                if (after.st_ctime_ns, after.st_mtime_ns, after.st_size) != (before.st_ctime_ns, before.st_mtime_ns, before.st_size):
                    raise Refused("stage_entry_changed")
            finally:
                os.close(fd)
    try:
        walk(top, Path(), copy_to)
        return digest.hexdigest()
    finally:
        os.close(top)


# accept only bounded package metadata whose bytes stay within the admitted tree
def package_version(stage):
    """Read the package's declared semantic version without running it."""
    package = stage / "node_modules/oh-my-codex"
    manifest = package / "package.json"
    if not manifest.is_file() or manifest.stat().st_size > 64 * 1024 or not (stage / ENTRY).is_file():
        raise Refused("candidate_package_unavailable")
    data = json.loads(manifest.read_text(encoding="utf-8"))
    if data.get("name") != "oh-my-codex":
        raise Refused("candidate_package_unavailable")
    current = data.get("version")
    version(current)
    return current


# require exact trusted system tools rather than npm- or profile-controlled paths
def system_sources(node):
    """Return narrow readonly projections for Python and the native Node runtime."""
    arch = os.uname().machine
    if arch not in {"x86_64", "aarch64"} or not node.is_absolute():
        raise Refused("namespace_unavailable")
    interpreter = Path("/usr/bin/python3").resolve(strict=True)
    match = re.fullmatch(r"python3\.\d{1,2}", interpreter.name)
    if match is None or interpreter.parent != Path("/usr/bin"):
        raise Refused("namespace_unavailable")
    release = interpreter.name
    selected = [("/usr/bin", "/usr/bin"), (f"/usr/lib/{arch}-linux-gnu", f"/usr/lib/{arch}-linux-gnu"),
                (f"/usr/lib/{release}", f"/usr/lib/{release}")]
    if arch == "x86_64":
        selected.append(("/usr/lib64", "/usr/lib64"))
    return selected + [(str(node), "/runtime/bin/node")]


# bound the sealed execution to the same durable transaction deadline
def remaining(deadline):
    """Convert the absolute handoff cutoff to a bounded subprocess timeout."""
    left = (deadline - time.time_ns() // 1_000_000) / 1000
    if not 0 < left <= 15 * 60 + 10:
        raise Refused("execution_window_unavailable")
    return left


# project only the exact copied package, job stage and fixed readonly tools
def run_stage(scratch, stage, logical, node, deadline, mode, renderer):
    """Run setup or version in a new deny-by-default process namespace."""
    files = []
    sources = system_sources(node)
    node_target = "/runtime/bin/node"
    module_dir = Path("node_modules")
    runtime = RUNTIME
    # the activation renderer sees canonical release and node paths without mounting the live profile
    if renderer is not None:
        if mode != "runtime":
            raise Refused("namespace_unavailable")
        node_target = str(node)
        module_dir = Path("lib")
        runtime = renderer
        sources[-1] = (str(node), node_target)
    nested = [(stage / module_dir, str(logical / module_dir))]
    readonly = [target for _, target in sources + nested]
    args = ["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--as-pid-1",
            "--die-with-parent", "--new-session", "--clearenv", "--proc", "/proc", "--dev", "/dev",
            "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib"]
    if os.uname().machine == "x86_64":
        args.extend(["--symlink", "usr/lib64", "/lib64"])
    try:
        for source, target in sources + [(scratch, str(logical))] + nested:
            path = Path(source)
            if path.resolve(strict=True) != path:
                raise Refused("source_unproved")
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            files.append(fd)
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
                raise Refused("source_unproved")
            if target == node_target and (not stat.S_ISREG(info.st_mode) or info.st_uid not in {0, os.getuid()}
                    or info.st_mode & 0o7022 or not info.st_mode & stat.S_IXUSR or os.pread(fd, 4, 0) != b"\x7fELF"):
                raise Refused("node_image_unproved")
            args.extend(["--bind-fd" if target == str(logical) else "--ro-bind-fd", str(fd), target])
        env = {"HOME": str(logical / "home"), "CODEX_HOME": str(logical / "profile"),
               "TMPDIR": str(logical / "tmp"), "XDG_CACHE_HOME": str(logical / "cache"),
               "XDG_CONFIG_HOME": str(logical / "home/.config"), "XDG_DATA_HOME": str(logical / "home/.local/share"),
               "XDG_STATE_HOME": str(logical / "home/.local/state"), "PATH": "/runtime/bin:/usr/bin:/bin",
               "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "OMX_NATIVE_AUTO_FETCH": "0"}
        for key, value in env.items():
            args.extend(["--setenv", key, value])
        args.extend(["--remount-ro", "/", "--chdir", str(logical / "home"), "--", "/usr/bin/python3",
                     "-I", "-S", "-B", "-c", GATE, str(logical), json.dumps(readonly),
                     identity(os.stat(scratch)), str(logical / ENTRY), mode, runtime, node_target])
        # a candidate cannot make the observer buffer arbitrarily large stdout
        with os.fdopen(os.memfd_create('rac-managed-omx-output', os.MFD_CLOEXEC), 'w+b') as output:
            with subprocess.Popen(args, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
                                  pass_fds=tuple(files), stdin=subprocess.DEVNULL,
                                  stdout=output if mode == "version" else subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL) as child:
                try:
                    while child.poll() is None:
                        # the tmpfs enforces aggregate storage while this checks protocol size
                        if os.fstat(output.fileno()).st_size > 4096:
                            raise Refused("stage_bounds_exceeded")
                        try:
                            child.wait(timeout=min(0.1, remaining(deadline)))
                        except subprocess.TimeoutExpired:
                            pass
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait()
                if child.returncode != 0:
                    raise Refused(f"contained_{mode}_failed")
            output.seek(0)
            content = output.read(4097)
            if len(content) > 4096:
                raise Refused("prepared_version_unproved")
            return content.decode("utf-8").partition("\n")[0].strip()
    finally:
        for fd in files:
            os.close(fd)


# run the constrained candidate in a disposable process and export validated output only
def execute_stage(stage, logical, node, deadline, mode, *, renderer=None):
    budget = remaining(deadline)
    readonly = 'node_modules' if renderer is None else 'lib'
    writable = {'home', 'profile', 'cache', 'tmp'}
    # reject an unexpected stage before adding a private writable projection
    if set(os.listdir(stage)) != writable | {readonly}:
        raise Refused('unexpected_stage_entry')
    try:
        scope = RESOURCES.create_managed_resource_scope()
    except (OSError, RuntimeError) as error:
        raise Refused('managed_resource_scope_unavailable') from error
    try:
        with tempfile.TemporaryDirectory(prefix='rac-managed-omx-scratch-') as scratch_name, tempfile.TemporaryDirectory(prefix='rac-managed-omx-output-', dir=stage.parent) as output_name, tempfile.TemporaryFile() as receipt:
            scratch, output = Path(scratch_name).resolve(), Path(output_name).resolve()
            parent = os.getpid()
            pid = os.fork()
            # the trusted wrapper owns all temporary mounts and never publishes a selector
            if pid == 0:
                try:
                    RESOURCES._resource_kernel(RESOURCES._NAMESPACE_LIBC.prctl(1, signal.SIGKILL, 0, 0, 0))
                    # refuse to continue if the owning transaction already stopped
                    if os.getppid() != parent:
                        os._exit(1)
                    RESOURCES.enter_managed_resource_scope(scope, budget)
                    RESOURCES.enter_managed_mount_namespace()
                    RESOURCES.mount_managed_scratch(scratch, MAX_BYTES, MAX_FILES)
                    bounded_tree(stage, scratch, skip_root=readonly)
                    (scratch / readonly).mkdir(mode=0o700)
                    content = run_stage(scratch, stage, logical, node, deadline, mode, renderer)
                    # after bwrap's pid namespace exits only this trusted wrapper can export data
                    with os.fdopen(os.open('pids.current', os.O_RDONLY, dir_fd=scope[1]), 'r', encoding='ascii') as tasks:
                        if tasks.read(32).strip() != '1':
                            raise Refused('candidate_cleanup_unconfirmed')
                    if set(os.listdir(scratch)) != writable | {readonly}:
                        raise Refused('unexpected_stage_entry')
                    exports = writable if mode == 'setup' else {'profile'} if renderer is not None else set()
                    bounded_tree(scratch, skip_root=readonly, copy_subtrees={name: output / name for name in exports})
                    result = {'content': content, 'exports': sorted(exports)}
                except Refused as error:
                    result = {'refused': str(error)}
                except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
                    result = {'refused': 'managed_resource_scope_unavailable'}
                try:
                    receipt.write(json.dumps(result).encode('utf-8'))
                    receipt.flush()
                finally:
                    os._exit(0)
            try:
                # a trusted wrapper delivers a bounded receipt only after candidate exit
                while True:
                    completed, status = os.waitpid(pid, os.WNOHANG)
                    if completed == pid:
                        pid = None
                        break
                    time.sleep(min(0.05, remaining(deadline)))
            finally:
                # stop the exact wrapper before checking for any retained candidate children
                if pid is not None:
                    os.kill(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)
            owned, scope = scope, None
            RESOURCES.settle_managed_resource_scope(owned)
            receipt.seek(0)
            raw = receipt.read(32 * 1024 + 1)
            # no output can reach the persistent stage without a bounded successful receipt
            if status != 0 or not raw or len(raw) > 32 * 1024:
                raise Refused('managed_resource_scope_unavailable')
            result = json.loads(raw)
            if 'refused' in result:
                raise Refused(result['refused'])
            # replace only the known writable stage subtrees once the candidate scope is gone
            for name in result['exports']:
                shutil.rmtree(stage / name)
                (output / name).rename(stage / name)
            return result['content']
    finally:
        # even pre-exec refusals must release the exact owned resource scope
        if scope is not None:
            RESOURCES.settle_managed_resource_scope(scope)


# validate that setup added only expected data in the dedicated managed bundle
def output_manifest(stage, observed, job):
    """Bind publication to safe staged contents and independently checked setup."""
    if {entry.name for entry in stage.iterdir()} != {"home", "profile", "cache", "tmp", "node_modules"}:
        raise Refused("unexpected_stage_entry")
    profile = stage / "profile"
    if not (profile / "config.toml").is_file() or any(item.name not in PROFILE for item in profile.iterdir()):
        raise Refused("setup_outputs_unproved")
    return {"schema": SCHEMA, "state": "activation_pending", "job": job, "version": observed,
            "manifestSha256": bounded_tree(stage)}


# prove the inherited descriptor actually owns the named installer lock
def hold_lock(path, expected, fd):
    """Require continuity with the same private named lock before publication."""
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
        raise Refused("installer_lock_unproved")
    if identity(info) != expected or path.is_symlink() or identity(path.stat()) != expected:
        raise Refused("installer_lock_unproved")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        raise Refused("installer_lock_unproved") from error


# never accept a selector that names a wider path or an unverified generation
def selected(root):
    """Read the exact inert preparation selector."""
    try:
        value = os.readlink(root / "prepared")
    except FileNotFoundError:
        return None
    except OSError as error:
        raise Refused("selector_unproved") from error
    if CURRENT.fullmatch(value) is None:
        raise Refused("selector_unproved")
    return value


# recheck settled artifact contents without replaying an execution
def read_prepared(stage, job):
    """Accept only a whole matching immutable preparation receipt."""
    path = stage / MANIFEST
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise Refused("manifest_unproved")
        data = os.read(fd, 4097)
        if len(data) > 4096:
            raise Refused("manifest_unproved")
    finally:
        os.close(fd)
    record = json.loads(data)
    measured = bounded_tree(stage, skip_manifest=True)
    expected = {"schema": SCHEMA, "state": "activation_pending", "job": job, "version": package_version(stage),
                "manifestSha256": measured}
    if record != expected:
        raise Refused("manifest_unproved")
    return record


# fsync bounded metadata before publishing a selector to its generation
def persist(path, record):
    """Write a new exclusive owner-only receipt."""
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "w") as stream:
        json.dump(record, stream, separators=(",", ":"))
        stream.flush()
        os.fsync(stream.fileno())


# publish one completed generation without replacing an existing job's evidence
def publish_generation(parent, source, target):
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    # noreplace makes the final name claim atomic with the promotion
    if rename(parent, os.fsencode(source), parent, os.fsencode(target), 1) != 0:
        raise Refused("generation_publication_changed")


# remove only an exact unpublished directory whose candidate processes have stopped
def remove_unpublished(parent, name, pinned):
    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    # a replaced pathname or unexpected mount remains available for diagnosis
    if not stat.S_ISDIR(current.st_mode) or identity(current) != identity(os.fstat(pinned)):
        raise Refused("unpublished_stage_changed")
    bounded_tree(Path(f"/proc/self/fd/{parent}") / name, expected_backing=mount_id(parent))
    shutil.rmtree(name, dir_fd=parent)
    os.fsync(parent)


# operate solely on explicitly provisioned managed storage and the held lock
def transact(root, candidate, node, job, minimum, deadline, lock, lock_id, lock_fd=9):
    """Prepare and publish one bundle, leaving native activation pending."""
    if JOB.fullmatch(job) is None or root == candidate or root in candidate.parents or candidate in root.parents:
        raise Refused("transaction_unproved")
    floor = version(minimum)
    hold_lock(lock, lock_id, lock_fd)
    remaining(deadline)
    root_fd = named_directory(root, direct=True)
    candidate_fd = None
    generations_fd = None
    stage_fd = None
    publication_started = False
    try:
        if set(os.listdir(root_fd)) - {"generations", "prepared"}:
            raise Refused("managed_root_not_exclusive")
        candidate_fd = named_directory(candidate, direct=True)
        generations = root / "generations"
        generations.mkdir(mode=0o700, exist_ok=True)
        generations_fd = named_directory(generations)
        if mount_id(root_fd) != mount_id(generations_fd):
            raise Refused("backing_unproved")
        previous = selected(root)
        destination = f"generations/{job}"
        stage = generations / job
        if previous == destination:
            receipt = read_prepared(stage, job)
            if version(receipt["version"]) < floor:
                raise Refused("candidate_version_unavailable")
            return receipt
        if previous is not None:
            prior_id = CURRENT.fullmatch(previous)[1]
            prior = read_prepared(root / previous, prior_id)
            floor = max(floor, version(prior["version"]))
        retained = os.listdir(generations_fd)
        if any(JOB.fullmatch(item) is None for item in retained):
            raise Refused("managed_root_not_exclusive")
        if len(retained) >= 16:
            raise Refused("retained_generation_limit")
        # an existing immutable generation cannot be overwritten by another preparation
        if job in retained:
            raise Refused("preparation_unconfirmed")
        stage_name = f".preparing-{job}"
        stage = generations / stage_name
        try:
            os.mkdir(stage_name, mode=0o700, dir_fd=generations_fd)
        except FileExistsError as error:
            raise Refused("preparation_unconfirmed") from error
        stage_fd = named_directory(stage)
        if mount_id(stage_fd) != mount_id(generations_fd):
            raise Refused("backing_unproved")
        for name in ["home", "profile", "cache", "tmp", "node_modules"]:
            (stage / name).mkdir(mode=0o700)
        pinned_candidate = Path(f"/proc/self/fd/{candidate_fd}")
        candidate_mount = mount_id(candidate_fd)
        bounded_tree(pinned_candidate / "node_modules", stage / "node_modules", expected_backing=candidate_mount)
        cache = pinned_candidate / "cache"
        if cache.exists():
            bounded_tree(cache, stage / "cache", expected_backing=candidate_mount)
        observed = package_version(stage)
        if version(observed) < floor:
            raise Refused("candidate_version_unavailable")
        # the prospective activation path exists only inside the preparation namespace
        logical = root / "current"
        execute_stage(stage, logical, node, deadline, "setup")
        if execute_stage(stage, logical, node, deadline, "version") != f"oh-my-codex v{observed}":
            raise Refused("prepared_version_unproved")
        execute_stage(stage, logical, node, deadline, "runtime")
        result = output_manifest(stage, observed, job)
        persist(stage / MANIFEST, result)
        os.fsync(stage_fd)
        os.fsync(generations_fd)
        hold_lock(lock, lock_id, lock_fd)
        remaining(deadline)
        if (set(os.listdir(root_fd)) - {"generations", "prepared"} or identity(root.stat()) != identity(os.fstat(root_fd))
                or generations.resolve(strict=True) != generations
                or identity(generations.stat()) != identity(os.fstat(generations_fd)) or stage.resolve(strict=True) != stage
                or identity(stage.stat()) != identity(os.fstat(stage_fd)) or selected(root) != previous
                or read_prepared(stage, job) != result):
            raise Refused("publication_changed")
        publish_generation(generations_fd, stage_name, job)
        stage_name = job
        stage = generations / job
        os.fsync(generations_fd)
        # exact job-specific staging can never replace an unrelated temp entry
        temporary = f".prepared-{job}"
        os.symlink(destination, temporary, dir_fd=root_fd)
        # a lost selector publication reply must retain its potentially selected generation
        publication_started = True
        os.rename(temporary, "prepared", src_dir_fd=root_fd, dst_dir_fd=root_fd)
        os.fsync(root_fd)
        if selected(root) != destination or read_prepared(stage, job) != result:
            raise Refused("publication_unconfirmed")
        return result
    except Exception as error:
        # only confirmed stopped prepublication work can release its retained storage
        if stage_fd is not None and not publication_started and not getattr(error, "unsettled", False):
            remove_unpublished(generations_fd, stage_name, stage_fd)
        raise
    finally:
        if stage_fd is not None:
            os.close(stage_fd)
        if generations_fd is not None:
            os.close(generations_fd)
        if candidate_fd is not None:
            os.close(candidate_fd)
        os.close(root_fd)


# expose only a bounded result or content-free refusal to the installer observer
def main(args):
    """Run the fixed host transaction from the lock-owning supervisor."""
    try:
        root, candidate, node, job, minimum, deadline, lock, expected = args
        result = transact(Path(root), Path(candidate), Path(node), job, minimum, int(deadline), Path(lock), expected)
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except Refused as error:
        print(str(error), file=sys.stderr)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError, RuntimeError):
        print("managed_preparation_unavailable", file=sys.stderr)
    return 75


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
