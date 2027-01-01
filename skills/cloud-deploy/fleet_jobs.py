"""Starts one of the fleet's two workflows in a product's repository and reads what it left (docs/agent-ci-jobs.md).

On a factory an agent has no shell, so its commands run there. The records go from the Product Portal into the request and
from the result back to the portal in code, never through the model, because a record that is copied by hand is soon a wrong
one. Every GitHub call goes to `$GITHUB_BASE_URL` (the factory's gatekeeper-egress) with the run token; the factory starts only
the jobs an admin approved. Skills that need this hold a copy (scripts/pack-skill.mjs --sync-shared).
"""
from __future__ import annotations

import base64
import http.client
import io
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import zlib

import fleet_portal
from fleet_retry import read_again
from fleet_workflows import JOB_FILES

TIMEOUT_SECONDS = 130
MAX_REQUEST = 60_000
MAX_DOWNLOAD = 9 * 1024 * 1024
MAX_RESULT = 4 * 1024 * 1024
# An agent has six steps in a run, and creating a database takes about ten minutes: a start and four of these cover twenty.
MAX_WAIT_SECONDS = 300
POLL_SECONDS = 10
SHOWN = 12_000
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}")
PRODUCT = re.compile(r"[a-z0-9][a-z0-9-]{0,40}")
REFUSALS = {
    "ci_job_not_approved": "The factory has no approval for this job yet. A factory admin adds the entry that fleet setup in the Product Portal shows for this product. Do not look for another way.",
    "ci_job_start_not_supported": "This factory cannot start CI jobs yet; it needs a newer version.",
    "route_not_allowed": "This agent is not granted the github route.",
    "action_not_declared": "The factory has not approved this call for this agent; run the fleet install or upgrade and approve the skill.",
}


class JobError(Exception):
    def __init__(self, error: str, reason: str):
        super().__init__(reason)
        self.error = error
        self.reason = reason


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the run token somewhere else."""

    def redirect_request(self, *args, **kwargs):
        return None


def _ci(method: str, path: str, body: dict | None = None) -> bytes:
    base = (os.environ.get("GITHUB_BASE_URL") or "").strip().rstrip("/")
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    if not base or not token:
        raise JobError("github_not_configured", "This agent has no GitHub route. Outside a factory, use the commands instead.")
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "User-Agent": "fleet-jobs"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode("utf-8"), method=method, headers=headers)

    def once(timeout: float) -> tuple[int, bytes, bool]:
        try:
            with urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout) as resp:
                return resp.status, resp.read(MAX_DOWNLOAD + 1), True
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read(20_000), False

    try:
        status, raw, fine = read_again(once, TIMEOUT_SECONDS) if method == "GET" else once(TIMEOUT_SECONDS)
    except (urllib.error.URLError, http.client.HTTPException, OSError):
        if method == "POST":
            raise JobError("start_unknown", "No answer came, so it is not known whether the job started. Look at the repository's Actions page before starting it again.") from None
        raise JobError("github_unreachable", "GitHub could not be reached through the factory. Try again in a moment.") from None
    if not fine:
        said = _object(raw)
        code = said.get("error") if isinstance(said.get("error"), str) else f"http_{status}"
        if status == 404 and method == "POST":
            raise JobError("workflow_missing", "GitHub knows no such workflow on the default branch, or this agent's GitHub App may not start it (Actions: write).")
        raise JobError(code, REFUSALS.get(code) or f"GitHub answered {status}.")
    if len(raw) > MAX_DOWNLOAD:
        raise JobError("download_too_large", "The result is larger than can be read.")
    return raw


def _object(raw: bytes) -> dict:
    try:
        value = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def portal(method: str, status_answer: tuple[int, object]) -> dict:
    status, answer = status_answer
    if status >= 300 or not isinstance(answer, dict):
        errors = answer.get("errors") if isinstance(answer, dict) else None
        raise JobError("record_refused" if status == 400 else "portal_failed", f"The Product Portal answered {status} to {method}{': ' + str(errors[0])[:500] if isinstance(errors, list) and errors else ''}.")
    return answer


def product_of(arguments: dict) -> str:
    product = arguments.get("product_id")
    if not isinstance(product, str) or not PRODUCT.fullmatch(product):
        raise JobError("input_invalid", "product_id is the product's lowercase id in the portal")
    return product


def read_product(product: str) -> dict:
    """The environment record, the setting and the repository, as the portal has them now."""
    answer = portal("GET", fleet_portal.call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/environment"))
    if not isinstance(answer.get("environment"), dict):
        why = answer.get("why")
        raise JobError("environment_missing", f"There is no place to deploy {product} yet. {why if isinstance(why, str) and why else 'A fleet admin records its environment in the portal.'}")
    if not isinstance(answer.get("repository"), str) or not REPO.fullmatch(answer["repository"]):
        raise JobError("repository_missing", f"The portal names no repository for {product}, so there is nowhere to run the job.")
    return answer


def default_branch(repo: str) -> str:
    branch = _object(_ci("GET", f"/repos/{repo}")).get("default_branch")
    if not isinstance(branch, str) or not branch:
        raise JobError("github_failed", f"GitHub did not name the default branch of {repo}.")
    return branch


def _run(run: dict, workflow: str, branch: str) -> bool:
    """Whether this is a run of the fleet's workflow as it is on the default branch. Another one could leave anything."""
    return str(run.get("path") or "").split("@")[0] == f".github/workflows/{workflow}" and run.get("event") == "workflow_dispatch" and run.get("head_branch") == branch


def _link(run: dict) -> str:
    """The page of a run, as GitHub names it. The factory refuses a skill with a web address in its code."""
    return str(run.get("html_url") or "")


def _check_file(repo: str, workflow: str, ref: str) -> None:
    """The file must be the fleet's, letter for letter: a changed one could run anything and leave anything as its result."""
    try:
        raw = _object(_ci("GET", f"/repos/{repo}/contents/.github/workflows/{urllib.parse.quote(workflow, safe='')}?ref={urllib.parse.quote(ref, safe='')}")).get("content")
        text = base64.b64decode(str(raw or "")).decode("utf-8", "replace")
    except JobError as err:
        if err.error != "http_404":
            raise
        raise JobError("workflow_missing", f"{repo} has no {workflow} on its default branch yet. Flo opens a pull request with it; a person merges that.") from None
    except ValueError:
        text = ""
    if text != JOB_FILES[workflow]:
        raise JobError("workflow_changed", f"{workflow} in {repo} is not the fleet's file any more, so it is not used. Flo opens a pull request that puts it right; a person merges that.")


def _app(actor: dict) -> bool:
    # A workflow of the product acts as github-actions[bot].
    return actor.get("type") == "Bot" and actor.get("login") != "github-actions[bot]"


def mine(repo: str, workflow: str) -> list[dict]:
    """The latest runs an app started, newest first. A person's press of the button is not among them."""
    found = _object(_ci("GET", f"/repos/{repo}/actions/workflows/{urllib.parse.quote(workflow, safe='')}/runs?per_page=30")).get("workflow_runs")
    return [r for r in found if isinstance(r, dict) and isinstance(r.get("id"), int) and _app(r.get("actor") or {})] if isinstance(found, list) else []


def start(repo: str, workflow: str, request: dict) -> dict:
    text = json.dumps(request, ensure_ascii=False, separators=(",", ":"))
    if len(text) > MAX_REQUEST:
        raise JobError("request_too_large", f"The request has {len(text)} characters and a job takes {MAX_REQUEST}.")
    branch = default_branch(repo)
    _check_file(repo, workflow, branch)
    answer = _object(_ci("POST", f"/repos/{repo}/actions/workflows/{urllib.parse.quote(workflow, safe='')}/dispatches", {"ref": branch, "inputs": {"request": text}}))
    run = answer.get("workflow_run_id")
    if not isinstance(run, int):
        return {"started": True, "run_id": None, "note": "The job started, but GitHub did not name its run. Do not start it again; find it on the repository's Actions page."}
    return {"started": True, "run_id": run, "url": _link(answer), "note": "Started, not finished. Read the result with the result tool."}


def result(repo: str, workflow: str, run_id: object, wait_seconds: object, output: str) -> dict:
    """What the job left: {finished: False} while it runs, else its result.json."""
    if isinstance(run_id, bool) or not isinstance(run_id, int) or run_id < 1:
        raise JobError("input_invalid", "run_id is the number the start tool returned")
    wait = min(max(wait_seconds, 0), MAX_WAIT_SECONDS) if isinstance(wait_seconds, int) and not isinstance(wait_seconds, bool) else 0
    branch, until = default_branch(repo), time.monotonic() + wait
    while True:
        run = _object(_ci("GET", f"/repos/{repo}/actions/runs/{run_id}"))
        if not _run(run, workflow, branch):
            raise JobError("other_run", f"Run {run_id} is not a run of the fleet's {workflow} on {branch}, so its result is not used.")
        if not _app(run.get("actor") or {}):
            raise JobError("other_run", f"Run {run_id} was not started by an agent, so its result is not used.")
        if run.get("status") == "completed" or time.monotonic() >= until:
            break
        time.sleep(min(POLL_SECONDS, max(until - time.monotonic(), 0)))
    url = _link(run)
    if run.get("status") != "completed":
        return {"finished": False, "url": url}
    _check_file(repo, workflow, str(run.get("head_sha") or ""))
    listed = _object(_ci("GET", f"/repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100")).get("artifacts")
    found = [a for a in listed if isinstance(a, dict) and a.get("name") == output and not a.get("expired")] if isinstance(listed, list) else []
    if not found or not isinstance(found[0].get("id"), int):
        why = "The fleet's workflow refuses a run that was started again, or from another branch or file." if run.get("conclusion") == "skipped" else "Its log on GitHub says why."
        raise JobError("no_result", f"The job ended as {run.get('conclusion')} and left no result. {why} {url}")
    raw = _ci("GET", f"/repos/{repo}/actions/artifacts/{found[0]['id']}/zip")
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive, archive.open("result.json") as f:
            text = f.read(MAX_RESULT + 1)
    except (zipfile.BadZipFile, zlib.error, KeyError, RuntimeError, NotImplementedError, EOFError, OSError):
        raise JobError("unreadable_result", f"The job's result could not be read. {url}") from None
    left = _object(text) if len(text) <= MAX_RESULT else {}
    if not isinstance(left.get("ok"), bool):
        raise JobError("unreadable_result", f"The job's result could not be read. {url}")
    return {"finished": True, "url": url, "left": left}


def shown(value: object) -> object:
    """A value for the model, cut when it is long. The whole one is in the job's output on GitHub."""
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return value if len(text) <= SHOWN else text[:SHOWN] + " … (cut; the whole text is in the job's output on GitHub)"


def handler(fn):
    def run(arguments: dict | None = None, context: dict | None = None) -> str:
        arguments = arguments or {}
        if arguments.get("dryRun") is True or (isinstance(context, dict) and (context.get("dryRun") is True or context.get("dry_run") is True)):
            return json.dumps({"ok": True, "dryRun": True})
        try:
            return json.dumps({"ok": True, **fn(arguments)}, ensure_ascii=False)
        except (JobError, fleet_portal.PortalError) as err:
            return json.dumps({"ok": False, "error": err.error, "reason": err.reason}, ensure_ascii=False)
    return run
