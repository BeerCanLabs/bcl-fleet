"""Runs the vendored intent map skill's own tests (vendor/intent-map/tests), unchanged."""
from pathlib import Path

SKILL = Path(__file__).resolve().parent / "vendor" / "intent-map"


def load_tests(loader, tests, pattern):
    return loader.discover(str(SKILL / "tests"), pattern="test*.py", top_level_dir=str(SKILL))
