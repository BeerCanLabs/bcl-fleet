"""Factory entry for the fleet's cloud-deploy skill.

The factory loads a skill's tools from `tools()`. The one tool here gives the agent the skill's instructions: the
fleet's description of the skill in fleet-skill.yaml (what it needs, its actions, rules and errors), and SKILL.md or
README.md when the skill has one. Nothing here calls an outside service or holds a secret.
"""
from __future__ import annotations

from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILL_ID = "cloud-deploy"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def tools() -> list[dict]:
    return [
        {
            "name": "cloud_deploy_instructions",
            "description": "Returns the instructions of the fleet's cloud-deploy skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
    ]
