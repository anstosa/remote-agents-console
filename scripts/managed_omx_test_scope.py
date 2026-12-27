"""Run managed OMX integration tests in disposable kernel resource groups."""
import contextlib
import os
import secrets
import time
from pathlib import Path


# provision only exact fixture groups under an already delegated hierarchy
@contextlib.contextmanager
def managed_test_scope():
    mount = Path('/sys/fs/cgroup')
    record = Path('/proc/self/cgroup').read_text(encoding='utf-8').strip()
    original = mount / record.removeprefix('0::/').lstrip('/')
    controllers = {'cpu', 'memory', 'pids'}
    # a ci-prepared root may be the current delegated unit itself
    parent = next((path for path in (original, *original.parents) if mount in path.parents
                   and 'rac-managed-omx.slice' not in path.parts
                   and os.access(path, os.W_OK) and os.access(path / 'cgroup.procs', os.W_OK)
                   and controllers <= set((path / 'cgroup.subtree_control').read_text(encoding='ascii').split())), None)
    # refuse a verifier that would only exercise the unsupported-host path
    if parent is None:
        raise RuntimeError('managed OMX tests require a writable delegated cgroup v2 subtree with cpu memory pids enabled')
    outer = parent / ('rac-omx-test-' + secrets.token_hex(12))
    enclave = outer / 'rac-managed-omx.slice'
    driver = enclave / 'test-driver'
    created = []
    moved = False
    try:
        # enable controllers only inside these exact new fixture directories
        for path in (outer, enclave):
            path.mkdir(mode=0o700)
            created.append(path)
            (path / 'cgroup.subtree_control').write_text('+cpu +memory +pids', encoding='ascii')
        driver.mkdir(mode=0o700)
        created.append(driver)
        (driver / 'cgroup.procs').write_text('0', encoding='ascii')
        moved = True
        yield enclave
    finally:
        # return only the original fixture process to its original group
        if moved:
            (original / 'cgroup.procs').write_text('0', encoding='ascii')
        # metadata's independent reaper can outlive receipt delivery by one scheduler tick
        for path in reversed(created):
            # allow only a bounded wait for exact fixture removal
            for attempt in range(100):
                try:
                    path.rmdir()
                    break
                except OSError:
                    if attempt == 99:
                        raise
                    time.sleep(0.02)
