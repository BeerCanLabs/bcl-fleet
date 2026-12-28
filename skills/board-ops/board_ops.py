"""Factory entry for the fleet's board-ops skill.

The factory loads a skill's tools from `tools()`. `board_ops_merge_gate` says whether Flo may merge a pull request and
`board_ops_qa_gate` what follows from a qa-result; `board_ops_attempts` counts a story's failed attempts. They read the facts from GitHub themselves, so the caller cannot
state them. `board_ops_instructions` gives the agent the fleet's description of the skill (fleet-skill.yaml). Nothing
here writes to GitHub or holds a credential.
"""
from __future__ import annotations

from pathlib import Path

import fleet_attempts
import merge_gate
import qa_gate
import rule_change
from fleet_github import GateReadError, answer, is_dry, may_write, read_all, read_pull, read_settings, rec, reviewer_login, same_login, text

HERE = Path(__file__).resolve().parent
SKILL_ID = "board-ops"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def _merge_gate(repo, pr, limit=None) -> dict:
    """The gate, and then the story's failed attempts: a stopped story is not merged, whatever was approved before."""
    limit = fleet_attempts.check_limit(limit)
    result = merge_gate.run(repo, pr)
    if result["merge"]:
        # Every story it closes, whoever wrote it: a stopped story is not closed by a stranger's pull request either.
        for story in fleet_attempts.stories_of(read_pull(repo, pr)["body"], repo) or [None]:
            attempts = fleet_attempts.read_attempts(repo, pr, limit, story=story)
            if attempts["stopped"]:
                return {"merge": False, "reason": "story_stopped", "head_sha": result["head_sha"], "why": attempts["why"]}
        refused = _owners_rules(repo, pr, result["head_sha"])
        if refused:
            return {"merge": False, "reason": "owners_rule_changed", "head_sha": result["head_sha"], "refused": refused}
    return result


def _owners_rules(repo: str, pr: int, head: str) -> list[dict]:
    """The owner's rules an app's pull request changes (docs/RULE_OWNERS.md), unless a person's latest review approves this head.

    The reviewer the fleet is set up with is an agent, also when it has a plain account.
    """
    pull = read_pull(repo, pr)
    if pull["head"] != head:
        raise GateReadError("head_moved", "the head changed while the pull request was read")
    if pull["user"].get("type") != "Bot":
        return []
    refused = rule_change.run(repo, pr)["refused"]
    if refused:
        reviewer = reviewer_login(read_settings(repo, pull["default_branch"]))
        latest = {}
        for review in read_all(f"/repos/{repo}/pulls/{pull['number']}/reviews"):
            user = rec(review.get("user"))
            if review.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED") and user.get("type") == "User" and not same_login(text(user.get("login")), reviewer):
                latest[text(user.get("login"))] = review
        if any(r["state"] == "APPROVED" and r.get("commit_id") == head and may_write(repo, who) for who, r in latest.items() if who):
            return []
    return refused


def merge_gate_tool(arguments: dict, context: dict) -> str:
    repo, pr = arguments.get("repo"), arguments.get("pr")
    return answer(_merge_gate, repo, pr, arguments.get("max_retry_loops"), dry=is_dry(arguments, context), plan={"repo": repo, "pr": pr})


def qa_gate_tool(arguments: dict, context: dict) -> str:
    return answer(qa_gate.run, arguments.get("result"), arguments.get("max_retry_loops"), dry=is_dry(arguments, context))


def attempts_tool(arguments: dict, context: dict) -> str:
    repo, pr = arguments.get("repo"), arguments.get("pr")
    return answer(fleet_attempts.run, repo, pr, arguments.get("max_retry_loops"), dry=is_dry(arguments, context), plan={"repo": repo, "pr": pr})


def tools() -> list[dict]:
    return [
        {
            "name": "board_ops_instructions",
            "description": "Returns the instructions of the fleet's board-ops skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "board_ops_merge_gate",
            "description": "Says whether a pull request may be merged now. Reads the author, the approval and who gave it, the head, the verdict record and the required checks from GitHub. Merge only when merge is true, and only at the head_sha it returns.",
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
            "handler": merge_gate_tool,
        },
        {
            "name": "board_ops_qa_gate",
            "description": "Gates one qa-result: checks it against the contract and against the pull request's current head, read from GitHub. Returns move-to-review, send-back-to-cody with the failing criteria, stop-story when that failure was the story's last attempt, or hold when the result is missing, invalid or for another head, or the story has stopped. On a failure Flo posts comment on the pull request unchanged: its last line is the record the count reads.",
            "parameters": {
                "type": "object",
                "properties": {
                    "result": {"type": "object", "description": "The qa-result, exactly as Tessa returned it."},
                    "max_retry_loops": {"type": "integer", "minimum": 1, "maximum": 10, "description": "The product's review.max_retry_loops: how many failed attempts stop a story (default 5)."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["result"],
            },
            "handler": qa_gate_tool,
        },
        {
            "name": "board_ops_attempts",
            "description": "Counts the story's failed attempts from the records on its pull requests: review send-backs, QA failures and juror errors share one limit. Returns failed_attempts, by kind, and stopped. When stopped is true post comment, start no agent on the story, and leave other stories running. not_checked says why nobody may review the pull request yet: it is a draft, or someone pushed after Cody's self-check.",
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
    ]
