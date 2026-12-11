"""Offline redaction contracts for the fixed harmless sandbox probe."""
import unittest

from stock_omx_test_support import load_script

module = load_script("sandbox_preflight", "verify-stock-omx-product-sandbox-preflight.py")


class SandboxPreflightTests(unittest.TestCase):
    def test_error_categories_contain_no_raw_text(self):
        """Distinguish native setup failures from missing-file output without retaining either."""
        result = module.classify_output(b"sandbox setup: permission denied; private diagnostic suppressed")
        self.assertTrue(result["sandboxSetup"])
        self.assertTrue(result["permissionDenied"])
        self.assertFalse(result["missingFile"])
        self.assertEqual(set(result), {"permissionDenied", "sandboxSetup", "namespaceFailure", "bubblewrapFailure", "missingFile"})
        self.assertTrue(all(type(value) is bool for value in result.values()))

    def test_success_contains_no_inferred_denial(self):
        """A benign exact output is not interpreted as a failure or permission change."""
        self.assertFalse(any(module.classify_output(module.MARKER).values()))


if __name__ == "__main__":
    unittest.main()
