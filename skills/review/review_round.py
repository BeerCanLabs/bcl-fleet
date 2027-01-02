"""One review round on a pull request from start to finish, in one call: both passes, the count, the report, the approval.

It comes from the reviewer of the fleet before this one. The reviews, votes and report never pass through the model that
calls it, so an approval can only come from jurors that ran, for the commit they read. What the next round needs is kept in
the record of the report on GitHub, so the caller has nothing to remember.
"""
from __future__ import annotations

import re
import time

import fleet_attempts
import jurors
import merge_gate
import pin_check
import settle
import tally
from fleet_github import GateReadError, assert_same_head, checks_not_green, may_write, read, read_all, read_pull, read_settings, rec, reviewer_login, same_login, text
from fleet_findings import NO_FILE, NOTHING_ID
from fleet_markers import _SECRETS, format_marker, is_int, parse_pin_check, parse_verdict, read_marker, redact, with_marker
from round_tally import SHORTENED, last_attempt, late_hints, report
from fleet_write import WriteLost, check_text, comment, send

#: What a later round gets from the one before.
CARRIED = ("kept", "open_questions", "late_blockers", "late_seen", "settled")
EVERYTHING = "This round failed after it found a blocker on something that did not change. The next round reviews everything again."
WITHDRAWN = "Someone dismissed this approval. Rev does not give it again for the same commit; a new commit gets a new round."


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
    # A pull request that was too big had no round, so what the round before kept is still open.
    held = [r for _, r, _ in records if r["outcome"] != "needs_split"]
    last = held[-1] if held else {}
    carry = rec(last.get("carry"))
    if carry:
        return {**{k: [rec(i) for i in carry[k]] if isinstance(carry.get(k), list) else [] for k in CARRIED}, "everything": carry.get("everything") is True}
    # A report from before this tool has the places only. The jurors read what was wrong there in the report.
    kept = [rec(k) for k in last.get("kept") or []] if isinstance(last.get("kept"), list) else []
    return {"kept": [{**k, "finding": text(k.get("finding")) or "Kept in the last round; its report says what is wrong here."} for k in kept if isinstance(k.get("file"), str)],
            "open_questions": [], "late_blockers": [], "late_seen": [], "settled": [], "everything": False}


def _clean(value, where: str = "the carried findings"):
    if isinstance(value, str):
        return redact(value, where)
    if isinstance(value, list):
        return [_clean(v, where) for v in value]
    if not isinstance(value, dict):
        return value
    out = {k: _clean(v, where) for k, v in value.items()}
    if out.get("finding") != value.get("finding"):
        out["finding"] += SHORTENED  # with this the tally keeps its id, which it made from the full text
    return out


def with_carry(report: str, carry: dict, name: str = "fleet-verdict", parse=parse_verdict) -> str:
    """The report as it is posted: the same text, with what the next round needs in its record. The round was paid for, so when that is
    too long for a comment, the late blockers of this commit keep only their ids, by which the merge gate knows them, and those of
    earlier commits stay out. After a failed round the next one then reviews everything again."""
    try:
        return _with_carry(report, carry, name, parse)
    except GateReadError as err:
        if err.error != "input_invalid" or not (carry.get("late_blockers") or carry.get("late_seen")):
            raise
        record = rec(parse(report))
        ids = [{**{k: v for k, v in f.items() if k not in ("suggested_fix", "rule", "change", "safe_placeholder")}, "finding": SHORTENED} for f in carry.get("late_blockers") or [] if f.get("head_sha") == record.get("head_sha")]
        failed = {"everything": True} if record.get("outcome") == "review_error" else {}
        return _with_carry(report, {**carry, "late_blockers": ids, "late_seen": [], **failed}, name, parse)


def _with_carry(report: str, carry: dict, name: str, parse) -> str:
    record = parse(report)
    if record is None:
        raise GateReadError("report_unreadable", "the tally's report has no readable record, so nothing was posted")
    said = report.rstrip().rpartition("\n")[0].rstrip() + (f"\n\n{EVERYTHING}" if carry.get("everything") else "")
    whole = f"{said}\n\n{format_marker(name, {**record, 'carry': _clean(carry)})}"
    # A file name can look like a secret too. The round was paid for, so its report goes out without that.
    for pattern in _SECRETS:
        whole = pattern.sub("[redacted]", whole)
    return check_text(whole)


def _accepted(pull: dict, reviewer: str, late: list[dict]) -> list[str]:
    """Those of them a person accepted, by the rule of the merge gate, each on the commit it was found on."""
    heads = {f["head_sha"] for f in late if isinstance(f.get("head_sha"), str)}
    if not heads:
        return []
    comments = read_all(f"/repos/{pull['repo']}/issues/{pull['number']}/comments")
    mine = lambda p: same_login(text(rec(p.get("user")).get("login")), reviewer)  # noqa: E731
    posted = [(text(r.get("submitted_at")), text(r.get("body"))) for r in read_all(f"/repos/{pull['repo']}/pulls/{pull['number']}/reviews") if mine(r)]
    posted += [(text(c.get("updated_at")), text(c.get("body"))) for c in comments if mine(c)]
    return sorted({i for head in heads for i in merge_gate._late_blockers({**pull, "head": head}, reviewer, posted, comments)[1]})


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


def _open(repo: str, pr: int, head: str, base: str) -> dict:
    """The pull request, when a verdict on this head may still be posted."""
    now = read_pull(repo, pr)
    if now["head"] != head or now["state"] != "open" or now["base"] != base:
        raise GateReadError("head_moved", "the pull request changed while the jurors ran, so their verdict is void; start a new round")
    waits = fleet_attempts.not_checked(now)
    if waits:
        raise GateReadError(waits, "the pull request may not be reviewed any more (process/self-check.md)")
    return now


def _pin(pull: dict, settings: dict, reviewer: str) -> dict | None:
    """The pin check of a deploy-repo pull request (process/pin-pull-requests.md). None: it takes the full round."""
    result = pin_check.check(pull, settings)
    if result["outcome"] != "approve":
        return None
    done = {"outcome": "approve", "kind": "pin_check", "head_sha": pull["head"], "started": 0, "approved": True}
    for r in reversed(read_all(f"/repos/{pull['repo']}/pulls/{pull['number']}/reviews")):
        if same_login(text(rec(r.get("user")).get("login")), reviewer) and r.get("state") in ("APPROVED", "DISMISSED") and r.get("commit_id") == pull["head"] and parse_pin_check(text(r.get("body"))):
            if r["state"] == "DISMISSED":
                return {**done, "already_reviewed": True, "approved": False, "posted": False, "reason": WITHDRAWN}
            return {**done, "already_reviewed": True, "posted": False}
    assert_same_head(pull)
    _approve(pull, pull["head"], pin_check.comment(result["record"]))
    return {**done, "posted": True}


def by_app(user) -> bool:
    """Whether an app posted it. Any workflow of the repo writes as github-actions, which no agent does, so that says nothing."""
    return rec(user).get("type") == "Bot" and text(rec(user).get("login")).lower() != "github-actions[bot]"


def _approved_map(pull: dict) -> bool:
    """Whether this pull request does nothing but save an intent map the product team approved in the Product Portal: Flo's own branch, the map's
    file alone, and Flo's own record on the epic, which her tool writes only after the portal said that the map is approved. The team decided what
    is in it and it is locked, so nobody could act on a send-back (process/review-loop.md)."""
    repo, base = pull["repo"], f"/repos/{pull['repo']}"
    if pull["changed_files"] != 1 or not by_app(pull["user"]):
        return False
    head = rec(rec(read(f"{base}/pulls/{pull['number']}")).get("head"))
    named = re.match(r"fleet/epic-map-(\d{1,9})-v", text(head.get("ref")))
    if named is None or text(head.get("sha")) != pull["head"] or not same_login(text(rec(head.get("repo")).get("full_name")), repo):
        return False
    epic = int(named.group(1))
    if [(rec(f).get("filename"), rec(f).get("status") in ("added", "modified")) for f in read_all(f"{base}/pulls/{pull['number']}/files")] != [(f"docs/epic-maps/epic-{epic}.json", True)]:
        return False
    # The last map named on the epic decides: one handed over on GitHub was approved by nobody.
    named_there = [(mark, c) for c in read_all(f"{base}/issues/{epic}/comments") if (mark := read_marker(text(rec(c).get("body")), "fleet-epic-map")) and mark.get("epic") == epic
                   and (by_app(c.get("user")) or (rec(c.get("user")).get("type") != "Bot" and may_write(repo, text(rec(c.get("user")).get("login")))))]
    return bool(named_there) and bool(rec(named_there[-1][0].get("portal")).get("map")) and same_login(text(rec(named_there[-1][1].get("user")).get("login")), pull["author"])


def _as_notes(reviews: list[dict]) -> list[dict]:
    """Everything below a blocker as a nit, which is written down and sends nothing back. A blocker gets its vote in every round: nothing on this
    map changes between rounds, so none was found late."""
    note = lambda f: f if f.get("severity") == "blocker" else {**{k: v for k, v in f.items() if k not in ("rule", "change", "safe_placeholder")}, "severity": "nit"}
    return [{**r, "findings": [note(f) for f in [*(r.get("findings") or []), *(r.get("late_blockers") or [])]], "late_blockers": []} for r in reviews]


def _count_again(pull: dict, settings: dict, last: dict, ids: list[str], max_loops) -> dict:
    """The same round without the late blockers a person accepted (process/severity-rubric.md). They were all it held against the
    pull request, so it is clean now, and no juror is asked again."""
    none = {"head_sha": pull["head"], "started": 0, "posted": False}
    not_green = checks_not_green(pull["repo"], pull["base"], pull["head"], settings["required_checks"])
    if not_green:
        return {**none, "outcome": "checks_not_green", "not_green": not_green}
    attempts = fleet_attempts.run(pull["repo"], pull["number"], max_loops)
    if attempts["stopped"]:
        return {**none, "outcome": "story_stopped", "why": attempts["why"]}
    record = {**last, "outcome": "approve", "late_blockers": 0, "late_blocker_ids": ids, "carry": {**_carry([("", last, "")]), "kept": [], "late_blockers": []}}
    said = check_text(f"## Round {last.get('round')}, counted again\n\nHead: `{pull['head']}`\nOutcome: **approve**\nA person accepted the late blockers {', '.join(ids)}, and nothing else held this pull request.\n\n"
                      + format_marker("fleet-verdict", record))
    _approve(_open(pull["repo"], pull["number"], pull["head"], pull["base"]), pull["head"], said)
    return {"outcome": "approve", "kind": last.get("kind"), "head_sha": pull["head"], "round": last.get("round"), "failed_attempts": attempts["failed_attempts"], "started": 0, "approved": True, "posted": True,
            "accepted_late_blockers": ids, **comment(pull["repo"], pull["number"], said)}


def _too_big(pull: dict, first: dict, records: list, config_version: int) -> dict:
    """Says on the pull request that it has to be split, once for each commit. It is no failed attempt."""
    out = {**first, "posted": False}
    if first["outcome"] != "needs_split" or any(r["outcome"] == "needs_split" and r["head_sha"] == first["head_sha"] for _, r, _ in records):
        return out
    record = {"v": 1, "pr": pull["number"], "head_sha": first["head_sha"], "round": 0, "config_version": config_version, "outcome": "needs_split", "kind": "error", "jurors": []}
    return {**out, **comment(pull["repo"], pull["number"], with_marker(f"**This pull request has to be split before it can be reviewed.** {first['reason']}", format_marker("fleet-verdict", record)))}


#: What a pull request that changes nothing has to hold. Flo gives Cody this text, cut at 400 characters.
NOTHING_CHANGED = ("This pull request changes nothing against {base}. What {story} needs is not on this branch. When its work is already on the default branch, this pull request is not needed any more and can be closed. "
                   "A product that deploys also needs what process/definition-of-done.md asks for: a Dockerfile at the root, port 8080, GET /health and the database connection.")


def _nothing_changed(pull: dict, reviewer: str, first: dict, records: list, before: dict, config, config_version: int) -> dict:
    """The round on a pull request without a changed file: a kept blocker and no juror. It goes back and counts like any send-back.
    What was kept before stays kept, so the jurors of the next round still check it."""
    limit = fleet_attempts.check_limit(rec(config).get("max_retry_loops"))
    head, prior = first["head_sha"], first["prior_send_backs"]
    story = f"story #{first['story']}" if first.get("story") else "the story"
    blocker = {"id": NOTHING_ID, "severity": "blocker", "file": NO_FILE, "line": 1, "finding": NOTHING_CHANGED.format(base=first["base"], story=story),
               "source_ids": [], "raised_by": ["rev"], "kept_by": ["rev"]}
    outcome = "close_rethink" if last_attempt({"max_retry_loops": limit}, prior) else "send_back"
    said = report({"pr": pull["number"], "head_sha": head, "round": first["round"], "config_version": config_version, "outcome": outcome, "kind": "tally",
                         "send_backs": prior + 1, "max_retry_loops": limit}, [], [blocker], [], first["reason"])
    # First, because Flo gives Cody only the first ones.
    kept = [{k: blocker[k] for k in ("id", "severity", "file", "line", "finding")}, *(k for k in before["kept"] if k.get("id") != NOTHING_ID)]
    said = with_carry(said, {"kept": kept, "open_questions": before["open_questions"], "late_blockers": before["late_blockers"], **({"settled": before["settled"]} if before["settled"] else {})})
    now = _open(pull["repo"], pull["number"], head, pull["base"])
    meanwhile = [r for _, r, _ in _records(now, reviewer)[len(records):] if r["head_sha"] == head and r["outcome"] not in ("review_error", "needs_split")]
    if meanwhile:
        last = meanwhile[-1]
        return {"head_sha": head, "started": 0, "posted": False, "outcome": last["outcome"], "already_reviewed": True, "round": last.get("round"), "approved": last["outcome"] == "approve"}
    return {"outcome": outcome, "kind": "tally", "head_sha": head, "round": first["round"], "failed_attempts": prior + 1, "started": 0, "approved": False, "posted": True,
            "kept": kept, "reason": first["reason"], **comment(pull["repo"], pull["number"], said)}


def run(repo, pr, config=None, config_version=0) -> dict:
    if not is_int(config_version) or config_version < 0:
        raise GateReadError("input_invalid", "config_version is a whole number")
    if rec(config).get("juror_count") != 0:
        try:
            tally._config(config)
        except tally.InputError as err:
            raise GateReadError("input_invalid", f"config: {err}") from None
    pull = read_pull(repo, pr)
    settings = read_settings(pull["repo"], pull["default_branch"])
    reviewer = reviewer_login(settings)
    if not reviewer:
        raise GateReadError("reviewer_identity_not_configured", "Set SDLC_REVIEWER_LOGIN or review.reviewer_login, so the rounds of this pull request can be found.")
    if same_login(reviewer, pull["author"]):
        raise GateReadError("author_cannot_approve", "Rev wrote this pull request, so Rev does not review it.")
    none = {"head_sha": pull["head"], "started": 0, "posted": False}
    if pull["base"] != pull["default_branch"]:
        # What a pull request changes depends on its base, and an approval stays when the base is changed later.
        return {**none, "outcome": "not_the_default_branch", "reason": f"This pull request goes into {pull['base']}. It is reviewed once it goes into {pull['default_branch']}."}
    waits = None if pull["state"] == "open" else "pull_request_not_open"
    waits = waits or fleet_attempts.not_checked(pull)
    if waits:
        return {**none, "outcome": waits}
    if (pin := _pin(pull, settings, reviewer)):
        return pin
    records, notes_only = _records(pull, reviewer), _approved_map(pull)
    here = [r for r in records if r[1]["head_sha"] == pull["head"] and r[1]["outcome"] not in ("review_error", "needs_split")]
    if notes_only and here and here[-1][1]["outcome"] in ("send_back", "close_rethink") and not any(k.get("severity") == "blocker" for k in _carry(here)["kept"]):
        # Sent back for what is a note on an approved map. Nobody may change that file, so no new commit would come.
        here = []
    if here:
        # A second wake for a finished round pays for nothing. An approval whose report was lost gets its comment now.
        record, said = here[-1][1:]
        gate = merge_gate.run(repo, pr)
        if gate["reason"] == "late_blocker_accepted":
            return _count_again(pull, settings, record, gate["accepted_late_blockers"], rec(config).get("max_retry_loops"))
        missing = not any(where == "comment" and r == record for where, r, _ in here)
        withdrawn = record["outcome"] == "approve" and gate["reason"] == "approval_withdrawn"
        return {**none, "outcome": record["outcome"], "already_reviewed": True, "round": record.get("round"), "approved": record["outcome"] == "approve" and not withdrawn,
                **({"reason": WITHDRAWN} if withdrawn else {}),
                **({"posted": True, **comment(repo, pr, said)} if missing else {})}

    before = _carry(records)
    if notes_only:
        before["open_questions"] = []
    accepted = _accepted(pull, reviewer, before["late_blockers"])
    before["late_blockers"] = [{**f, "open": False} if f.get("id") in accepted else f for f in before["late_blockers"]]
    # Found late on an earlier commit in a round that failed: it went back to nobody, and no juror would look there again.
    # One of this commit is counted again as it is.
    earlier = [f for f in before["late_blockers"] if f.get("open") and f.get("head_sha") != pull["head"] and not any(f.get("id") == k.get("id") for k in before["kept"])]
    # Nothing on an approved map changes between rounds, so a finding "outside the change" must not cost the round its juror.
    everything = bool(earlier) or before["everything"] or (notes_only and bool(records))
    hints = late_hints([*before["late_seen"], *earlier]) if everything else None
    began = time.monotonic()
    down: set[str] = set()  # a model whose run fails in pass 1 is not asked first in pass 2
    first = jurors.run(repo, pr, previous_kept=before["kept"], config=config, look_again=hints, down=down, settled=before["settled"], in_program=True)
    if hints and first["outcome"] == "needs_split":  # nobody was started, and the hints are not needed
        first = jurors.run(repo, pr, previous_kept=before["kept"], config=config, look_again=[], down=down, settled=before["settled"], in_program=True)
    if first["outcome"] == "no_changes":
        return _nothing_changed(pull, reviewer, first, records, before, config, int(config_version))
    if "reviews" not in first:
        return _too_big(pull, first, records, int(config_version))
    head = first["head_sha"]
    if first["base"] != pull["base"]:
        raise GateReadError("head_moved", "the base changed while the jurors ran, so their verdict is void; start a new round")
    if notes_only and head != pull["head"]:
        raise GateReadError("head_moved", "a commit came before the jurors started, and it may hold more than the approved map; start a new round")
    given = {k: v for k, v in (("juror_count", rec(config).get("juror_count")), ("max_retry_loops", rec(config).get("max_retry_loops")), ("keep_threshold", rec(config).get("keep_threshold"))) if v is not None}
    counted = {"pr": pull["number"], "head_sha": head, "round": first["round"], "config_version": int(config_version), "prior_send_backs": first["prior_send_backs"], "reviews": first["reviews"],
               "changed_files": first.get("changed_files"), "previous_kept": before["kept"], "accepted_late_blockers": accepted, "prior_open_questions": before["open_questions"], "prior_late_blockers": before["late_blockers"],
               "prior_late_seen": hints or [], "config": given}
    if notes_only:
        counted["reviews"] = _as_notes(first["reviews"])
    started = first["started"]
    try:
        # A panel that is not full is a failed round; nobody votes on it.
        voters = tally._merge_reviews(counted)["voter_list"] if first["outcome"] == "answered" else []
        ballots: list = []
        if voters:
            try:
                second = jurors.run(repo, pr, stage="vote", voter_list=settle.with_instructions(voters, before["kept"]), head_sha=head, config=config, down=down, settled=before["settled"], in_program=True)
                started += second.get("started", 0)
                ballots = second.get("ballots") or []
                if second["outcome"] == "head_moved":
                    return {**second, "started": started, "posted": False}
            except GateReadError as err:
                if err.error == "head_moved":
                    raise
                # Pass 1 was paid for, so a vote that cannot be held is a failed round and not a free one.
        result = tally._votes({**counted, "ballots": ballots})
        # Taking a file back is a change too, and then the file has no changed lines any more.
        changed = bool(first.get("changed_lines")) or (first.get("previous_head_sha") not in (None, head) and any(text(k.get("file")) not in (first.get("changed_files") or []) for k in before["kept"]))
        grounds: list[str] = []
        back = settle.run(result, before["kept"], before["settled"], first.get("unchanged_settled", []), changed, first["round"], config,
                          lambda f: not notes_only, settle.ask_pull(repo, pr, head, reviewer, first, grounds, down, began), lambda: grounds[-1])
        started += back["started"]
        if back["dropped"]:
            result = tally._votes({**counted, "ballots": ballots}, back["dropped"])
        result = {**result, "kept": settle.instruct(result["kept"], back["kept"]), "report": settle.into_report(result["report"], back["lines"])}
    except (tally.InputError, tally.FindingError, tally.MergeInvalid) as err:
        raise GateReadError("tally_refused", f"The round could not be counted: {str(err)[:300]}") from None

    # After a failed round the next one still checks what was kept before it.
    kept = before["kept"] if result["outcome"] == "review_error" else result["kept"]
    carry = {"kept": kept, "open_questions": result["open_questions"], "late_blockers": result["late_blockers"], **({"settled": back["settled"]} if back["settled"] else {})}
    if result["outcome"] == "review_error":
        known = {f["id"] for f in result["late_blockers"]}
        carry["late_blockers"] = [*carry["late_blockers"], *(f for f in before["late_blockers"] if f.get("head_sha") != head and f.get("id") not in known)]
        # What this round named and could not count has no id anywhere, so the next one has to find it again.
        if "late_seen" in first or before["everything"]:
            carry.update(everything=True, late_seen=first.get("late_seen") or before["late_seen"])
    said = with_carry(result["report"], carry)
    if notes_only and result["outcome"] == "approve":
        said = said.replace("\n### Pass 1", "\nThe product team approved this map, so what the jurors found is a note for the team and holds nothing up.\n\n### Pass 1", 1)
    before_this = first.get("merged_before") or []
    if before_this:
        named = ", ".join(f"#{m['pr']} ({m['commit'][:12]})" for m in before_this[-5:])
        said = said.replace("\n### Pass 1", f"\nA follow-up to work on the same story that is already merged: {named}. The round judged this change and its effect, not the whole story again.\n\n### Pass 1", 1)
    now = _open(repo, pr, head, pull["base"])
    approved = result["outcome"] == "approve"
    # Another run may have finished this round meanwhile. Its verdict stands, unless this one kept what that one let pass.
    meanwhile = [r for _, r, _ in _records(now, reviewer)[len(records):] if r["head_sha"] == head and r["outcome"] not in ("review_error", "needs_split")]
    if meanwhile and (approved or result["outcome"] == "review_error" or meanwhile[-1]["outcome"] != "approve"):
        last = meanwhile[-1]
        return {**none, "outcome": last["outcome"], "already_reviewed": True, "round": last.get("round"), "approved": last["outcome"] == "approve", "started": started}
    if approved:
        _approve(now, head, said)
    return {"outcome": result["outcome"], "kind": result["kind"], "head_sha": head, "round": first["round"], "failed_attempts": result["send_backs"], "started": started, "approved": approved, "posted": True,
            "kept": [{k: i[k] for k in ("id", "severity", "file", "line", "finding", "instruction") if k in i} for i in result["kept"]], **({"settled": back["settled"]} if back["settled"] else {}), **({"reason": result["reason"]} if result.get("reason") else {}),
            **({"merged_before": before_this} if before_this else {}), **comment(repo, pr, said)}
