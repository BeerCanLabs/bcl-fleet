"""Factory entry for the fleet's board-ops skill.

The factory loads a skill's tools from `tools()`. `board_ops_merge_gate` says whether Flo may merge a pull request and
`board_ops_qa_gate` what follows from a qa-result. Both read the facts from GitHub themselves, so the caller cannot
state them. `board_ops_instructions` gives the agent the fleet's description of the skill (fleet-skill.yaml). Nothing
here writes to GitHub or holds a credential.
"""
from __future__ import annotations

from pathlib import Path

import merge_gate
import qa_gate
from fleet_github import answer, is_dry

HERE = Path(__file__).resolve().parent
SKILL_ID = "board-ops"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def merge_gate_tool(arguments: dict, context: dict) -> str:
    repo, pr = arguments.get("repo"), arguments.get("pr")
    return answer(merge_gate.run, repo, pr, dry=is_dry(arguments, context), plan={"repo": repo, "pr": pr})


def qa_gate_tool(arguments: dict, context: dict) -> str:
    counts = arguments.get("failure_counts_toward_send_back_limit")
    return answer(qa_gate.run, arguments.get("result"), counts if isinstance(counts, bool) else None, dry=is_dry(arguments, context))


def tools() -> list[dict]:
    return [
        {
            "name": "board_ops_instructions",
            "description": "Returns the instructions of the fleet's board-ops skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "board_ops_merge_gate",
            "description": "Says whether a pull request may be merged now. Reads the author, the approval and who gave it, the head, the verdict record and the required checks from GitHub. Merge only when merge is true, and only at the head_sha it returns.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name"},
                    "pr": {"type": "integer", "minimum": 1},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "pr"],
            },
            "handler": merge_gate_tool,
        },
        {
            "name": "board_ops_qa_gate",
            "description": "Gates one qa-result: checks it against the contract and against the pull request's current head, read from GitHub. Returns move-to-review, send-back-to-cody with the failing criteria, or hold when the result is missing, invalid or for another head.",
            "parameters": {
                "type": "object",
                "properties": {
                    "result": {"type": "object", "description": "The qa-result, exactly as Tessa returned it."},
                    "failure_counts_toward_send_back_limit": {"type": "boolean", "description": "The product's qa.failure_counts_toward_send_back_limit. Leave out while it is unset."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["result"],
            },
            "handler": qa_gate_tool,
        },
    ]
