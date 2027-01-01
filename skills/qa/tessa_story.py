"""tessa_test_story: the whole test of a merged story where it is deployed, in one call. An agent has few steps in a run, and a run that ends before
it wakes Flo leaves the story standing, so every answer holds what to wake her with, also when nothing could be tested."""
from __future__ import annotations

import json
import os
import re
import time

import fleet_attempts
import fleet_portal
import tessa_jobs
from fleet_github import GateReadError, checks_not_green, read, read_all, read_pull, read_settings, rec, records, text
from fleet_jobs import JobError, handler, product_of
from fleet_markers import escape_comments, format_marker, one_line, parse_qa_result
from fleet_write import WriteLost, comment

#: The job ends itself after 45 minutes.
TEST_SECONDS, PAUSE_SECONDS = 50 * 60, 15
#: What passes by itself.
PASSES = ("github_unreachable", "portal_unreachable", "upstream_unreachable", "upstream_timeout", "addon_unavailable", "http_500", "http_502", "http_503", "http_504")
#: What the job writes (qa/src/assemble.ts, qa/src/environment.ts) for a criterion it has no check for, and what it found out about the database.
NO_CHECK, NO_LOAD, DATABASE = "Tessa has no independent browser or load check for this criterion", "load checks produced no runs", "health reports the database reachable"
#: And for a page it opened without the action the criterion is about.
ONLY_OPENED = "the page was only opened"
GONE = ("not_deployed", "other_run")


def _once(fn, until: float):
    while True:
        try:
            return fn()
        except (JobError, fleet_portal.PortalError) as err:
            if err.error not in PASSES or time.monotonic() >= until:
                raise
            time.sleep(PAUSE_SECONDS)


def _run(given: dict, until: float) -> dict:
    """One job, from its start to its result."""
    job = _once(lambda: tessa_jobs._start(given), until)
    if job["run_id"] is None:
        raise JobError("start_unknown", job["note"])
    while True:
        got = _once(lambda: tessa_jobs._result({**given, "run_id": job["run_id"], "wait_seconds": 300}), until)
        if got["finished"]:
            return got
        if time.monotonic() >= until:
            raise JobError("job_too_slow", f"The checks did not end in {TEST_SECONDS // 60} minutes ({got['url']}).")


def _is(criterion: dict, what: str, kind: str) -> bool:
    """The job's own words and nothing else: a page under test can write into the evidence of a browser check."""
    found = records(criterion.get("evidence"))
    return len(found) == 1 and found[0].get("kind") == kind and text(found[0].get("summary")).startswith(what)


def _says(criterion: dict, what: str) -> bool:
    return any(text(e.get("summary")).startswith(what) for e in records(criterion.get("evidence")))


def _only_opened(criterion: dict) -> bool:
    return criterion.get("result") == "pass" and any(e.get("kind") == "other" and text(e.get("summary")).startswith(ONLY_OPENED) for e in records(criterion.get("evidence")))


def judge(result: dict, load: dict | None, green: bool, pr: int) -> dict:
    """The result for the story. The job looks at the product from outside, with a browser. What the story verifies in the repo (unit, integration, by hand)
    is proven by that test: Rev read it and it ran in the checks of the pull request (process/qa-contract.md)."""
    by_load = {c.get("id"): c for c in records(rec(load).get("criteria"))}
    out = []
    for c in records(result.get("criteria")):
        if c.get("id") == "INT-DB":
            # What a user can store is a criterion of the story that adds it. The job tries the first form it finds, which can be a search.
            good = _says(c, DATABASE)
            c = {**c, "criterion": "The deployed build runs and reaches its database", "result": "pass" if good else "fail", "evidence": [e for e in records(c.get("evidence")) if good is False or text(e.get("summary")).startswith(DATABASE)]}
        elif _is(c, NO_CHECK, "other"):
            c = {**c, "result": "pass" if green else "fail", "evidence": [{"kind": "log", "summary": f"not visible from outside: the story proves it in the repo, Rev reviewed that, and the checks of pull request #{pr} are {'green' if green else 'not green'}"}]}
        elif _is(c, NO_LOAD, "log") and c.get("id") in by_load:
            c = by_load[c["id"]]
        out.append(c)
    if not out:
        raise JobError("result_invalid", "The job left no result for any acceptance criterion.")
    return {**result, "criteria": out, "overall": "pass" if all(c.get("result") == "pass" for c in out) else "fail"}


def report(result: dict, story: int, pr: int, commit: str, sha: str, url: str) -> str:
    cell = lambda said: one_line(text(said)).replace("|", "/")[:400]  # noqa: E731
    lines = [f"### Tessa tested story #{story} where it is deployed: **{result['overall']}**", "", f"Version `{sha}`, the checks' run: {url}", "", "| Criterion | Result | Evidence |", "|---|---|---|",
             *(f"| {cell(c.get('id'))}: {cell(c.get('criterion'))} | {c.get('result')}{' (only opened)' if _only_opened(c) else ''} | {cell('; '.join(text(e.get('summary')) for e in records(c.get('evidence'))))} |" for c in result["criteria"])]
    failing = sum(c.get("result") != "pass" for c in result["criteria"])
    if any(map(_only_opened, result["criteria"])):
        lines += ["", "Only opened: Tessa looked at the page as it opens. She did not do what the criterion describes; the test of the story proves that part, and it ran in the checks of the pull request."]
    record = {"v": 1, "pr": pr, "story": story, "head_sha": commit, "tested_sha": sha, "overall": result["overall"], "failing": failing}
    # The first line frees the test environment for a deploy that waits for it (thanos/src/pr-post.ts).
    return f"<!-- tessa-qa-result: {sha} -->\n" + escape_comments("\n".join(lines)) + "\n\n" + format_marker("fleet-qa-result", record)


def _posted(repo: str, story: int, pr: int, commit: str, author: str) -> dict | None:
    """The result this story has already. Flo believes the same ones (skills/flow-ops/flow_story.py, qa_of)."""
    mine = lambda who: who.get("type") == "Bot" and text(who.get("login")).lower() not in ("github-actions[bot]", author.lower(), "")  # noqa: E731
    found = [r for c in read_all(f"/repos/{repo}/issues/{pr}/comments") if mine(rec(c.get("user"))) and (r := parse_qa_result(text(c.get("body")))) and (r["pr"], r.get("story"), r["head_sha"]) == (pr, story, commit)]
    return found[-1] if found else None


def _test(arguments: dict) -> dict:
    product, repo = product_of(arguments), arguments.get("repo")
    story, pr, epic = (tessa_jobs._number(arguments, k) for k in ("story", "pr", "epic"))
    commit = arguments.get("commit")
    if not isinstance(repo, str) or not isinstance(arguments.get("map_id"), str) or not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise JobError("input_invalid", "repo, map_id and commit are those of Flo's data")
    sha = arguments.get("sha") or commit
    out: dict = {}
    until = time.monotonic() + TEST_SECONDS
    try:
        there = _posted(repo, story, pr, commit, text(rec(rec(read(f"/repos/{repo}/pulls/{pr}")).get("user")).get("login")))
        if there:
            out.update(overall=there["overall"], already=True)
        else:
            given = {"product_id": product, "story": story, "pr": pr, "head_sha": sha, **{k: arguments[k] for k in ("health_path", "api_path") if arguments.get(k)}}
            got = _run(given, until)
            if not got["checked"]:
                raise JobError("not_tested", text(got.get("reason")) or "The checks did not run.")
            result, load = rec(got.get("result")), None
            if any(_is(c, NO_LOAD, "log") for c in records(result.get("criteria"))):
                load = rec(_run({**given, "checks": "load"}, until).get("result"))
            pull = read_pull(repo, pr)
            green = not checks_not_green(repo, pull["base"], pull["head"], read_settings(repo, pull["default_branch"])["required_checks"])
            judged = judge(result, load, green, pr)
            try:
                posted = comment(repo, pr, report(judged, story, pr, commit, sha, text(got.get("url"))))
            except WriteLost as err:
                raise JobError("comment_not_posted", str(err)) from None
            out.update(overall=judged["overall"], criteria=[{"id": c.get("id"), "result": c.get("result")} for c in judged["criteria"]], **posted)
        said = {"outcome": "tested"}
    except (JobError, GateReadError, fleet_portal.PortalError) as err:
        out.update(error=err.error, reason=err.reason)
        said = {"outcome": "not-deployed" if err.error in GONE else "not-tested", "needs": one_line(err.reason)[:480]}
    back = {"type": "story-tested", "agent": "tessa", "repo": repo, "epic": epic, "product_id": product, "map_id": arguments["map_id"], "story": story, "pr": pr, "run": os.environ.get("FACTORY_RUN_ID") or "", **said}
    return {**out, "wake_flow": f"Tessa is done with story #{story} of {repo}. {json.dumps(back, ensure_ascii=False)}", "next": "Call wake_agent for Flo in your next step, with wake_flow as the message, unchanged. " + ("The result is posted already." if said["outcome"] == "tested" else "Nothing was tested, and she has the cause looked at.")}


def tool() -> dict:
    words = {"type": "string"}
    return {"name": "tessa_test_story", "handler": handler(tessa_jobs._asking_github(_test)),
            "description": "For Flo's story-deployed: tests a merged story where it is deployed. Starts the checks as a CI job, waits for them, posts the result on the pull request and returns what to wake Flo with. It does what tessa_start and tessa_result do one by one. A story that has its result is not tested again.",
            "parameters": {"type": "object", "required": ["repo", "epic", "product_id", "map_id", "story", "pr", "commit"], "properties": {
                "repo": {**words, "description": "This and the others as in Flo's data."}, "epic": {"type": "integer", "minimum": 1}, "product_id": words, "map_id": words, "story": {"type": "integer", "minimum": 1}, "pr": {"type": "integer", "minimum": 1},
                "commit": {**words, "description": "The commit that merged the story."}, "sha": {**words, "description": "The version that is deployed, which holds that commit."},
                "health_path": words, "api_path": words, "dryRun": {"type": "boolean"}}}}
