"""Tessa's browser and load checks as CI jobs: tessa_start and tessa_result (docs/agent-ci-jobs.md)."""
from __future__ import annotations

import re
import urllib.parse

import fleet_portal
from fleet_github import read, rec, text
from fleet_jobs import JobError, handler, portal, product_of, read_product, result, shown, start

WORKFLOW = "fleet-tessa.yml"
OUTPUT = "fleet-tessa"
_SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,40}")


def _number(arguments: dict, name: str) -> int:
    value = arguments.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise JobError("input_invalid", f"{name} is a number")
    return value


def _start(arguments: dict) -> dict:
    product, checks = product_of(arguments), arguments.get("checks", "environment")
    story, pr, head = _number(arguments, "story"), _number(arguments, "pr"), arguments.get("head_sha")
    if checks not in ("environment", "load") or not isinstance(head, str) or not re.fullmatch(r"[0-9a-f]{40}", head):
        raise JobError("input_invalid", "checks is environment or load, and head_sha the pull request's full head commit")
    now = read_product(product)
    name = arguments.get("environment") or now["environment"].get("environment")
    if not isinstance(name, str) or not _SLUG.fullmatch(name):
        raise JobError("input_invalid", "environment is a lowercase name")
    deployed = portal("GET", fleet_portal.call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/deployments/{urllib.parse.quote(name, safe='')}"))
    repo = now["repository"]
    # The story as it is on GitHub now, not as it was told.
    body = text(rec(read(f"/repos/{repo}/issues/{int(story)}")).get("body"))
    if not body.strip():
        raise JobError("story_not_ready", f"Story {story} has no text.")
    request = {"checks": checks, "product": product, "environment": now["environment"], "deployment": deployed.get("deployment"), "story": body, "storyNumber": story, "pr": pr, "headSha": head}
    request.update({to: arguments[given] for given, to in (("health_path", "healthPath"), ("api_path", "apiPath")) if arguments.get(given)})
    return start(repo, WORKFLOW, request, alone=False)


def _result(arguments: dict) -> dict:
    product = product_of(arguments)
    now = read_product(product)
    got = result(now["repository"], WORKFLOW, arguments.get("run_id"), arguments.get("wait_seconds"), OUTPUT)
    if not got["finished"]:
        return {"finished": False, "url": got["url"]}
    left = got["left"]
    if not left["ok"]:
        return {"finished": True, "checked": False, "reason": shown(left.get("reason")), "url": got["url"]}
    if left.get("product") != product:
        raise JobError("other_run", f"This result is about {left.get('product')}, not {product}.")
    out = {"finished": True, "checked": True, "result": left.get("result"), "comment": left.get("comment"), "head_sha": left.get("headSha"), "url": got["url"]}
    tested = rec(left.get("tested"))
    name = text(tested.get("environment"))
    if tested.get("status") == "tested" and _SLUG.fullmatch(name):
        freed = portal("POST", fleet_portal.call("POST", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/turns/{urllib.parse.quote(name, safe='')}/release", {"pr": left.get("pr"), "sha": left.get("headSha")}))
        out["environment_freed"] = freed.get("released") is True
    return out


def tools() -> list[dict]:
    product, yes = {"type": "string", "description": "The product's id in the portal."}, {"type": "boolean"}
    return [
        {"name": "tessa_start", "handler": handler(_start),
         "description": "On a factory: starts Tessa's checks of a deployed version as a CI job in the product's repository. Reads the story from GitHub and the records from the portal. Returns run_id, not the result.",
         "parameters": {"type": "object", "required": ["product_id", "story", "pr", "head_sha"], "properties": {
             "product_id": product, "checks": {"type": "string", "enum": ["environment", "load"], "description": "environment (default): browser and database checks. load: browser and load checks."},
             "story": {"type": "integer", "minimum": 1, "description": "The story's issue number."}, "pr": {"type": "integer", "minimum": 1}, "head_sha": {"type": "string"},
             "environment": {"type": "string", "description": "A preview's name, such as pr-7. Default: the product's test environment."}, "health_path": {"type": "string"}, "api_path": {"type": "string"}, "dryRun": yes}}},
        {"name": "tessa_result", "handler": handler(_result),
         "description": "Reads what a job started with tessa_start left. result is the qa-result; post comment on the pull request exactly as it is, from its first line. checked false means the checks did not run, which is no pass. finished false means call it again.",
         "parameters": {"type": "object", "required": ["product_id", "run_id"], "properties": {
             "product_id": product, "run_id": {"type": "integer"}, "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 60}, "dryRun": yes}}},
    ]
