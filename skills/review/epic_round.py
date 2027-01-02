"""One review round on an epic from start to finish, in one call, as review_round.py does for a pull request.

The epic's text and its map are read from GitHub. The report keeps what the next round needs: what is still open, and a hash of each
section, so that round knows what changed since.
"""
from __future__ import annotations

import hashlib
import json
import re
import time

import epic_jurors
import portal_record
import settle
import tally
from fleet_epic import _bodies, sections
from fleet_github import REPO, GateReadError, may_write, read, read_all, read_file, read_settings, rec, reviewer_login, same_login, segment, text
from fleet_markers import is_int, parse_epic_verdict, read_marker
from fleet_write import comment
from review_round import by_app, with_carry
from round_tally import late_hints

VERDICTS = ("pass_to_approval", "send_back", "needs_human")
#: A person's answer to a blocker in the approved map, as Flo asks for it. A quoted line is Flo's own.
MAP_STAYS = re.compile(r"^[\s\"'*“]*the map stays( as it is)?[\"'*”]*\s*([.,;:!]|$)", re.I | re.M)


def _hashes(said: str) -> dict:
    return {name: hashlib.sha256(body.encode("utf-8")).hexdigest()[:16] for name, body in _bodies(said).items()}


def _map(repo: str, epic: int, default: str) -> str:
    """The epic's map on the default branch, or nothing when there is none yet."""
    for kind in ("json", "yaml"):
        said = read_file(f"/repos/{repo}/contents/docs/epic-maps/epic-{epic}.{kind}?ref={segment(default)}")
        if said is not None:
            return said
    return ""


def _approved(repo: str, epic: int, map_text: str) -> bool:
    """Whether the map on the default branch is the one the team approved in the Product Portal. Flo's tool asks the portal and then says so on
    the epic, with the hash of the file; the last map shown there decides. She also wrote down which map of the portal it is."""
    marks = [(rec(c.get("user")), text(c.get("body"))) for c in map(rec, read_all(f"/repos/{repo}/issues/{epic}/comments")) if by_app(c.get("user"))]
    shown = [(user, said, mark) for user, said in marks if (mark := read_marker(said, "fleet-epic-map-shown")) and mark.get("epic") == epic]
    if not map_text or not shown or shown[-1][2].get("sha256") != hashlib.sha256(map_text.encode("utf-8")).hexdigest():
        return False
    flo, said, _ = shown[-1]
    named = [text(rec(mark.get("portal")).get("map")) for user, body in marks if same_login(text(user.get("login")), text(flo.get("login"))) and (mark := read_marker(body, "fleet-epic-map")) and mark.get("epic") == epic]
    first = said.replace("\r\n", "\n").partition("\n\n")[0]  # below it stand the words of the map itself
    return any(name and f"The team approved it in the Product Portal as `{name}`" in first for name in named)


def _as_approved(map_text: str) -> str:
    """The map as the jurors read it. The file keeps the approval field it was drawn with, and the approval itself is in the portal. It is drawn
    before its stories have issues, so a story number in it may be no issue of this repo: a juror who compares it with the epic's list finds a
    difference that nobody can put right."""
    try:
        data = json.loads(map_text)
    except (ValueError, RecursionError):
        return map_text
    if not isinstance(data, dict):
        return map_text
    shown = {k: v for k, v in data.items() if k != "stories"}
    if isinstance(data.get("demos"), list):
        shown["demos"] = [{k: v for k, v in d.items() if k != "stories"} if isinstance(d, dict) else d for d in data["demos"]]
    return json.dumps({**shown, "approval": {**rec(data.get("approval")), "state": "approved"}}, ensure_ascii=False, indent=2)


def _stays(repo: str, epic: int, reviewer: str) -> bool:
    """Whether the team answered Rev's last report that the map stays as it is. Then nothing in the map holds the epic any more."""
    said = False
    for c in sorted(map(rec, read_all(f"/repos/{repo}/issues/{epic}/comments")), key=lambda c: text(c.get("created_at"))):
        user, body = rec(c.get("user")), text(c.get("body"))
        # Another map needs another answer. A round that failed gave no verdict, so the answer still stands.
        if by_app(user) and read_marker(body, "fleet-epic-map-shown") or same_login(text(user.get("login")), reviewer) and rec(parse_epic_verdict(body)).get("outcome") in VERDICTS:
            said = False
        elif MAP_STAYS.search(body) and user.get("type") == "User" and not c.get("performed_via_github_app") and "<!-- fleet-" not in body:
            said = said or may_write(repo, text(user.get("login")))
    return said


def _changed(before: dict, now: dict, same_map: bool, names: list[str]) -> list[str]:
    """The sections to look at: more when in doubt, never fewer. A section that is gone cannot be named, so then it is every one."""
    was = rec(before.get("sections"))
    if not was or not same_map or set(was) - set(now):
        return names
    changed = [n for n in names if was.get(n) != now.get(n)]
    # The same sections: the text moved, or changed where no section shows it, or this very text is judged again.
    return changed or names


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
        raise GateReadError("reviewer_identity_not_configured", "Set SDLC_REVIEWER_LOGIN or review.reviewer_login, so the rounds of this epic can be found.")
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
    approved = _approved(repo, epic, map_text)
    stays = approved and ((same_map and before.get("map_stays") is True) or _stays(repo, epic, reviewer))
    # A round that did not ask whether the map is approved, or whose blocker the team answered, is held again.
    knew = last.get("outcome") == "pass_to_approval" or not (before or approved) or ("map_approved" in before and (not approved or (before["map_approved"] is True and (not stays or before.get("map_stays") is True))))
    # One that sent an approved map's epic back while its jurors still compared the map's story numbers may have done so over those alone.
    knew = knew and (last.get("outcome") == "pass_to_approval" or not approved or before.get("map_numbers") == "hidden")
    if last.get("text_sha256") == sha and last["outcome"] in ("pass_to_approval", "send_back") and (same_map or not before) and knew:
        return {**none, "outcome": last["outcome"], "already_reviewed": True, "round": last.get("round"), **_record(product_id, repo, epic, last["outcome"], sha)}

    # A report from before this tool has the places only; the jurors read what was wrong there in the report.
    kept = before.get("kept") if before else [{**k, "finding": "Kept in the last round; its report says what is wrong here."} for k in map(rec, last.get("kept") or [])]
    kept = [rec(k) for k in kept] if isinstance(kept, list) else []
    if approved:
        kept = [k for k in kept if not epic_jurors.is_note(k, stays)]
        map_text = _as_approved(map_text)
    now = _hashes(said)
    changed = _changed(before, now, same_map, sections(said))
    # A question about a section whose own text changed since may be answered there. A new map alone answers none.
    questions = [q for q in map(rec, before.get("open_questions") or []) if isinstance(q.get("file"), str) and rec(before.get("sections")).get(q["file"]) == now.get(q["file"], "")]
    # A failed round found a blocker in a section that did not change, and no juror would look there again.
    everything = before.get("everything") is True
    hints = [f for f in map(rec, before.get("late_seen") or []) if text(f.get("finding")).strip()] if isinstance(before.get("late_seen"), list) else []
    settled = [s for s in map(rec, before.get("settled") or []) if s.get("id")] if isinstance(before.get("settled"), list) else []
    began = time.monotonic()
    down: set[str] = set()  # a model whose run fails in pass 1 is not asked first in pass 2
    first = epic_jurors.run(repo, epic, map_text=map_text, previous_kept=kept, changed=changed, config=config, look_again=hints if everything else None, map_approved=approved, map_stays=stays, down=down, settled=settled)
    if everything and hints and first["outcome"] == "needs_split":  # nobody was started, and the hints are not needed
        first = epic_jurors.run(repo, epic, map_text=map_text, previous_kept=kept, changed=changed, config=config, look_again=[], map_approved=approved, map_stays=stays, down=down, settled=settled)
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
                second = epic_jurors.run(repo, epic, stage="vote", map_text=map_text, voter_list=settle.with_instructions(voters, kept), text_sha256=sha, config=config, map_approved=approved, map_stays=stays, down=down, settled=settled)
                started += second.get("started", 0)
                ballots = second.get("ballots") or []
                if second["outcome"] == "text_changed":
                    return {**second, "started": started, "posted": False}
            except GateReadError as err:
                if err.error == "text_changed":
                    raise
                # Pass 1 was paid for, so a vote that cannot be held is a failed round and not a free one.
        result = tally._epic_votes({**counted, "ballots": ballots})
        # What the team approved in the map is for the team to answer, so no vote settles it.
        back = settle.run(result, kept, settled, first.get("unchanged_settled", []), bool(last) and (before.get("text_sha256") or last.get("text_sha256")) != sha, first["round"], config,
                          lambda f: not (approved and epic_jurors.locked(f.get("section"))), epic_jurors.ask_epic(repo, epic, said, map_text, reviewer, epic_jurors._about_map({"map_approved": approved, "map_stays": stays}), first["sections"], down, began),
                          lambda: epic_jurors.ground(said, map_text))
        started += back["started"]
        if back["dropped"]:
            result = tally._epic_votes({**counted, "ballots": ballots}, back["dropped"])
        result = {**result, "kept": settle.instruct(result["kept"], back["kept"]), "report": settle.into_report(result["report"], back["lines"])}
    except (tally.InputError, tally.FindingError, tally.MergeInvalid) as err:
        raise GateReadError("tally_refused", f"The round could not be counted: {str(err)[:300]}") from None

    # After a failed round the next one still checks what was open before it, against the same earlier text.
    named = [f for r in first["reviews"] for f in r["late_blockers"]]
    late = late_hints([*(first.get("late_seen") or []), *named]) or hints
    carry = {**before, "kept": kept, **({"everything": True, "late_seen": late} if named or "late_seen" in first or everything else {})} if result["outcome"] == "review_error" else {
        "kept": result["kept"], "open_questions": [{k: v for k, v in q.items() if k != "line"} for q in result["open_questions"]], "text_sha256": sha, "sections": now, "map_sha256": map_sha, "map_approved": approved, **({"map_numbers": "hidden"} if approved else {}), **({"map_stays": True} if stays else {}), **({"settled": back["settled"]} if back["settled"] else {})}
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
            "kept": [{k: i[k] for k in ("id", "severity", "section", "finding", "instruction") if k in i} for i in result["kept"]], **({"settled": back["settled"]} if back["settled"] else {}), **({"reason": result["reason"]} if result.get("reason") else {}), **made, **_record(product_id, repo, epic, result["outcome"], sha)}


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
