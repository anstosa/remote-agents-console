"""Run managed runtime security coverage without silently skipping required cases."""
import sys
import unittest
from pathlib import Path


# permit only the documented operator-provided real-package fixture to be absent
def main():
    suite = unittest.defaultTestLoader.discover(str(Path(__file__).parent), pattern="test_rac_managed_omx_*.py")
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    optional = "test_rac_managed_omx_activate.ManagedOmxActivationTests.test_real_package_renders_and_publishes_credential_free_cache"
    unexpected = [test.id() for test, _ in result.skipped if test.id() != optional]
    # missing mandatory containment prerequisites must change the job result
    if unexpected:
        print("mandatory managed runtime cases skipped: " + ", ".join(unexpected), file=sys.stderr)
    return 0 if result.wasSuccessful() and not unexpected else 1


# imports never trigger a second discovery pass
if __name__ == "__main__":
    sys.exit(main())
