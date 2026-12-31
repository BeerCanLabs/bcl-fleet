"""Factory entry for the fleet's qa skill.

The factory loads a skill's tools from `tools()`. `qa_result_gate` checks one qa-result and says what follows from it.
`demo_sign_off` signs a demo
off in the Product Portal when the team asked for it. `qa_instructions` gives the agent the fleet's description of the skill (fleet-skill.yaml). Nothing here writes to
GitHub or holds a credential.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import fleet_portal
import qa_gate
import tessa_jobs
import tessa_story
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


def demo_sign_off(arguments: dict, context: dict) -> str:
    """The portal decides whether the team asked this agent; the factory says which agent is calling."""
    if (context or {}).get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True})
    product, epic_map = arguments.get("product_id"), arguments.get("map")
    if not all(isinstance(v, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", v) for v in (product, epic_map)):
        return json.dumps({"ok": False, "error": "input_invalid", "reason": "product_id and map are their lowercase ids in the portal"})
    body = {k: arguments[k] for k in ("demo", "seen", "link", "right", "checked") if k in arguments}
    try:
        status, answer = fleet_portal.call("POST", f"/api/demos/{product}/{epic_map}/sign-offs", body)
    except fleet_portal.PortalError as err:
        return json.dumps({"ok": False, "error": err.error, "reason": err.reason})
    answer = answer if isinstance(answer, dict) else {}
    if status in (200, 201):
        return json.dumps({"ok": True, **answer}, ensure_ascii=False)
    said = [e for e in answer.get("errors") or [] if isinstance(e, str)]
    return json.dumps({"ok": False, "error": str(answer.get("error") or "portal_failed"), "reason": " ".join(said)[:500] or f"The Product Portal answered {status}."}, ensure_ascii=False)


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
        {
            "name": "demo_sign_off",
            "description": "Says for the product team what came out when you tried an interactive demo of an approved map yourself: right signs it off, right false says it does not do what it should. Works only when the team asked you to, and only when the demo is ready to try.",
            "parameters": {
                "type": "object",
                "properties": {
                    "product_id": {"type": "string", "description": "The product's id in the portal."},
                    "map": {"type": "string"},
                    "demo": {"type": "string"},
                    "seen": {"type": "string", "description": "What you did and what you saw, in plain words. The team reads it."},
                    "right": {"type": "boolean", "description": "true when it does what the map promises; false when it does not."},
                    "checked": {"type": "string", "description": "try_it.checked as Flo gave it to you, so that nothing is signed off that changed meanwhile."},
                    "link": {"type": "string", "description": "An https address of a screenshot or recording, when there is one."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["product_id", "map", "demo", "seen", "right"],
            },
            "handler": demo_sign_off,
        },
        *tessa_jobs.tools(),
        tessa_story.tool(),
    ]
