"""One review round on a pull request from start to finish, in one call: both passes, the count, the report, the approval.

It comes from the reviewer of the fleet before this one. The reviews, votes and report never pass through the model that
calls it, so an approval can only come from jurors that ran, for the commit they read. What the next round needs is kept in
the record of the report on GitHub, so the caller has nothing to remember.
"""
from __future__ import annotations

import fleet_attempts
import jurors
import tally
from fleet_github import GateReadError, read_all, read_pull, read_settings, rec, reviewer_login, same_login, text
from fleet_markers import format_marker, is_int, parse_verdict, redact
from fleet_write import WriteLost, check_text, comment, send

#: The factory wakes Flo with review-outcome for a comment of another agent that holds this (its github-webhooks.ts).
WAKES_FLOW = "<!-- sdlc-review: the fleet-verdict record is on the last line -->"
#: What a later round gets from the one before.
CARRIED = ("kept", "open_questions", "late_blockers")


def _records(pull: dict, reviewer: str) -> list[tuple[str, dict, str]]:
    """(where it was posted, record, text) of every round of this pull request that Rev posted, oldest first."""
    base = f"/repos/{pull['repo']}"
    posts = [(text(r.get("submitted_at")), "review", r) for r in read_all(f"{base}/pulls/{pull['number']}/reviews")]
    posts += [(text(c.get("created_at")), "comment", c) for c in read_all(f"{base}/issues/{pull['number']}/comments")]
    out = []
    for _, where, post in sorted(posts, key=lambda p: p[0]):
        if same_login(text(rec(post.get("user")).get("login")), reviewer):
            record = parse_verdict(text(post.get("body")))
            if record and record["pr"] == pull["number"]:
                out.append((where, record, text(post.get("body"))))
    return out


def _carry(records: list) -> dict:
    """What the last round kept, asked and found late."""
    last = records[-1][1] if records else {}
    carry = rec(last.get("carry"))
    if carry:
        return {k: [rec(i) for i in carry[k]] if isinstance(carry.get(k), list) else [] for k in CARRIED}
    # A report from before this tool has the places only. The jurors read what was wrong there in the report.
    kept = [rec(k) for k in last.get("kept") or []] if isinstance(last.get("kept"), list) else []
    return {"kept": [{**k, "finding": text(k.get("finding")) or "Kept in the last round; its report says what is wrong here."} for k in kept if isinstance(k.get("file"), str)],
            "open_questions": [], "late_blockers": []}


def _clean(value, where: str = "the carried findings"):
    if isinstance(value, str):
        return redact(value, where)
    if isinstance(value, list):
        return [_clean(v, where) for v in value]
    return {k: _clean(v, where) for k, v in value.items()} if isinstance(value, dict) else value


def _with_carry(report: str, carry: dict) -> str:
    """The report as it is posted: the same text, with what the next round needs in its record."""
    record = parse_verdict(report)
    if record is None:
        raise GateReadError("report_unreadable", "the tally's report has no readable record, so nothing was posted")
    said = report.rstrip().rpartition("\n")[0].rstrip()
    return check_text(f"{said}\n\n{WAKES_FLOW}\n{format_marker('fleet-verdict', {**record, 'carry': _clean(carry)})}")


def _approve(pull: dict, head: str, said: str) -> None:
    path = f"/repos/{pull['repo']}/pulls/{pull['number']}/reviews"
    try:
        status, made = send("POST", path, {"commit_id": head, "event": "APPROVE", "body": said})
    except WriteLost as err:
        if any(r.get("state") == "APPROVED" and r.get("commit_id") == head and text(r.get("body")).strip() == said.strip() for r in read_all(path)):
            return
        raise GateReadError("approval_not_given", f"{err}, and the approval is not there. Run the round again.") from None
    if status not in (200, 201) or made.get("state") != "APPROVED":
        raise GateReadError("approval_not_given", f"GitHub did not take the approval (status {status}). Rev's GitHub App needs pull requests: write and may not be the author.")


def _open(repo: str, pr: int, head: str) -> dict:
    """The pull request, when a verdict on this head may still be posted."""
    now = read_pull(repo, pr)
    if now["head"] != head or now["state"] != "open":
        raise GateReadError("head_moved", "the pull request changed while the jurors ran, so their verdict is void; start a new round")
    waits = fleet_attempts.not_checked(now)
    if waits:
        raise GateReadError(waits, "the pull request may not be reviewed any more (process/self-check.md)")
    return now


def run(repo, pr, config=None, config_version=0, accepted_late_blockers=None) -> dict:
    accepted = accepted_late_blockers or []
    if not is_int(config_version) or config_version < 0 or not isinstance(accepted, list) or not all(isinstance(i, str) for i in accepted):
        raise GateReadError("input_invalid", "config_version is a whole number and accepted_late_blockers a list of ids")
    pull = read_pull(repo, pr)
    reviewer = reviewer_login(read_settings(pull["repo"], pull["default_branch"]))
    if not reviewer:
        raise GateReadError("reviewer_identity_not_configured", "Set FLEET_REVIEWER_LOGIN or review.reviewer_login, so the rounds of this pull request can be found.")
    if same_login(reviewer, pull["author"]):
        raise GateReadError("author_cannot_approve", "Rev wrote this pull request, so Rev does not review it.")
    records = _records(pull, reviewer)
    here = [r for r in records if r[1]["head_sha"] == pull["head"] and r[1]["outcome"] != "review_error"]
    if here and not accepted:
        # A second wake for a finished round pays for nothing. An approval whose report was lost gets its comment now.
        where, record, said = here[-1]
        missing = pull["state"] == "open" and not any(w == "comment" for w, _, _ in here)
        return {"outcome": record["outcome"], "already_reviewed": True, "head_sha": pull["head"], "round": record.get("round"), "started": 0, **(comment(repo, pr, said) if missing else {})}

    before = _carry(records)
    first = jurors.run(repo, pr, previous_kept=before["kept"], config=config)
    if "reviews" not in first:
        return {**first, "posted": False}
    head = first["head_sha"]
    given = {k: v for k, v in (("juror_count", rec(config).get("juror_count")), ("max_retry_loops", rec(config).get("max_retry_loops")), ("keep_threshold", rec(config).get("keep_threshold"))) if v is not None}
    counted = {"pr": pull["number"], "head_sha": head, "round": first["round"], "config_version": int(config_version), "prior_send_backs": first["prior_send_backs"], "reviews": first["reviews"],
               "changed_files": first.get("changed_files"), "previous_kept": before["kept"], "prior_open_questions": before["open_questions"], "prior_late_blockers": before["late_blockers"],
               "accepted_late_blockers": accepted, "config": given}
    started = first["started"]
    try:
        # A panel that is not full is a failed round; nobody votes on it.
        voters = tally._merge_reviews(counted)["voter_list"] if first["outcome"] == "answered" else []
        ballots: list = []
        if voters:
            try:
                second = jurors.run(repo, pr, stage="vote", voter_list=voters, head_sha=head, config=config)
                started += second.get("started", 0)
                ballots = second.get("ballots") or []
                if second["outcome"] == "head_moved":
                    return {**second, "started": started, "posted": False}
            except GateReadError as err:
                if err.error == "head_moved":
                    raise
                # Pass 1 was paid for, so a vote that cannot be held is a failed round and not a free one.
        result = tally._votes({**counted, "ballots": ballots})
    except (tally.InputError, tally.FindingError, tally.MergeInvalid) as err:
        raise GateReadError("tally_refused", f"The round could not be counted: {str(err)[:300]}") from None

    # After a failed round the next one still checks what was kept before it.
    kept = before["kept"] if result["outcome"] == "review_error" else result["kept"]
    said = _with_carry(result["report"], {"kept": kept, "open_questions": result["open_questions"], "late_blockers": result["late_blockers"]})
    now = _open(repo, pr, head)
    approved = result["outcome"] == "approve"
    if approved:
        _approve(now, head, said)
    return {"outcome": result["outcome"], "kind": result["kind"], "head_sha": head, "round": first["round"], "failed_attempts": result["send_backs"], "started": started, "approved": approved, "posted": True,
            "kept": [{k: i[k] for k in ("id", "severity", "file", "line", "finding") if k in i} for i in result["kept"]], **({"reason": result["reason"]} if result.get("reason") else {}),
            **comment(repo, pr, said)}
