"""Rev's pin check of one pull request (process/pin-pull-requests.md), from GitHub's own facts.

Python twin of portal/src/review/pin.ts and of the pin check in portal/src/review/merge-gate.ts.
"""
from __future__ import annotations

import re

from fleet_github import REPO, GateReadError, assert_same_head, checks_not_green, read, read_all, read_file, read_pull, read_settings, rec, same_login, segment, text
from fleet_markers import format_marker, is_sha

_ASSIGNED = re.compile(r"(?:sha|commit|pin|ref)\s*[:=]\s*([0-9a-f]{40})", re.IGNORECASE)


def parse_pin(contents: str) -> str | None:
    lines = [line for line in (re.sub(r"#.*", "", raw).strip() for raw in re.split(r"\r?\n", contents)) if line]
    if len(lines) != 1:
        return None
    if is_sha(lines[0]):
        return lines[0]
    m = _ASSIGNED.fullmatch(lines[0])
    return m.group(1) if m and is_sha(m.group(1)) else None


def _full_review(reason: str) -> dict:
    return {"outcome": "full-review", "jurors": 0, "reason": reason}


def check(pull: dict, settings: dict) -> dict:
    pin_path, source = settings["pin_path"], settings["source_repo"]
    if not settings["deploy_repo"] or not pin_path or not source:
        return _full_review("pin_routing_off")
    if not same_login(pull["repo"], settings["deploy_repo"]):
        return _full_review("not_deploy_repo")
    files = read_all(f"/repos/{pull['repo']}/pulls/{pull['number']}/files")
    if len(files) != pull["changed_files"]:
        raise GateReadError("incomplete_diff", "GitHub did not list every changed file")
    if not files or any(f.get("filename") != pin_path or f.get("previous_filename", pin_path) != pin_path for f in files):
        return _full_review("not_pin_only")
    contents = read_file(f"/repos/{pull['repo']}/contents/{'/'.join(segment(p) for p in pin_path.split('/'))}?ref={pull['head']}")
    pinned = parse_pin(contents) if contents is not None else None
    if pinned is None:
        return _full_review("unreadable_pin")
    if not REPO.fullmatch(source):
        raise GateReadError("settings_unreadable", "deploy.source_repo must be owner/name")
    branch = settings["source_branch"] or text(rec(read(f"/repos/{source}")).get("default_branch"))
    compared = rec(read(f"/repos/{source}/compare/{pinned}...{segment(branch)}", (404,))).get("status")
    if compared not in ("ahead", "identical"):
        return _full_review("commit_not_on_default_branch")
    if checks_not_green(source, branch, pinned, []):
        return _full_review("pinned_checks_not_green")
    return {"outcome": "approve", "jurors": 0, "record": {
        "v": 1, "pr": pull["number"], "head_sha": pull["head"], "repo": pull["repo"], "pin_path": pin_path, "pinned_sha": pinned, "outcome": "approve"}}


def comment(record: dict) -> str:
    """The text of the approval of a pin pull request."""
    return "Pin check passed: only the deploy pin changed, and it names a commit with green required checks.\n\n" + format_marker("fleet-pin-check", record)


def run(repo, pr) -> dict:
    pull = read_pull(repo, pr)
    result = check(pull, read_settings(pull["repo"], pull["default_branch"]))
    assert_same_head(pull)
    return {**result, "head_sha": pull["head"]}
