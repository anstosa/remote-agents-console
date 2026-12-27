"""Require a dedicated cgroup and bounded scratch before executing managed OMX."""
import ctypes as _ctypes
import os as _os
import re as _re
import resource as _resource
import select as _select
import stat as _stat
import time as _time
from pathlib import Path as _Path


_CGROUP_MOUNT = _Path('/sys/fs/cgroup')
_DELEGATED_SLICE = 'rac-managed-omx.slice'
_LIMITS = {
    'cpu.max': '100000 100000',
    'memory.max': str(1280 * 1024 * 1024),
    'memory.swap.max': '0',
    'memory.oom.group': '1',
    'pids.max': '64'
}
_NAMESPACE_LIBC = _ctypes.CDLL(None, use_errno=True)


class ManagedResourceUnsettled(RuntimeError):
    """A candidate's exact cgroup could not be proved empty."""

    unsettled = True


# require the canonical unified kernel filesystem and caller membership
def _cgroup_path():
    mounts = _Path('/proc/self/mountinfo').read_text(encoding='utf-8').splitlines()
    selected = [row.split(' - ', 1) for row in mounts if row.split()[4] == str(_CGROUP_MOUNT)]
    value = _Path('/proc/self/cgroup').read_text(encoding='utf-8')
    match = _re.fullmatch(r'0::(/[a-zA-Z0-9_@.\-/]+)\n', value)
    # reject aliases, stacked mounts and truncated cgroup namespace roots
    if (len(selected) != 1 or selected[0][0].split()[3] != '/' or selected[0][1].split()[0] != 'cgroup2'
            or match is None):
        raise RuntimeError('managed resource cgroup unavailable')
    current = _CGROUP_MOUNT / match[1][1:]
    # make every selected component resolve to its original name
    if current != current.resolve(strict=True) or _CGROUP_MOUNT not in current.parents:
        raise RuntimeError('managed resource cgroup unavailable')
    return current


# restrict the new cgroup to an explicitly delegated ancestor
def _resource_parent(current):
    selected = [path for path in current.parents if path.name == _DELEGATED_SLICE]
    # a normal host service makes no implicit changes to the cgroup hierarchy
    if len(selected) != 1:
        raise RuntimeError('managed resource subtree unavailable')
    parent = selected[0]
    info = parent.stat()
    controllers = set((parent / 'cgroup.subtree_control').read_text(encoding='ascii').split())
    # the enabled controllers must apply to the exact dedicated candidate child
    if info.st_uid != _os.getuid() or info.st_mode & 0o022 or not {'cpu', 'memory', 'pids'} <= controllers:
        raise RuntimeError('managed resource controllers unavailable')
    return parent


# create an empty exact leaf and verify all kernel controls before adding any worker
def create_managed_resource_scope():
    parent = _resource_parent(_cgroup_path())
    path = parent / ('rac-managed-candidate-' + _os.urandom(16).hex())
    path.mkdir(mode=0o700)
    directory = None
    try:
        directory = _os.open(path, _os.O_RDONLY | _os.O_DIRECTORY | _os.O_NOFOLLOW)
        # write and read back each exact kernel resource limit
        for name, value in _LIMITS.items():
            with _os.fdopen(_os.open(name, _os.O_WRONLY | _os.O_NOFOLLOW, dir_fd=directory), 'w', encoding='ascii') as control:
                control.write(value)
            with _os.fdopen(_os.open(name, _os.O_RDONLY | _os.O_NOFOLLOW, dir_fd=directory), 'r', encoding='ascii') as control:
                # a substituted or unconfigured controller does not grant execution
                if control.read(128).strip() != value:
                    raise RuntimeError('managed resource controller unavailable')
        with _os.fdopen(_os.open('cgroup.procs', _os.O_RDONLY | _os.O_NOFOLLOW, dir_fd=directory), 'rb') as processes:
            # only a fresh leaf with a usable cleanup capability may be entered
            if processes.read(1) or not _os.access('cgroup.kill', _os.W_OK, dir_fd=directory):
                raise RuntimeError('managed resource cgroup unavailable')
        return path, directory
    except BaseException:
        # the leaf cannot contain a candidate before its controls have been returned
        if directory is not None:
            _os.close(directory)
        path.rmdir()
        raise


# attach this process without changing the holder's observed pid or birth
def enter_managed_resource_scope(scope, duration):
    path, directory = scope
    with _os.fdopen(_os.open('cgroup.procs', _os.O_WRONLY | _os.O_NOFOLLOW, dir_fd=directory), 'wb') as processes:
        processes.write(b'0')
    # the joined leaf must be the original cgroup returned to the trusted caller
    current, pinned = _cgroup_path(), _os.fstat(directory)
    named = current.stat()
    if current != path or (named.st_dev, named.st_ino) != (pinned.st_dev, pinned.st_ino):
        raise RuntimeError('managed resource cgroup unavailable')
    # use generous per-process limits as defense in depth for native runtimes
    for limit, cap in ((_resource.RLIMIT_CPU, max(1, int(duration))), (_resource.RLIMIT_AS, 64 * 1024 ** 3),
                       (_resource.RLIMIT_FSIZE, 128 * 1024 ** 2), (_resource.RLIMIT_CORE, 0)):
        _, hard = _resource.getrlimit(limit)
        selected = cap if hard == _resource.RLIM_INFINITY else min(hard, cap)
        _resource.setrlimit(limit, (selected, selected))


# stop only the pinned leaf and prove its complete removal before reuse
def settle_managed_resource_scope(scope):
    path, directory = scope
    try:
        with _os.fdopen(_os.open('cgroup.kill', _os.O_WRONLY | _os.O_NOFOLLOW, dir_fd=directory), 'wb') as kill:
            kill.write(b'1')
        # a killed worker's children can take a moment to leave the cgroup
        for _ in range(100):
            current, pinned = path.lstat(), _os.fstat(directory)
            # do not remove a substituted cgroup
            if (current.st_dev, current.st_ino) != (pinned.st_dev, pinned.st_ino):
                break
            try:
                path.rmdir()
                return
            except OSError:
                _time.sleep(0.02)
    except OSError as error:
        raise ManagedResourceUnsettled('managed resource cleanup unconfirmed') from error
    finally:
        _os.close(directory)
    raise ManagedResourceUnsettled('managed resource cleanup unconfirmed')


# reap metadata descendants when the holder's exact child exits or exceeds its runtime budget
def supervise_managed_resource_scope(scope, duration):
    worker = _os.pidfd_open(_os.getpid())
    ready, notify = _os.pipe2(_os.O_CLOEXEC)
    try:
        # retain the original worker pid for the holder while its reaper stays outside the leaf
        intermediate = _os.fork()
        if intermediate == 0:
            try:
                _os.close(ready)
                # detach the reaper from the holder's candidate process census
                if _os.fork() != 0:
                    _os._exit(0)
                _resource_kernel(_NAMESPACE_LIBC.prctl(4, 0, 0, 0, 0))
                # drop transport pipes and every other descriptor inherited from the holder
                for name in _os.listdir('/proc/self/fd'):
                    fd = int(name)
                    # use only the exact pidfd and resource leaf capability
                    if fd not in (scope[1], worker, notify):
                        try:
                            _os.close(fd)
                        except OSError:
                            pass
                poll = _select.poll()
                poll.register(worker, _select.POLLIN)
                _os.write(notify, b'1')
                _os.close(notify)
                poll.poll(int(duration * 1000))
                settle_managed_resource_scope(scope)
            finally:
                _os._exit(0)
        _os.close(notify)
        notify = None
        _os.waitpid(intermediate, 0)
        # a failed reaper setup must refuse instead of leaving unsupervised candidate descendants
        poll = _select.poll()
        poll.register(ready, _select.POLLIN)
        if not poll.poll(1000) or _os.read(ready, 1) != b'1':
            raise RuntimeError('managed resource cleanup unavailable')
    finally:
        _os.close(worker)
        _os.close(ready)
        # failed forks leave the notifier in this original process
        if notify is not None:
            _os.close(notify)


# surface fixed kernel failures without exposing private paths
def _resource_kernel(result):
    if result < 0:
        raise OSError(_ctypes.get_errno(), 'managed resource kernel policy')
    return result


# make subsequent mounts local to the trusted setup process
def enter_managed_mount_namespace():
    uid, gid = _os.getuid(), _os.getgid()
    # keep shared-memory allocations private to the same disposable execution
    _resource_kernel(_NAMESPACE_LIBC.unshare(0x10000000 | 0x00020000 | 0x08000000))
    for name, value in (('setgroups', 'deny'), ('uid_map', f'{uid} {uid} 1'), ('gid_map', f'{gid} {gid} 1')):
        _Path('/proc/self', name).write_text(value, encoding='ascii')
    _resource_kernel(_NAMESPACE_LIBC.mount(None, b'/', None, 0x4000 | 0x40000, None))


# require kernel limits on scratch bytes and inodes before candidate effects
def mount_managed_scratch(path, size, inodes):
    before = _os.lstat(path)
    # pin an empty owned mount point before adding the private tmpfs
    if (not _stat.S_ISDIR(before.st_mode) or before.st_uid != _os.getuid()
            or _stat.S_IMODE(before.st_mode) != 0o700 or _os.listdir(path)):
        raise RuntimeError('managed scratch identity unavailable')
    data = f'size={size},nr_inodes={inodes},mode=0700,uid={_os.getuid()},gid={_os.getgid()}'.encode('ascii')
    _resource_kernel(_NAMESPACE_LIBC.mount(b'tmpfs', _os.fsencode(path), b'tmpfs', 0x02 | 0x04, data))
    mounted = _os.stat(path, follow_symlinks=False)
    budget = _os.statvfs(path)
    # compare the new mount identity and its actual bounds
    if (mounted.st_dev == before.st_dev or not 0 < budget.f_blocks * budget.f_frsize <= size
            or not 0 < budget.f_files <= inodes or mounted.st_uid != before.st_uid):
        raise RuntimeError('managed scratch resource unavailable')
    return mounted
