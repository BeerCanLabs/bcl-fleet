"""Factory entry for the fleet's tally skill.

The factory loads a skill's tools from `tools()`. `tally_merge_reviews` merges the juror reviews of a round and
`tally_votes` counts the votes and writes the round report with its verdict record; `tally_epic_votes` does the same for an
epic. All are plain code: the same input
gives the same answer, and nothing here calls an outside service or holds a secret. `tally_instructions` gives the agent
the fleet's description of the skill (fleet-skill.yaml). Errors are JSON: {ok: false, error, reason}.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

from fleet_epic import hash_epic_text, sections
from fleet_findings import FindingError, parse_ballot, parse_findings, reverted
from fleet_markers import is_int, is_sha
from round_tally import EPIC_OUTCOMES, SHORTENED, WHY, MergeInvalid, carried_questions, epic_report, late_as_kept, late_list, late_needs_vote, merge, needs_vote, report, tally, voter_list, with_unique_ids

HERE = Path(__file__).resolve().parent
SKILL_ID = "tally"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")
#: The factory cuts a longer result, which would lose the verdict record at its end.
MAX_RESULT = 20_000
JUROR = re.compile(r"juror-[1-5]")
VOTER = re.compile(r"voter-[1-5]")
STATUSES = ("ok", "replaced", "timeout", "invalid", "failed")
#: Code defaults of process/tunables.md; the agent passes the product's resolved values.
DEFAULTS = {"juror_count": 3, "max_retry_loops": 5, "keep_threshold": {"blocker": 1, "bug": 2}}


class InputError(ValueError):
    pass


def _fail(error: str, reason: str) -> str:
    return json.dumps({"ok": False, "error": error, "reason": reason[:500]})


def _answer(fn, arguments: dict) -> str:
    try:
        out = json.dumps({"ok": True, **fn(arguments or {})}, ensure_ascii=False)
    except (InputError, FindingError) as err:
        return _fail("input_invalid", str(err))
    except MergeInvalid as err:
        return _fail("merge_invalid", str(err))
    return out if len(out) <= MAX_RESULT else _fail("result_too_large", f"The result has {len(out)} characters and the limit is {MAX_RESULT}. Split the pull request.")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def _int(value, name: str, low: int, high: int | None = None) -> int:
    if not is_int(value) or value < low or (high is not None and value > high):
        raise InputError(f"{name} must be a whole number from {low}" + (f" to {high}" if high is not None else ""))
    return int(value)


def _panel(raw, key: str, pattern: re.Pattern, head_sha: str | None) -> list[dict]:
    if not isinstance(raw, list):
        raise InputError(f"{key}s must be a list")
    seen: set[str] = set()
    for item in raw:
        name = item.get(key) if isinstance(item, dict) else None
        if not isinstance(name, str) or not pattern.fullmatch(name):
            raise InputError(f"every entry needs a {key} named {pattern.pattern}")
        if name in seen:
            raise InputError(f"{name} is listed twice")
        seen.add(name)
        if item.get("status", "ok") not in STATUSES:
            raise InputError(f"{name} has an unknown status")
        if head_sha is not None and item.get("head_sha", head_sha) != head_sha:
            raise InputError(f"{name} worked on another head")
    return raw


def _why(entry: dict, status: str) -> dict:
    """The reason a juror gave no usable answer. Only the fleet's own sentences are taken, so a caller cannot write into the report."""
    return {"why": entry["why"]} if status not in ("ok", "replaced") and entry.get("why") in WHY.values() else {}


def _silent(panel: list[dict], key: str) -> str:
    said = "; ".join(f"{p[key]}: {p['why']}" for p in panel if p.get("why"))
    return f" ({said})" if said else ""


def _reviews(arguments: dict, head_sha: str | None = None, names: list[str] | None = None, either: bool = False) -> list[dict]:
    files = arguments.get("changed_files")
    if files is not None and not (isinstance(files, list) and all(isinstance(f, str) for f in files)):
        raise InputError("changed_files must be a list of paths")
    # Every list of earlier findings the jurors were shown.
    shown = [f for key in ("previous_kept", "prior_late_blockers", "prior_late_seen") if isinstance(arguments.get(key), list) for f in arguments[key]]
    round_no = arguments.get("round")
    gone = reverted(shown, files) if is_int(round_no) and round_no > 1 else []
    out = []
    for r in _panel(arguments.get("reviews"), "juror", JUROR, head_sha):
        status = r.get("status", "ok")
        usable = status in ("ok", "replaced")
        said = r.get("left_out")
        # Only what really is gone is taken from the caller, so nothing else of it gets into the report.
        left = [f for f in said if f in gone] if isinstance(said, list) else []
        late = parse_findings(r.get("late_blockers") or [], r["juror"], files, names, either, gone, left)
        if any(f["severity"] != "blocker" for f in late):
            raise InputError(f"{r['juror']} lists a late blocker that is not a blocker")
        found = parse_findings(r, r["juror"], files, names, either, gone, left) if usable else []
        out.append({"juror": r["juror"], "status": status, "findings": found, "late_blockers": late, **_why(r, status), **({"left_out": left} if left else {})})
    return with_unique_ids(out)


def _config(raw) -> dict:
    raw = {} if raw is None else raw
    if not isinstance(raw, dict) or not isinstance(raw.get("keep_threshold") or {}, dict):
        raise InputError("config must be an object")
    keep = {**DEFAULTS["keep_threshold"], **(raw.get("keep_threshold") or {})}
    return {
        "juror_count": _int(raw.get("juror_count", DEFAULTS["juror_count"]), "juror_count", 1, 5),
        "max_retry_loops": _int(raw.get("max_retry_loops", DEFAULTS["max_retry_loops"]), "max_retry_loops", 1, 10),
        "keep_threshold": {k: _int(keep[k], f"keep_threshold.{k}", 1, 5) for k in ("blocker", "bug")},
    }


def _merge_reviews(arguments: dict) -> dict:
    reviews = _reviews(arguments, either=arguments.get("changed_files") is None)
    merged = merge(reviews, arguments.get("groups"))
    late = []
    if late_needs_vote(_config(arguments.get("config")), _int(arguments.get("prior_send_backs", 0), "prior_send_backs", 0)):
        # On the last attempt the late blockers are on the same ballot, so only the jury can close the pull request.
        prior, accepted = _late(arguments, 1)
        if is_sha(arguments.get("head_sha")):
            late = late_as_kept(late_list(reviews, arguments["head_sha"], prior, accepted))
        elif isinstance(arguments.get("text_sha256"), str):  # an epic
            late = late_as_kept(late_list(reviews, arguments["text_sha256"]))
    ballot = [*merged, *late]
    return {
        "voter_list": voter_list(ballot) if needs_vote(ballot) else [],
        "sources": {m["id"]: {"source_ids": m["source_ids"], "raised_by": m["raised_by"]} for m in merged},
    }


def _earlier(arguments: dict, round_no: int) -> tuple[list[dict], list[dict]]:
    """What the last round kept and the questions still open. Left out in a later round, a contradiction would go unseen."""
    kept, questions = arguments.get("previous_kept"), arguments.get("prior_open_questions") or []
    if kept is None and round_no > 1:
        raise InputError("previous_kept is required from round 2 on: the kept list of the last round, [] when there is none")
    kept = kept or []
    texts = ("rule", "change", "suggested_fix", "safe_placeholder")
    if not isinstance(kept, list) or not all(isinstance(k, dict) and isinstance(k.get("file"), str) and all(isinstance(k.get(t), (str, type(None))) for t in texts) for k in kept):
        raise InputError("previous_kept must be the kept list of the last round")
    said = ("rule", "finding", "safe_placeholder")
    if not isinstance(questions, list) or not all(isinstance(q, dict) and isinstance(q.get("file"), str) and all(isinstance(q.get(t), (str, type(None))) for t in said)
                                                  and (q.get("line") is None or is_int(q["line"])) and (q.get("rule") or q.get("finding")) for q in questions):
        raise InputError("prior_open_questions must be the open_questions of the last round: {file, rule or finding}")
    return (kept if round_no > 1 else []), questions


def _late(arguments: dict, round_no: int) -> tuple[list[dict], list[str]]:
    """The late blockers of the last round. Left out, one found on this same head and not fixed would go unseen."""
    prior, accepted = arguments.get("prior_late_blockers"), arguments.get("accepted_late_blockers") or []
    if prior is None and round_no > 1:
        raise InputError("prior_late_blockers is required from round 2 on: the late_blockers list of the last round, [] when there is none")
    prior = prior or []
    if not isinstance(prior, list) or not all(isinstance(f, dict) and isinstance(f.get("file"), str) and is_int(f.get("line")) and isinstance(f.get("finding"), str) and is_sha(f.get("head_sha"))
                                               and all(isinstance(f.get(t), (str, type(None))) for t in ("rule", "change", "suggested_fix", "safe_placeholder")) for f in prior):
        raise InputError("prior_late_blockers must be the late_blockers of the last round, unchanged")
    if not isinstance(accepted, list) or not all(isinstance(i, str) for i in accepted):
        raise InputError("accepted_late_blockers must be a list of late blocker ids")
    return prior, accepted


def _votes(arguments: dict) -> dict:
    if not is_sha(arguments.get("head_sha")):
        raise InputError("head_sha must be the 40-character head commit")
    head = {"pr": _int(arguments.get("pr"), "pr", 1), "head_sha": arguments["head_sha"], "round": _int(arguments.get("round"), "round", 1)}
    earlier = _earlier(arguments, head["round"])
    return _count(arguments, head, _reviews(arguments, head["head_sha"]), report, head["head_sha"], earlier, _late(arguments, head["round"]))


def _epic_votes(arguments: dict) -> dict:
    text, sha, names = (arguments.get(k) for k in ("epic_text", "text_sha256", "sections"))
    if text is None and isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{64}", sha) and isinstance(names, list) and names and all(isinstance(n, str) and n.strip() for n in names):
        pass  # A long epic does not fit in this call with the answers, so review_run_epic_jurors names what it read.
    elif not isinstance(text, str) or not text.strip():
        raise InputError("epic_text is required: the exact text the jurors reviewed. Or give text_sha256 and sections as review_run_epic_jurors returned them")
    else:
        try:
            sha, names = hash_epic_text(text), sections(text)
        except UnicodeEncodeError:
            raise InputError("epic_text is not valid text") from None
    head = {"epic": _int(arguments.get("epic"), "epic", 1), "text_sha256": sha, "round": _int(arguments.get("round"), "round", 1)}
    # The contradiction rule is for pull requests (process/review-loop.md), so an epic round has no earlier findings to give.
    out = _count(arguments, head, _reviews({**arguments, "changed_files": None}, names=names), epic_report)
    return {**out, "outcome": EPIC_OUTCOMES[out["outcome"]], "text_sha256": sha}


def _cut(said: str, most: int) -> str:
    return said if len(said) <= most or said.endswith(SHORTENED) and len(said) <= most + len(SHORTENED) else said[:most].rstrip() + SHORTENED


def _count(arguments: dict, head: dict, reviews: list[dict], write, head_sha: str | None = None, earlier=((), ()), late=None) -> dict:
    """Checks that both panels are full, counts, and writes the report with `write`."""
    config = _config(arguments.get("config"))
    prior = _int(arguments.get("prior_send_backs", 0), "prior_send_backs", 0)
    head = {**head, "config_version": _int(arguments.get("config_version", 0), "config_version", 0)}
    ballots_in = _panel(arguments.get("ballots") or [], "voter", VOTER, head_sha)

    # An epic round has no list from before: what was found late went back to Archie with the kept findings.
    every_late = late_list(reviews, head_sha, *late) if late is not None else late_list(reviews, head["text_sha256"])

    def answer(outcome: str, kind: str, send_backs: int, *rest, reason=None) -> dict:
        """The result, always with a report that can be posted: the jurors were paid, so the round has to leave a record."""
        fits = lambda result: len(json.dumps({"ok": True, **result}, ensure_ascii=False)) <= MAX_RESULT
        for short in (False, True):
            result = written(outcome, kind, send_backs, *rest, reason=reason, short=short)
            if fits(result):
                return result
        nonlocal reviews, every_late
        reviews = [{**r, "status": "invalid", "findings": [], "late_blockers": []} for r in reviews]
        # The merge gate and the next round know a late blocker by its id, so every one stays, with less text.
        whole = every_late
        for most in (100, 0):
            every_late = [{**{k: v for k, v in f.items() if k not in ("suggested_fix", "rule", "change", "safe_placeholder")}, "finding": _cut(f["finding"], most)} for f in whole]
            result = written("review_error", "error", prior + 1, reason="The round found more than one report can hold. Split what is reviewed.", short=True)
            if fits(result):
                break
        return result

    def written(outcome: str, kind: str, send_backs: int, merged=(), ballots=(), kept=(), questions=(), reason=None, short=False) -> dict:
        brief = lambda items: [{k: m[k] for k in ("id", "severity", "file", "line", "section", "rule", "change", "safe_placeholder", "open_question", "raised_by", "kept_by") if k in m} | ({"suggested_fix": m["suggested_fix"]} if "rule" in m and "change" not in m and "suggested_fix" in m else {}) for m in items]
        done = {**head, "outcome": outcome, "kind": kind, "send_backs": send_backs, "max_retry_loops": config["max_retry_loops"], **({"short": True} if short else {})}
        why = {"reason": reason} if reason else {}
        # The next round's jurors check these, so they need the words too.
        cut = lambda said, most: _cut(said, most) if short else said
        kept_full = [{**k, **{t: cut(m[t], most) for t, most in (("finding", 250), ("suggested_fix", 100)) if t in m}} for k, m in zip(brief(kept), kept)]
        if late is None:
            # Earlier questions are only shown: an epic round has no rule on contradictions.
            carried = carried_questions(_earlier({"prior_open_questions": arguments.get("prior_open_questions")}, 1)[1], list(merged))
            text = write(done, reviews, list(merged), list(ballots), reason, carried)
            return {"outcome": outcome, "kind": kind, "send_backs": send_backs, "kept": kept_full, "open_questions": [{**q, "finding": cut(m["finding"], 250)} for q, m in zip(brief(questions), questions)] + carried,
                    "late_blockers": sum(len(r["late_blockers"]) for r in reviews), "report": text, **why}
        carried = carried_questions(earlier[1], list(merged))
        # One that the tally made an owner question is on that list instead, and holds nothing (process/review-loop.md).
        questioned = {m["id"] for m in merged if m.get("late") and "open_question" in m}
        # Voted on and not kept: only a full vote on the last attempt can do that.
        need = max(1, min(config["keep_threshold"]["blocker"], len(ballots)))
        lost = {m["id"] for m in merged if m.get("late") and len(m["kept_by"]) < need} if outcome != "review_error" and late_needs_vote(config, prior) else set()
        shown = [{**f, "open": False, "dropped": True} if f["id"] in lost else f for f in every_late if f["id"] not in questioned]
        text = write(done, reviews, list(merged), list(ballots), reason, shown, carried)
        asked = [{**q, "finding": m["finding"]} for q, m in zip(brief(questions), questions)]
        return {"outcome": outcome, "kind": kind, "send_backs": send_backs, "kept": kept_full, "open_questions": asked + carried,
                "late_blockers": shown, "report": text, **why}

    count = config["juror_count"]
    if sum(r["status"] in ("ok", "replaced") for r in reviews) != count or len(reviews) != count:
        return answer("review_error", "error", prior + (1 if reviews else 0), reason=f"the round needs {count} usable juror reviews{_silent(reviews, 'juror')}")
    sent_back = late_as_kept(every_late)
    if not any(r["findings"] for r in reviews):
        if not sent_back:
            return answer("approve", "no_findings", prior)
        if not late_needs_vote(config, prior):
            # Nothing to vote on, but a late blocker still sends the pull request back.
            result = tally(sent_back, [], config, prior, *earlier)
            return answer(result["outcome"], "tally", result["send_backs"], sent_back, (), result["kept"], result["open_questions"])
    merged = merge(reviews, arguments.get("groups"))
    ballot = [*merged, *(sent_back if late_needs_vote(config, prior) else [])]
    if not needs_vote(ballot):
        result = tally([*merged, *sent_back], [], config, prior, *earlier)
        return answer(result["outcome"], "tally", result["send_backs"], [*merged, *sent_back], (), result["kept"], result["open_questions"])
    ids = [m["id"] for m in ballot]
    ballots = []
    for b in ballots_in:
        status = b.get("status", "ok")
        ballots.append({"voter": b["voter"], "status": status, "votes": parse_ballot(b, ids) if status in ("ok", "replaced") else [], **_why(b, status)})
    if sum(b["status"] in ("ok", "replaced") for b in ballots) != count or len(ballots) != count:
        return answer("review_error", "error", prior + 1, merged, ballots, reason=f"the round needs {count} usable ballots{_silent(ballots, 'voter')}")
    merged = [*merged, *sent_back]
    result = tally(merged, ballots, config, prior, *earlier)
    return answer(result["outcome"], "tally", result["send_backs"], merged, ballots, result["kept"], result["open_questions"])


FINDING = {
    "type": "object",
    "properties": {
        "id": {"type": "string"},
        "severity": {"type": "string", "enum": ["blocker", "bug", "nit", "owner-decision"]},
        "file": {"type": "string"},
        "line": {"type": "integer", "minimum": 1},
        "section": {"type": "string", "description": "Epic reviews name a section instead of a file and line."},
        "finding": {"type": "string"},
        "suggested_fix": {"type": "string"},
        "rule": {"type": "string"},
        "change": {"type": "string"},
        "safe_placeholder": {"type": "string"},
    },
    "required": ["severity", "finding"],
}
REVIEWS = {
    "type": "array",
    "description": "One entry for each juror, exactly as the juror answered (review_check_findings returns findings and late_blockers).",
    "items": {
        "type": "object",
        "properties": {
            "juror": {"type": "string", "description": "juror-1 to juror-5"},
            "status": {"type": "string", "enum": list(STATUSES)},
            "head_sha": {"type": "string"},
            "findings": {"type": "array", "items": FINDING},
            "left_out": {"type": "array", "items": {"type": "string"}, "description": "From review_run_jurors, unchanged: the file of each nit left out because the pull request no longer changes it."},
            "why": {"type": "string", "description": "From review_run_jurors, unchanged: why a juror gave no usable answer."},
            "late_blockers": {"type": "array", "items": FINDING},
        },
        "required": ["juror", "findings"],
    },
}
GROUPS = {"type": "array", "items": {"type": "array", "items": {"type": "string"}}, "description": "Optional: Rev's own grouping of source finding ids. Every id in exactly one group."}

BALLOTS = {
    "type": "array",
    "description": "One entry for each voter, with a vote for every id in voter_list. Leave out when voter_list was empty: nothing was found, or only nits, which are not voted on.",
    "items": {
        "type": "object",
        "properties": {
            "voter": {"type": "string", "description": "voter-1 to voter-5"},
            "status": {"type": "string", "enum": list(STATUSES)},
            "head_sha": {"type": "string"},
            "why": {"type": "string", "description": "From review_run_jurors, unchanged: why a voter gave no usable ballot."},
            "votes": {"type": "array", "items": {"type": "object", "properties": {"finding_id": {"type": "string"}, "vote": {"type": "string", "enum": ["keep", "drop"]}}, "required": ["finding_id", "vote"]}},
        },
        "required": ["voter", "votes"],
    },
}
CONFIG = {"type": "object", "description": "The product's resolved review settings: juror_count, max_retry_loops, keep_threshold {blocker, bug}."}
PRIOR = {"type": "integer", "minimum": 0, "description": "The story's failed attempts so far, of every kind: failed_attempts from review_attempts. For an epic, send_backs of its last round."}


def tools() -> list[dict]:
    return [
        {
            "name": "tally_instructions",
            "description": "Returns the instructions of the fleet's tally skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "tally_merge_reviews",
            "description": "Merges the pass 1 juror reviews into one list without adding or dropping a finding. Give the returned voter_list to the pass 2 voters: it names no juror. An empty voter_list means no vote: nothing was found, or only nits. For an epic also give text_sha256, prior_send_backs and config; for a pull request head_sha, prior_send_backs, prior_late_blockers, accepted_late_blockers and config: on the last attempt the list also holds the late blockers, and it can then hold some when no juror found anything else.",
            "parameters": {"type": "object", "properties": {"reviews": REVIEWS, "groups": GROUPS, "changed_files": {"type": "array", "items": {"type": "string"}},
                                                                 "head_sha": {"type": "string"}, "text_sha256": {"type": "string"}, "prior_send_backs": PRIOR, "prior_late_blockers": {"type": "array", "items": {"type": "object"}},
                                                                 "accepted_late_blockers": {"type": "array", "items": {"type": "string"}}, "config": CONFIG}, "required": ["reviews"]},
            "handler": lambda a, c: _answer(_merge_reviews, a),
        },
        {
            "name": "tally_votes",
            "description": "Merges the same reviews again, counts the pass 2 votes and returns the outcome (approve, send_back, close_rethink or review_error) and the round report. Post the report unchanged: its last line is the verdict record the merge gate reads.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pr": {"type": "integer", "minimum": 1},
                    "head_sha": {"type": "string"},
                    "round": {"type": "integer", "minimum": 1},
                    "config_version": {"type": "integer", "minimum": 0},
                    "prior_send_backs": PRIOR,
                    "reviews": REVIEWS,
                    "groups": GROUPS,
                    "changed_files": {"type": "array", "items": {"type": "string"}},
                    "ballots": BALLOTS,
                    "previous_kept": {"type": "array", "items": {"type": "object"}, "description": "Required from round 2 on: the kept list the last round returned. A kept finding that asks for the opposite change becomes an open question and costs no send-back."},
                    "prior_open_questions": {"type": "array", "items": {"type": "object", "properties": {"file": {"type": "string"}, "rule": {"type": "string"}}, "required": ["file"]}, "description": "The open_questions the last round returned, without those the owner has answered. They never send back again, and the report lists them until they are answered."},
                    "prior_late_blockers": {"type": "array", "items": {"type": "object"}, "description": "Required from round 2 on: the late_blockers the last round returned, unchanged."},
                    "accepted_late_blockers": {"type": "array", "items": {"type": "string"}, "description": "Ids of the late blockers a person accepted: accepted_late_blockers from the merge gate, unchanged. The gate reads the comment on GitHub again before a merge."},
                    "config": CONFIG,
                },
                "required": ["pr", "head_sha", "round", "reviews"],
            },
            "handler": lambda a, c: _answer(_votes, a),
        },
        {
            "name": "tally_epic_votes",
            "description": "The epic round's tally_votes. Every finding names a section of the epic. Returns the outcome (pass_to_approval, send_back, needs_human or review_error) and the round report. Post the report unchanged as a comment on the epic, then call review_record_epic, which reads the record on its last line.",
            "parameters": {
                "type": "object",
                "properties": {
                    "epic": {"type": "integer", "minimum": 1, "description": "The epic's issue number."},
                    "epic_text": {"type": "string", "description": "The exact epic text the jurors reviewed. Not needed with text_sha256 and sections."},
                    "text_sha256": {"type": "string", "description": "From review_run_epic_jurors, unchanged, with sections: which text was reviewed."},
                    "sections": {"type": "array", "items": {"type": "string"}, "description": "From review_run_epic_jurors, unchanged: the sections of that text."},
                    "round": {"type": "integer", "minimum": 1},
                    "config_version": {"type": "integer", "minimum": 0},
                    "prior_send_backs": PRIOR,
                    "reviews": REVIEWS,
                    "groups": GROUPS,
                    "ballots": BALLOTS,
                    "prior_open_questions": {"type": "array", "items": {"type": "object"}, "description": "The open_questions of the last round that the owner has not answered. The report lists them again."},
                    "config": CONFIG,
                },
                "required": ["epic", "round", "reviews"],
            },
            "handler": lambda a, c: _answer(_epic_votes, a),
        },
    ]
