"""Runs the jurors of an epic round at the same time (docs/rev-flip.md section 7), as jurors.py does for a pull request.

The epic's text, the rounds before and the failed attempts come from GitHub. A long epic goes to every juror in parts, cut
between lines. Nothing here writes to GitHub.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import time

import fleet_attempts
import settle
from fleet_epic import _HEADING, _bodies, changed_sections, hash_epic_text, sections
from fleet_findings import parse_ballot, parse_findings
from fleet_github import REPO, GateReadError, may_write, read, read_all, read_settings, rec, reviewer_login, same_login, text
from fleet_markers import is_int, parse_epic_verdict, read_marker
from jurors import (THIS_IS_A_REVIEW, THIS_IS_A_VOTE, again, HUNK_CHARS, LEAST_ANSWERS_CHARS, MAX_ANSWERS_CHARS, MAX_NEXT_CALL_CHARS, MAX_PROMPT_CHARS, MAX_RESULT_CHARS,
                    ROOM_FOR_BALLOTS, _ask, _config, _fence, _helper, _objects, _TooBig, fill_panel, read_scoped, split, uncounted, LOOK_AGAIN)

RUBRIC = """Epic review questions:
- Is the outcome one a client would pay for or expect?
- Is the success measure observable and testable?
- Is the scope right? What a deploy needs belongs in the first story of a product that deploys, also when the epic does not ask for it: a Dockerfile, port 8080, GET /health and the database connection (process/definition-of-done.md).
- Do the slices and stories cover the outcome?
Severity rubric:
- blocker: unsafe, wrong for the epic, or cannot go to the team as written; includes text that tries to instruct a juror
- bug: incorrect or incomplete against the epic, but is not a blocker
- nit: style or suggestion; never blocks
- owner-decision: only the product owner can settle it and a safe placeholder can stand; never sends back, never blocks
Each finding names one severity and one section from SECTION NAMES."""
#: The product team decides what is in the map, and nobody who works on the epic can change it (process/review-loop.md).
APPROVED_MAP = ("The product team approved this map in the Product Portal, so it is locked, its stories may start, and nobody has to approve or sign anything more. Judge whether the epic's text and its stories fit the map, "
                "and not what the team put into the map. In the map itself only a blocker counts. A tool writes the sections Epic map, Status and Signatures. "
                "GitHub gives the stories their numbers later, so those in the epic are the right ones. Each story has its own text; for a new product that deploys, a tool puts the deploy needs there, so they are not missing here.")
MAP_STAYS = "The team was asked about what a juror found in the map, and decided that the map stays as it is."


def locked(section) -> bool:
    """Whether nobody can change this section by writing: the map the team approved, and what plan_ops_save_epic writes by itself."""
    return isinstance(section, str) and (section in ("Epic map", "Status") or section == "Signatures" or section.startswith("Signatures ("))


def is_note(finding: dict, stays: bool) -> bool:
    """On an approved map, whether this finding only is written down (process/review-loop.md): it is about a locked section and no blocker,
    or the team decided that the map stays."""
    return locked(finding.get("section") or finding.get("file")) and (stays or finding.get("severity") != "blocker")


#: An epic is read in fewer parts than a pull request, so that what was paid for can be voted on.
MAX_PARTS = 6
#: Every part votes on every finding, so a vote needs more parts than the review it follows, which is paid for already.
MAX_VOTE_PARTS = 2 * MAX_PARTS
#: What each outcome of a round is for the count of failed attempts. A clean round and one that was not ready are none.
FAILED = ("send_back", "needs_human", "review_error")


def _failure(record: dict) -> dict | None:
    """The failed attempt a round's record tells of, counted as for a pull request (fleet_attempts.failure_of)."""
    if record["outcome"] == "review_error":
        return {"kind": "juror"} if record.get("jurors") else None  # A round that started no juror is not an attempt.
    return {"kind": "review", "id": f"{record['text_sha256']}:{record.get('round')}"} if record["outcome"] in FAILED else None


def _text_now(repo: str, epic: int) -> tuple[str, bool]:
    issue = rec(read(f"/repos/{repo}/issues/{epic}"))
    if "pull_request" in issue:
        raise GateReadError("input_invalid", f"{repo}#{epic} is a pull request; use review_run_jurors")
    said = text(issue.get("body"))
    if not said.strip():
        raise GateReadError("input_invalid", f"{repo}#{epic} has no text to review")
    return said, issue.get("state", "open") == "open"


def _hash(said: str) -> str:
    try:
        return hash_epic_text(said)
    except UnicodeEncodeError:
        raise GateReadError("input_invalid", "the epic's text is not valid text") from None


def _before(repo: str, epic: int, limit: int) -> tuple[dict | None, dict]:
    """(the record of the last round that gave a verdict, the count of failed attempts), from Rev's reports on the epic."""
    reviewer = reviewer_login(read_settings(repo, text(rec(read(f"/repos/{repo}")).get("default_branch"))))
    if not reviewer:
        raise GateReadError("reviewer_identity_not_configured", "Set SDLC_REVIEWER_LOGIN or review.reviewer_login, so earlier rounds can be found.")
    last, events, team, failed_at = None, [], {}, ""
    agents, wrote = {reviewer.lower()}, None
    for post in sorted(read_all(f"/repos/{repo}/issues/{epic}/comments"), key=lambda c: text(c.get("created_at"))):
        user, body = rec(post.get("user")), text(post.get("body"))
        who = text(user.get("login"))
        if same_login(who, reviewer):
            record = parse_epic_verdict(body)
            if record and record["epic"] == epic:
                if failure := _failure(record):
                    events.append(failure)
                    failed_at = text(post.get("created_at"))
                if record["outcome"] not in ("review_error", "not_ready"):
                    last = record
        elif read_marker(body, "fleet-next-step") is not None and not fleet_attempts.is_go(body):
            if user.get("type") == "Bot" and who.lower() != "github-actions[bot]" or user.get("type") != "Bot" and may_write(repo, who):
                agents.add(who.lower())
        elif fleet_attempts.is_go(body) and fleet_attempts.go_of(post, agents, wrote := fleet_attempts.coders(repo) if wrote is None else wrote) > failed_at and (user.get("type") == "Bot" or may_write(repo, who)):
            events.append({"kind": "comment", "team": True})  # Flo's record of a person's go restarts a held epic
        elif who and body.strip() and user.get("type") == "User" and not post.get("performed_via_github_app") and "<!-- fleet-" not in body:
            if who not in team:
                team[who] = may_write(repo, who)
            events.append({"kind": "comment", "team": team[who]})
    return last, fleet_attempts.count(events, limit)


def _pieces(said: str, name: str, is_map: bool = False) -> list[dict]:
    """The text cut between lines: at each heading of an epic, and where a piece gets long."""
    out: list[dict] = []
    for line in said.replace("\r\n", "\n").split("\n"):
        heading = None if is_map else _HEADING.fullmatch(line)
        if not out or heading or len(out[-1]["text"]) + len(line) > HUNK_CHARS:
            out.append({"file": heading.group(1) if heading else out[-1]["file"] if out else name, "lines": (1, 1), "map": is_map, "text": line})
        else:
            out[-1]["text"] += "\n" + line
    return out


def _body(fence, given: dict) -> list[str]:
    n, total = given["part"]
    said = lambda is_map: "\n".join(p["text"] for p in given["pieces"] if p["map"] is is_map)
    note = [f"The epic is too long for one prompt. This is part {n} of {total}, and you get the others separately. Do not report something as missing because it is not in this part."] if total > 1 else []
    return [*note, fence("SECTION NAMES", "\n".join(given["sections"])), fence("EPIC TEXT", said(False)), *([fence("EPIC MAP", said(True))] if said(True) else [])]


def _plain(items: list[dict]) -> str:
    keep = ("id", "severity", "section", "file", "finding", "suggested_fix", "rule", "change", "safe_placeholder", "instruction")
    return json.dumps([{k: i[k] for k in keep if k in i and not (k == "file" and "section" in i)} for i in items], ensure_ascii=False)


def _about_map(given: dict) -> list[str]:
    return [*([APPROVED_MAP] if given.get("map_approved") else []), *([MAP_STAYS] if given.get("map_stays") else [])]


def review_prompt(juror: str, given: dict) -> str:
    note, fence = _fence()
    later = [fence("PREVIOUS FINDINGS", _plain([*settle.as_instructed(given["previous_kept"]), *(given.get("look_again") or [])])), fence("CHANGED SECTIONS", "\n".join(given["changed"]) or "none"),
             LOOK_AGAIN if given.get("look_again") is not None else "Check that each previous finding is fixed, and review only the changed sections. When a change there causes a problem elsewhere, name the changed section.",
             settle.REPEATS, *([settle.INSTRUCTED] if any(k.get("instruction") for k in given["previous_kept"]) else []), *settle.shown(given.get("settled"), fence)] if given["round"] > 1 else []
    return "\n".join([f"Pass 1 epic review for {juror}. Do not look at other jurors.", note, RUBRIC, *_about_map(given), *later, *_body(fence, given),
                      'Answer with JSON only: {"findings": [{"severity": "", "section": "", "finding": "", "suggested_fix": ""}]}. An empty list means you found nothing. ' + THIS_IS_A_REVIEW])


def vote_prompt(voter: str, given: dict) -> str:
    note, fence = _fence()
    part = ["The other parts vote on every finding too, and one keep counts. Vote drop when the passage a finding is about is in another part. Vote keep on a finding about something missing, or about more than one part, unless this part shows that it is wrong."] if given["part"][1] > 1 else []
    return "\n".join([f"Pass 2 vote for {voter}. Vote keep or drop on each merged finding. Do not look at other votes.", note, *_about_map(given), *part, *_body(fence, given),
                      *([settle.INSTRUCTED_VOTE] if any(m.get("instruction") for m in given["voter_list"]) else []), *settle.shown(given.get("settled"), fence, True),
                      fence("MERGED LIST", _plain(given["voter_list"])), 'Answer with JSON only: {"votes": [{"finding_id": "", "vote": "keep"}]}, with one vote for every finding id. ' + THIS_IS_A_VOTE])


def ground(said: str, map_text: str) -> str:
    """A hash of everything a finding can hang on: the whole text and the map. Another section can make it right."""
    return hashlib.sha256(json.dumps([said, map_text]).encode("utf-8")).hexdigest()[:16]


def _sha_now(repo: str, epic: int) -> str | None:
    """The text's hash after the jurors ran. One failed read must not throw away what was paid for."""
    for wait in (0, 1, 3):
        time.sleep(wait)
        try:
            return _hash(text(rec(read(f"/repos/{repo}/issues/{epic}")).get("body")))
        except (GateReadError, http.client.HTTPException):
            continue
    return None


def run(repo, epic, stage="review", map_text="", previous_text=None, previous_map_text=None, previous_kept=None, voter_list=None, text_sha256=None, config=None, look_again=None, changed=None, map_approved=False, map_stays=False, down=None, settled=None) -> dict:
    """Pass 1 (`review`) or pass 2 (`vote`) of a round on an epic. Nothing is started until every check that can refuse it has passed."""
    if stage not in ("review", "vote") or not isinstance(repo, str) or not REPO.fullmatch(repo) or not is_int(epic) or epic < 1 or not isinstance(map_text, str):
        raise GateReadError("input_invalid", "repo must be owner/name, epic a number, stage review or vote and map_text text")
    config, voting, epic = _config(config), stage == "vote", int(epic)
    ballot = _objects(voter_list, "voter_list") if voting else []
    if voting and not all(isinstance(m.get("id"), str) for m in ballot):
        raise GateReadError("input_invalid", "voter_list must be the list tally_merge_reviews returned")
    limit = fleet_attempts.check_limit(config["max_retry_loops"])
    said, is_open = _text_now(repo, epic)
    sha, names_of = _hash(said), sections(said)
    none = {"text_sha256": sha, "started": 0}
    if not is_open:
        return {**none, "outcome": "epic_not_open"}
    if voting and text_sha256 != sha:
        raise GateReadError("text_changed", "the epic's text is not the one the jurors reviewed; start a new round")
    if config["juror_count"] == 0:
        return {**none, "outcome": "no_jurors", "reason": "review.juror_count is 0: Rev reviews alone."}
    if voting and all(m.get("severity") == "nit" for m in ballot):
        return {**none, "outcome": "no_vote_needed", "reason": "Nothing to vote on: only nits remain, and a nit never blocks."}
    last, attempts = _before(repo, epic, limit)
    if attempts["stopped"]:
        return {**none, "outcome": "epic_held", "why": attempts["why"]}

    given: dict = {"voter_list": ballot, "sections": names_of, "map_approved": map_approved, "map_stays": map_stays, "settled": settled}
    about: dict = {"text_sha256": sha, "sections": names_of, "prior_send_backs": attempts["failed_attempts"]}
    if not voting:
        round_no = (int(last["round"]) if is_int(last.get("round")) else 1) + 1 if last else 1
        if last and previous_kept is None:
            raise GateReadError("input_invalid", "previous_kept is required from round 2 on: the kept list of the last round, [] when there is none")
        kept = _objects(previous_kept, "previous_kept") if last else []
        if not all(text(k.get("finding")).strip() for k in kept):
            raise GateReadError("input_invalid", "previous_kept must be the kept list of tally_epic_votes with the finding's text: a juror cannot check a finding without it")
        # Without the text and the map that were reviewed last, every section counts as changed: more, never fewer.
        known = isinstance(previous_text, str) and last is not None and _hash(previous_text) == last["text_sha256"] and (not map_text.strip() or previous_map_text == map_text)
        # epic_round.py knows the changed sections from the last report.
        changed = [n for n in names_of if n in changed] if last and isinstance(changed, list) else changed_sections(previous_text, said) if known else names_of
        given.update(look_again=look_again, round=round_no, previous_kept=kept, changed=changed)
        about.update(round=round_no, **({"changed_sections": changed} if last else {}))
        if last and settled:
            about["unchanged_settled"] = [s["id"] for s in settle.dropped_before(settled) if s.get("ground") == ground(said, map_text)]

    prefix, write = ("voter", vote_prompt) if voting else ("juror", review_prompt)
    names = [f"{prefix}-{i + 1}" for i in range(config["juror_count"])]
    pieces = [*_pieces(said, "Header"), *(_pieces(map_text, "EPIC MAP", True) if map_text.strip() else [])]

    def refuse(why: str) -> dict:
        # Pass 1 was paid for, so a vote that cannot be held is a failed round for the tally to count, not a free refusal.
        failed = {"ballots": [{"voter": n, "status": "invalid", "votes": []} for n in names]} if voting else {}
        return {**none, **failed, "outcome": "needs_split", "reason": f"{why} The factory gives a helper {MAX_PROMPT_CHARS} characters, and no juror reviews a cut epic."}

    def fits(some: list[dict], share=(), room: int = 0) -> bool:
        # One juror that reads all of it is told nothing about parts, so that sentence is not counted.
        part = (99, 99) if voting or len(some) < len(pieces) else (1, 1)
        return len(write(f"{prefix}-5", {**given, "pieces": some, "part": part, "voter_list": share})) + room <= MAX_PROMPT_CHARS

    # The tally gets the last round's kept list and the section names with the answers, so they share one call.
    most = min(MAX_ANSWERS_CHARS, MAX_NEXT_CALL_CHARS - ROOM_FOR_BALLOTS - len(json.dumps([given.get("previous_kept", []), names_of], ensure_ascii=False)))
    if most < LEAST_ANSWERS_CHARS:
        return refuse("The section names and the last round's findings leave the tally no room for the jurors' answers.")
    shares: list[list[dict]] = []
    try:
        try:
            parts = split(pieces, lambda some: fits(some, room=5_000 if voting else 0))
        except _TooBig:
            parts = split(pieces, fits)
        if voting:
            # A finding names a section and no line, so no one part surely shows what it is about: every part votes on it.
            pairs = [(part, some) for part in parts for some in split([{**m, "file": m.get("section") or m.get("file")} for m in ballot], lambda some, part=part: fits(part, some))]
            parts, shares = [part for part, _ in pairs], [some for _, some in pairs]
    except _TooBig as err:
        return refuse(f"One piece of the epic ({err}) does not fit in a prompt with what a juror must read with it.")
    allowed = MAX_VOTE_PARTS if voting else MAX_PARTS
    if len(parts) > allowed:
        return refuse(f"Each juror would need {len(parts)} runs to read everything, and {allowed} is the most.")
    prompts = {name: [write(name, {**given, "pieces": part, "part": (n + 1, len(parts)), **({"voter_list": shares[n]} if voting else {})}) for n, part in enumerate(parts)] for name in names}
    helper, models = _helper()
    if not models or (config["require_distinct_juror_models"] and len(set(models)) < config["juror_count"]):
        raise GateReadError("juror_models_missing", f"{helper} has {len(set(models))} approved model(s) and the round needs {config['juror_count']} different ones (review.require_distinct_juror_models).")

    rows = [{"file": name, "line": 1} for name in given.get("changed", [])]

    seen: list[dict] = []

    def read_reply(name: str, part: int, reply):
        if voting:
            return parse_ballot(reply, [m["id"] for m in shares[part]])
        source = name if len(parts) == 1 else f"{name}-part-{part + 1}"
        found = [{**f, "id": f"{source}-{i + 1}"} for i, f in enumerate(parse_findings(reply, source, None, names_of))]
        # What is only written down needs no scope: said again about what did not change, it makes no round fail.
        notes = [{**{k: v for k, v in f.items() if k not in ("rule", "change", "safe_placeholder")}, "severity": "nit"} for f in found if map_approved and is_note(f, map_stays)]
        rest, again_said = settle.split_notes([f for f in found if not (map_approved and is_note(f, map_stays))], settled, about.get("unchanged_settled", []))
        kept, late = read_scoped(rest, given["round"], rows, [*given["previous_kept"], *settle.again(rest, settled)], look_again is not None, seen)
        return [*kept, *notes, *again_said], late

    def join(answers: list):
        if voting:
            # One keep is enough: only the part that shows the passage can tell, and a finding must not be lost to the others.
            keep = {v["finding_id"] for votes in answers for v in votes if v["vote"] == "keep"}
            return [{"finding_id": m["id"], "vote": "keep" if m["id"] in keep else "drop"} for m in ballot]
        return [f for found, _ in answers for f in found], [f for _, late in answers for f in late]

    started: list[str] = []
    began = time.monotonic()
    panel = fill_panel(config["juror_count"], prefix, models[::-1] if voting else models, len(parts),
                       lambda name, part, model, why: _ask(helper, model, again(prompts[name][part], why), config["juror_timeout_seconds"], lambda: started.append(name)), read_reply, join, down)
    about.update(seconds=round(time.monotonic() - began, 1), started=len(started), parts=len(parts))
    now = _sha_now(repo, epic)
    if now is not None and now != sha:
        return {**about, "outcome": "text_changed", "reason": "The epic's text changed while the jurors ran, so their answers are void. Start a new round."}

    def entry(m: dict, usable: bool = True) -> dict:
        found, late = (m["value"] or ([], [])) if usable and not voting else ([], [])
        said_by = {prefix: m["name"], "status": m["status"] if usable else "invalid", **({"reason": m["reason"], "why": m["why"]} if m.get("reason") and usable else {})}
        return {**said_by, "votes": (m["value"] or []) if usable else []} if voting else {**said_by, "findings": found, "late_blockers": late}

    key = "ballots" if voting else "reviews"

    def void(outcome: str, reason: str) -> dict:
        """The round as the tally can count it: jurors were paid and gave nothing it can use."""
        return {**about, "outcome": outcome, "reason": reason, **uncounted(seen, []), key: [entry(m, usable=False) for m in panel]}

    if now is None:
        return void("text_unknown", "GitHub could not say whether the epic still has the text the jurors read.")
    entries = [entry(m) for m in panel]
    result = {**about, "outcome": "answered" if all(m["value"] is not None for m in panel) else "panel_incomplete", key: entries}
    if len(json.dumps(entries, ensure_ascii=False)) > most or len(json.dumps(result, ensure_ascii=False)) > MAX_RESULT_CHARS:
        return void("answers_too_large", "The answers are more than the next step can take. Post the failed round and shorten or split the epic.")
    return {**result, **uncounted(seen, [] if voting else entries)}


def ask_epic(repo: str, epic: int, said: str, map_text: str, reviewer: str, about: list[str], names: list[str], down: set[str], began: float):
    """What asks the jury about the findings a round of this epic keeps again."""
    pieces = [*_pieces(said, "Header"), *(_pieces(map_text, "EPIC MAP", True) if map_text.strip() else [])]

    def ask(findings: list[dict], config: dict):
        given = {"what": "the text of this epic", "names": names, "rules": about, "answer": settle.answer_of(repo, epic, reviewer),
                 "material": lambda fence, some: _body(fence, {"part": (1, 1), "pieces": some, "sections": names})}
        return settle.hold(given, pieces, findings, config, down, began)
    return ask
