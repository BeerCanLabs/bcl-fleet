"""One review round on an epic from start to finish, in one call, as review_round.py does for a pull request.

The epic's text and its map are read from GitHub. The report keeps what the next round needs: what is still open, and a hash of each
section, so that round knows what changed since.
"""
from __future__ import annotations

import hashlib
import json
import time

import epic_jurors
import portal_record
import tally
from fleet_epic import _bodies, sections
from fleet_github import REPO, GateReadError, read, read_all, read_file, read_settings, rec, reviewer_login, same_login, segment, text
from fleet_markers import is_int, parse_epic_verdict
from fleet_write import comment
from review_round import with_carry
from round_tally import late_as_kept, late_list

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


def _changed(before: dict, sha: str, now: dict, same_map: bool, names: list[str]) -> list[str]:
    """The sections to look at: more when in doubt, never fewer. A section that is gone cannot be named, so then it is every one."""
    was = rec(before.get("sections"))
    if not was or not same_map or set(was) - set(now):
        return names
    changed = [n for n in names if was.get(n) != now.get(n)]
    # Another text with the same sections: moved, or changed where no section shows it.
    return changed if changed or before.get("text_sha256") == sha else names


def _still(repo: str, epic: int, sha: str) -> str | None:
    """Why the verdict may not be posted any more. One failed read must not throw away what was paid for, and a report names the text
    it is about, so when GitHub cannot say it is posted."""
    for wait in (0, 1, 3):
        time.sleep(wait)
        try:
            said, is_open = epic_jurors._text_now(repo, epic)
            return "text_changed" if epic_jurors._hash(said) != sha else None if is_open else "epic_not_open"
        except GateReadError as err:
            if err.error == "input_invalid":
                return "text_changed"
    return None


def _short(kept: list[dict], room: int = 9_000) -> list[dict]:
    """What the next jurors check, with less text on each when it is much: every one stays, and the epic still fits in a prompt."""
    for most in (None, 400, 150, 50):
        said = kept if most is None else [{**{k: v for k, v in f.items() if k != "suggested_fix"}, "finding": tally._cut(text(f.get("finding")), most)} for f in kept]
        if len(json.dumps(said, ensure_ascii=False)) <= room:
            break
    return said


def _held(repo: str, epic: int, reviewer: str) -> list[dict]:
    """The records of the rounds Rev held on this epic, oldest first."""
    posts = sorted((c for c in read_all(f"/repos/{repo}/issues/{epic}/comments") if same_login(text(rec(c.get("user")).get("login")), reviewer)), key=lambda c: text(c.get("created_at")))
    return [r for r in (parse_epic_verdict(text(c.get("body"))) for c in posts) if r and r["epic"] == epic and r["outcome"] in (*VERDICTS, "review_error")]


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
    held = _held(repo, epic, reviewer)
    last = portal_record.the_verdict(held)
    before = rec(last.get("carry"))
    same_map = before.get("map_sha256") == map_sha
    if last.get("text_sha256") == sha and last["outcome"] in ("pass_to_approval", "send_back") and (same_map or not before):
        return {**none, "outcome": last["outcome"], "already_reviewed": True, "round": last.get("round"), **_record(product_id, repo, epic, last["outcome"], sha)}

    # A report from before this tool has the places only; the jurors read what was wrong there in the report.
    kept = before.get("kept") if before else [{**k, "finding": "Kept in the last round; its report says what is wrong here."} for k in map(rec, last.get("kept") or [])]
    kept = [rec(k) for k in kept] if isinstance(kept, list) else []
    now = _hashes(said)
    changed = _changed(before, sha, now, same_map, sections(said))
    # A question about a section whose own text changed since may be answered there. A new map alone answers none.
    questions = [q for q in map(rec, before.get("open_questions") or []) if isinstance(q.get("file"), str) and rec(before.get("sections")).get(q["file"]) == now.get(q["file"], "")]
    first = epic_jurors.run(repo, epic, map_text=map_text, previous_kept=kept, changed=changed, config=config)
    if "reviews" not in first:
        return {**first, "posted": False}
    counted = {"epic": epic, "text_sha256": sha, "sections": first["sections"], "round": first["round"], "config_version": int(config_version), "prior_send_backs": first["prior_send_backs"],
               "reviews": first["reviews"], "prior_open_questions": questions, "config": {k: v for k in ("juror_count", "max_retry_loops", "keep_threshold") if (v := rec(config).get(k)) is not None}}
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
    # A blocker found late in it is open too. No juror would look there again, because its section did not change.
    late = [{k: v for k, v in f.items() if k in ("id", "severity", "file", "line", "section", "rule", "change", "finding", "suggested_fix")} for f in late_as_kept(first.get("late_found") or late_list(first["reviews"], sha))]
    late = [f for f in late if not any((f.get("section"), f["finding"]) == (k.get("section"), k.get("finding")) for k in kept)]
    carry = {**before, "kept": _short([*kept, *late])} if result["outcome"] == "review_error" else {
        "kept": result["kept"], "open_questions": [{k: v for k, v in q.items() if k != "line"} for q in result["open_questions"]], "text_sha256": sha, "sections": now, "map_sha256": map_sha}
    void = _still(repo, epic, sha)
    if void:
        return {**none, "outcome": void, "started": started, "reason": "The epic changed while the jurors ran, so their verdict is void."}
    # Another run may have finished this round meanwhile. Its verdict stands, unless this one kept what that one let pass.
    try:
        meanwhile = [r for r in _held(repo, epic, reviewer)[len(held):] if r["text_sha256"] == sha and r["outcome"] in VERDICTS]
    except GateReadError:
        meanwhile = []
    if meanwhile and (result["outcome"] in ("pass_to_approval", "review_error") or meanwhile[-1]["outcome"] != "pass_to_approval"):
        other = meanwhile[-1]
        return {**none, "outcome": other["outcome"], "already_reviewed": True, "round": other.get("round"), "started": started, **_record(product_id, repo, epic, other["outcome"], sha)}
    made = comment(repo, epic, with_carry(result["report"], carry, "fleet-epic-verdict", parse_epic_verdict))
    return {"outcome": result["outcome"], "kind": result["kind"], "text_sha256": sha, "round": first["round"], "failed_attempts": result["send_backs"], "started": started, "posted": True, "map": bool(map_text),
            "open_questions": [{k: q[k] for k in ("file", "finding", "safe_placeholder") if k in q} for q in result["open_questions"]],
            "kept": [{k: i[k] for k in ("id", "severity", "section", "finding") if k in i} for i in result["kept"]], **({"reason": result["reason"]} if result.get("reason") else {}), **made, **_record(product_id, repo, epic, result["outcome"], sha)}


def _record(product_id, repo: str, epic: int, outcome: str, sha: str) -> dict:
    """The round in the Product Portal, whose Ready check reads it from there. The report on GitHub stands without it."""
    if product_id is None:
        return {"recorded": False, "record_reason": "no product_id was given; call review_record_epic"}
    try:
        made = portal_record.record(product_id, repo, epic)
        if (made["outcome"], made["text_sha256"]) != (outcome, sha):
            # It takes the latest report GitHub shows, and that was not this one yet.
            return {"recorded": False, "record_reason": f"the portal has the round before this one ({made['outcome']}); call review_record_epic again in a moment"}
        return {"recorded": True}
    except GateReadError as err:
        return {"recorded": False, "record_reason": f"{err.error}: {err.reason}"}
