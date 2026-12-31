"""Factory entry for the fleet's review skill.

The factory loads a skill's tools from `tools()`. `review_check_findings` checks one juror's reply against the rubric's
classes and the round's scope. `review_pin_check` runs the pin check of a deploy-repo pull request on facts it reads
from GitHub itself. `review_instructions` gives the agent the fleet's description of the skill (fleet-skill.yaml).
`review_record_epic`
records Rev's review of an epic in the Product Portal, the one thing here that writes. Merging the reviews and counting the votes is the tally skill. Nothing here writes to GitHub, and no
result holds a credential.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import fleet_attempts
import epic_jurors
import epic_round
import jurors
import review_round
import pin_check
import portal_record
from fleet_epic import changed_sections, sections
from fleet_findings import FindingError, parse_findings, reverted, scope_later_round
from fleet_github import answer, is_dry, read_all, text
from fleet_markers import format_marker, is_int

HERE = Path(__file__).resolve().parent
SKILL_ID = "review"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def check_findings(arguments: dict, context: dict) -> str:
    juror, round_no = arguments.get("juror"), arguments.get("round")
    files, changed, kept = arguments.get("changed_files"), arguments.get("changed_lines"), arguments.get("previous_kept") or []
    try:
        if not isinstance(juror, str) or not is_int(round_no) or round_no < 1:
            raise FindingError("juror and round are required")
        names = None
        if arguments.get("epic_text") is not None:
            text, before = arguments["epic_text"], arguments.get("previous_text")
            if not isinstance(text, str) or (round_no > 1 and not isinstance(before, str)):
                raise FindingError("an epic review needs epic_text, and from round 2 on previous_text: the text of the last round")
            names, files = sections(text), None
            changed = [{"file": name, "line": 1} for name in (changed_sections(before, text) if round_no > 1 else names)]
        elif not isinstance(files, list):
            raise FindingError("changed_files is required: the paths the pull request changes (or epic_text for an epic)")
        if round_no > 1 and not isinstance(changed, list):
            raise FindingError("changed_lines is required from round 2 on: the lines changed since the last reviewed head")
        if not all(isinstance(x, dict) for x in [*(changed or []), *kept]):
            raise FindingError("changed_lines and previous_kept must be lists of objects")
        reply = arguments.get("reply")
        reply = jurors._json_of(reply) if isinstance(reply, str) else reply
        left: list[str] = []
        gone = reverted(kept, files) if round_no > 1 else []
        found, late = scope_later_round(parse_findings(reply, juror, files, names, gone=gone, left_out=left), int(round_no), changed or [], kept)
    except FindingError as err:
        return json.dumps({"ok": False, "error": "finding_out_of_scope" if str(err).startswith("finding_out_of_scope") else "model_reply_invalid", "reason": str(err)[:500]})
    return json.dumps({"ok": True, "juror": juror, "findings": found, "late_blockers": late, **({"left_out": left} if left else {})}, ensure_ascii=False)


def _pin_check(repo, pr) -> dict:
    result = pin_check.run(repo, pr)
    if result["outcome"] == "approve":
        result["comment"] = pin_check.comment(result["record"])
    return result


def pin_check_tool(arguments: dict, context: dict) -> str:
    repo, pr = arguments.get("repo"), arguments.get("pr")
    return answer(_pin_check, repo, pr, dry=is_dry(arguments, context), plan={"repo": repo, "pr": pr})


def record_epic(arguments: dict, context: dict) -> str:
    values = [arguments.get(k) for k in ("product_id", "repo", "epic")]
    return answer(portal_record.record, *values, dry=is_dry(arguments, context), plan=dict(zip(("product_id", "repo", "epic"), values)))


def attempts_tool(arguments: dict, context: dict) -> str:
    repo, pr = arguments.get("repo"), arguments.get("pr")
    return answer(fleet_attempts.run, repo, pr, arguments.get("max_retry_loops"), dry=is_dry(arguments, context), plan={"repo": repo, "pr": pr})


def _one_pass(result: dict) -> dict:
    """late_seen is for the tools that hold a whole round: only those can have the next one review everything again."""
    return {k: v for k, v in result.items() if k != "late_seen"}


def run_jurors(arguments: dict, context: dict) -> str:
    keys = ("repo", "pr", "stage", "previous_kept", "voter_list", "head_sha", "config")
    given = {k: arguments[k] for k in keys if arguments.get(k) is not None}
    return answer(lambda: _one_pass(jurors.run(given.pop("repo", None), given.pop("pr", None), **given)), dry=is_dry(arguments, context), plan={k: given.get(k) for k in ("repo", "pr")})


def _say_so(answered: str, repo, pr=None, epic=None) -> str:
    """The answer with the wake for Flo, word for word: one that names no repo, or that is never sent, leaves the work standing. A round that
    could not be held is not on GitHub, so Flo knows it only from that wake."""
    got = json.loads(answered)
    if got.get("dryRun") or not isinstance(repo, str) or not (pr or epic):
        return answered
    held = got.get("ok") is not False
    said = {"outcome": got.get("outcome")} if held else {"outcome": "review_error", "reason": str(got.get("reason") or got.get("error"))[:600]}
    sha = got.get("text_sha256" if epic else "head_sha") or ""
    event = {"type": "epic-review-outcome" if epic else "review-outcome", "id": f"review-{epic or pr}-{sha[:40]}-{got.get('round') or 0}", "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
             "repo": repo, **({"issue": epic, "epic": epic} if epic else {"pr": pr, **({"head_sha": sha} if sha else {}), "agent": "rev", "outcome": said["outcome"], "run": os.environ.get("FACTORY_RUN_ID") or ""}), "payload": said}
    what = f"epic #{epic}" if epic else f"pull request #{pr}"
    got["wake_flow"] = f"Rev reviewed {what} of {repo}: {said['outcome']}. {'When the map of this epic is approved, call flow_ops_next_step with repo and epic. ' if epic else ''}{json.dumps(event, ensure_ascii=False)}"
    got["next"] = "Call wake_agent for Flo in your next step, with wake_flow as the message, unchanged. " + ("Nothing goes on without it." if held else "No review was held, and nobody knows it yet. She asks again, or tells the team.")
    return json.dumps(got, ensure_ascii=False)


def run_epic_round(arguments: dict, context: dict) -> str:
    given = {k: arguments[k] for k in ("repo", "epic", "config", "config_version", "product_id") if arguments.get(k) is not None}
    return _say_so(answer(lambda: epic_round.run(given.pop("repo", None), given.pop("epic", None), **given), dry=is_dry(arguments, context), plan={k: given.get(k) for k in ("repo", "epic")}), arguments.get("repo"), epic=arguments.get("epic"))


def run_epic_jurors(arguments: dict, context: dict) -> str:
    keys = ("repo", "epic", "stage", "map_text", "previous_text", "previous_map_text", "previous_kept", "voter_list", "text_sha256", "config")
    given = {k: arguments[k] for k in keys if arguments.get(k) is not None}
    return answer(lambda: _one_pass(epic_jurors.run(given.pop("repo", None), given.pop("epic", None), **given)), dry=is_dry(arguments, context), plan={k: given.get(k) for k in ("repo", "epic")})


#: How long a round waits for checks that still run, and for the first one to begin. Nothing wakes anybody when they end.
CHECKS_SECONDS, BEGIN_SECONDS, LOOK_SECONDS = 20 * 60, 3 * 60, 15
_sleep, _now = time.sleep, time.monotonic


def _still_run(repo: str, sha: str, names: list[str]) -> bool | None:
    """True while every one of these checks can still pass; None when none has begun."""
    over = {text(r.get("name")): r.get("status") == "completed" for r in read_all(f"/repos/{repo}/commits/{sha}/check-runs", "check_runs")}
    over.update({text(s.get("context")): s.get("state") != "pending" for s in read_all(f"/repos/{repo}/commits/{sha}/status", "statuses")})
    return not any(over.get(n) for n in names) if over else None


def _when_checked(repo, pr, **given) -> dict:
    """The round, once the checks of the pull request have ended."""
    began = _now()
    while True:
        got = review_round.run(repo, pr, **given)
        if got.get("outcome") != "checks_not_green":
            return got
        waits, waited = _still_run(repo, got["head_sha"], got["not_green"]), _now() - began
        if waits is False or waited >= (BEGIN_SECONDS if waits is None else CHECKS_SECONDS):
            return got
        _sleep(LOOK_SECONDS)


def run_round(arguments: dict, context: dict) -> str:
    keys = ("repo", "pr", "config", "config_version")
    given = {k: arguments[k] for k in keys if arguments.get(k) is not None}
    return _say_so(answer(lambda: _when_checked(given.pop("repo", None), given.pop("pr", None), **given), dry=is_dry(arguments, context), plan={k: given.get(k) for k in ("repo", "pr")}), arguments.get("repo"), pr=arguments.get("pr"))


def tools() -> list[dict]:
    return [
        {
            "name": "review_instructions",
            "description": "Returns the instructions of the fleet's review skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "review_run_round",
            "description": "Runs a whole review round on a pull request in one call: the jurors of both passes, the count of their votes, the report on the pull request, and, when the outcome is approve, the approval of exactly the commit they read. Everything a round needs, also from the rounds before, comes from GitHub. It waits up to 20 minutes for checks that still run. This is the only way to approve. posted false means that no round was held, and outcome says why (checks_not_green, not_the_default_branch, pull_request_is_draft, self_check_not_current, story_stopped, needs_split, no_jurors, head_moved, pull_request_not_open). A pin-only pull request of the deploy repo gets the pin check and no jurors. Calling it again for a commit that has its verdict starts nobody; when a person accepted its late blockers since, the same round is counted again without them.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name"},
                    "pr": {"type": "integer", "minimum": 1},
                    "config": {"type": "object", "description": "The product's resolved review settings: juror_count, juror_timeout_seconds, diff_split_limit_bytes, require_distinct_juror_models, max_retry_loops, keep_threshold."},
                    "config_version": {"type": "integer", "minimum": 0},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "pr"],
            },
            "handler": run_round,
        },
        {
            "name": "review_run_jurors",
            "description": "Runs one pass of a round on a pull request: starts every juror at the same time, each on its own model, stops waiting for one at review.juror_timeout_seconds, asks it once more, then replaces it. A long diff goes to every juror in parts, each a paid run; started counts them. Reads the diff, the story, the required checks, the last reviewed head and the lines changed since then from GitHub. Starts nobody when the checks are not green, the story has stopped, the change has to be split, or only nits are left to vote on; outcome says which. Pass 1 returns reviews for tally_merge_reviews and tally_votes, pass 2 (stage vote) returns ballots for tally_votes. Give the tally the reviews or ballots of every other outcome that has them too (panel_incomplete, answers_too_large, head_unknown, needs_split on a vote), and post its report: it is one of the story's failed attempts.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name"},
                    "pr": {"type": "integer", "minimum": 1},
                    "stage": {"type": "string", "enum": ["review", "vote"], "description": "review (pass 1, the default) or vote (pass 2)."},
                    "previous_kept": {"type": "array", "items": {"type": "object"}, "description": "Pass 1, required from round 2 on: the kept list of the last round."},
                    "voter_list": {"type": "array", "items": {"type": "object"}, "description": "Pass 2: voter_list from tally_merge_reviews, unchanged."},
                    "head_sha": {"type": "string", "description": "Pass 2: the head_sha pass 1 returned."},
                    "config": {"type": "object", "description": "The product's resolved review settings: juror_count, juror_timeout_seconds, diff_split_limit_bytes, require_distinct_juror_models, max_retry_loops."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "pr"],
            },
            "handler": run_jurors,
        },
        {
            "name": "review_run_epic_round",
            "description": "Runs a whole review round on an epic in one call: the jurors of both passes, the count of their votes, the report on the epic, and, with product_id, its record in the Product Portal. It reads the epic's text, its map on the default branch and the rounds before from GitHub. A blocker found late goes back to Archie with the kept findings. posted false means that no round was held, and outcome says why (epic_not_open, epic_held, needs_split, no_jurors, text_changed). Calling it again for a text and map that have their verdict starts nobody. Call it only for an epic that is ready for review.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name of the repo that holds the epic."},
                    "epic": {"type": "integer", "minimum": 1, "description": "The epic's issue number."},
                    "product_id": {"type": "string", "description": "The product's id in the portal."},
                    "config": {"type": "object", "description": "The product's resolved review settings, as for review_run_round."},
                    "config_version": {"type": "integer", "minimum": 0},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "epic"],
            },
            "handler": run_epic_round,
        },
        {
            "name": "review_run_epic_jurors",
            "description": "review_run_jurors for an epic: runs one pass of a round on the epic's text with every juror at the same time and the same time limit. Reads the text, the rounds before and the failed attempts from the epic on GitHub. Starts nobody when the epic is held (epic_held), when its text does not fit (needs_split) or when only nits are left to vote on. Pass 1 returns reviews for tally_merge_reviews and tally_epic_votes, pass 2 (stage vote) returns ballots. Give tally_epic_votes text_sha256, sections, round and prior_send_backs as returned. Give it also the reviews or ballots of every other outcome that has them, and post its report: it is a failed attempt. Call it only for an epic that is ready for review.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name of the repo that holds the epic."},
                    "epic": {"type": "integer", "minimum": 1, "description": "The epic's issue number."},
                    "stage": {"type": "string", "enum": ["review", "vote"], "description": "review (pass 1, the default) or vote (pass 2)."},
                    "map_text": {"type": "string", "description": "The epic map's text, for both passes."},
                    "previous_text": {"type": "string", "description": "Pass 1 from round 2 on: the epic text of the last round. Without it every section counts as changed."},
                    "previous_map_text": {"type": "string", "description": "Pass 1 from round 2 on, with map_text: the map's text of the last round. Unless it is the same as map_text, every section counts as changed."},
                    "previous_kept": {"type": "array", "items": {"type": "object"}, "description": "Pass 1, required from round 2 on: the kept list of the last round."},
                    "voter_list": {"type": "array", "items": {"type": "object"}, "description": "Pass 2: voter_list from tally_merge_reviews, unchanged."},
                    "text_sha256": {"type": "string", "description": "Pass 2: the text_sha256 pass 1 returned."},
                    "config": {"type": "object", "description": "The product's resolved review settings: juror_count, juror_timeout_seconds, require_distinct_juror_models, max_retry_loops."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "epic"],
            },
            "handler": run_epic_jurors,
        },
        {
            "name": "review_check_findings",
            "description": "Checks one juror's reply: every finding has one class of the rubric (blocker, bug, nit, owner-decision), a changed file and a line (or, for an epic, a section it has), and from round 2 on is in scope. Returns the findings and the late blockers to pass to tally_merge_reviews, or ok false when the juror has to be asked again.",
            "parameters": {
                "type": "object",
                "properties": {
                    "juror": {"type": "string", "description": "juror-1 to juror-5"},
                    "round": {"type": "integer", "minimum": 1},
                    "reply": {"type": "string", "description": "The juror's reply as it came, as text: JSON with a list of findings, or an object with findings."},
                    "changed_files": {"type": "array", "items": {"type": "string"}},
                    "changed_lines": {"type": "array", "items": {"type": "object", "properties": {"file": {"type": "string"}, "line": {"type": "integer"}}, "required": ["file", "line"]}},
                    "previous_kept": {"type": "array", "items": {"type": "object"}, "description": "The findings the last round kept."},
                    "epic_text": {"type": "string", "description": "For an epic review, in place of changed_files and changed_lines: the epic text."},
                    "previous_text": {"type": "string", "description": "For an epic review from round 2 on: the epic text of the last round."},
                },
                "required": ["juror", "round", "reply"],
            },
            "handler": check_findings,
        },
        {
            "name": "review_pin_check",
            "description": "Runs the pin check of a deploy-repo pull request. Reads the head, the changed files, the pin file, the pinned commit and its checks from GitHub. Returns approve with the comment to post in the approval of head_sha, or full-review with the reason.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name"},
                    "pr": {"type": "integer", "minimum": 1},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "pr"],
            },
            "handler": pin_check_tool,
        },
        {
            "name": "review_attempts",
            "description": "Counts the story's failed attempts from the records on its pull requests: review send-backs, QA failures and juror errors share one limit. Returns failed_attempts, by kind, and stopped. When stopped is true start no juror; otherwise give failed_attempts to the tally tools as prior_send_backs.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "owner/name"},
                    "pr": {"type": "integer", "minimum": 1},
                    "max_retry_loops": {"type": "integer", "minimum": 1, "maximum": 10, "description": "The product's review.max_retry_loops: how many failed attempts stop a story (default 5)."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "pr"],
            },
            "handler": attempts_tool,
        },
        {
            "name": "review_record_epic",
            "description": "Records Rev's finished review of an epic in the Product Portal. Post the report of tally_epic_votes on the epic first: the outcome and the reviewed text's hash are read from the record in Rev's latest report there, never from the caller. Call it after every epic round, also after a send-back: until the portal holds a pass_to_approval for the epic's current text, no story of the epic can be Ready. ok false means nothing was recorded; report the reason.",
            "parameters": {
                "type": "object",
                "properties": {
                    "product_id": {"type": "string", "description": "The product's id in the portal."},
                    "repo": {"type": "string", "description": "owner/name of the repo that holds the epic."},
                    "epic": {"type": "integer", "minimum": 1, "description": "The epic's issue number."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["product_id", "repo", "epic"],
            },
            "handler": record_epic,
        },
    ]
