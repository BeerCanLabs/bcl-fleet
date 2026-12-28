"""Factory entry for the fleet's self-check skill.

`self_check_open_pull_request` checks a story's work and opens its pull request only when everything passes.
`self_check_instructions` gives Cody the fleet's description of the skill (fleet-skill.yaml).
"""
from __future__ import annotations

from pathlib import Path

import open_checked
from fleet_github import answer, is_dry

HERE = Path(__file__).resolve().parent
SKILL_ID = "self-check"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def open_pull_request(arguments: dict, context: dict) -> str:
    keys = ("repo", "story", "branch", "checkout", "title", "body", "test_command", "criteria", "timeout_seconds")
    return answer(open_checked.run, *(arguments.get(k) for k in keys), dry=is_dry(arguments, context), plan={k: arguments.get(k) for k in ("repo", "story", "branch")})


def tools() -> list[dict]:
    words = {"type": "array", "items": {"type": "string"}}
    return [
        {
            "name": "self_check_instructions",
            "description": "Returns the instructions of the fleet's self-check skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "self_check_open_pull_request",
            "description": "Checks a story's work and opens its pull request, or puts the new result on the one that is open. It runs the tests and the check of every acceptance criterion itself, in your checkout. When anything fails it opens nothing and failed says what to fix.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name"},
                    "story": {"type": "integer", "minimum": 1, "description": "The story's issue number."},
                    "branch": {"type": "string", "description": "The pushed branch."},
                    "checkout": {"type": "string", "description": "Full path of your working copy, at the pushed commit."},
                    "title": {"type": "string"},
                    "body": {"type": "string", "description": "The pull request's text with the handoff note. The result is added to it. Not used when the pull request is already open."},
                    "test_command": {**words, "description": "The repo's own test command, as words: [\"npm\", \"test\"]. Used only when sdlc.yaml on the default branch sets no test_command."},
                    "criteria": {"type": "array", "description": "One entry for each acceptance criterion of the story.", "items": {"type": "object", "properties": {
                        "id": {"type": "string", "description": "The criterion's id in the story, for example AC1."},
                        "command": {**words, "description": "The command that checks it."},
                        "evidence": {"type": "string", "description": "Only when the story verifies it by hand (manual, visual or doc): where to see it."}}, "required": ["id"]}},
                    "timeout_seconds": {"type": "number", "description": "How long one command may run. Default 1800."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "story", "branch", "checkout", "title", "body", "test_command", "criteria"],
            },
            "handler": open_pull_request,
        },
    ]
