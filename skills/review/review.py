"""Factory entry for the fleet's review skill.

The factory loads a skill's tools from `tools()`. `review_check_findings` checks one juror's reply against the rubric's
classes and the round's scope. `review_pin_check` runs the pin check of a deploy-repo pull request on facts it reads
from GitHub itself. `review_instructions` gives the agent the fleet's description of the skill (fleet-skill.yaml).
Merging the reviews and counting the votes is the tally skill. Nothing here writes to GitHub or holds a credential.
"""
from __future__ import annotations

import json
from pathlib import Path

import pin_check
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
        if not isinstance(files, list):
            raise FindingError("changed_files is required: the paths the pull request changes")
        if round_no > 1 and not isinstance(changed, list):
            raise FindingError("changed_lines is required from round 2 on: the lines changed since the last reviewed head")
        if not all(isinstance(x, dict) for x in [*(changed or []), *kept]):
            raise FindingError("changed_lines and previous_kept must be lists of objects")
        found, late = scope_later_round(parse_findings(arguments.get("reply"), juror, files), int(round_no), changed or [], kept)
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
            "description": "Checks one juror's reply: every finding has one class of the rubric (blocker, bug, nit, owner-decision), a changed file and a line, and from round 2 on is in scope. Returns the findings and the late blockers to pass to tally_merge_reviews, or ok false when the juror has to be asked again.",
            "parameters": {
                "type": "object",
                "properties": {
                    "juror": {"type": "string", "description": "juror-1 to juror-5"},
                    "round": {"type": "integer", "minimum": 1},
                    "reply": {"description": "The juror's reply: a list of findings, or an object with findings."},
                    "changed_files": {"type": "array", "items": {"type": "string"}},
                    "changed_lines": {"type": "array", "items": {"type": "object", "properties": {"file": {"type": "string"}, "line": {"type": "integer"}}, "required": ["file", "line"]}},
                    "previous_kept": {"type": "array", "items": {"type": "object"}, "description": "The findings the last round kept."},
                },
                "required": ["juror", "round", "reply", "changed_files"],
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
    ]
