"""Factory entry for the fleet's stories skill.

The factory loads a skill's tools from `tools()`. Each tool but `stories_instructions` makes one call to the Product
Portal, which decides with fixed rules which stories may start (process/workflow.md, step 7). Nothing is decided here.
The calls go through the factory (fleet_portal.py); nothing here holds a secret.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import fleet_portal

HERE = Path(__file__).resolve().parent
PRODUCT_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")


def instructions(arguments: dict, context: dict) -> str:
    return "Instructions for the fleet skill stories.\n\n# fleet-skill.yaml\n\n" + (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")


def _ask(arguments: dict, context: dict, method: str, action: str, fields: tuple[str, ...] = ()) -> str:
    """One call. A dry run asks nothing."""
    if (context or {}).get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True})
    product = arguments.get("product_id")
    if not isinstance(product, str) or not PRODUCT_ID.fullmatch(product):
        return json.dumps({"ok": False, "error": "input_invalid", "reason": "product_id is the product's lowercase id in the portal"})
    body = None if method == "GET" else {k: arguments[k] for k in fields if k in arguments}
    try:
        status, answer = fleet_portal.call(method, f"/api/products/{product}/stories{action}", body)
    except fleet_portal.PortalError as err:
        return json.dumps({"ok": False, "error": err.error, "reason": err.reason})
    answer = answer if isinstance(answer, dict) else {}
    if status == 200:
        return json.dumps({"ok": True, **answer}, ensure_ascii=False)
    said = [e for e in answer.get("errors") or [] if isinstance(e, str)] if isinstance(answer.get("errors"), list) else []
    code = answer.get("error")
    return json.dumps({"ok": False, "error": code if isinstance(code, str) else "portal_failed", "reason": " ".join(said)[:500] or f"The Product Portal answered {status}."}, ensure_ascii=False)


def list_stories(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "GET", "")


def next_stories(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", "/next", ("phase", "stories", "ended"))


def finish_story(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", "/finish", ("story", "outcome"))


def _tool(name: str, description: str, handler, properties: dict, required: list[str]) -> dict:
    return {"name": name, "description": description, "handler": handler,
            "parameters": {"type": "object", "properties": {"product_id": {"type": "string", "description": "The product's id in the portal."}, **properties, "dryRun": {"type": "boolean"}},
                           "required": ["product_id", *required]}}


STORY = {"type": ["integer", "string"], "description": "The story issue's number. With several repos: owner/name#number."}


def tools() -> list[dict]:
    return [
        {
            "name": "stories_instructions",
            "description": "Returns the instructions of the fleet's stories skill: its actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        _tool("stories_list", "Lists the stories the Product Portal has recorded as in progress or done, and the product's limit.", list_stories, {}, []),
        _tool("stories_next", "Asks which Ready stories may start now. Wake Cody once for each story in `start`; check on each in `check`; the others wait, each with its reason.", next_stories, {
            "phase": {"type": "integer", "description": "The phase issue's number."},
            "stories": {"type": "array", "description": "Every Ready story of the phase, most important first, and every Done story that one of them needs. Never one that is neither Ready nor Done.", "items": {
                "type": "object", "required": ["story"], "properties": {
                    "story": STORY, "depends_on": {"type": "array", "items": STORY, "description": "Stories that must be done first."},
                    "done": {"type": "boolean", "description": "true when the story is already Done."}}}},
            "ended": {"type": "object", "description": "Only when a run of Cody ended: its story and run id.", "required": ["story", "run"], "properties": {"story": STORY, "run": {"type": "string"}}}}, ["phase", "stories"]),
        _tool("stories_finish", "Gives a story's place back: done when the story is Done, released when it stops without being done and may start again, lost when its run of Cody ended with nothing to show and nothing to wait for (`retry` says whether to wake Cody once more).", finish_story, {
            "story": STORY, "outcome": {"type": "string", "enum": ["done", "released", "lost"]}}, ["story", "outcome"]),
    ]
