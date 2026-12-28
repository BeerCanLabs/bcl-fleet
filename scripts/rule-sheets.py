#!/usr/bin/env python3
"""Writes one rule sheet for each agent from the files in process/, into skills/rules/sheets/
(docs/RULE_OWNERS.md, "Rule sheets").

    python3 scripts/rule-sheets.py            writes the sheets
    python3 scripts/rule-sheets.py --check    fails when a sheet is not what process/ says now
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKILL = ROOT / "skills" / "rules"
sys.path.insert(0, str(SKILL))
sys.dont_write_bytecode = True

from rule_sections import AGENT, AGENTS, RuleError, left_open, sections  # noqa: E402

PROCESS = ROOT / "process"
#: The self-check skill reads the checks to make from Cody's sheet.
CODY_COPY = ROOT / "skills" / "self-check" / "cody-sheet.md"
#: An index of the files, not a rule.
NOT_RULES = ("README.md",)
#: First on every sheet, in this order; the rest follows by name.
FIRST = ("untrusted-text.md", "hard-rules.md", "secrets-rule.md", "roles.md", "workflow.md")
_MARKS = re.compile(r"^\s*<!--\s*rule-(?:owner|for):.*-->\s*\n?", re.MULTILINE)

INTRO = """# Rules for {name}

These are the rules in `process/` that apply to {name}, word for word. Rules for other agents are left out.
Made by `scripts/rule-sheets.py`: change the files in `process/`, not this sheet. Links lead from there.

Each heading says who owns the rule. **[agent]**: an agent wrote it. When it blocks work and the change touches none of
the stops, you may adjust it or set it aside, keep going, and record what you changed and why. **[owner]**: only a person changes it. Stop
that piece of work and ask with a decision brief; other work goes on. The stops, whoever wrote the rule: secrets,
force-push, branch protection or admin override, anything belonging to the company that adopted the fleet or its parent,
budgets, and spending money. Where an [agent] rule and an [owner] rule disagree, the owner's wins. Before you change a rule file, ask `rules_check_change`.
"""


def rule_files() -> list[Path]:
    found = {p.name: p for p in PROCESS.glob("*.md") if p.name not in NOT_RULES}
    return [found.pop(n) for n in FIRST] + [found[n] for n in sorted(found)]


def _own_rows(text: str, name: str) -> str:
    """In the table of roles, the agent's own row."""
    out, table = [], False
    for line in text.split("\n"):
        table = line.startswith("|") and (table or line.startswith("| Role | Display name |"))
        if not table or line.startswith(("| Role |", "|---")) or name in line.split("|")[2]:
            out.append(line)
    return "\n".join(out)


def build(agent: str) -> str:
    parts = [INTRO.format(name=AGENTS[agent])]
    for file in rule_files():
        said = file.read_text(encoding="utf-8")
        if left_open(said):
            raise RuleError(f"{file.name}: {left_open(said)}")
        for s in sections(said, file.name):
            if s.get("unclear"):
                raise RuleError(f"{file.name}, {' > '.join(s['path']) or 'top'}: a rule-owner or rule-for marker is misspelt or not right after its heading")
            if not s["path"] and _MARKS.sub("", s["text"]).strip():
                raise RuleError(f"{file.name}: text before the first heading is on no sheet")
            if agent not in s["for"] or not s["path"]:
                continue
            _, _, body = s["text"].partition("\n")
            body = _own_rows(_MARKS.sub("", body), AGENTS[agent]).strip("\n")
            if body.strip():
                parts.append(f"## {file.name}: {' > '.join(s['path'][1:]) or s['path'][0]} [{'agent' if s['owner'] == AGENT else 'owner'}]\n\n{body}\n")
    return "\n".join(parts)


def main(check: bool) -> int:
    stale = []
    for agent in AGENTS:
        text = build(agent)
        for path in (SKILL / "sheets" / f"{agent}.md", *([CODY_COPY] if agent == "cody" else [])):
            if path.is_file() and path.read_text(encoding="utf-8") == text:
                continue
            stale.append(path.name)
            if not check:
                path.parent.mkdir(exist_ok=True)
                path.write_text(text, encoding="utf-8")
    if stale:
        print(("not current, run python3 scripts/rule-sheets.py: " if check else "wrote ") + ", ".join(stale))
    return 1 if check and stale else 0


if __name__ == "__main__":
    sys.exit(main("--check" in sys.argv[1:]))
