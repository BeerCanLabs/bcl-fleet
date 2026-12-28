"""Factory entry for the fleet's qa skill.

The factory loads a skill's tools from `tools()`. `qa_result_gate` checks one qa-result and says what follows from it.
`qa_instructions` gives the agent the fleet's description of the skill (fleet-skill.yaml). Nothing here writes to
GitHub or holds a credential.
"""
from __future__ import annotations

from pathlib import Path

import fleet_portal
import qa_gate
import tessa_jobs
from fleet_github import answer, is_dry

HERE = Path(__file__).resolve().parent
SKILL_ID = "qa"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def qa_gate_tool(arguments: dict, context: dict) -> str:
    return answer(qa_gate.run, arguments.get("result"), arguments.get("max_retry_loops"), dry=is_dry(arguments, context))


def tools() -> list[dict]:
    return [
        {
            "name": "qa_instructions",
            "description": "Returns the instructions of the fleet's qa skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "qa_result_gate",
            "description": "Gates one qa-result: checks it against the contract and against the pull request's current head, read from GitHub. Returns move-to-review, send-back-to-cody with the failing criteria, stop-story when that failure was the story's last attempt, or hold when the result is missing, invalid or for another head, or the story has stopped. On a failure Flo posts comment on the pull request unchanged: its last line is the record the count reads.",
            "parameters": {
                "type": "object",
                "properties": {
                    "result": {"type": "object", "description": "The qa-result, exactly as Tessa returned it."},
                    "max_retry_loops": {"type": "integer", "minimum": 1, "maximum": 10, "description": "The product's review.max_retry_loops: how many failed attempts stop a story (default 5)."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["result"],
            },
            "handler": qa_gate_tool,
        },
        {**fleet_portal.ENVIRONMENT_TOOL, "handler": fleet_portal.read_environment},
        *tessa_jobs.tools(),
    ]
