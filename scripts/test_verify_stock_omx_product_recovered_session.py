"""Offline exact-cancellation checks do not qualify a live retained recovery."""
import unittest
from pathlib import Path
from types import SimpleNamespace

from stock_omx_test_support import load_script

MODULE = load_script("recovered_session", "verify-stock-omx-product-recovered-session.py")


def require(condition, gate):
    """Keep the refusal gate explicit in synthetic fixtures."""
    if not condition:
        raise ValueError(gate)


class CancellationProofTests(unittest.TestCase):
    """A browser acknowledgement cannot replace independent native terminal proof."""

    def test_exact_native_cancel_only(self):
        """Refuse substituted turns, journal changes, lost trace and incomplete closure."""
        h1 = SimpleNamespace(require=require)
        target = {'agentId': 'agent', 'conversationId': 'thread'}
        turn = '12345678-1234-4234-8234-123456789abc'
        before = [{'kind': 'hook', 'event': 'userPromptSubmit', 'phase': 'completed',
                   'threadId': 'thread', 'turnId': turn}]
        terminal = {'kind': 'turn', 'threadId': 'thread', 'turnId': turn, 'status': 'interrupted'}
        browser = {'schema': 'rac-stock-omx-product-cancel-browser/v1', **target, 'turnId': turn,
                   'outcome': 'cancelled', 'cancelStatus': 200, 'cancelWrites': 1, 'questionWrites': 0, 'promptWrites': 0,
                   'sameBrowserDevice': True, 'pendingQuestionsCleared': True, 'queueEmpty': True, 'nativeInterrupted': True}
        self.assertTrue(MODULE.verify_cancel(h1, target, before, before + [terminal], browser, [], [])['verified'])
        # each independently unproven outcome leaves the old coordinator quarantined
        for after, candidate, journal in ((before, browser, []), ([terminal], browser, []),
                                          (before + [terminal | {'turnId': 'foreign'}], browser, []),
                                          (before + [terminal], browser | {'questionWrites': 1}, []),
                                          (before + [terminal], browser | {'queueEmpty': False}, []),
                                          (before + [terminal], browser, ['submitted-answer'])):
            with self.assertRaises(ValueError):
                MODULE.verify_cancel(h1, target, before, after, candidate, [], journal)

class RetainedInputTests(unittest.TestCase):
    """A disconnected writer cannot settle an unanswered operator question."""

    def test_fixed_private_pipe_has_no_eof_without_writer(self):
        """Retain the channel and accept only actual later bytes, never a default."""
        import os
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            fifo = root / 'retained-recovered-input.fifo'
            os.mkfifo(fifo, 0o600)
            scope = SimpleNamespace(subpaths={'answers': root})
            with MODULE.retained_input(scope, SimpleNamespace(require=require)) as stream:
                os.set_blocking(stream.fileno(), False)
                self.assertIsNone(stream.buffer.read(1))
                with fifo.open('wb', buffering=0) as writer:
                    writer.write(b'explicit\n')
                self.assertEqual(stream.buffer.readline(), b'explicit\n')
                self.assertIsNone(stream.buffer.read(1))
            fifo.unlink()
            fifo.write_text('not a question pipe')
            with self.assertRaisesRegex(ValueError, 'retained-session-input'):
                MODULE.retained_input(scope, SimpleNamespace(require=require))

    def test_one_coordinator_and_one_durable_admission(self):
        """Neither concurrent readers nor a subsequent reconnect can reset quarantine."""
        import os
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            os.mkfifo(root / 'retained-recovered-input.fifo', 0o600)
            scope = SimpleNamespace(nonce='test', subpaths={'answers': root, 'evidence': root})
            h1 = SimpleNamespace(require=require)
            with MODULE.retained_input(scope, h1):
                with self.assertRaisesRegex(ValueError, 'retained-session-coordinator-live'):
                    MODULE.retained_input(scope, h1)
            MODULE.claim_coordinator(scope, h1, {'agentId': 'agent', 'conversationId': 'thread'})
            with self.assertRaises(FileExistsError):
                MODULE.claim_coordinator(scope, h1, {'agentId': 'agent', 'conversationId': 'thread'})

    def test_reconnect_cannot_forget_recovered_effects_or_prior_claim(self):
        """Only the exact empty post-EOF trace can be reconnected once."""
        import json
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            trace = root / 'product-lifecycle-recover.jsonl'
            trace.write_bytes(b'')
            scope = SimpleNamespace(nonce='test', subpaths={'evidence': root})
            h1 = SimpleNamespace(require=require, private_file=lambda path: None)
            capture = {'recoveryReceipt': {'cancelled': {'turnId': 'turn'}}}
            rows = [{'kind': 'hook', 'phase': 'completed', 'event': 'userPromptSubmit', 'turnId': 'turn'},
                    {'kind': 'turn', 'threadId': 'thread', 'turnId': 'turn', 'status': 'interrupted'}]
            approval = SimpleNamespace(read_trace=lambda *args: rows, operation_ids=lambda *args: [])
            args = (scope, h1, None, approval, {'conversationId': 'thread'}, capture)
            self.assertEqual(MODULE.reconnect_admission(*args), capture['recoveryReceipt'])
            trace.write_text('{}\n')
            with self.assertRaisesRegex(ValueError, 'retained-session-recovered-effects'):
                MODULE.reconnect_admission(*args)
            trace.write_bytes(b'')
            (root / 'retained-coordinator-claimed.json').write_text('{}')
            with self.assertRaisesRegex(ValueError, 'retained-session-coordinator-claimed'):
                MODULE.reconnect_admission(*args)
