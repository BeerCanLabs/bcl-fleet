"""Tessa's browser and load checks as CI jobs: tessa_start and tessa_result (docs/agent-ci-jobs.md)."""
from __future__ import annotations

import re
import time
import urllib.parse
from datetime import datetime

import fleet_portal
from fleet_github import GateReadError, read, read_all, rec, text
from fleet_jobs import JobError, handler, portal, product_of, read_product, result, shown, start

WORKFLOW = "fleet-tessa.yml"
OUTPUT = "fleet-tessa"
#: A version keeps the environment this long for its tests (thanos/src/turns.ts), so an older status may be about one that is gone.
TURN_SECONDS = 60 * 60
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
    repo = now["repository"]
    deployed = _deployment(product, now, pr, head, True, _preview(arguments, pr))
    if not deployed:
        raise JobError("not_deployed", f"Neither the portal nor a status of Thanos on {head} says where this version runs, so there is nothing to test yet.")
    # The story as it is on GitHub now, not as it was told.
    body = _story(repo, story)
    if not body.strip():
        raise JobError("story_not_ready", f"Story {story} has no text.")
    request = {"checks": checks, "product": product, "environment": now["environment"], "deployment": deployed, "story": body, "storyNumber": story, "pr": pr, "headSha": head}
    request.update({to: arguments[given] for given, to in (("health_path", "healthPath"), ("api_path", "apiPath")) if arguments.get(given)})
    return start(repo, WORKFLOW, request)


def _story(repo: str, story: int) -> str:
    return text(rec(read(f"/repos/{repo}/issues/{int(story)}")).get("body"))


def _preview(arguments: dict, pr: int) -> str | None:
    """The preview to test, which is the pull request's own, or None for the product's test environment."""
    name = arguments.get("environment")
    if name not in (None, "", f"pr-{pr}"):
        raise JobError("input_invalid", f"environment is pr-{pr}, the preview of this pull request, or left out for the product's test environment")
    return name or None


def _deployment(product: str, now: dict, pr: int, head: str, starting: bool, preview: str | None) -> dict | None:
    """Where this commit runs: the portal's record, or Thanos's status on the commit, because a CI/CD job cannot reach the portal."""
    env = now["environment"]
    name = preview or text(env.get("environment"))
    if not _SLUG.fullmatch(name):
        raise JobError("environment_missing", "The environment recorded for the product has no usable name.")
    status, answer = fleet_portal.call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/deployments/{urllib.parse.quote(name, safe='')}")
    known = rec(portal("GET", (status, answer)).get("deployment")) if status != 404 else {}
    if known.get("sha") == head and known.get("status") == "deployed":
        return known
    if preview:
        # Thanos makes previews himself, so the portal always knows them.
        return None
    said = _status(now["repository"], pr, head, name, text(now.get("deployApp")))
    # Only a start asks how old it is: checks that began in time may end later.
    if said and starting and time.time() - _time(said["at"]) > TURN_SECONDS:
        return None
    # A later deploy of another version has taken its place.
    if not said or (known and _time(known.get("deployedAt")) >= _time(said["at"])):
        return None
    return {"product": product, "environment": name, "cloud": env.get("cloud"), "url": said["url"], "sha": head, "pr": pr, "deployedBy": "thanos", "via": "commit-status", "status": "deployed", "deployedAt": said["at"]}


def _status(repo: str, pr: int, head: str, name: str, app: str) -> dict | None:
    """The newest thanos/deploy status on the commit, when Thanos's own GitHub App posted it (the rule of qa/src/github.ts)."""
    if not app:
        return None
    found = next((s for s in read(f"/repos/{repo}/commits/{head}/statuses?per_page=100") if rec(s).get("context") == f"thanos/deploy/{name}"), None)
    status, by = rec(found), rec(rec(found).get("creator"))
    url, at = text(status.get("target_url")), text(status.get("created_at"))
    if status.get("state") != "success" or by.get("type") != "Bot" or not re.match(r"https?://", url):
        return None
    apps = (rec(rec(c).get("performed_via_github_app")) for c in read_all(f"/repos/{repo}/issues/{int(pr)}/comments"))
    slug = next((text(a.get("slug")) for a in apps if str(a.get("id")) == app), "")
    return {"url": url, "at": at} if slug and by.get("login") == f"{slug}[bot]" else None


def _where(deployment: dict) -> tuple:
    return tuple(deployment.get(k) for k in ("product", "environment", "url", "sha", "status"))


def _time(value: object) -> float:
    try:
        return datetime.fromisoformat(text(value).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _result(arguments: dict) -> dict:
    product = product_of(arguments)
    story, pr, head = _number(arguments, "story"), _number(arguments, "pr"), arguments.get("head_sha")
    now = read_product(product)
    got = result(now["repository"], WORKFLOW, arguments.get("run_id"), arguments.get("wait_seconds"), OUTPUT)
    if not got["finished"]:
        return {"finished": False, "url": got["url"]}
    left = got["left"]
    if not left["ok"]:
        return {"finished": True, "checked": False, "reason": shown(left.get("reason")), "url": got["url"]}
    if left.get("product") != product:
        raise JobError("other_run", f"This result is about {left.get('product')}, not {product}.")
    # Anyone who may write to the repository can start this job with a story and an address of their own.
    asked = rec(left.get("asked"))
    there = _where(rec(asked.get("deployment")))
    if (asked.get("storyNumber"), left.get("pr"), left.get("headSha")) != (story, pr, head) or asked.get("story") != _story(now["repository"], story):
        raise JobError("other_run", "This run tested another story, pull request or commit, or the story has changed since. Its result is not used; start the checks again.")
    if (asked.get("checks"), asked.get("healthPath"), asked.get("apiPath")) != (arguments.get("checks", "environment"), arguments.get("health_path") or None, arguments.get("api_path") or None):
        raise JobError("other_run", f"This run made other checks than you asked about ({shown(asked.get('checks'))}), or used other paths. Give checks, health_path and api_path as in tessa_start.")
    if there != _where(rec(_deployment(product, now, pr, head, False, _preview(arguments, pr)))):
        raise JobError("other_run", "This run did not test the address where the version is deployed now. Its result is not used; start the checks again.")
    tested = rec(left.get("tested"))
    if tested and tested.get("status") != "tested":
        return {"finished": True, "checked": False, "reason": shown(tested.get("reason")), "url": got["url"]}
    out = {"finished": True, "checked": True, "result": left.get("result"), "comment": left.get("comment"), "head_sha": left.get("headSha"), "url": got["url"]}
    name = text(tested.get("environment"))
    if tested.get("status") == "tested" and _SLUG.fullmatch(name):
        freed = portal("POST", fleet_portal.call("POST", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/turns/{urllib.parse.quote(name, safe='')}/release", {"pr": left.get("pr"), "sha": left.get("headSha")}))
        out["environment_freed"] = freed.get("released") is True
    return out


def _asking_github(fn):
    def run(arguments: dict) -> dict:
        try:
            return fn(arguments)
        except GateReadError as err:
            raise JobError(err.error, err.reason) from None
    return run


def tools() -> list[dict]:
    product, yes = {"type": "string", "description": "The product's id in the portal."}, {"type": "boolean"}
    return [
        {"name": "tessa_start", "handler": handler(_asking_github(_start)),
         "description": "On a factory: starts Tessa's checks of a deployed version as a CI job in the product's repository. Reads the story from GitHub and the records from the portal. Returns run_id, not the result.",
         "parameters": {"type": "object", "required": ["product_id", "story", "pr", "head_sha"], "properties": {
             "product_id": product, "checks": {"type": "string", "enum": ["environment", "load"], "description": "environment (default): browser and database checks. load: browser and load checks."},
             "story": {"type": "integer", "minimum": 1, "description": "The story's issue number."}, "pr": {"type": "integer", "minimum": 1}, "head_sha": {"type": "string"},
             "environment": {"type": "string", "description": "pr-<number> to test this pull request's preview. Default: the product's test environment."},
             "health_path": {"type": "string"}, "api_path": {"type": "string"}, "dryRun": yes}}},
        {"name": "tessa_result", "handler": handler(_asking_github(_result)),
         "description": "Reads what a job started with tessa_start left. result is the qa-result; post comment on the pull request exactly as it is, from its first line. checked false means the checks did not run, which is no pass. finished false means call it again.",
         "parameters": {"type": "object", "required": ["product_id", "run_id", "story", "pr", "head_sha"], "properties": {
             "product_id": product, "run_id": {"type": "integer"}, "story": {"type": "integer", "minimum": 1}, "pr": {"type": "integer", "minimum": 1}, "head_sha": {"type": "string", "description": "These and the next four as given to tessa_start."}, "checks": {"type": "string", "enum": ["environment", "load"]}, "environment": {"type": "string"}, "health_path": {"type": "string"}, "api_path": {"type": "string"}, "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 300, "description": "Wait up to this long for it to finish. Use 300: a job takes minutes, and you have few steps in a run."}, "dryRun": yes}}},
    ]
