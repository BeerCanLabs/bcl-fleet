"""Whether Flo may merge a pull request: the merge gate, the story's failed attempts and the owner's rules together.

board_ops_merge_gate says it and flow_ops_merge does it, both with this code.
"""
from __future__ import annotations

import fleet_attempts
import merge_gate
import rule_change
from fleet_github import GateReadError, may_write, read_all, read_pull, read_settings, rec, reviewer_login, same_login, text


def run(repo, pr, limit=None) -> dict:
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
