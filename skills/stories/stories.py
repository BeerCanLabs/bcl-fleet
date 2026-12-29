"""Factory entry for the fleet's stories skill.

The factory loads a skill's tools from `tools()`. Each tool but `stories_instructions` makes one call to the Product
Portal, which decides with fixed rules which stories may start and go on (process/workflow.md, step 7). Nothing is decided here.
The calls go through the factory (fleet_portal.py); nothing here holds a secret.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import fleet_portal

HERE = Path(__file__).resolve().parent
STORIES = "/api/products/{product}/stories"
PRODUCT_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")


def instructions(arguments: dict, context: dict) -> str:
    return "Instructions for the fleet skill stories.\n\n# fleet-skill.yaml\n\n" + (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")


def _ask(arguments: dict, context: dict, method: str, path: str, body=None) -> str:
    """One call. A dry run asks nothing."""
    if (context or {}).get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True})
    product = arguments.get("product_id")
    if not isinstance(product, str) or not PRODUCT_ID.fullmatch(product):
        return json.dumps({"ok": False, "error": "input_invalid", "reason": "product_id is the product's lowercase id in the portal"})
    try:
        status, answer = fleet_portal.call(method, path.format(product=product), body)
    except fleet_portal.PortalError as err:
        return json.dumps({"ok": False, "error": err.error, "reason": err.reason})
    answer = answer if isinstance(answer, dict) else {}
    if status == 200:
        return json.dumps({"ok": True, **answer}, ensure_ascii=False)
    said = [e for e in answer.get("errors") or [] if isinstance(e, str)] if isinstance(answer.get("errors"), list) else []
    code = answer.get("error")
    return json.dumps({"ok": False, "error": code if isinstance(code, str) else "portal_failed", "reason": " ".join(said)[:500] or f"The Product Portal answered {status}."}, ensure_ascii=False)


def _pick(arguments: dict, *fields: str) -> dict:
    return {k: arguments[k] for k in fields if k in arguments}


def list_stories(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "GET", STORIES)


def next_stories(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", f"{STORIES}/next", _pick(arguments, "phase", "stories", "ended"))


def next_round(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", f"{STORIES}/next-round", _pick(arguments, "story", "head_sha", "small_work", "no_live_run"))


def finish_story(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", f"{STORIES}/finish", _pick(arguments, "story", "outcome"))


def story_waiting(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", f"{STORIES}/waiting", {"story": arguments.get("story"), "on": arguments.get("on"), **_pick(arguments, "reason")})


def demo_check(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", f"{STORIES}/demo-check", _pick(arguments, "map", "demo", "passed", "commit", "evidence"))


def close_phase(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", f"{STORIES}/close-phase", _pick(arguments, "phase"))


def record_cost(arguments: dict, context: dict) -> str:
    body = {"productId": arguments.get("product_id"), "runId": arguments.get("run"), **({"costUsd": arguments["cost_usd"]} if "cost_usd" in arguments else {}), **_pick(arguments, "agent", "story", "phase", "round")}
    return _ask(arguments, context, "POST", "/api/runs/finish", body)


def _tool(name: str, description: str, handler, properties: dict, required: list[str]) -> dict:
    return {"name": name, "description": description, "handler": handler,
            "parameters": {"type": "object", "properties": {"product_id": {"type": "string", "description": "The product's id in the portal."}, **properties, "dryRun": {"type": "boolean"}},
                           "required": ["product_id", *required]}}


#: One type each: some models refuse a tool whose parameter names several (Gemini), and then the whole run fails. The portal takes a number as well.
STORY = {"type": "string", "description": "The story issue's number, like 12. With several repos: owner/name#number."}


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
            "stories": {"type": "array", "description": "Every Ready story of the phase, most important first, and every Done story that one of them needs. And every other story of the map's demos, with ready false.", "items": {
                "type": "object", "required": ["story"], "properties": {
                    "story": STORY, "depends_on": {"type": "array", "items": STORY, "description": "Stories that must be done first."},
                    "done": {"type": "boolean", "description": "true when the story is already Done."},
                    "ready": {"type": "boolean", "description": "false for a story of one of the map's demos that is neither Ready nor Done. It is not offered to start; its demo waits for it."},
                    "map": {"type": "string", "description": "The approved map the story is on, from its header."},
                    "demo": {"type": "string", "description": "The demo on that map the story is for, from its header. Always together with map."}}}},
            "ended": {"type": "object", "description": "Only when a run of Cody ended: its story and run id.", "required": ["story", "run"], "properties": {"story": STORY, "run": {"type": "string"}}}}, ["phase", "stories"]),
        _tool("stories_next_round", "Before a story goes back to Cody: asks whether it may go on to another review round. `go` false: wake nobody. Either a budget is spent and the story stops, or, with `again` true, this commit was sent back already and Cody was to be woken then.", next_round, {
            "story": STORY, "head_sha": {"type": "string", "description": "The pull request head that was sent back, 40 characters."},
            "small_work": {"type": "boolean", "description": "true for small work, which stories_next never offers."},
            "no_live_run": {"type": "boolean", "description": "true only when it answered again true, and you looked: no run of Cody for this story is live or queued, and the pull request is still at this commit."}}, ["story", "head_sha"]),
        _tool("stories_finish", "Gives a story's place back: done when the story is Done, released when it stops without being done and may start again, lost when its run of Cody ended with nothing to show and nothing to wait for (`retry` says whether to wake Cody once more), reopened when a Done story is open again, dropped when a story will not be built. `demos_to_check` names the demos whose stories you listed are now all done.", finish_story, {
            "story": STORY, "outcome": {"type": "string", "enum": ["done", "released", "lost", "reopened", "dropped"]}}, ["story", "outcome"]),
        _tool("stories_record_cost", "Says what one finished run was for, so its cost counts toward the right story and round. The portal reads the cost itself from the factory where it can. A run counts once. The answer has the phase budget when one is set.", record_cost, {
            "run": {"type": "string", "description": "The factory's run id."}, "cost_usd": {"type": "number", "description": "US dollars, only when you know it."},
            "agent": {"type": "string", "enum": ["flow", "archie", "cody", "rev", "juror", "tessa", "thanos", "finley"]},
            "story": STORY, "phase": {"type": "integer", "description": "The phase issue's number. Always for a run that was for no story."},
            "round": {"type": "integer", "description": "The review round the run was for, when the story has gone on since."}}, ["run", "agent"]),
        _tool("stories_waiting", "Says that a story waits for somebody, so the map shows the team whom and why. Leave `on` out when it no longer waits.", story_waiting, {
            "story": STORY, "on": {"type": "string", "description": "Whom it waits for, for example: the product owner."},
            "reason": {"type": "string", "description": "What is needed from them, in one plain sentence."}}, ["story"]),
        _tool("stories_demo_check", "Says whether a demo's own checks passed, once all its stories are done. A demo that needs no person is then green; one that does is ready for the team to try.", demo_check, {
            "map": {"type": "string"}, "demo": {"type": "string"}, "passed": {"type": "boolean"},
            "commit": {"type": "string", "description": "The commit the checks ran on, 40 characters."},
            "evidence": {"type": "string", "description": "Where the result can be seen: a link, or one plain sentence."}}, ["map", "demo", "passed", "commit", "evidence"]),
        _tool("stories_close_phase", "Says that a phase is over, when you close its phase issue after the retro. Its budget then holds no more small work. Refused while one of its stories is in progress.", close_phase, {
            "phase": {"type": "integer", "description": "The phase issue's number."}}, ["phase"]),
    ]
