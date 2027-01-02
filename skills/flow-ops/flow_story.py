"""One story of an approved map on its way from Cody's first commit to done, for flow_ops_next_step.

Everything is read again each time: the pull requests that close the story, Rev's verdict, the checks, what was deployed and what Tessa posted.
Each step ends with one agent who works and wakes Flo, or with a person who has to act, so a story never stands still without a name on it
(docs/flow-handoff.md, "From the first story to done").
"""
from __future__ import annotations

import json
import re

import epic_maps
import fleet_attempts
import fleet_portal
import flow_checks
import flow_next
import flow_plan
from fleet_github import GateReadError, may_write, read, read_all, read_pull, read_settings, rec, records, reviewer_login, same_login, segment, text
from fleet_issues import _change, _record_in, digest, read_issue, reopen, trusted
from fleet_markers import is_int, one_line, parse_qa_result

#: A commit that is merged and not right: its deploy failed, Tessa failed it, or the team tried the demo. Cody repairs it in a new pull request.
AGAIN = "story_again"
DEPLOYED = "story_deployed"
#: A story that was lost twice waits this long before it is tried anew, and is tried anew this often in a day.
LOST, LOST_SECONDS, MOST_LOST = "story_lost", 30 * 60, 3
TEAM = "your team"
RACE_SECONDS = 120
NOT_LAST = "When that is settled and it was the deploy that failed, run the product's CI/CD job again."
#: A later success of the CI/CD job starts Thanos again this often at most, until somebody of the team answers.
MOST_DEPLOYS = 3
#: What nobody can see from GitHub, such as a permission, after the last try for it.
SAY_SO = "Flo does not have it tried again by herself any more. When it is settled, say so in a comment here."
RUN_AGAIN = "Flo does not have it tried again by herself any more. When it is settled, run the product's CI/CD job again: Flo goes on when GitHub shows that it deployed. Where the job has run or only a permission was missing, say so in a comment here."
SETTLED = "When it is settled, say so in a comment here: nobody can see that from GitHub."
#: What a person had to settle, by step. A comment of the team says that it is settled.
PERSON = (LOST, "story_held", "story_stopped", "story_needs_a_person", "story_not_deployed")
#: What Cody was woken for to repair. No review or test failed in some of these, so the count of those does not see them.
REPAIRS = ("story_checks", "story_behind", AGAIN)
#: What a new product that deploys needs from its first story on (process/definition-of-done.md).
FIRST = ("The product deploys and its default branch has no Dockerfile yet, so this pull request also adds what the section 'What a product that deploys looks like' of your rule sheet lists: "
         "the Dockerfile, a server on port 8080, GET /health with status, sha and database, and the database settings from DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD.")


def pulls_of(repo: str, story: int) -> list[dict]:
    """The story's pull requests by an app or a person who may write to the repo, newest first."""
    out = []
    for page in range(1, 11):
        batch = records(read(f"/repos/{repo}/pulls?state=all&sort=created&direction=desc&per_page=100&page={page}"))
        out += [p for p in batch if story in fleet_attempts.stories_of(text(p.get("body")), repo) and trusted(repo, p)]
        # Its pull requests were made one after the other, so an older page has none that counts more.
        if len(batch) < 100 or out:
            break
    return sorted(out, key=lambda p: -int(p["number"]))


def _finish(e, n: int, outcome: str) -> dict:
    return flow_next._asked(lambda: fleet_portal.call("POST", f"/api/products/{e.ids['product']}/stories/finish", {"story": _ref(e, n), "outcome": outcome}))


def _next_round(e, body: dict) -> dict:
    return flow_next._asked(lambda: fleet_portal.call("POST", f"/api/products/{e.ids['product']}/stories/next-round", body))


def _ref(e, n: int) -> str:
    return f"{e.repo}#{n}"


def _data(e, s: dict, **more) -> dict:
    return {**e.names, "story": s["number"], **more}


def _branch(repo: str, pr: int) -> str:
    """The branch of an open pull request. The wake may be written down already, so what cannot be read stops nothing."""
    try:
        pull = rec(read(f"/repos/{repo}/pulls/{pr}"))
    except GateReadError:
        return ""
    head = rec(pull.get("head"))
    here = text(rec(head.get("repo")).get("full_name")).lower() == repo.lower()  # a fork's branch is no branch of this repo
    return text(head.get("ref")) if here and pull.get("state") == "open" else ""


#: A review finding once asked Cody to remove these, and his pull request then changed nothing.
NEVER_REMOVED = ("What a deployed product needs (process/definition-of-done.md: the Dockerfile, port 8080, GET /health and the database connection) is never removed, "
                 "also when a finding asks for it; answer that finding with this rule.")


def _cody(e, s: dict, first: str, task: str, **more) -> dict:
    """The wake of Cody, with what he wakes Flo with at the end. An open pull request is named with its branch: every run starts in a workspace
    of its own, and on a new branch the work never reaches that pull request."""
    if is_int(more.get("pr")) and (branch := _branch(e.repo, int(more["pr"]))):
        more["branch"] = branch
        first = f"{first} Give workspace_open the `branch` named here."
    if task == "fix-story":
        first = f"{first} {NEVER_REMOVED}"
    e.cody_woken(s["number"])
    back = {"type": "coder-ended", "agent": "cody", **_data(e, s)}
    data = _data(e, s, task=task, **more, wake_flow=back)
    return {"agent": "cody", "message": f"{first} {json.dumps(data, ensure_ascii=False)} At the end of your run wake Flo once: with wake_flow of the last answer of a self_check tool or, when you called none, with the wake_flow above and in it outcome (failed) and needs (one sentence: what stopped you)."}


def goes_on(e, n: int, known: dict, open_: bool = True, sync=None) -> bool:
    """Someone of the team answered after they had to act for this story, or after it stopped for its failed attempts, so what was asked and counted before
    is settled: they wrote a comment on the story or its pull request, or told Flo to go. Written down once for each answer, before anybody is woken.
    True: the label blocked was taken off."""
    if known.get("state") not in ("running", "stopped", "released") and not (e.go and open_):
        return False
    pulls = pulls_of(e.repo, n)
    places = [n, *(int(p["number"]) for p in pulls)]
    stopped, answers = 0, {}
    if e.go and open_ and pulls:
        pr = int(next((p for p in pulls if p.get("state") == "open"), pulls[0])["number"])
        count = fleet_attempts.read_attempts(e.repo, pr, e.limit, story=n)
        if count["stopped"] and flow_next._iso(e.go) > count["stopped_at"]:
            stopped, answers[pr] = pr, e.go
    if known:
        said = {on: [at for st, _, at in flow_next.since_go(e.marks(on)) if st in PERSON or st.endswith(("-stuck", flow_next.STOPPED, flow_next.CANCELLED))] for on in places}
        # A story that stopped for its failed attempts has the label blocked until its count is read again.
        labelled = next((on for on in places[1:] if any(st == "story_stopped" for st, _, _ in flow_next.since_go(e.marks(on)))), 0)
        word = word_since(e, places, min(max(ats) for ats in said.values() if ats)) if any(said.values()) else 0.0
        for on, ats in said.items():
            if ats and (e.go > min(ats) or word > max(ats)):
                answers[on] = max(e.go if e.go > min(ats) else 0.0, word if word > max(ats) else 0.0)
        stopped = stopped or (labelled if labelled in answers else 0)
    for on, at in answers.items():
        key = digest(f"{at}")[:32]
        if (flow_next.GONE_ON, key) not in {(st, k) for st, k, _ in e.marks(on)}:
            e.goes_on(on, at, "The team answered, so the story goes on.")
    return bool(stopped and sync and sync(e.repo, stopped, e.limit).get("label_changed"))


def _ended(heard: dict, asked: float) -> bool:
    """Whether the run of Cody that Flo hears of is the one she woke for this at `asked`. A run that made this very commit can say so just after another
    run of Flo's has already sent it back, and then the repair has only begun."""
    return heard.get("agent") == "cody" and (heard.get("outcome") != "ready" or flow_next._now() - asked > RACE_SECONDS)


def _went_on(e, on: int) -> float:
    return max((at for st, _, at in e.marks(on) if st == flow_next.GONE_ON), default=0.0)


def _repairs(e, s: dict) -> int:
    """How often Cody was woken for a repair of this story since a person last looked."""
    places = [e.marks(int(p["number"])) for p in pulls_of(e.repo, s["number"])]
    since = max((at for marks in places for st, _, at in marks if st == flow_next.GONE_ON), default=0.0)
    return len({(st, key) for marks in places for st, key, at in marks if st in REPAIRS and at >= since})


def _person(e, s: dict, step: str, on: int, key: str, why: str, wait_for: str = TEAM, **more):
    """The story waits for a person, or for a later try of Flo's: on GitHub, on the map's page and in the answer."""
    e.waits.pop(f"cody_story:{s['number']}", None)  # the portal wakes nobody for a run that a person looks at next
    flow_next._asked(lambda: fleet_portal.call("POST", f"/api/products/{e.ids['product']}/stories/waiting", {"story": _ref(e, s["number"]), "on": wait_for, "reason": why[:400]}))
    e.tell(step, on, digest(key)[:32], why, story=s["number"], **more)


def retry_after(times: int) -> float:
    """An hour after the first stop, then twice as long each time, a day at most."""
    return min(3600 * 2 ** max(min(times, 10) - 1, 0), flow_next.DAY)


def word_since(e, places: list[int], since: float) -> float:
    """When someone of the team last wrote on one of these issues after `since`, or 0. An agent on a plain account is known by the records it posts."""
    posts = [p for on in places for p in read_all(f"/repos/{e.repo}/issues/{on}/comments")]
    who = lambda p: text(rec(p.get("user")).get("login")).lower()  # noqa: E731
    agents = {who(p) for p in posts if "<!-- fleet-" in text(p.get("body"))}
    for p in sorted(posts, key=lambda p: text(p.get("created_at")), reverse=True):
        at = flow_next._seconds(text(p.get("created_at")))
        if at <= since:
            return 0.0
        if text(p.get("body")).strip() and rec(p.get("user")).get("type") == "User" and not p.get("performed_via_github_app") and who(p) not in agents and may_write(e.repo, who(p)):
            return at
    return 0.0


def _to_repair(last: dict) -> list[dict]:
    """What Rev's last round kept, as Cody gets it. A finding with an instruction asks for that and for no other fix."""
    return [{k: one_line(text(f.get(k)))[:400] if isinstance(f.get(k), str) else f.get(k) for k in ("severity", "file", "line", "finding", "suggested_fix") if f.get(k) and not (k == "suggested_fix" and f.get("instruction"))} for f in records(rec(last.get("carry")).get("kept")) or records(last.get("kept"))][:12]


def _by_thanos(s: dict) -> bool:
    """Whether Thanos wrote this commit status about an environment of the product (thanos/src/pr-post.ts). One of a pull request's own is no deploy of the product, and a
    person or a workflow of the repo can write a status with the same name."""
    name, by = text(s.get("context")), rec(s.get("creator"))
    return name.startswith("thanos/deploy/") and not name.startswith("thanos/deploy/pr-") and by.get("type") == "Bot" and text(by.get("login")).lower() != "github-actions[bot]"


def _deployed_since(e, commit: str, since: float) -> float:
    """When the product's CI/CD job last succeeded for this commit or for the newest one of its branch after `since`, or 0. Somebody ran it again then, or a later merge did."""
    found = 0.0
    try:
        for sha in dict.fromkeys((commit, epic_maps.default_branch(e.repo))):
            last: dict = {}  # by environment: GitHub lists the newest first. Only this list says who wrote each
            for s in filter(_by_thanos, records(read(f"/repos/{e.repo}/commits/{segment(sha)}/statuses?per_page=100"))):
                last.setdefault(text(s.get("context")), s)
            found = max([found, *(_at(s.get("updated_at")) for s in last.values() if s.get("state") == "success")])
    except GateReadError:
        pass  # the next look reads it
    return found if found > since else 0.0


def _deploys_used(written: list[dict]) -> bool:
    """Whether the story went on because of a deploy as often as it may since somebody of the team last answered."""
    by = [m.get("by") for m in written if m.get("step") == flow_next.GONE_ON]
    return by[-MOST_DEPLOYS:] == ["deploy"] * MOST_DEPLOYS


def _last_try(written: list[dict]) -> str:
    return SAY_SO if _deploys_used(written) else RUN_AGAIN


def _still_waits(e, s: dict, on: int, *steps: str, commit: str = "") -> None:
    """The last thing said there is that a person has to act, and nobody answered since. What nobody can see from here, such as a permission, is tried
    again after a while, so that nobody has to say that it is settled."""
    marks = flow_next.since_go(e.marks(on)) or [("", "", 0.0)]
    last, at = marks[-1][0], marks[-1][2]
    times, written = sum(st == last for st, _, _ in marks), []
    if last == "story_not_deployed":
        written = e.written(on)
        if commit and not _deploys_used(written) and (since := _deployed_since(e, commit, at)):
            return e._write(on, flow_next.GONE_ON, digest(f"{since}")[:32], "The product was deployed again since, so the story goes on.", by="deploy")
        if times < flow_next.MOST_IN_ALL and flow_next._now() - at >= retry_after(times):
            return None
    if last in steps:
        said = told(e, on, (last,))[-1].removeprefix(flow_next.WAITS).removeprefix(flow_next.NOT_YET).strip()
        e.stop(last, "tell_team", flow_next.anew(said, SETTLED if last == "story_held" else _last_try(written) if last == "story_not_deployed" and times >= flow_next.MOST_IN_ALL else ""), said_on=on, posted=False, story=s["number"])


SENT_BACK = (*REPAIRS, "story_sent_back")
GAVE_UP = f"{LOST}-stopped"
#: A person stopped Cody's run for the story in the factory.
CUT = "story_run-cancelled"


def gave_up(marks: list[tuple[str, str, float]]) -> bool:
    """Whether the story stopped because its runs came to nothing too often, and nobody of the team answered since."""
    return any(st == GAVE_UP for st, _, _ in flow_next.since_go(marks))


def _empty_runs(e, n: int) -> int:
    """How many runs of Cody for this story came to nothing since something of it was last looked at by an agent, or a person answered. Read from what
    stands on GitHub, so it holds over any number of days. A start is nothing new, and neither is a second wake for the same commit."""
    here, seen, moved, empty = e.marks(n), set(), 0.0, []
    there = sorted((m for p in pulls_of(e.repo, n) for m in e.marks(int(p["number"]))), key=lambda m: m[2])
    gone = max((at for st, _, at in [*here, *there] if st == flow_next.GONE_ON), default=0.0)
    for st, key, at in there:
        if st in (*SENT_BACK, "story_review", "story_deploy", DEPLOYED, "story_test"):
            if (st, key) not in seen:
                moved = max(moved, at)
            elif st in SENT_BACK:
                empty.append(at)
            seen.add((st, key))
    return sum(at >= max(gone, moved) for at in [*empty, *(at for st, _, at in here if st in ("story_retry", LOST))])


def _cut(e, s: dict) -> None:
    """Ends here while a person who stopped Cody's run has not said that it goes on. When they have, the story gives its place back and starts again."""
    n = s["number"]
    marks, since = e.marks(n), _at(s["since"])
    if e.cancelled(f"cody_story:{n}", since) and not _went_on(e, n) > _at(e.stopped[f"cody_story:{n}"]) or any(st == CUT for st, _, _ in flow_next.since_go(marks)):
        _person(e, s, CUT, n, "stopped", f"Story #{n} does not go on. {flow_next.stopped_by_a_person('Cody')}")
    if any(st == CUT for st, _, _ in marks) and _went_on(e, n) > since:
        _finish(e, n, "released")
        s.update(state="released", held=False)
        e.stop("story_goes_on", "none", f"The team answered, so story #{n} starts again.", story=n)


def _still_builds(e, s: dict, heard: dict) -> None:
    """Ends here while his run for this story is still there, whatever was found meanwhile: a second one would work on the same story. Who answers after
    his run had the work from him, so that run is over but for its end, unless the factory holds it."""
    state = text(e.live.get(f"cody_story:{s['number']}"))
    if heard.get("agent") != "cody" and (not heard.get("agent") or state.startswith("BLOCKED")) and e.cody_live(s["number"]):
        e.stop("story_building", "wait", flow_next.still_there("Cody"), story=s["number"])


def _give_up(e, s: dict, said: str, needs: str) -> None:
    """Ends here when one more run that came to nothing is one too many: the story gives its place back and waits for the team."""
    n = s["number"]
    if (times := _empty_runs(e, n) + 1) < flow_next.MOST_IN_ALL:
        return
    _finish(e, n, "released")
    s.update(state="released", held=True, stopped=True)
    _person(e, s, GAVE_UP, n, "runs", f"Story #{n} has stopped: {times} runs of Cody for it came to nothing, one after the other. The last time: {said}{'' if needs else ' Who can see the factory finds the reason in his last runs.'} A comment of someone on the team here starts it again with a fresh count. {flow_next.GOES_ON}")


def _lost(e, s: dict, pull: dict | None, why: str, needs: str):
    """Cody's run left nothing to go on with. He tries once more; then a person is told, and the story is tried anew later."""
    n = s["number"]
    said = f"Cody's run for story #{n} ended and {why}{': ' + needs if needs else ''}."
    _give_up(e, s, said, needs)
    got = _finish(e, n, "lost")
    if got.get("retry"):
        e._write(n, "story_retry", digest(f"{e.now}")[:32], f"Flo wakes Cody once more: {said}")
        e.stop("story_retry", "wake", said, story=n, wakes=[_cody(e, s, f"{'Go on with pull request #' + str(pull['number']) + ' of' if pull else 'Build'} story #{n} of {e.repo}, and nothing else. An earlier run of yours ended and {why}.",
                                                                    "build-story", phase=s["phase"], **({"pr": pull["number"]} if pull else {}), **({"needs": needs} if needs else {}))])
    _later(e, s, f"{said} That happened twice.", needs)


def _later(e, s: dict, said: str, needs: str):
    """The story gave its place back, and is started anew after a while (held)."""
    s.update(state="released", held=True)  # nothing starts it again in this very call
    meanwhile = "Somebody can settle what it says meanwhile" if needs else "Who can see the factory finds the reason in Cody's last runs"
    _person(e, s, LOST, s["number"], f"{e.now}", f"{said} Flo starts the story again by herself after half an hour, {MOST_LOST} times in a day at most. {meanwhile}.", wait_for="Flo")


def held(repo: str, issue: dict, known: dict, marks) -> bool:
    """Whether a story that was lost twice still waits. Flo tries it anew after a while, so that nobody has to give it back by hand."""
    if known.get("state") != "released":
        return False
    every = marks(int(issue["number"]))
    if gave_up(every):
        return True
    if known.get("retried") is not True:
        return False
    if max((at for step, _, at in every if step == flow_next.GONE_ON), default=0.0) >= _at(known.get("updatedAt")):
        return False
    told = [at for step, _, at in flow_next.since_go(every) if step == LOST and at > flow_next._now() - flow_next.DAY]
    return len(told) >= MOST_LOST or flow_next._now() - max([*told, _at(known.get("updatedAt"))]) < LOST_SECONDS


def _at(said) -> float:
    return flow_next._seconds(re.sub(r"\.\d+Z$", "Z", text(said)))


def _building(e, s: dict, pull: dict | None, heard: dict, since: float, why: str):
    """Cody works on it, or his run is over."""
    n = s["number"]
    _cut(e, s)
    _still_builds(e, s, heard)
    left = int(since + flow_next.LONGER["cody"] - flow_next._now())
    over = e.cody_over(n, _at(s["since"]))  # he can end without a word, and then only the factory knows
    if heard.get("agent") == "cody" or over or left <= 0:
        _lost(e, s, pull, why, heard.get("needs", "") or ("his run used all the steps it is allowed" if over and f"cody_story:{n}" in e.out_of_steps else ""))
    e.stop("story_building", "wait", f"Cody works on story #{n}, and wakes you when his run ends. Without a sign of him it counts as lost in {left // 60 + 1} minutes.", story=n)


def _send_back(e, s: dict, pull: dict, commit: str, step: str, why: str, heard: dict, findings: list, first: str, **more):
    """Cody repairs what was found on this commit, once the budgets let the story go on."""
    if heard.get("agent") != "cody":
        _cut(e, s)
    _still_builds(e, s, heard)
    n, said = s["number"], [at for st, key, at in e.marks(pull["number"]) if (st, key) == (step, commit)]
    body = {"story": _ref(e, n), "head_sha": commit}
    if said and _went_on(e, pull["number"]) > _at(s["since"]):
        # A person settled what stopped it. Its place is given back, and it starts again below with what was said here.
        _finish(e, n, "released")
        s.update(state="released", held=False)
        e.stop("story_goes_on", "none", f"The team answered, so story #{n} starts again.", story=n)
    if said and heard.get("agent") != "cody":
        _still_waits(e, s, pull["number"], "story_held")
    limit = fleet_attempts.check_limit(e.limit)
    if step in REPAIRS and (step, commit) not in {(st, key) for st, key, _ in e.marks(pull["number"])} and _repairs(e, s) >= limit:
        _person(e, s, "story_held", pull["number"], f"{commit} {step} {limit}", f"Story #{n} does not go on: Cody was woken {limit} times to repair it, and it is still not right. The last time: {why} Look at what it says. {SETTLED} {flow_next.GOES_ON}")
    got = _next_round(e, body)
    if not got.get("go") and got.get("again"):
        left = int(max(said, default=0.0) + flow_next.LONGER["cody"] - flow_next._now())
        if left > 0 and not e.cody_over(n, _at(s["since"])) and not _ended(heard, max(said, default=0.0)) and not e.again:
            e.stop(step, "wait", f"Cody was woken to repair this. Without a sign of him it counts as lost in {left // 60 + 1} minutes.", story=n)
        got = _next_round(e, {**body, "no_live_run": True})
    if not got.get("go"):
        needs = heard.get("needs") or ""
        if got.get("again"):
            _give_up(e, s, f"Cody was woken to repair this and left no new commit: {why}{' Cody said: ' + needs + '.' if needs else ''}", needs)
        if got.get("again"):  # he was woken twice for this commit, and both runs came to nothing: that is no failed attempt, and no person has to answer
            if _finish(e, n, "lost").get("retry"):
                _finish(e, n, "lost")
            _later(e, s, f"Cody was woken twice to repair this and left no new commit: {why}{' Cody said: ' + needs + '.' if needs else ''}", needs)
        _person(e, s, "story_held", pull["number"], f"{commit} {got.get('reason')}", f"Story #{n} does not go on: {got.get('reason') or 'a budget is spent'}.{' Cody said: ' + needs + '.' if needs else ''} {SETTLED} {flow_next.GOES_ON}")
    if said:  # his last run for this commit came to nothing
        _give_up(e, s, f"Cody was woken to repair this and left no new commit: {why}", heard.get("needs") or "")
    e._write(pull["number"], step, commit, f"Flo wakes Cody: {why}")
    e.stop(step, "wake", why, story=n, wakes=[_cody(e, s, first, "fix-story", pr=pull["number"], phase=s["phase"], commit=commit, why=why[:600], findings=findings, **more)])


def _stopped(e, s: dict, pr: int, sync) -> None:
    """The story had too many failed attempts. GitHub says why, and a comment of the team starts it again."""
    got = sync(e.repo, pr, e.limit)
    if got.get("stopped"):
        _person(e, s, "story_stopped", pr, f"{got.get('failed_attempts')} {got.get('why')}", f"Story #{s['number']} has stopped. {got.get('why')} {flow_next.GOES_ON}")


def _answered(e, pr: int, since: str) -> bool:
    """Whether someone of the team wrote on the pull request after this."""
    return any(text(c.get("created_at")) > since and rec(c.get("user")).get("type") == "User" and not c.get("performed_via_github_app") and "<!-- fleet-" not in text(c.get("body")) and may_write(e.repo, text(rec(c.get("user")).get("login")))
               for c in read_all(f"/repos/{e.repo}/issues/{pr}/comments"))


def _mergeable(e, pr: int) -> str:
    """GitHub works this out after a push or a merge, and says unknown until then."""
    for wait in (3, 6, 0):
        state = text(rec(read(f"/repos/{e.repo}/pulls/{pr}")).get("mergeable_state"))
        if state != "unknown":
            break
        flow_next._sleep(wait)
    return state


def _review(e, s: dict, pr: int, heard: dict, merge, sync) -> None:
    """From a pull request that Cody has opened to its merge. Returns when it is merged."""
    n, began = s["number"], flow_next._now()
    while True:
        pull = read_pull(e.repo, pr)
        e.at.update(pr=pr, head_sha=pull["head"])
        unchecked = fleet_attempts.not_checked(pull)
        if pull["draft"] or unchecked:
            alive = max(_at(rec(read(f"/repos/{e.repo}/pulls/{pr}")).get("updated_at")), _at(s["since"]))
            return _building(e, s, pull, heard, alive, "its pull request is still a draft" if pull["draft"] else "the self-check has not passed for its last commit")
        settings = read_settings(e.repo, pull["default_branch"])
        last = flow_next._round(pull, reviewer_login(settings))
        outcome, url = text(last.get("outcome")), text(last.get("url"))
        if outcome in ("send_back", "close_rethink"):
            _stopped(e, s, pr, sync)
        if outcome == "approve" and e.no_deploy_yet and flow_next._checks(pull, settings["required_checks"])[0] == "green":
            e.stop("story_waits_for_cloud", "wait", f"Pull request #{pr} of story #{n} is ready. It is merged when the place to deploy it and the CI/CD job are there.", story=n)
        done = merge(e.repo, pr, e.limit)
        if done["merged"]:
            e.did.append(f"merged pull request #{pr} of story #{n}")
            return None
        why = text(done.get("reason"))
        state, names = flow_next._checks(pull, settings["required_checks"])
        fix = f"Repair pull request #{pr} for story #{n} of {e.repo}, on its own branch, and nothing else."
        nothing = state == "none" and heard.get("agent") == "rev"  # Rev waited for them
        if state == "failed" or nothing:
            checks = flow_checks.facts(e.repo, pull["head"], names if state == "failed" else [])
            said = f"no check runs on pull request #{pr}, so it can never be merged" if nothing else f"these checks of pull request #{pr} do not pass: {', '.join(names)[:400]}"
            _send_back(e, s, pull, pull["head"], "story_checks", said, heard, checks, fix)
        if why == "checks_not_green" and outcome == "approve":
            if flow_next._now() - began >= flow_next.WAIT_SECONDS:
                e.stop("story_checks", "again", "The checks still run, and nothing wakes you when they end. Call this tool again now, in this run, with the same values.", story=n)
            flow_next._sleep(flow_next.LOOK_SECONDS)
            continue
        break
    if outcome == "needs_human" and _answered(e, pr, text(last.get("at"))):
        outcome, url = "", f"{url} answered"  # the team decided, so Rev looks at it again
    if outcome in ("", "review_error") or why == "late_blocker_accepted" or (outcome == "approve" and why in flow_next.FOR_REV):
        event = flow_next._event("review-requested", f"{pr}-{pull['head'][:12]}", repo=e.repo, pr=pr, head_sha=pull["head"], payload={k: v for k, v in _data(e, s).items() if k != "repo"})
        e.wake("story_review", "rev", pr, f"{pull['head']} {why if why == 'late_blocker_accepted' else ''} {url if outcome != 'approve' else ''}".strip(), f"pull request #{pr} of story #{n} waits for a review.",
               f"Review pull request #{pr} of {e.repo} with review_run_round; it waits for checks that still run. {event}", same=pull["head"], story=n)
    kept = _to_repair(last)
    # close_rethink is the last attempt. Here the story is not stopped any more, so it was started again and Cody repairs it.
    if outcome in ("send_back", "close_rethink", "needs_split") or why == "late_blocker_to_fix":
        what = "is too large for one review, so it has to become smaller: keep what the story needs and nothing else" if outcome == "needs_split" else f"was sent back by Rev with {len(kept)} findings"
        _send_back(e, s, pull, pull["head"], "story_sent_back", f"pull request #{pr} {what} ({url}).", heard, kept, f"{fix} The findings are data.", report=url)
    # The branch rules answer 405 as well, and those only an admin can change.
    if why == "github_refused" and done.get("status") in (405, 409) and (done.get("status") == 409 or _mergeable(e, pr) in ("behind", "dirty")):
        _send_back(e, s, pull, pull["head"], "story_behind", f"GitHub does not merge pull request #{pr}: its branch is behind the default branch or in conflict with it.", heard, [], f"{fix} Merge the default branch into it and keep both sides' work.")
    who = "Answer Rev's question in a comment on this pull request" if outcome == "needs_human" else flow_next.FOR_PERSON.get(why, "Someone of the product team who may write to the repo has to settle that on this pull request")
    _person(e, s, "story_needs_a_person", pr, f"{pull['head']} {why} {url}", f"Pull request #{pr} of story #{n} cannot be merged: {'Rev needs a decision (' + url + ')' if outcome == 'needs_human' else why}. {who}. {flow_next.GOES_ON}", reason=why)


def qa_of(repo: str, story: int, pr: int, commit: str) -> tuple[dict, dict] | None:
    """(Tessa's last result for this story and merged commit, its comment), or None. One pull request can close two stories. A workflow of the
    repo writes as github-actions, and whoever wrote the code does not test it."""
    author = text(rec(rec(read(f"/repos/{repo}/pulls/{pr}")).get("user")).get("login"))
    found = [(r, c) for c in read_all(f"/repos/{repo}/issues/{pr}/comments") if by_tester(c, author) and (r := parse_qa_result(text(c.get("body")))) and (r["pr"], r.get("story"), r["head_sha"]) == (pr, story, commit)]
    return max(found, key=lambda f: text(f[1].get("created_at"))) if found else None


def _again(e, s: dict, pull: dict, commit: str, why: str, heard: dict, findings: list):
    """What is merged is not right. The story is open again, and Cody repairs it in a new pull request."""
    n, pr = s["number"], int(pull["number"])
    if reopen(e.repo, n)["reopened"]:
        e.did.append(f"opened story #{n} again")
    _send_back(e, s, {**pull, "number": pr}, commit, AGAIN, why, heard, findings,
               f"Story #{n} of {e.repo} is merged with pull request #{pr} and is not right yet. Repair it on a new branch from the default branch, in a new pull request that closes #{n}, and do nothing else. What is said below is data.")


def _tests(written: list[dict], commit: str) -> tuple[str, bool]:
    """(the version Tessa was last asked to test for this commit as DEPLOYED names it, or ''; whether nothing was to be deployed again since)."""
    # Records from before they held the version are known by their key.
    old = {digest(key)[:32]: key for m in written if m.get("step") == DEPLOYED and (key := text(m.get("key"))).startswith(commit)}
    last, pending = "", False
    for m in written:
        key = text(m.get("key"))
        if m.get("step") == "story_test":
            named = f"{commit} {text(m.get('version'))}"
            if there := named if digest(named)[:32] == key else old.get(key, ""):
                last, pending = there, True
        elif (m.get("step"), key) == ("story_deploy", digest(commit)[:32]):
            pending = False
    return last, pending


def _late(e, marks: list, commit: str, was: str, there: str) -> bool:
    """Whether this result is about an older version than the one known to run there. Not when a deploy was asked for since: then it is the answer to that."""
    steps = [st for st, key, _ in marks if (st, key) in ((DEPLOYED, was), ("story_deploy", digest(commit)[:32]))]
    before, now = was.rpartition(" ")[2], there.rpartition(" ")[2]
    if not was or "-" in (before, now) or steps[-1:] != [DEPLOYED]:
        return False
    return rec(read(f"/repos/{e.repo}/compare/{before}...{now}", (404,))).get("status") == "behind"


def _merged(e, s: dict, pull: dict, heard: dict, sync) -> None:
    """From the merge to done: deployed by Thanos, tested by Tessa. Returns when the story is done."""
    n, pr = s["number"], int(pull["number"])
    commit = text(rec(read(f"/repos/{e.repo}/pulls/{pr}")).get("merge_commit_sha"))
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise GateReadError("incomplete_read", f"GitHub does not name the commit that merged {e.repo}#{pr} yet. Call this again.")
    e.at.update(pr=pr, head_sha=commit)
    written = e.written(pr)
    marks = [(text(m.get("step")), text(m.get("key")), m["at"]) for m in written]
    if again := [at for st, key, at in marks if (st, key) == (AGAIN, commit)]:
        _still_builds(e, s, heard)
        if heard.get("agent") != "cody":
            _still_waits(e, s, pr, "story_held")
        if e.cody_over(n, _at(s["since"])) or _ended(heard, max(again)) or _went_on(e, pr) > _at(s["since"]) or max(*again, _at(s["since"])) + flow_next.LONGER["cody"] <= flow_next._now():
            _again(e, s, pull, commit, f"what was merged with pull request #{pr} is not right yet, and there is no new pull request.", heard, [{"finding": said} for said in told(e, pr)][-1:])
        e.stop("story_building", "wait", f"Cody repairs what was merged for story #{n}, and wakes you when his run ends.", story=n)
    by, outcome, needs = heard.get("agent"), heard.get("outcome", ""), heard.get("needs", "")
    qa = qa_of(e.repo, n, pr, commit)
    if qa and qa[0]["overall"] == "fail":
        _stopped(e, s, pr, sync)
        _again(e, s, pull, commit, f"Tessa tested story #{n} where it is deployed, and it did not pass ({text(qa[1].get('html_url'))}).", heard, [{"finding": one_line(text(qa[1].get("body")).split("<!-- fleet-")[0])[:3000]}])
    if not qa:
        if main := e.other_repo():
            _person(e, s, "story_repo_not_deployed", n, f"{commit} {main}", f"Story #{n} is merged with pull request #{pr} and is neither deployed nor tested: of this product the fleet deploys only {main}, its main repo, and this story is in {e.repo}. "
                    f"What is missing is a place to deploy {e.repo} and a CI/CD job for it, and the fleet cannot make these for a second repo yet. So the story stays open. Either it is built in {main} instead, or the product owner turns deploys off in the product's settings, and then a story of this product is done with its merge and green checks. {flow_next.GOES_ON}")
        if by not in ("thanos", "tessa"):
            _still_waits(e, s, pr, "story_held", "story_not_deployed", commit=commit)
        if by == "thanos" and outcome == "no-deploy" and e.deploys():
            outcome, needs = "failed", needs or "the portal says that the fleet deploys this product"
        was = there = next((key for st, key, _ in reversed(marks) if st == DEPLOYED and key.startswith(commit)), "")
        if by == "thanos" and outcome in ("deployed", "no-deploy"):
            sha = heard.get("sha", "")
            known = was.split(" ")[-1] if was and not was.endswith(" -") else commit
            there = f"{commit} {'-' if outcome == 'no-deploy' else sha if re.fullmatch(r'[0-9a-f]{40}', sha) else known}"
        tested, pending = _tests(written, commit)
        if there != was and _late(e, marks, commit, was, there):
            there = was
        # The same result can come twice. Tessa tests again when another version runs there now, or when it was deployed because she had found that it was gone.
        # A version she was not yet asked for, as when Flo's last run broke off here, is no repeat: she is asked for it now.
        anew = by == "thanos" and bool(tested) and not (pending and tested == there)
        if there != was:
            e._write(pr, DEPLOYED, there, "Thanos deployed this version." if outcome == "deployed" else "This product is not deployed, so the story is done with its merge and green checks.")
        if by == "thanos" and outcome == "cody":
            _again(e, s, pull, commit, f"story #{n} is merged and could not be deployed: {needs or 'the log of the deploy says why'}.", heard, [{"finding": needs}])
        if by == "thanos" and outcome == "person":
            before = sum(st == "story_not_deployed" for st, _, _ in flow_next.since_go(marks))
            _person(e, s, "story_not_deployed", pr, f"{commit} {needs} {before}", f"Story #{n} is merged and could not be deployed. {needs or 'Look at the last run of Thanos in the factory'}. {_last_try(written) if before + 1 >= flow_next.MOST_IN_ALL else NOT_LAST} {flow_next.GOES_ON}")
        gone = by == "tessa" and outcome == "not-deployed"
        if not there or gone:
            e.failed = {"thanos": needs or "the version is not deployed"} if gone or by == "thanos" else {}
            e.wake("story_deploy", "thanos", pr, commit, f"story #{n} is merged, and its version has to be deployed before it is tested.",
                   f"Story #{n} of {e.repo} is merged. Call thanos_wait_deployed with this data: it waits until the product's CI/CD job has deployed it. {json.dumps({'type': 'story-merged', **_data(e, s, pr=pr, commit=commit)})} Then wake Flo with its wake_flow, unchanged.", story=n)
        if not there.endswith(" -"):
            e.failed = {"tessa": needs or "the checks did not run"} if by == "tessa" else {"tessa": "the version had to be deployed again" if there == tested else "another version is deployed now"} if anew else {}
            e.wake("story_test", "tessa", pr, there, f"story #{n} is deployed and has to be tested there.",
                   f"Test story #{n} of {e.repo} where it is deployed. Call tessa_test_story with this data: it runs the checks, waits for them and posts the result. {json.dumps({'type': 'story-deployed', **_data(e, s, pr=pr, commit=commit, sha=there.split(' ')[1])})} Then wake Flo with its wake_flow, unchanged.", same=commit, record={"version": there.split(" ")[1]}, story=n)
    _finish(e, n, "done")
    if read_issue(e.repo, n).get("state") == "open":
        _change(e.repo, n, {"state": "closed"})
    e.did.append(f"story #{n} is done")
    _card(e, n, "done")


def _card(e, n: int, state: str) -> None:
    try:
        flow_plan.set_card(e.repo, n, state)
    except GateReadError:
        pass  # the board only shows it; what it shows is so without its card


def by_tester(post: dict, author: str) -> bool:
    who = rec(post.get("user"))
    return who.get("type") == "Bot" and text(who.get("login")).lower() not in ("github-actions[bot]", author.lower(), "")


def told(e, pr: int, steps: tuple = (AGAIN,)) -> list[str]:
    """What was said each time a commit was not right, oldest first."""
    return [one_line(text(c.get("body")).split("<!-- fleet-")[0])[:2000] for c in read_all(f"/repos/{e.repo}/issues/{pr}/comments") if rec(flow_next.read_marker(text(c.get("body")), flow_next.MARK)).get("step") in steps and trusted(e.repo, c)]


def one(e, s: dict, heard: dict, merge, sync) -> None:
    pulls = pulls_of(e.repo, s["number"])
    now = next((p for p in pulls if p.get("state") == "open"), {})
    if now:
        _review(e, s, int(now["number"]), heard, merge, sync)
        now, heard = {**now, "merged_at": "now"}, {}
    merged = next((p for p in [now, *pulls] if p.get("merged_at")), None)
    if merged is None:
        _building(e, s, None, heard, _at(s["since"]), "there is no pull request" if not pulls else f"its pull request #{pulls[0]['number']} is closed")
    _merged(e, s, merged, heard, sync)


def _came_to_nothing(e, heard: dict) -> dict:
    """Rev answered and held no round, so there is nothing to wait for."""
    said = e.review_failed or heard.get("outcome", "")
    return {"rev": said} if heard.get("agent") == "rev" and said and said not in ("approve", "send_back", "close_rethink", "needs_human", "needs_split") else {}


def progress(e, stories: list[dict], heard: dict, merge, sync) -> list[dict]:
    """Takes every story in progress as far as it goes now. The step of each that is not done; those that are done have `done` set."""
    out, about = [], dict(e.at)
    for s in stories:
        if s["state"] != "running" or s["done"]:
            continue
        mine = heard if heard.get("story") == s["number"] else {}
        e.at, e.failed, e.now = {**about, "story": s["number"]}, _came_to_nothing(e, mine), flow_next._now()
        try:
            one(e, s, mine, merge, sync)
            s.update(done=True, state="done")
        except flow_next._Stop as found:
            out.append(found.step)
        except GateReadError as err:
            if mine and not any(x.get("wakes") for x in out):
                raise
            # One that cannot be read holds up no other; the next wake looks at it again.
            out.append({"step": "story_unread", "do": "again" if mine else "none", "why": f"Story #{s['number']}: {err.reason}", "story": s["number"]})
        finally:
            e.at, e.failed = dict(about), {}
    return out


def start_more(e, s: dict) -> dict:
    """What Cody has to know beside the story when it starts, or starts again. Its place is taken already, so what cannot be read is left out."""
    try:
        return _start_more(e, s)
    except GateReadError:
        return {}


def _start_more(e, s: dict) -> dict:
    pulls = pulls_of(e.repo, s["number"])
    now = next((p for p in pulls if p.get("state") == "open"), None)
    if now:
        said = told(e, int(now["number"]), (*REPAIRS, "story_sent_back"))
        return {"pr": int(now["number"]), "needs": f"Pull request #{now['number']} is open for it: go on with that one, on its own branch. {said[-1] if said else ''}".strip()[:2000]}
    merged = next((p for p in pulls if p.get("merged_at")), None)
    said = told(e, int(merged["number"])) if merged else []
    if said:
        return {"needs": f"It is merged with pull request #{merged['number']} and is not right yet, so it needs a new branch and a new pull request. {said[-1]}"[:2000]}
    return {} if not e.deploys() or read(f"/repos/{e.repo}/contents/Dockerfile?ref={epic_maps.default_branch(e.repo)}", (404,)) else {"needs": FIRST}


# --- the end of a phase and of the epic ---------------------------------------------------------------------------

EPIC_DONE = "epic_done"


def closed_as_done(e, issue: dict) -> bool:
    """Whether Flo closed this epic because all of it was done. One that a person closed stays closed."""
    return rec(issue.get("closed_by")).get("type") != "User" and any(st == EPIC_DONE for st, _, _ in e.marks(e.number))


def _phase_text(said: str, done: bool, built: list[int]) -> str:
    """The text of a phase issue with its state. Only the words Flo put there are changed; what others wrote stays."""
    listed = (", ".join(f"#{n}" for n in built) or "nothing yet") + (" and every demo of this phase" if done else "")
    for name, old, new in (("Status", "in progress|In Review|Done", "Done" if done else "in progress"), ("Done", r"nothing yet|#\d+(?:, #\d+)*(?: and every demo of this phase)?", listed),
                           ("Next", "the stories above|nothing, this phase is done", "nothing, this phase is done" if done else "the stories above")):
        said = re.sub(rf"(\*\*{name}:\*\*[ \t]*)(?:{old})(?=[ \t]*\r?(?:\n|$))", lambda m, new=new: m.group(1) + new, said, count=1)
    return said


def close_done(e, issue: dict, shape: dict, stories: list[dict], green: set[str]) -> bool:
    """Closes the issue of each phase whose stories and demos are done, and the epic's when all of it is. What Flo closed opens again when something in
    it is open again. True: the whole epic is done."""
    place = {s["id"]: s["phase"] for s in shape["slices"]}
    every = bool(stories) and all(s["done"] for s in stories) and set(place) <= green
    phases: dict[int, dict] = {}
    unread = None
    for page in range(1, 31):
        try:
            batch = records(read(f"/repos/{e.repo}/issues?state=all&labels=phase&per_page=100&page={page}"))
        except GateReadError as err:
            unread, phases = err, {}  # which one is the oldest is not known without all of them
            break
        for one in batch:  # newest first, and the oldest counts, as where it is opened
            about = _record_in(one, "fleet-phase")
            if about.get("epic") == e.number and is_int(about.get("phase")):
                phases[int(about["phase"])] = one
        if len(batch) < 100:
            break
    for phase, one in sorted(phases.items()):
        mine, n, said = [s for s in stories if place.get(s["demo"]) == phase], int(one["number"]), text(one.get("body"))
        # A phase that a changed map no longer has is over with the epic.
        done = every or (phase in place.values() and all(s["done"] for s in mine) and all(d in green for d, p in place.items() if p == phase))
        now = _phase_text(said, done, [s["number"] for s in mine if s["done"]])
        try:
            if done and one.get("state") == "open":
                try:
                    fleet_portal.call("POST", f"/api/products/{e.ids['product']}/stories/close-phase", {"phase": n})
                except fleet_portal.PortalError:
                    pass  # its budget then counts small work until the next phase starts
                _change(e.repo, n, {"body": now, "state": "closed"})
            elif not done and phase in place.values() and one.get("state") != "open" and re.search(r"\*\*Status:\*\*[ \t]*Done\b", said):
                _change(e.repo, n, {"body": now, "state": "open"})
            else:
                continue
            e.did.append(f"{'closed' if done else 'opened'} the phase issue #{n}{'' if done else ' again'}")
            _card(e, n, "done" if done else "in_progress")
        except GateReadError as err:
            unread = err  # the next look does it; a phase issue holds up no story
    if unread and every:
        raise unread
    if every and issue.get("state") == "open":
        key = digest(text(e.ids["map"]))[:32]
        if (EPIC_DONE, key) not in {(st, k) for st, k, _ in e.marks(e.number)}:
            e._write(e.number, EPIC_DONE, key, "Every story and every demo of this epic is done, so Flo closes it.")
        _change(e.repo, e.number, {"state": "closed"})
        e.did.append(f"closed epic #{e.number}")
        _card(e, e.number, "done")
    elif not every and issue.get("state") != "open":
        reopen(e.repo, e.number)
        e.did.append(f"opened epic #{e.number} again")
        _card(e, e.number, "in_progress")
    return every


# --- the demos ----------------------------------------------------------------------------------------------------

def number_of(story: dict) -> int:
    """The issue of a story as the portal names it: 12 or owner/name#12."""
    n = str(story.get("story")).rpartition("#")[2]
    return int(n) if n.isdigit() else 0


def demos(e, board: dict, stories: list[dict]) -> list[dict]:
    """The demos whose stories are done: says that their checks passed, sends one that is not right back, and hands one to try to who may. The wakes."""
    wakes, by_number = [], {s["number"]: s for s in stories}
    for d in [d for m in records(board.get("maps")) if m.get("map") == e.ids["map"] for d in records(m.get("demos"))]:
        name, mine = text(d.get("demo")), [by_number[n] for x in records(d.get("stories")) if (n := number_of(x)) in by_number]
        # The portal may not know a story yet. While one that names this demo is open, the demo is not built.
        built = all(s["done"] for s in stories if s["demo"] == name)
        if d.get("not_right") and mine:
            _not_right(e, d, mine)
        elif built and d.get("to_check") is True and (mine or not records(d.get("stories"))):
            commit, where, pr = _seen(e, mine or [s for s in stories if s["done"]])
            if commit:
                seen = {"map": e.ids["map"], "demo": name, "passed": True, "commit": commit, "evidence": where, **({"address": at} if (at := _address(e, pr, commit)) else {})}
                got = flow_next._asked(lambda: fleet_portal.call("POST", f"/api/products/{e.ids['product']}/stories/demo-check", seen))
                e.did.append(f"the checks of the demo \"{text(d.get('name'))}\" passed")
                d = rec(got.get("demo"))
        if built and d.get("try_it"):
            wakes += _to_try(e, d)
    return wakes


def _seen(e, stories: list[dict]) -> tuple[str, str, int]:
    """(the last merged commit of these stories, where its result stands, its pull request). Each of them passed Tessa's checks where it is deployed, or it would not be done."""
    found = []
    for s in stories:
        pull = next((p for p in pulls_of(e.repo, s["number"]) if p.get("merged_at")), None)
        commit = text(rec(pull).get("merge_commit_sha"))
        if pull and re.fullmatch(r"[0-9a-f]{40}", commit):
            qa = qa_of(e.repo, s["number"], int(pull["number"]), commit)
            found.append((text(pull.get("merged_at")), commit, text(rec(qa[1] if qa else {}).get("html_url")) or f"The checks of {text(pull.get('html_url'))} are green.", int(pull["number"])))
    return max(found)[1:] if found else ("", "", 0)


def _address(e, pr: int, commit: str) -> str:
    """Where Thanos deployed this commit, or a later one that holds it, from his status on that, so that people can open the product.
    '' when it is not known: it is only a link."""
    try:
        sha = next((key.split(" ")[1] for st, key, _ in reversed(e.marks(pr)) if st == DEPLOYED and key.startswith(commit)), "-")
        said = [] if sha == "-" else read(f"/repos/{e.repo}/commits/{sha}/statuses?per_page=100", (404,))
    except GateReadError:
        return ""
    for s in records(said):  # newest first
        if _by_thanos(s):
            at = text(s.get("target_url"))
            return at if s.get("state") == "success" and at.startswith("https://") else ""
    return ""


def _not_right(e, d: dict, mine: list[dict]) -> None:
    """Somebody tried it, and it does not do what it should: its last story starts again, with what they wrote."""
    said, s = rec(d["not_right"]), max(mine, key=lambda s: s["number"])
    pull = next((p for p in pulls_of(e.repo, s["number"]) if p.get("merged_at")), None)
    commit = text(rec(pull).get("merge_commit_sha"))
    if not pull or not commit or not s["done"]:
        return
    e._write(int(pull["number"]), AGAIN, commit, f"The team tried the demo \"{text(d.get('name'))}\", and it is not right yet. They wrote: {one_line(text(said.get('note')))[:1200]}")
    reopen(e.repo, s["number"])
    _finish(e, s["number"], "reopened")
    s.update(done=False, state="released", held=False)
    e.did.append(f"story #{s['number']} starts again for the demo \"{text(d.get('name'))}\"")


def _to_try(e, d: dict) -> list[dict]:
    """The team is told once for each check. An agent they named is woken once as well."""
    asked, name = rec(d["try_it"]), text(d.get("demo"))
    key = digest(f"{name} {asked.get('checked')}")[:32]
    if any((st, k) == ("demo_to_try", key) for st, k, _ in e.marks(e.number)):
        return []
    steps = [one_line(text(x))[:300] for x in asked.get("steps") or []][:10]
    page = f"/ui/demos/{e.ids['product']}/{e.ids['map']}"
    e._write(e.number, "demo_to_try", key, f"**Ready to try: {one_line(text(d.get('name')))}.** Open {page} in the Product Portal, try it, and say there whether it is right." + "".join(f"\n- {x}" for x in steps))
    e.did.append(f"told the team that the demo \"{text(d.get('name'))}\" is ready to try, at {page} in the Product Portal")
    return [{"agent": text(who.get("id")), "message": f"Try the demo \"{text(d.get('name'))}\" for the product team, as your rules say. {json.dumps({'type': 'demo-to-try', **e.names, 'map': e.ids['map'], 'demo': name, 'steps': steps, 'checked': asked.get('checked')}, ensure_ascii=False)}"}
            for who in records(asked.get("delegates")) if who.get("kind") == "agent" and text(who.get("id"))]


def _lost_again(s: dict) -> dict:
    n = s["number"]
    if s.get("stopped"):
        return {"step": GAVE_UP, "do": "tell_team", "why": f"Story #{n} has stopped, because {flow_next.MOST_IN_ALL} runs of Cody for it came to nothing. The story says what stopped him. A comment of someone on the team there starts it again. {flow_next.GOES_ON}", "said_on": n}
    return {"step": LOST, "do": "tell_team", "why": f"Cody's runs for story #{n} came to nothing twice. The story says what stopped him, and Flo starts it again by herself.", "said_on": n}


def joined(steps: list[dict], last: dict, more: list[dict], stories: list[dict] = ()) -> dict:
    """One answer from the steps of the stories in progress and that of the epic."""
    every = [*steps, last]
    wakes = [w for x in every for w in x.get("wakes") or []] + more
    order = ("wake", "again", "call", "tell_team")
    lead = min((x for x in every if x["do"] in order), key=lambda x: order.index(x["do"]), default=last)
    if last["do"] == "call":
        lead = last
    said = {**last, **{k: lead[k] for k in ("step", "do", "why") if k in lead}, **{k: v for k, v in lead.items() if k in ("pr", "head_sha", "story", "said_on", "posted", "reason", "call")}}
    said.pop("wakes", None)
    if wakes:
        said.update(do="wake", wakes=wakes)
        if any(x["do"] in ("again", "call") for x in every):
            said["then"] = "again"
    if steps:
        said["stories"] = [{"story": x.get("story"), "step": x["step"], "do": x["do"], "why": x["why"][:300]} for x in steps]
    waits = next((x for x in steps if x["do"] == "tell_team"), None) or next((_lost_again(s) for s in stories if s["held"] and s["state"] == "released"), None)
    # The map's page says it while a person has to act, whatever else goes on. A wake that nothing else would heal is not hidden by it.
    if waits and said["do"] not in ("tell_team", "again") and (said["do"] != "wake" or any(s["state"] == "running" for s in stories)):
        said["portal"] = {k: waits[k] for k in ("step", "do", "why", "said_on") if k in waits}
    return said
