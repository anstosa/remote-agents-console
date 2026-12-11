#!/usr/bin/env python3
"""Qualify one fixed harmless native unsandboxed command on the actual stopped product holder."""
from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path


def main():
    """Reuse the exact reviewed no-model product session preflight."""
    source = Path(__file__).with_name("verify-stock-omx-product-session-preflight.py")
    spec = importlib.util.spec_from_file_location("unsandboxed_execution_session_preflight", source)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    try:
        activation = module.load_activation()
        report = module.run(activation.parse_args(), activation, unsandboxed_execution=True)
        print(json.dumps(report, sort_keys=True))
        # distinguish a completed unavailable execution from a failed evidence gate
        return 0 if report["nativeExecutionFeasible"] is True else 2
    except Exception as error:
        # publish only a fixed redacted stage, not raw native command or error content
        gate = getattr(error, "gate", None)
        if not isinstance(gate, str) or re.fullmatch(r"[a-z0-9_-]{1,100}(?::[0-9]{3})?", gate) is None:
            gate = "private-diagnostic"
        print(f"stock product unsandboxed execution preflight failed: {gate}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
