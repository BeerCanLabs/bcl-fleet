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
from pathlib import Path

import fleet_attempts
import pin_check
import portal_record
from fleet_epic import changed_sections, sections
from fleet_findings import FindingError, parse_findings, scope_later_round
from fleet_github import answer, is_dry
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
        found, late = scope_later_round(parse_findings(arguments.get("reply"), juror, files, names), int(round_no), changed or [], kept)
    except FindingError as err:
        return json.dumps({"ok": False, "error": "finding_out_of_scope" if str(err).startswith("finding_out_of_scope") else "model_reply_invalid", "reason": str(err)[:500]})
    return json.dumps({"ok": True, "juror": juror, "findings": found, "late_blockers": late}, ensure_ascii=False)


def _pin_check(repo, pr) -> dict:
    result = pin_check.run(repo, pr)
    if result["outcome"] == "approve":
        result["comment"] = "Pin check passed: only the deploy pin changed, and it names a commit with green required checks.\n\n" + format_marker("fleet-pin-check", result["record"])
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


def tools() -> list[dict]:
    return [
        {
            "name": "review_instructions",
            "description": "Returns the instructions of the fleet's review skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "review_check_findings",
            "description": "Checks one juror's reply: every finding has one class of the rubric (blocker, bug, nit, owner-decision), a changed file and a line (or, for an epic, a section it has), and from round 2 on is in scope. Returns the findings and the late blockers to pass to tally_merge_reviews, or ok false when the juror has to be asked again.",
            "parameters": {
                "type": "object",
                "properties": {
                    "juror": {"type": "string", "description": "juror-1 to juror-5"},
                    "round": {"type": "integer", "minimum": 1},
                    "reply": {"description": "The juror's reply: a list of findings, or an object with findings."},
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
