"""Merge juror findings, tally the votes and write the round report with its verdict record.

Python twin of skills/tally/src/merge.ts and tally.ts and skills/review/src/report.ts. Parity is checked on the same
inputs by skills/review/test/python-parity.test.ts.
"""
from __future__ import annotations

import hashlib
import json
import re

from fleet_findings import SEVERITY_RANK
from fleet_markers import format_marker, one_line, redact, with_marker


#: Why a juror's answer could not be used, in the fleet's own words: nothing of a reply is ever in them.
WHY = {
    "timeout": "it did not answer in time",
    "failed": "its run failed",
    "not_json": "it was not JSON",
    "votes_in_review": "it held votes, and this is a review that asks for findings",
    "findings_in_vote": "it held findings, and this is a vote that asks for votes",
    "no_findings_list": "it held no list of findings",
    "no_votes_list": "it held no list of votes",
    "entry": "an entry in its list was not an object",
    "severity": "a finding did not name one severity from the rubric",
    "section": "a finding did not name one of the section names",
    "place": "a finding did not name a file and a line",
    "text": "a finding had no text",
    "file": "a finding named a file the pull request does not change",
    "scope": "a finding below a blocker was about something this round does not review",
    "vote_shape": "a vote did not hold a finding_id and keep or drop",
    "settle_shape": "a vote did not hold a finding_id, one of the three answers and, with right, an instruction",
    "vote_unknown": "a vote named a finding that is not in the list",
    "vote_count": "it did not hold exactly one vote for every finding id",
    "other": "it could not be read",
}


class MergeInvalid(ValueError):
    pass


def with_unique_ids(reviews: list[dict]) -> list[dict]:
    ids = [f["id"] for r in reviews for f in r["findings"]]
    reused = {i for i in ids if ids.count(i) > 1}
    if not reused:
        return reviews
    taken = set(ids)

    def rename(juror: str, fid: str) -> str:
        name, n = f"{juror}:{fid}", 2
        while name in taken:
            name, n = f"{juror}:{fid}#{n}", n + 1
        taken.add(name)
        return name

    return [{**r, "findings": [{**f, "id": rename(r["juror"], f["id"])} if f["id"] in reused else f for f in r["findings"]]} for r in reviews]


def _normalize(text: str) -> str:
    return one_line(text.lower())


def _same_text(a: str, b: str) -> bool:
    short, long = (a, b) if len(a) <= len(b) else (b, a)
    return short == long or (len(short.split(" ")) >= 3 and short in long)


def _differ(a, b) -> bool:
    return a is not None and b is not None and _normalize(a) != _normalize(b)


def _similar(a: dict, b: dict) -> bool:
    if a["file"] != b["file"] or abs(a["line"] - b["line"]) > 5:
        return False
    if _differ(a.get("rule"), b.get("rule")) or _differ(a.get("change"), b.get("change")):
        return False
    if (a["severity"] == "owner-decision") != (b["severity"] == "owner-decision"):
        return False
    return _same_text(_normalize(a["finding"]), _normalize(b["finding"]))


def _cluster(sources: list[dict]) -> list[list[str]]:
    groups: list[list[dict]] = []
    for src in sources:
        for group in groups:
            if all(_similar(src, other) for other in group):
                group.append(src)
                break
        else:
            groups.append([src])
    return [[s["id"] for s in g] for g in groups]


def _validate(sources: list[dict], groups) -> None:
    expected = [s["id"] for s in sources]
    if not isinstance(groups, list) or any(not isinstance(g, list) or any(not isinstance(i, str) for i in g) for g in groups):
        raise MergeInvalid("groups must be lists of source finding ids")
    seen: set[str] = set()
    for group in groups:
        if not group:
            raise MergeInvalid("merged finding lacks a source")
        for fid in group:
            if fid not in expected:
                raise MergeInvalid(f"merged finding invents source {fid}")
            if fid in seen:
                raise MergeInvalid(f"finding {fid} placed in two merged findings")
            seen.add(fid)
    for fid in expected:
        if fid not in seen:
            raise MergeInvalid(f"finding {fid} dropped from the merged list")


def _place(f: dict) -> str:
    return f"section {f['section']}" if f.get("section") else f"{f['file']}:{f['line']}"


def _join(members: list[dict], key: str) -> str | None:
    seen: set[str] = set()
    parts: list[str] = []
    for m in members:
        text = m.get(key)
        if text is None or _normalize(text) in seen:
            continue
        seen.add(_normalize(text))
        parts.append(f"Also at {_place(m)}: {text}" if parts else text)
    return "\n".join(parts) if parts else None


def merge(reviews: list[dict], groups=None) -> list[dict]:
    sources = [{**f, "juror": r["juror"]} for r in with_unique_ids(reviews) for f in r["findings"]]
    if groups is None:
        groups = _cluster(sources)
    _validate(sources, groups)
    by_id = {s["id"]: s for s in sources}
    merged = []
    for i, ids in enumerate(groups):
        members = [by_id[fid] for fid in ids]
        ranked = sorted(members, key=lambda m: -SEVERITY_RANK[m["severity"]])
        lead = ranked[0]
        ruled = next((m for m in ranked if m.get("rule") is not None), None) \
            or next((m for m in ranked if m.get("change") is not None or m.get("safe_placeholder") is not None), lead)
        for m in members:
            if ruled.get("rule") is not None and m.get("rule") is not None and not _differ(m["rule"], ruled["rule"]) and _differ(m.get("change"), ruled.get("change")):
                raise MergeInvalid(f"findings {ruled['id']} and {m['id']} ask for different changes under one rule")
        item = {
            "id": f"m{i + 1}", "severity": lead["severity"], "file": lead["file"], "line": lead["line"],
            "finding": _join(ranked, "finding"), "suggested_fix": _join(ranked, "suggested_fix"),
            "rule": ruled.get("rule"), "change": ruled.get("change"), "safe_placeholder": ruled.get("safe_placeholder"),
            "source_ids": ids, "raised_by": list(dict.fromkeys(m["juror"] for m in members)), "section": lead.get("section"),
            "repeats": next((m["repeats"] for m in ranked if m.get("repeats")), None),
        }
        merged.append({k: v for k, v in item.items() if v is not None})
    return merged


def needs_vote(merged: list[dict]) -> bool:
    """A nit never blocks, so a list of nits alone is not voted on (process/quality-dial.md, step 4)."""
    return any(m["severity"] != "nit" for m in merged)


def voter_list(merged: list[dict]) -> list[dict]:
    return [{k: v for k, v in m.items() if k not in ("source_ids", "raised_by", "kept_by", "late")} for m in merged]


_OPPOSITES = {frozenset(pair) for pair in (
    ("require-auth", "allow-unauthenticated"), ("enable", "disable"), ("add", "remove"), ("true", "false"),
    ("on", "off"), ("open", "close"), ("allow", "deny"), ("require", "omit"))}


def _token(value: str) -> str:
    return re.sub(r"[\s_]+", "-", value.strip().lower())


def _contradicts(a: dict, b: dict) -> bool:
    """Same file and rule, opposite change. Twin of contradicts in portal/src/review/loop.ts."""
    if a["file"] != b["file"] or not a.get("rule") or a["rule"] != b.get("rule"):
        return False
    x, y = (_token(f["change"] if f.get("change") is not None else f.get("suggested_fix") or "") for f in (a, b))
    return bool(x and y) and (frozenset((x, y)) in _OPPOSITES or x == f"not-{y}" or y == f"not-{x}")


def _placeholder(finding: dict, prior: dict | None = None) -> str:
    named = finding["safe_placeholder"] if finding.get("safe_placeholder") is not None else (prior or {}).get("safe_placeholder")
    if named and named.strip():
        return named.strip()
    change = _token(finding.get("change") or "")
    if change in ("require-auth", "allow-unauthenticated"):
        return "require-auth"
    return "false" if change in ("true", "false") else "TBD"


def last_attempt(config: dict, prior_send_backs: int) -> bool:
    """Whether one more failure stops the story. `prior_send_backs` is its failed attempts so far, of every kind."""
    return prior_send_backs + 1 >= config["max_retry_loops"]


def late_needs_vote(config: dict, prior_send_backs: int) -> bool:
    """On the last attempt a kept blocker closes the pull request, so the jury votes on one found late."""
    return last_attempt(config, prior_send_backs)


def tally(merged: list[dict], ballots: list[dict], config: dict, prior_send_backs: int, previous_kept=(), prior_open_questions=(), changed_files=None, dropped=()) -> dict:
    """`merged` gets kept_by, and open_question where a finding waits for the owner (process/review-loop.md).

    Every ballot given counts; the caller has checked that the panel is full. A blocker found late sends
    the pull request back without a vote, but closes it only when the jury keeps it (process/severity-rubric.md).
    What is kept on a file the pull request no longer changes is never a question about an earlier finding: Cody took
    the file back, so the opposite of what was asked there can be right. `dropped` are the ids of findings that came back and that a
    vote of their own did not uphold (skills/review/settle.py).
    """
    kept = []

    def ask(m: dict, why: str, prior: dict | None = None) -> None:
        m["safe_placeholder"] = _placeholder(m, prior)
        m["open_question"] = why

    for m in merged:
        m["kept_by"] = [b["voter"] for b in ballots if any(v["finding_id"] == m["id"] and v["vote"] == "keep" for v in b["votes"])]
        if m["severity"] in ("blocker", "bug") and ((m.get("late") and not late_needs_vote(config, prior_send_backs)) or len(m["kept_by"]) >= max(1, min(config["keep_threshold"][m["severity"]], len(ballots)))):
            here = changed_files is None or m["file"] in changed_files
            prior = next((p for p in previous_kept if _contradicts(p, m)), None) if here else None
            if here and any(q.get("rule") and q["file"] == m["file"] and q["rule"] == m.get("rule") for q in prior_open_questions):
                ask(m, "already-open")
            elif prior:
                ask(m, "contradiction", prior)
            elif m["id"] in dropped and not m.get("late"):
                m["settled"] = True
            else:
                kept.append(m)
        elif m["severity"] == "owner-decision" and m["kept_by"]:
            ask(m, "owner-decision")
    questions = [m for m in merged if "open_question" in m]
    if not kept:
        outcome, send_backs = "approve", prior_send_backs
    else:
        # The last of max_retry_loops failed attempts closes it: process/tunables.md, process/workflow.md step 12.
        outcome, send_backs = "close_rethink" if last_attempt(config, prior_send_backs) else "send_back", prior_send_backs + 1
    return {"outcome": outcome, "kept": kept, "open_questions": questions, "send_backs": send_backs}


def late_id(f: dict) -> str:
    """The same blocker at the same place has the same id in every round, so one acceptance by a person covers it."""
    said = f"{f['file']}\n{int(f['line'])}\n{one_line(f['finding'])}"
    return hashlib.sha256(said.encode("utf-16", "surrogatepass").decode("utf-16", "replace").encode("utf-8")).hexdigest()[:12]


SHORTENED = " [...]"


def _prior_id(f: dict) -> str:
    """The id of one from an earlier round. One the tally had to shorten keeps the id its full text gave it."""
    told = f.get("id")
    return told if f["finding"].endswith(SHORTENED) and isinstance(told, str) and re.fullmatch(r"[0-9a-f]{12}", told) else late_id(f)


def late_list(reviews: list[dict], head_sha: str, prior=(), accepted=()) -> list[dict]:
    """The late blockers of this head, each once: this round's, and those an earlier round found on the same head.

    One found on another head went back to Cody with the kept findings, so this round's jurors check the fix.
    """
    dropped = {_prior_id(f) for f in prior if f["head_sha"] == head_sha and f.get("dropped") is True} - set(accepted)
    out: dict[str, dict] = {}
    for f, by, fid in [(f, r["juror"], late_id(f)) for r in reviews for f in r.get("late_blockers") or []] + [(f, "an earlier round", _prior_id(f)) for f in prior if f["head_sha"] == head_sha]:
        said = {k: f[k] for k in ("suggested_fix", "rule", "change", "safe_placeholder", "section") if f.get(k) is not None}
        out.setdefault(fid, {"id": fid, "file": f["file"], "line": int(f["line"]), "finding": f["finding"], **said, "head_sha": head_sha, "raised_by": by, "open": fid not in accepted and fid not in dropped, **({"dropped": True} if fid in dropped else {})})
    return list(out.values())


def written(value) -> int:
    """How long this is in a record: `<` and `>` are escaped there."""
    said = json.dumps(value, ensure_ascii=False)
    return len(said) + 5 * (said.count("<") + said.count(">"))


def late_hints(late: list[dict], room: int = 2_500) -> list[dict]:
    """What a failed round found late, in the words that fit, for the next jurors. They review everything again, so nothing hangs on
    this list: it only says what to look for."""
    out: dict[str, dict] = {}
    for f in late:
        said = {"id": f.get("id"), "severity": "blocker", **{k: f[k] for k in ("file", "line", "section") if k in f}, "finding": f["finding"][:300]}
        if written([*out.values(), said]) <= room:
            out.setdefault(f"{said.get('section') or said['file']}\n{said['finding']}", said)
    return list(out.values())


def late_as_kept(late: list[dict]) -> list[dict]:
    """The open ones as findings for the tally: the same send-back, limit and owner questions as any kept blocker."""
    return [{**{k: v for k, v in f.items() if k not in ("head_sha", "open")}, "severity": "blocker", "source_ids": [], "raised_by": [f["raised_by"]], "late": True}
            for f in late if f["open"]]


def carried_questions(prior, merged: list[dict]) -> list[dict]:
    """Earlier questions this round did not raise again, so the pull request still shows them."""
    raised = [m for m in merged if "open_question" in m]
    return [q for q in prior if not any(m["file"] == q["file"] and (m.get("rule") == q["rule"] if q.get("rule") else m["finding"] == q.get("finding")) for m in raised)]


def _line(f: dict) -> str:
    return f"{one_line(_place(f))} — {one_line(redact(f['finding'], _place(f)))}"


PULL_SCOPE = "Scope: previous kept findings and only the lines changed since the last reviewed head."
EPIC_SCOPE = "Scope: previous kept findings and only the sections changed since the last reviewed text."
STORY_STOPS = "The story stops here: it reached the limit of failed attempts. A comment from someone on the team starts it again with a fresh count."
EPIC_STOPS = "The epic is held for a person: it reached the limit of failed attempts. A comment from someone on the team starts it again with a fresh count."
EPIC_OUTCOMES = {"approve": "pass_to_approval", "close_rethink": "needs_human", "send_back": "send_back", "review_error": "review_error"}
_HANDOFF = {"pass_to_approval": "\n\nPassed to the team for approval.", "send_back": "\n\nSent back to Archie with the surviving findings.",
            "needs_human": "\n\nHeld for a person after the limit of failed attempts."}


def _body(head: dict, reviews: list[dict], merged: list[dict], ballots: list[dict], reason: str | None, scope: str, late_all=None, carried=(), stops=None) -> str:
    lines = [f"## Round {head['round']} report", "", f"Head: `{head['head_sha']}`", f"Outcome: **{head['outcome']}** ({head['kind']})", f"Failed attempts: {head['send_backs']} of {head['max_retry_loops']}"]
    if head["round"] > 1:
        lines.append(scope)
    if reason:
        lines.append(f"Reason: {one_line(reason)}")
    if head["outcome"] in ("close_rethink", "review_error") and head["send_backs"] >= head["max_retry_loops"]:
        lines.append(stops or STORY_STOPS)
    lines += ["", "### Pass 1 reviews", ""]
    if not reviews and merged:
        lines.append("No juror was asked.")
    for r in reviews:
        lines.append(f"- {r['juror']} ({r['status']}): " + (f"no usable answer, {r['why']}" if r.get("why") else f"{len(r['findings'])} finding(s)"))
        # Too long for one result: the words are in the merged list below, so here only the place.
        lines += [f"  - {f['severity']} {one_line(_place(f)) if head.get('short') else _line(f)}" for f in r["findings"]]
    if silent := [b for b in ballots if b.get("why")]:
        lines += ["", "### Pass 2 voters without a usable ballot", "", *(f"- {b['voter']} ({b['status']}): {b['why']}" for b in silent)]
    if head["kind"] == "no_findings":
        lines += ["", "All juror reviews found nothing. No vote ran."]
    elif listed := [m for m in merged if not m.get("late") or "open_question" in m or (late_all is None and any(v["finding_id"] == m["id"] for b in ballots for v in b["votes"]))]:
        # A late blocker has its own part of the report, unless it became a question for the owner. That part shows no votes
        # for an epic, so one the jury voted on is here too.
        lines += ["", "### Merged findings", ""]
        if head["kind"] == "tally" and not ballots and not needs_vote(merged):
            lines += ["Only nits remained. No vote ran.", ""]
        for m in listed:
            votes = [f"{b['voter']}={v['vote']}" for b in ballots for v in b["votes"] if v["finding_id"] == m["id"]]
            lines += [f"- {m['id']} {m['severity']} {_line(m)}", f"  - raised by: {', '.join(m['raised_by'])}",
                      f"  - votes: {', '.join(votes) or 'none'}", f"  - kept by: {', '.join(m.get('kept_by') or []) or 'nobody'}"]
            if m.get("settled"):
                lines.append("  - dropped: see Findings that came back")
            if "open_question" in m:
                lines.append(f"  - open question for the owner ({m['open_question']}); placeholder: {one_line(redact(m['safe_placeholder'], _place(m)))}")
    if carried:
        lines += ["", "### Open questions from earlier rounds", "", "The owner has not answered these yet. They never send back and never block merge.", ""]
        for q in carried:
            at = f"{q['file']}:{int(q.get('line') or 1)}"
            place = at if q.get("line") else q["file"]
            said = f" — {one_line(redact(q['finding'], at))}" if q.get("finding") else ""
            held = q["safe_placeholder"] if q.get("safe_placeholder") is not None else "TBD"
            lines.append(f"- {one_line(place)}{' (' + one_line(q['rule']) + ')' if q.get('rule') else ''}{said}; placeholder: {one_line(redact(held, at))}")
    if late_all is not None:
        if late_all:
            lines += ["", "### Late blockers", "", "Found on lines the round did not change, so not voted on. An open one sends the pull request back to Cody like any kept blocker. A person who may write to the repo can comment `late blocker: accept` instead; nothing waits for that. On the last attempt the jury votes on it, and only a kept one closes the pull request.", ""]
            lines += [f"- {f['id']} ({'open' if f['open'] else 'not kept by the vote' if f.get('dropped') else 'accepted'}) {f['raised_by']}: {_line(f)}" for f in late_all]
        return "\n".join(lines)
    late = [f"- {r['juror']}: {_line(f)}" for r in reviews for f in r.get("late_blockers") or []]
    if late:
        lines += ["", "### Late blockers", "", "Found in sections this round did not change. Each sends the epic back to Archie like a kept finding, without a vote. On the last attempt the jury votes on it, and only a kept one holds the epic for a person.", "", *late]
    return "\n".join(lines)


def _counts(head: dict, reviews: list[dict], merged: list[dict], ballots: list[dict], epic: bool, late_all=(), carried=()) -> dict:
    """The part of the record that pull request and epic rounds share."""
    where = lambda m: {"section": m.get("section") or m["file"]} if epic else {}
    return {
        "open_questions": sum(1 for m in merged if "open_question" in m) + len(carried),
        "jurors": [{"id": r["juror"], "pass": 1, "status": r["status"]} for r in reviews],
        "voters": [{"id": b["voter"], "pass": 2, "status": b["status"]} for b in ballots],
        "kept": [{"id": m["id"], "severity": m["severity"], **where(m), "raised_by": m["raised_by"], "kept_by": m["kept_by"]}
                 for m in merged if (epic or not m.get("late")) and "open_question" not in m and not m.get("settled") and m.get("kept_by") and m["severity"] in ("blocker", "bug")],
        "notes": sum(1 for m in merged if m["severity"] == "nit"),
        **({"late_blockers": sum(len(r.get("late_blockers") or []) for r in reviews)} if epic else
           {"late_blockers": sum(1 for f in late_all if f["open"]), "late_blocker_ids": [f["id"] for f in late_all if not f.get("dropped")],
            "dropped_late_blocker_ids": [f["id"] for f in late_all if f.get("dropped")]}),
        "send_backs": head["send_backs"],
    }


def report(head: dict, reviews: list[dict], merged: list[dict], ballots: list[dict], reason: str | None = None, late_all=(), carried=()) -> str:
    """A pull request round's report, ending in its fleet-verdict record.

    `head` holds pr, head_sha, round, config_version, outcome, kind, send_backs and max_retry_loops.
    """
    marker = format_marker("fleet-verdict", {"v": 1, **{k: head[k] for k in ("pr", "head_sha", "round", "config_version", "outcome", "kind")},
                                             **_counts(head, reviews, merged, ballots, False, late_all, carried)})
    return with_marker(_body(head, reviews, merged, ballots, reason, PULL_SCOPE, list(late_all), carried), marker)


def epic_report(head: dict, reviews: list[dict], merged: list[dict], ballots: list[dict], reason: str | None = None, carried=()) -> str:
    """An epic round's report, ending in its fleet-epic-verdict record. Twin of runEpicRound in skills/review/src/epic-round.ts.

    `head` holds epic and text_sha256 in place of pr and head_sha; its outcome is the tally's.
    """
    outcome = EPIC_OUTCOMES[head["outcome"]]
    marker = format_marker("fleet-epic-verdict", {"v": 1, **{k: head[k] for k in ("epic", "text_sha256", "round", "config_version")}, "outcome": outcome, "kind": head["kind"],
                                                  **_counts(head, reviews, merged, ballots, True, carried=carried)})
    body = _body({**head, "head_sha": head["text_sha256"][:40]}, reviews, merged, ballots, reason, EPIC_SCOPE, carried=carried, stops=EPIC_STOPS)
    return with_marker(body + _HANDOFF.get(outcome, ""), marker)
