"""Synthetic signal-identity tests never inspect or signal live processes."""
import signal
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from stock_omx_test_support import load_script

MODULE = load_script("runtime_handoff_test", "verify-stock-omx-runtime-coordinator-handoff.py")


def require(ok, gate):
    """Retain the exact synthetic refusal boundary."""
    if not ok:
        raise ValueError(gate)


class HandoffTests(unittest.TestCase):
    """Only exact pidfds can freeze the keeper or retire the old source reader."""

    def test_only_selected_keeper_stopped_and_test_reader_terminated(self):
        """The controller and native holder receive no signal or broad process-group operation."""
        args = SimpleNamespace(supervisor_pid=220, supervisor_birth=10, prior_coordinator_pid=5512)
        scope = SimpleNamespace(subpaths={'answers': Path('/private/answers')})
        h1 = SimpleNamespace(require=require, PRODUCT_STOP_SECONDS=20)
        stopped = False
        calls = []
        def fields(pid):
            """Return only the selected keeper's synthetic kernel state."""
            self.assertEqual(pid, 220)
            return ['T' if stopped else 'S'] + ['0'] * 18 + ['10']
        def send(fd, value):
            """Observe the exact pidfd signal without invoking the kernel."""
            nonlocal stopped
            calls.append((fd, value))
            if value == signal.SIGSTOP:
                stopped = True
        poll = SimpleNamespace(register=lambda *args: None, poll=lambda *args: [(11, 1)])
        with patch.object(MODULE, 'validate_prior_coordinator'), patch.object(MODULE, 'proc_fields', side_effect=fields), \
             patch.object(MODULE.os, 'pidfd_open', side_effect=[10, 11]), patch.object(MODULE.signal, 'pidfd_send_signal', side_effect=send), \
             patch.object(MODULE.select, 'poll', return_value=poll), patch.object(MODULE.os, 'open', return_value=12), \
             patch.object(MODULE.os, 'close'), patch.object(MODULE.fcntl, 'flock'):
            self.assertEqual(MODULE.transfer_coordinators(scope, h1, None, args, lambda: {'sameOwner': True}), {'sameOwner': True})
        self.assertEqual(calls, [(10, signal.SIGSTOP), (11, signal.SIGTERM)])

    def test_unproved_reader_or_drift_never_receives_a_signal(self):
        """Refusal before the frozen frontier cannot fall back to killing a broader scope."""
        args = SimpleNamespace(supervisor_pid=220, supervisor_birth=10, prior_coordinator_pid=5512)
        h1 = SimpleNamespace(require=require, PRODUCT_STOP_SECONDS=20)
        with patch.object(MODULE, 'validate_prior_coordinator', side_effect=ValueError('wrong reader')), \
             patch.object(MODULE.signal, 'pidfd_send_signal') as send:
            with self.assertRaises(ValueError):
                MODULE.transfer_coordinators(None, h1, None, args, lambda: True)
            send.assert_not_called()
        with patch.object(MODULE, 'validate_prior_coordinator'), patch.object(MODULE, 'proc_fields', return_value=['S'] + ['0'] * 18 + ['10']), \
             patch.object(MODULE.os, 'pidfd_open', side_effect=[10, 11]), patch.object(MODULE.os, 'close'), \
             patch.object(MODULE.signal, 'pidfd_send_signal') as send:
            states = iter([{'sameOwner': True}, {'sameOwner': False}])
            with self.assertRaisesRegex(ValueError, 'runtime-handoff-frontier-drift'):
                MODULE.transfer_coordinators(None, h1, None, args, lambda: next(states))
            send.assert_not_called()
