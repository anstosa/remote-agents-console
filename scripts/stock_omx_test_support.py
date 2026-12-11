"""Load fixed sibling scripts without invoking their live entrypoints."""

import importlib.util
import sys
from pathlib import Path
from types import ModuleType


def load_script(name: str, filename: str, *, register: bool = False) -> ModuleType:
    """Preserve each fixture's module identity and optional dataclass registration."""
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    # missing fixture source cannot silently replace the module under test
    if spec is None or spec.loader is None:
        raise ImportError(f"no loader for {filename}")
    module = importlib.util.module_from_spec(spec)
    # only fixtures that require module introspection register themselves
    had_prior = name in sys.modules
    prior = sys.modules.get(name)
    if register:
        sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        # restore the previous registration if import fails
        if register:
            if had_prior:
                sys.modules[name] = prior
            else:
                sys.modules.pop(name, None)
        raise
    return module
