"""Exec an enrolled OMX metadata probe with a private write boundary and no sockets."""
import ctypes
import errno
import os
import platform
import re
import stat
import sys

# direct execution uses the same helper source as the reviewed inline launcher
if '__file__' in globals():
    import importlib.util
    from pathlib import Path

    _resource_spec = importlib.util.spec_from_file_location('rac_managed_omx_resources', Path(__file__).with_name('rac-managed-omx-resources.py'))
    _resources = importlib.util.module_from_spec(_resource_spec)
    _resource_spec.loader.exec_module(_resources)
    create_managed_resource_scope = _resources.create_managed_resource_scope
    supervise_managed_resource_scope = _resources.supervise_managed_resource_scope
    enter_managed_resource_scope = _resources.enter_managed_resource_scope
    settle_managed_resource_scope = _resources.settle_managed_resource_scope
    enter_managed_mount_namespace = _resources.enter_managed_mount_namespace
    mount_managed_scratch = _resources.mount_managed_scratch


LIBC = ctypes.CDLL(None, use_errno=True)
LL_CREATE, LL_ADD, LL_RESTRICT = 444, 445, 446
# landlock writes, removal, creation, reparenting, truncation and device ioctl
WRITE = (1 << 1) | sum(1 << bit for bit in range(4, 16))
PRIVATE_WRITE = (1 << 1) | sum(1 << bit for bit in (4, 5, 7, 8, 12, 13, 14))
BLOCK = (
    # block network and cross-process ipc unavailable through the intended stdio pipes
    "socket connect bind sendto sendmsg sendmmsg io_uring_setup io_uring_enter io_uring_register "
    "ptrace process_vm_readv process_vm_writev pidfd_getfd pidfd_send_signal kcmp "
    "bpf perf_event_open add_key request_key keyctl userfaultfd "
    # block mount or namespace operations and metadata writes landlock cannot mediate
    "unshare setns mount umount2 pivot_root move_mount open_tree fsopen fsconfig fsmount fspick mount_setattr "
    "open_by_handle_at quotactl quotactl_fd chroot "
    "chown fchown fchownat lchown utime utimes futimesat utimensat "
    "setxattr lsetxattr fsetxattr removexattr lremovexattr fremovexattr setxattrat removexattrat"
).split()


class PathBeneath(ctypes.Structure):
    _fields_ = [("allow", ctypes.c_uint64), ("parent", ctypes.c_int32)]


class SeccompComparison(ctypes.Structure):
    _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_uint), ("a", ctypes.c_uint64), ("b", ctypes.c_uint64)]


# reject ambiguous host kernel results instead of executing outside the rules
def kernel(result):
    if result < 0:
        raise OSError(ctypes.get_errno(), "managed metadata kernel policy")
    return result


# create a private read-only mount view with one writable scratch bind
def mount_view(root, scratch_bindings):
    path = os.fsencode(root)
    for source, target in scratch_bindings:
        kernel(LIBC.mount(os.fsencode(source), os.fsencode(target), None, 0x1000, None))
    # recursively protect host mounts, then reopen only the exact scratch bind
    readonly = (ctypes.c_uint64 * 4)(1, 0, 0, 0)
    writable = (ctypes.c_uint64 * 4)(0, 1, 0, 0)
    kernel(LIBC.syscall(442, -100, b"/", 0x8000, ctypes.byref(readonly), ctypes.sizeof(readonly)))
    kernel(LIBC.syscall(442, -100, path, 0, ctypes.byref(writable), ctypes.sizeof(writable)))
    for _, target in scratch_bindings:
        kernel(LIBC.syscall(442, -100, os.fsencode(target), 0, ctypes.byref(writable), ctypes.sizeof(writable)))
    # drop namespace capabilities before executing any candidate code
    header = (ctypes.c_uint32 * 2)(0x20080522, 0)
    caps = (ctypes.c_uint32 * 6)()
    kernel(LIBC.capset(ctypes.byref(header), ctypes.byref(caps)))


# deny writes globally except for ordinary files and directories in the pinned private root
def filesystem(*roots):
    if platform.machine() not in ("x86_64", "aarch64") or LIBC.syscall(LL_CREATE, 0, 0, 1) < 6:
        raise RuntimeError("managed metadata kernel policy")
    # abi 6 also scopes outbound signals and abstract sockets; deny all tcp ports
    attrs = (ctypes.c_uint64 * 3)(WRITE, 3, 3)
    rules = kernel(LIBC.syscall(LL_CREATE, ctypes.byref(attrs), ctypes.sizeof(attrs), 0))
    try:
        for fd, access in roots:
            rule = PathBeneath(access, fd)
            kernel(LIBC.syscall(LL_ADD, rules, 1, ctypes.byref(rule), 0))
        kernel(LIBC.syscall(LL_RESTRICT, rules, 0))
    finally:
        os.close(rules)


# block syscall classes not covered by landlock, including pathname unix sockets
def syscalls():
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes, lib.seccomp_init.restype = [ctypes.c_uint32], ctypes.c_void_p
    lib.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_rule_add_array.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    context = lib.seccomp_init(0x7fff0000)
    if not context:
        raise RuntimeError("managed metadata kernel policy")
    try:
        for name in BLOCK:
            number = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
            # newer syscall numbers must be blocked even with an older libseccomp
            if number == -1:
                number = {"fchmodat2": 452, "setxattrat": 463, "removexattrat": 466}.get(name, -1)
            # libseccomp resolves non-native legacy entries as pseudo syscall tokens
            if number == -1 or lib.seccomp_rule_add(context, 0x00050000 | errno.EPERM, number, 0) < 0:
                raise RuntimeError("managed metadata kernel policy")
        # permit only the nonblocking pipe ioctl required by node and libuv
        ioctl = lib.seccomp_syscall_resolve_name(b"ioctl")
        non_pipe_ioctl = SeccompComparison(1, 1, 0x5421, 0)
        if ioctl < 0 or lib.seccomp_rule_add_array(context, 0x00050000 | errno.EPERM, ioctl, 1, ctypes.byref(non_pipe_ioctl)) < 0:
            raise RuntimeError("managed metadata kernel policy")
        if lib.seccomp_load(context) < 0:
            raise RuntimeError("managed metadata kernel policy")
    finally:
        lib.seccomp_release(context)


# enroll one empty private root and exec in place only after both kernel policies apply
def launch(root, argv):
    if platform.machine() not in ("x86_64", "aarch64") or root != os.path.realpath(root) or root == "/" or not argv or not os.path.isabs(argv[0]):
        raise RuntimeError("managed metadata scope identity")
    # only the holder transport pipes may remain attached to the untrusted executable
    for fd in (0, 1):
        mode = os.fstat(fd).st_mode
        if not (stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode)):
            raise RuntimeError("managed metadata transport identity")
    for name in os.listdir("/proc/self/fd"):
        fd = int(name)
        if fd > 2:
            try:
                os.close(fd)
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise
    sink = os.open("/dev/null", os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    root_fd = None
    scratch_fds = []
    try:
        info, null = os.stat(root, follow_symlinks=False), os.fstat(sink)
        if (os.getuid() != os.geteuid() or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700
                or not stat.S_ISDIR(info.st_mode) or os.listdir(root) or not stat.S_ISCHR(null.st_mode)
                or (os.major(null.st_rdev), os.minor(null.st_rdev)) != (1, 3)):
            raise RuntimeError("managed metadata scope identity")
        scope = create_managed_resource_scope()
        try:
            # a separate trusted reaper stops the bounded group after holder exit or deadline
            supervise_managed_resource_scope(scope, 45)
        except BaseException:
            settle_managed_resource_scope(scope)
            raise
        try:
            # preserve this process birth when applying limits and before starting any candidate code
            enter_managed_resource_scope(scope, 45)
        finally:
            os.close(scope[1])
        enter_managed_mount_namespace()
        info = mount_managed_scratch(root, 64 * 1024 ** 2, 4096)
        profile = os.environ.get("CODEX_HOME")
        bindings = []
        # mask only native transient locks and a proven non-credential installation identifier
        if profile is not None:
            native_tmp = profile + "/.tmp"
            install_id = profile + "/installation_id"
            scratch = os.stat(native_tmp, follow_symlinks=False)
            if (native_tmp != os.path.realpath(native_tmp) or not stat.S_ISDIR(scratch.st_mode)
                    or scratch.st_uid != os.getuid() or scratch.st_mode & 0o7022):
                raise RuntimeError("managed metadata profile scratch identity")
            with os.fdopen(os.open(install_id, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
                original = os.fstat(source.fileno())
                identity = source.read(64)
                if (not stat.S_ISREG(original.st_mode) or original.st_nlink != 1 or original.st_uid != os.getuid()
                        or original.st_mode & 0o7022 or not re.fullmatch(rb"[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}\n?", identity)):
                    raise RuntimeError("managed metadata native installation identity")
            scratch_path = root + "/native-profile-tmp"
            install_copy = root + "/native-installation-id"
            os.mkdir(scratch_path, 0o700)
            with os.fdopen(os.open(install_copy, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as target:
                target.write(identity)
            bindings = [(scratch_path, native_tmp), (install_copy, install_id)]
        mount_view(root, bindings)
        root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        for source, target in bindings:
            expected = os.stat(source, follow_symlinks=False)
            bound = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            access = PRIVATE_WRITE if stat.S_ISDIR(expected.st_mode) else ((1 << 1) | (1 << 14))
            scratch_fds.append((bound, access))
            mounted = os.fstat(bound)
            if (mounted.st_dev, mounted.st_ino) != (expected.st_dev, expected.st_ino):
                raise RuntimeError("managed metadata profile scratch identity")
        kernel(LIBC.prctl(38, 1, 0, 0, 0))
        filesystem((root_fd, PRIVATE_WRITE), *scratch_fds)
        syscalls()
        # compare after both policies and use the same process birth seen by the holder
        current = os.fstat(root_fd)
        if (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino):
            raise RuntimeError("managed metadata scope identity")
        os.environ["TMPDIR"] = root
        # native app-server needs disposable sqlite state even for initialize
        os.environ["CODEX_SQLITE_HOME"] = root
        os.dup2(sink, 2)
        os.execv(argv[0], argv)
    finally:
        os.close(sink)
        if root_fd is not None:
            os.close(root_fd)
        for fd, _ in scratch_fds:
            os.close(fd)


if __name__ == "__main__":
    try:
        launch(sys.argv[1], sys.argv[2:])
    except (IndexError, NameError, OSError, RuntimeError):
        # never print paths, executable output or profile information
        os.write(2, b"rac: managed OMX metadata scope unavailable\n")
        sys.exit(125)
