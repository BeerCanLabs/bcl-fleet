"""Runs one tool of a skill as the factory does: loads the skill's entry and calls the tool's handler. The arguments come on stdin.

    python3 run-skill-tool.py <skill> <entry> <tool>

CHAIN_CLOCK moves the clock of flow_ops_next_step by that many seconds; CHAIN_WAIT is how long it waits for checks.
"""
import json
import os
import sys
import time
from pathlib import Path

skill, entry, tool = sys.argv[1:4]
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "skills" / skill))
module = __import__(entry)
if skill == "flow-ops":
    import flow_next
    ahead = float(os.environ.get("CHAIN_CLOCK") or 0)
    flow_next._now = lambda: time.time() + ahead
    flow_next.TURN_LOOK_SECONDS = 0.05
    flow_next.WAIT_SECONDS, flow_next.LOOK_SECONDS, flow_next.NO_CHECKS_SECONDS = float(os.environ.get("CHAIN_WAIT") or 60), 0.05, 0.3
print(next(t for t in module.tools() if t["name"] == tool)["handler"](json.load(sys.stdin), {}))
