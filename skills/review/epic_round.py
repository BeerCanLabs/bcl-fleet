"""One review round on an epic from start to finish, in one call, as review_round.py does for a pull request.

The epic's text and its map are read from GitHub. The report keeps what the next round needs: what is still open, and a hash of each
section, so that round knows what changed since.
"""
from __future__ import annotations

import hashlib

import epic_jurors
import portal_record
import tally
from fleet_epic import _bodies, sections
from fleet_github import REPO, GateReadError, read, read_all, read_file, read_settings, rec, reviewer_login, same_login, segment, text
from fleet_markers import is_int, parse_epic_verdict
from fleet_write import comment
from review_round import with_carry

VERDICTS = ("pass_to_approval", "send_back", "needs_human")


def _hashes(said: str) -> dict:
    return {name: hashlib.sha256(body.encode("utf-8")).hexdigest()[:16] for name, body in _bodies(said).items()}


def _map(repo: str, epic: int, default: str) -> str:
    """The epic's map on the default branch, or nothing when there is none yet."""
    for kind in ("json", "yaml"):
        said = read_file(f"/repos/{repo}/contents/docs/epic-maps/epic-{epic}.{kind}?ref={segment(default)}")
        if said is not None:
            return said
    return ""


def _changed(before: dict, now: dict, same_map: bool, names: list[str]) -> list[str]:
    """The sections to look at: more when in doubt, never fewer. A section that is gone cannot be named, so then it is every one."""
    was = rec(before.get("sections"))
    if not was or not same_map or set(was) - set(now):
        return names
    return [n for n in names if was.get(n) != now.get(n)]


def run(repo, epic, config=None, config_version=0, product_id=None) -> dict:
    if not isinstance(repo, str) or not REPO.fullmatch(repo) or not is_int(epic) or epic < 1 or not is_int(config_version) or config_version < 0:
        raise GateReadError("input_invalid", "repo must be owner/name, epic a number and config_version a whole number")
    if rec(config).get("juror_count") != 0:
        try:
            tally._config(config)
        except tally.InputError as err:
            raise GateReadError("input_invalid", f"config: {err}") from None
    epic = int(epic)
    default = text(rec(read(f"/repos/{repo}")).get("default_branch"))
    reviewer = reviewer_login(read_settings(repo, default))
    if not reviewer:
        raise GateReadError("reviewer_identity_not_configured", "Set FLEET_REVIEWER_LOGIN or review.reviewer_login, so the rounds of this epic can be found.")
    said, is_open = epic_jurors._text_now(repo, epic)
    sha, map_text = epic_jurors._hash(said), _map(repo, epic, default)
    map_sha = hashlib.sha256(map_text.encode("utf-8")).hexdigest()
    none = {"text_sha256": sha, "started": 0, "posted": False}
    if not is_open:
        return {**none, "outcome": "epic_not_open"}
    posts = sorted((c for c in read_all(f"/repos/{repo}/issues/{epic}/comments") if same_login(text(rec(c.get("user")).get("login")), reviewer)), key=lambda c: text(c.get("created_at")))
    held = [r for r in (parse_epic_verdict(text(c.get("body"))) for c in posts) if r and r["epic"] == epic and r["outcome"] in (*VERDICTS, "review_error")]
    last = held[-1] if held else {}
    before = rec(last.get("carry"))
    same_map = before.get("map_sha256") == map_sha
    if last.get("text_sha256") == sha and last["outcome"] in ("pass_to_approval", "send_back") and (same_map or not before):
        return {**none, "outcome": last["outcome"], "already_reviewed": True, "round": last.get("round"), **_record(product_id, repo, epic)}

    # A report from before this tool has the places only; the jurors read what was wrong there in the report.
    kept = before.get("kept") if before else [{**k, "finding": "Kept in the last round; its report says what is wrong here."} for k in map(rec, last.get("kept") or [])]
    kept = [rec(k) for k in kept] if isinstance(kept, list) else []
    now = _hashes(said)
    first = epic_jurors.run(repo, epic, map_text=map_text, previous_kept=kept, changed=_changed(before, now, same_map, sections(said)), config=config)
    if "reviews" not in first:
        return {**first, "posted": False}
    counted = {"epic": epic, "text_sha256": sha, "sections": first["sections"], "round": first["round"], "config_version": int(config_version), "prior_send_backs": first["prior_send_backs"],
               "reviews": first["reviews"], "config": {k: v for k in ("juror_count", "max_retry_loops", "keep_threshold") if (v := rec(config).get(k)) is not None}}
    started = first["started"]
    try:
        voters = tally._merge_reviews(counted)["voter_list"] if first["outcome"] == "answered" else []
        ballots: list = []
        if voters:
            try:
                second = epic_jurors.run(repo, epic, stage="vote", map_text=map_text, voter_list=voters, text_sha256=sha, config=config)
                started += second.get("started", 0)
                ballots = second.get("ballots") or []
                if second["outcome"] == "text_changed":
                    return {**second, "started": started, "posted": False}
            except GateReadError as err:
                if err.error == "text_changed":
                    raise
                # Pass 1 was paid for, so a vote that cannot be held is a failed round and not a free one.
        result = tally._epic_votes({**counted, "ballots": ballots})
    except (tally.InputError, tally.FindingError, tally.MergeInvalid) as err:
        raise GateReadError("tally_refused", f"The round could not be counted: {str(err)[:300]}") from None

    # After a failed round the next one still checks what was open before it, against the same earlier text.
    carry = {**before, "kept": kept} if result["outcome"] == "review_error" else {"kept": result["kept"], "sections": now, "map_sha256": map_sha}
    if epic_jurors._hash(epic_jurors._text_now(repo, epic)[0]) != sha:
        raise GateReadError("text_changed", "the epic's text changed while the jurors ran, so their verdict is void; start a new round")
    made = comment(repo, epic, with_carry(result["report"], carry, "fleet-epic-verdict", parse_epic_verdict))
    return {"outcome": result["outcome"], "kind": result["kind"], "text_sha256": sha, "round": first["round"], "failed_attempts": result["send_backs"], "started": started, "posted": True,
            "kept": [{k: i[k] for k in ("id", "severity", "section", "finding") if k in i} for i in result["kept"]], **({"reason": result["reason"]} if result.get("reason") else {}), **made, **_record(product_id, repo, epic)}


def _record(product_id, repo: str, epic: int) -> dict:
    """The round in the Product Portal, whose Ready check reads it from there. The report on GitHub stands without it."""
    if product_id is None:
        return {"recorded": False, "record_reason": "no product_id was given; call review_record_epic"}
    try:
        portal_record.record(product_id, repo, epic)
        return {"recorded": True}
    except GateReadError as err:
        return {"recorded": False, "record_reason": f"{err.error}: {err.reason}"}
