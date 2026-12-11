#!/usr/bin/env python3
"""Offline tests for the stock-only product-profile review receipt."""
import hashlib
import tempfile
import unittest
from pathlib import Path

from stock_omx_test_support import load_script

PROFILE = load_script("product_profile", "verify-stock-omx-product-profile.py")


class StockProductProfileReviewTests(unittest.TestCase):
    def test_native_stopper_hash_includes_exact_path_and_failure_policy(self):
        """Match the observed native sessionFlags hash, not a normalized path hash."""
        command = '"/usr/bin/python3" "/tmp/s-000000000001/rac/scripts/stock-omx-bootstrap-stop.py"'
        self.assertEqual(PROFILE.stopper_hash(command), "sha256:aa83fb41d1160a8bb304c8813b33d146335c143c4b7348e8fe98e07ea706d235")
        self.assertNotEqual(PROFILE.stopper_hash(command.replace('000000000001', '000000000002')), PROFILE.stopper_hash(command))

    def test_bundle_hash_includes_stock_publication_marker(self):
        """Match the pinned native fingerprint and retain generated-marker sensitivity."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / '.omx-complete').write_bytes(b'one')
            (root / 'hook').write_bytes(b'code')
            # the fixture has a root entry and two sorted regular files
            expected = hashlib.sha256(b'codex-plugin-bundle-v1' + b'\0' * 8 + b'directory')
            for name, data in ((b'.omx-complete', b'one'), (b'hook', b'code')):
                expected.update(len(name).to_bytes(8, 'little') + name + b'file' + len(data).to_bytes(8, 'little') + data)
            self.assertEqual(PROFILE.plugin_bundle_hash(root), 'sha256:' + expected.hexdigest())
            stable = PROFILE.hash_files(root)
            first = PROFILE.plugin_bundle_hash(root)
            (root / '.omx-complete').write_bytes(b'two')
            self.assertEqual(PROFILE.hash_files(root), stable)
            self.assertNotEqual(PROFILE.plugin_bundle_hash(root), first)
            (root / 'hook').write_bytes(b'change')
            self.assertNotEqual(PROFILE.hash_files(root), stable)

    def test_bundle_refuses_symlink(self):
        """Do not fingerprint a foreign or externally mutable hook asset."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'hook').symlink_to('/dev/null')
            with self.assertRaisesRegex(RuntimeError, 'unsupported entry'):
                PROFILE.plugin_bundle_hash(root)

    def test_portable_review_never_substitutes_unverified_content_hash(self):
        """Portable review is not a trust hash and binds the exact current bundle first."""
        declaration = 'sha256:' + 'a' * 64
        first = 'sha256:' + 'b' * 64
        second = 'sha256:' + 'c' * 64
        row = {'source': 'plugin', 'currentHash': declaration + '/' + first, 'command': str(PROFILE.ROOT / 'codex/hook')}
        regenerated = {**row, 'currentHash': declaration + '/' + second}
        self.assertEqual(PROFILE.portable_hook_review([row], first), PROFILE.portable_hook_review([regenerated], second))
        self.assertEqual(row['currentHash'], declaration + '/' + first)
        with self.assertRaisesRegex(RuntimeError, 'fingerprint differs'):
            PROFILE.portable_hook_review([regenerated], first)


if __name__ == '__main__':
    unittest.main()
