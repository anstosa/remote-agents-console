#!/usr/bin/env python3
"""Always stop the disposable, operator-visible OMX initialization turn."""
import sys

# consume bounded hook input without interpreting, retaining or logging it
sys.stdin.buffer.read(1024 * 1024)
# the startup hook never permits inference, even for unexpected input
sys.stdout.write('{"continue":false,"stopReason":"RAC visible no-model initialization complete"}\n')
