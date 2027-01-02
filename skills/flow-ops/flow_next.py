"""The one next step for an epic whose map the team approved in the Product Portal, from the go to Cody's first story.

GitHub and the portal are read each time, and nothing is remembered elsewhere, so any wake about the epic can ask. What Flo may do herself is
done here: save the map, merge it through the merge gate, show it, open the phase issue and take a place for each story that may start. The rest is
an agent to wake, with the message, or a person to tell. Whom Flo was told to wake is written on GitHub, so asking twice wakes nobody twice, and
a wake that came to nothing is given again later. A problem goes to the agent who can solve it; a person is told only what is theirs, or what an
agent could not solve in a day (docs/flow-handoff.md, "Every way it can stop").
"""
from __future__ import annotations

import calendar
import json
import re
import threading
import time
from datetime import datetime, timezone

import epic_maps
import fleet_attempts
import fleet_portal
import flow_checks
import flow_cloud
import flow_plan
import flow_story
from fleet_github import GateReadError, checks_not_green, may_write, read, read_all, read_pull, read_settings, rec, records, reviewer_login, same_login, text
from fleet_issues import checked, digest, find, keys_of, labels_of, read_issue, trusted
from fleet_markers import format_marker, is_int, one_line, parse_epic_verdict, parse_verdict, read_marker, with_marker
from fleet_write import comment, plain_text

MARK = "fleet-next-step"
#: A person had to act, and answered since: in a comment, or with a go in the Product Portal.
GONE_ON = "story_goes_on"
CLOCKS_DIFFER = 300
#: How long this waits for the checks of the map's pull request. Nothing tells Flo on a factory that checks have finished.
WAIT_SECONDS, LOOK_SECONDS = 15 * 60, 15
#: One run of Flo's at a time looks at a map (portal/src/stories/flow-turns.ts). Another one waits this long and
#: then says "again", because a run that ended without a word holds the turn for 20 minutes.
TURN_SECONDS, TURN_LOOK_SECONDS = 16 * 60, 10
#: A run that works says so this often, because the portal gives the turn away when it has heard nothing for 20 minutes.
RENEW_SECONDS = 5 * 60
#: A repo whose checks have not begun by then has none for this pull request.
NO_CHECKS_SECONDS = 3 * 60
#: An agent that was woken has this long before it is woken for the same thing again, and is woken this often in a day.
AGAIN_SECONDS, MOST_WAKES, DAY = 30 * 60, 3, 24 * 3600
#: So often in all, over any number of days, an agent is woken for the same thing, or a story's run may come to nothing, without anything new in
#: between. Then it stops and the team is told once; an answer of theirs starts the count anew. Nothing is paid for without end.
MOST_IN_ALL, STOPPED = 5, "-stopped"
#: A person stopped the agent's run in the factory. Nobody is woken for it again until the team says so.
CANCELLED = "-cancelled"
#: Cody has longer: his repair has to be reviewed and merged before the checks can pass. For a story Flo learns from the portal
#: when his run has ended (cody_over). Rev and Archie can work for more than half an hour. The Product Portal waits as long as they have before it wakes Flo (portal/src/fleet/lost-work.ts).
#: The hours are two minutes short: the Product Portal starts her after an hour, and a few seconds too early would cost another one.
LONGER = {"cody": 2 * 3600, "story_deploy": 40 * 60, "cloud_setup": 40 * 60, "tessa": 58 * 60, "rev": 58 * 60, "archie": 58 * 60}
#: The checks of one pull request are started again this often in a day.
MOST_RUNS = 3
#: The team's answer to a blocker in the approved map. Rev reads it by the same rule (epic_round.py).
MAP_STAYS = re.compile(r"^[\s\"'*“]*the map stays( as it is)?[\"'*”]*\s*([.,;:!]|$)", re.I | re.M)
#: The Product Portal wakes Flo by itself, and once a day to look whether a person has done what they had to (portal/src/fleet/lost-work.ts). Nothing tells it what happens on GitHub.
NOW = "write to her on the map's page in the Product Portal"
GOES_ON = f"After that Flo goes on. She looks once a day by herself, but no longer after a week without progress. From then on, and to have her look at once, {NOW}."
#: How a text ends that says what comes after it, in this version and before.
_ENDS = re.compile(r"\s*(?:[^.]*press Tell Flo to go[^.]*|Nothing has to be pressed after that[^.]*|After that Flo goes on|She looks once a day by herself[^.]*|From then on, and to have her look at once[^.]*)\.", re.I)


def anew(said: str, settle: str = "") -> str:
    """What a person was told earlier, with how it goes on as it is now: an older text names a button that is gone."""
    said = _ENDS.sub("", said).strip()
    return f"{said}{f' {settle}' if settle not in said else ''} {GOES_ON}"


LOST_WAKE = "that wake was lost, and the Product Portal wakes you again by itself."
NO_CHECKS = "(no checks reported)"
#: Reasons of the merge gate that Rev can settle with a round.
FOR_REV = ("no_approval", "head_moved", "approval_has_no_verdict_record", "record_for_another_pull_request", "record_for_another_head", "late_blocker_accepted",
           "approval_withdrawn", "verdict_is_not_approve", "later_verdict_unreadable")
#: Reasons of the merge gate that only a person can settle: who, and what to do.
FOR_PERSON = {
    "reviewer_identity_not_configured": "A fleet admin has to set Rev's GitHub login (SDLC_REVIEWER_LOGIN, or review.reviewer_login in sdlc.yaml)",
    "author_cannot_approve": "A fleet admin has to give Rev and Flo two different GitHub Apps, because nobody approves their own pull request",
    "pull_request_is_draft": "Whoever made this pull request a draft has to mark it ready for review",
    "merge_method_not_allowed": "An admin of the repo has to allow merge commits or squash merges",
    "github_refused": "An admin of the repo has to see which rule of the default branch refuses Flo's merge, or whether her GitHub App lacks Contents (write)",
}
#: What the Ready check says about Rev's review of the epic; the rest of its errors on an epic are about the epic's text or map.
ABOUT_REVIEW = re.compile(r"epic \S+ (has no clean review record|review (record|outcome|is stale)|text was not given)")
#: GitHub did not answer, so nothing could be looked at. The portal is told, and goes on looking also when that lasts for more than a week (lost-work.ts).
UNREADABLE, GITHUB_DOWN = ("github_unreachable", "github_failed"), "github_down"
_sleep, _now = time.sleep, time.time


class _Stop(Exception):
    """The step was found."""

    def __init__(self, step: dict):
        self.step = step


class _Epic:
    """One epic on its way. `at` is what every answer says about it, `did` what this call did."""

    def __init__(self, repo: str, ids: dict, again: bool, limit, checks: str = "", needs: str = "", review_failed: str = ""):
        self.repo, self.ids, self.again, self.limit = repo, ids, again, limit
        # What the agent who looked at the checks said: fixed, or who has to go on, and what they need.
        self.checks, self.needs = checks, needs
        # Why the review Rev was woken for was not held. He answered, so there is nothing to wait for.
        self.review_failed = review_failed
        #: By agent, why what they were woken for came to nothing, for the step that is looked at now.
        self.failed = {"rev": review_failed} if review_failed else {}
        self.now = 0.0
        self.last: dict = {}  # the last wake for this map, as the portal knows it
        self.ended: dict = {}  # when, by wait: those that are over, because the factory says that the agent's run has ended
        self.out_of_steps: list = []  # those of them whose run had used all its steps
        self.stopped: dict = {}  # when, by wait: those whose run a person stopped in the factory
        self.live: dict = {}  # its state, by wait: those whose run the portal saw in the factory in the last two hours, also one that waits for its budget
        self.reason = ""  # why the last run of the agent that is asked now came to nothing, where that is known
        self.waits: dict = {}  # everybody this call found that Flo waits for, or wakes, as the portal is told
        self.turn: _Turn | None = None  # the turn this run has
        self.go = 0.0  # when a person last told Flo to go, or wrote to her on the map's page
        self.acted = 0.0  # when somebody of the team answered, as this call found
        self._deploys: bool | None = None
        self._deployed_repo = ""  # the one repo of the product that has a place to deploy and a CI/CD job
        self.no_deploy_yet = False  # the product deploys, and its CI/CD job is not there yet
        self.number, self.did = 0, []
        self.stays = False  # that the approved map stays as it is, as MAP_STAYS says it
        self.answered = False  # someone of the team wrote on the epic after Rev's last report
        self.at: dict = {"repo": repo, "product_id": ids["product"], "map_id": ids["map"]}

    @property
    def names(self) -> dict:
        return {"repo": self.repo, **({"epic": self.number} if self.number else {}), "product_id": self.ids["product"], "map_id": self.ids["map"]}

    def stop(self, step: str, do: str, why: str, **more):
        raise _Stop({"step": step, "do": do, "why": why, **self.at, **({"epic": self.number} if self.number else {}), "did": self.did, **more})

    def written(self, on: int) -> list[dict]:
        """The records on an issue or pull request, oldest first, each with `at`, when it was written."""
        posts = [(read_marker(text(p.get("body")), MARK), p) for p in read_all(f"/repos/{self.repo}/issues/{on}/comments")]
        return [{**mark, "at": _seconds(text(p.get("created_at")))} for mark, p in posts if mark and trusted(self.repo, p)]

    def marks(self, on: int) -> list[tuple[str, str, float]]:
        """(step, key, when) of what was written down on an issue or pull request, oldest first."""
        return [(text(m.get("step")), text(m.get("key")), m["at"]) for m in self.written(on)]

    def goes_on(self, on: int, at: float, said: str) -> None:
        """A person answered at `at`: what was asked and counted on this issue before is settled."""
        self.acted = max(self.acted, at)
        self._write(on, GONE_ON, digest(f"{at}")[:32], said, go=_iso(at))

    def _answered(self, on: int) -> None:
        """An agent was asked as often as it is in all, or a person stopped its run, and somebody of the team answered since."""
        stop = max((at for st, _, at in since_go(self.marks(on)) if st.endswith((STOPPED, CANCELLED))), default=0.0)
        if stop and (at := self.go if self.go > stop else flow_story.word_since(self, [on], stop)):
            self.goes_on(on, at, "The team answered, so the work goes on.")

    def _said(self, on: int, step: str, key: str) -> list[float]:
        """When this step was said about this very text or commit, oldest first."""
        return [at for s, k, at in since_go(self.marks(on)) if (s, k) == (step, key)]

    def deploys(self) -> bool:
        """Whether the fleet deploys this product. Without a clear no it does, so that nothing is done untested."""
        if self._deploys is None:
            try:
                status, got = fleet_portal.call("GET", f"/api/agent/products/{self.ids['product']}/environment")
                self._deploys = not (status == 200 and rec(got).get("deploy") is False and rec(got).get("thanos") != "unreadable")
                self._deployed_repo = text(rec(got).get("repository")) if status == 200 else ""
            except fleet_portal.PortalError:
                return True
        return self._deploys

    def other_repo(self) -> str:
        """The repo the fleet deploys for this product, when that is not this one. '' when it is, when nothing is deployed and when nobody can say."""
        return self._deployed_repo if self.deploys() and self._deployed_repo and not same_login(self._deployed_repo, self.repo) else ""

    def _write(self, on: int, step: str, key: str, said: str, **more) -> None:
        comment(self.repo, on, with_marker(said, format_marker(MARK, {"v": 1, "step": step, "key": key, "epic": self.number, **more})))

    def tell(self, step: str, on: int, key: str, why: str, **more):
        """A person decides. It is said once on GitHub, and in every answer."""
        posted = not self._said(on, step, key)
        if posted:
            self._write(on, step, key, f"{NOT_YET if step == flow_story.LOST or step.endswith('-stuck') else WAITS} {why}")
        self.stop(step, "tell_team", why, said_on=on, posted=posted, **more)

    def _in_all(self, on: int, step: str, key: str, root: str) -> int:
        """How often this was asked since the team last answered, over any number of days."""
        if not root:
            return len(self._said(on, step, key))
        marks = self.written(on)
        gone = max((m["at"] for m in marks if m.get("step") == GONE_ON), default=0.0)
        return sum(m.get("step") == step and (m.get("key") == key or root in (m.get("same"), m.get("key"))) for m in marks if m["at"] >= gone)

    def ask(self, step: str, agent: str, on: int, about: str, why: str, since: float = 0, first=lambda: None, record: dict | None = None, same: str = "") -> dict | None:
        """None when the agent may be woken for this very text or commit, which is then written down; else what to do instead. A wake from before
        `since` was answered, so it is no reason to wait. It counts all the same. `first` makes what the agent needs: when that fails, it was not woken. `record` is written down with the wake.
        `same`: what of `about` stays when only the last try is another one; the wakes in all are counted by it."""
        key, name, root = digest(about)[:32], agent.capitalize(), digest(same or about)[:32]
        self._answered(on)
        every = self._said(on, step, key)
        asked = [at for at in every if at > _now() - DAY]
        ref = f"{step}:{on}:{key}"
        over = self._over(agent, ref, max(asked, default=0.0))
        if self.cancelled(ref, max(every, default=0.0)) or any(st == f"{step}{CANCELLED}" for st, _, _ in since_go(self.marks(on))):
            self.waits.pop(ref, None)
            return {"do": "tell_team", "as": CANCELLED, "key": root, "why": stopped_by_a_person(name)}
        if ref in self.live and since != float("inf"):
            return {"do": "wait", "why": still_there(name)}
        left = 0 if over else int(asked[-1] + LONGER.get(step, LONGER.get(agent, AGAIN_SECONDS)) - _now()) if asked and asked[-1] > since else 0
        if left > 0 and not self.again:
            return {"do": "wait", "why": f"{name} was woken for this {max(int(_now() - asked[-1]), 0) // 60} minutes ago and wakes you when it is done. Wake nobody. If nothing has come in {left // 60 + 1} minutes, {LOST_WAKE}"}
        if len(asked) >= MOST_WAKES:
            self.waits.pop(ref, None)  # a person is next, so the portal wakes nobody for it
            return {"do": "tell_team", "key": f"{key}-{int(asked[0])}", "why": f"{name} was woken {len(asked)} times in a day and this did not change: {why}{self.reason} {tries_again(name)}"}
        times = self._in_all(on, step, key, root if root != key else "")
        if times >= MOST_IN_ALL:
            self.waits.pop(ref, None)
            return {"do": "tell_team", "as": STOPPED, "key": root, "why": in_all(name, times, why, self.reason)}
        first()
        self._write(on, step, key, f"Flo wakes {name}: {why}", **({"same": root} if root != key else {}), **(record or {}))
        self._woken(ref)
        return None

    def _over(self, agent: str, ref: str, asked: float) -> bool:
        """Whether the run that was woken at `asked` has ended. One that ended before that was an earlier one. Not for Cody: after his run Rev still looks at what he made."""
        if agent != "cody":
            self.waits.setdefault(ref, {"agent": agent, "ref": ref, "woken": False})
        self.reason = " The last run used all the steps it is allowed before it was done." if ref in self.out_of_steps else ""
        return agent != "cody" and _time_of(self.ended.get(ref)) > asked

    def cancelled(self, ref: str, asked: float) -> bool:
        """Whether a person stopped the run that was woken at `asked`, and nobody of the team said since that it goes on."""
        at = _time_of(self.stopped.get(ref))
        return at > asked > 0 and self.go <= at

    def cody_live(self, story: int) -> bool:
        """Whether his run for this story is still there, as the portal saw in the factory in the last two hours. It can wait for days, for its budget or for a person, and goes on
        after that, so time alone never makes it lost."""
        ref = f"cody_story:{story}"
        if ref in self.live:
            self.waits.setdefault(ref, {"agent": "cody", "ref": ref, "woken": False})
        return ref in self.live

    def cody_over(self, story: int, asked: float) -> bool:
        """Whether the run of Cody that was woken for this story at `asked` has ended, as the factory says. The portal says so only when whom he woke is done
        too, and forgets it when he is woken again. Asking tells the portal that Flo waits for him."""
        ref = f"cody_story:{story}"
        self.waits.setdefault(ref, {"agent": "cody", "ref": ref, "woken": False})
        return _time_of(self.ended.get(ref)) > asked

    def cody_woken(self, story: int) -> None:
        ref = f"cody_story:{story}"
        self.waits[ref] = {"agent": "cody", "ref": ref, "woken": True}

    def _woken(self, ref: str) -> None:
        if ref in self.waits:
            self.waits[ref]["woken"] = True

    def _lately(self, step: str, agent: str, why: str) -> dict | None:
        """As `ask`, while there is no issue yet to write it on: the portal knows the last wake."""
        at = _time_of(self.last.get("at"))
        left = 0 if self._over(agent, f"{step}:0:", at) else int(at + LONGER.get(agent, AGAIN_SECONDS) - _now())
        same, times = self.last.get("step") == step, self.last.get("times")
        if same and self.cancelled(f"{step}:0:", at):
            self.waits.pop(f"{step}:0:", None)
            return {"do": "tell_team", "as": CANCELLED, "why": stopped_by_a_person(agent.capitalize())}
        if same and f"{step}:0:" in self.live and not self.failed.get(agent):
            return {"do": "wait", "why": still_there(agent.capitalize())}
        if same and is_int(times) and times >= MOST_IN_ALL and self.go <= at and (left <= 0 or self.again):
            self.waits.pop(f"{step}:0:", None)
            return {"do": "tell_team", "as": STOPPED, "why": in_all(agent.capitalize(), times, why, self.reason)}
        if same and is_int(times) and times >= MOST_WAKES and at > _now() - DAY and (left <= 0 or self.again):
            self.waits.pop(f"{step}:0:", None)
            return {"do": "tell_team", "why": f"{agent.capitalize()} was woken {times} times and this did not change: {why}{self.reason} {tries_again(agent.capitalize())}"}
        if self.again or not same or left <= 0:
            self._woken(f"{step}:0:")
            return None
        return {"do": "wait", "why": f"{agent.capitalize()} was woken for this {max(int(_now() - at), 0) // 60} minutes ago and wakes you when it is done. Wake nobody. If nothing has come in {left // 60 + 1} minutes, {LOST_WAKE}"}

    def wake(self, step: str, agent: str, on: int, about: str, why: str, message: str, record: dict | None = None, same: str = "", **more):
        """Rev or Archie. `about` is the text or commit it is for; `on` 0: there is no issue yet to write it on, and the agent finds what is there."""
        failed = self.failed.get(agent, "")
        if failed:
            why = f"{why} {'The last review could not be held' if agent == 'rev' else 'The last try came to nothing'}: {failed}"
        instead = self.ask(step, agent, on, about, why, since=float("inf") if failed else 0, record=record, same=same) if on else self._lately(step, agent, why)
        if instead and instead["do"] == "tell_team" and not on:
            self.stop(f"{step}{instead.get('as', '-stuck')}", "tell_team", instead["why"], **more)
        if instead and instead["do"] == "tell_team":
            self.tell(f"{step}{instead.get('as', '-stuck')}", on, instead["key"], instead["why"], **more)
        if instead:
            self.stop(step, "wait", instead["why"], **more)
        self.stop(step, "wake", why, wakes=[{"agent": agent, "message": message}], **more)


#: How a text begins that says what a person has to do, and one that says what an agent did not manage and is asked again.
WAITS, NOT_YET = "**This waits for a person.**", "**This did not work yet.**"


def tries_again(name: str) -> str:
    return f"Flo asks {name} again by herself, a day after the first try at the latest. Who can see the factory finds the reason in {name}'s last runs."


def stopped_by_a_person(name: str) -> str:
    return f"A person stopped {name}'s run for this in the factory, so Flo does not wake {name} again by herself. To have it go on, {NOW}."


def still_there(name: str) -> str:
    return f"{name}'s run for this is still there in the factory. It can wait for its budget or for a person, and it goes on after that, so {name} is not woken a second time. Wake nobody."


def in_all(name: str, times: int, why: str, reason: str) -> str:
    return f"{name} was woken {times} times for this and nothing changed: {why}{reason} So Flo does not ask {name} again by herself. Who can see the factory finds the reason in {name}'s last runs. When it is settled, {NOW}, and she asks anew."


def since_go(marks: list[tuple[str, str, float]]) -> list[tuple[str, str, float]]:
    """What was written down after the team last said that it goes on: a wake or a message from before then is settled."""
    at = max((i for i, m in enumerate(marks) if m[0] == GONE_ON), default=-1)
    return marks[at + 1:]


def _time_of(said) -> float:
    """go.at of the wake. A time to come would count for ever."""
    try:
        at = datetime.fromisoformat(said.replace("Z", "+00:00")) if isinstance(said, str) else None
        return min(at.timestamp(), _now()) if at else 0.0
    except ValueError:
        return 0.0


def _go_time(said) -> float:
    """The same for the go itself. One that is later than now is refused; clocks may differ a little."""
    try:
        at = datetime.fromisoformat(said.replace("Z", "+00:00")).timestamp() if isinstance(said, str) else 0.0
    except ValueError:
        at = 0.0
    if at > _now() + CLOCKS_DIFFER:
        raise GateReadError("input_invalid", "go_at is later than now. It is go.at of your wake, unchanged; leave it out when the wake has none.")
    return _time_of(said)


def _needs(said: str) -> str:
    """One sentence of another agent. It can quote a log, and a secret or a record in it stops nothing: it is only left out."""
    try:
        return one_line(plain_text(said))[:500] if said.strip() else ""
    except GateReadError:
        return "(what it said is left out here, because it looks like it holds a secret; its run in the factory has it)"


def _iso(at: float) -> str:
    """A time as GitHub writes one."""
    return datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _seconds(at: str) -> float:
    try:
        return calendar.timegm(time.strptime(at, "%Y-%m-%dT%H:%M:%SZ"))
    except ValueError:
        return 0.0


def _data(**said) -> str:
    return json.dumps(said, ensure_ascii=False)


def _event(kind: str, key: str, **said) -> str:
    return _data(type=kind, id=f"{kind}-{key}", at=datetime.fromtimestamp(_now(), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), **said)


def _asked(ask, missing: bool = False) -> dict | None:
    """What the Product Portal answered; None for a 404 when `missing`."""
    try:
        status, got = ask()
    except fleet_portal.PortalError as err:
        raise GateReadError(err.error, err.reason) from None
    if status == 404 and missing:
        return None
    if status != 200:
        said = "; ".join(e for e in rec(got).get("errors") or [] if isinstance(e, str))[:600]
        raise GateReadError(text(rec(got).get("error")) or "portal_failed", said or f"The Product Portal answered {status}.")
    return rec(got)


# --- what a text says in its header -------------------------------------------------------------------------------

def _header(said: str) -> str:
    found = re.match(r"---\r?\n(.*?)\r?\n---", said, re.DOTALL)
    return found.group(1) if found else ""


def _field(header: str, name: str) -> str:
    found = re.search(rf"(?m)^{name}:[ \t]*(['\"]?)([^'\"#\s]+)\1", header)
    return found.group(2) if found else ""


def _refs(header: str, name: str, repo: str) -> list[str]:
    """The issues a list names, each as owner/name#number, without those marked as stubbed (process/frontend.md)."""
    found = re.search(rf"(?m)^{name}:[ \t]*(\[[^\]]*\]|(?:#.*)?(?:\r?\n[ \t]*-[^\n]*)+)", header)
    return [f"{of or repo}#{n}" for item in re.split(r"[,\n]", found.group(1)) if "stubbed" not in item for of, n in re.findall(r"([\w.-]+/[\w.-]+)?#(\d{1,9})\b", item)] if found else []


# --- the steps ----------------------------------------------------------------------------------------------------

def _epic_of(repo: str, number: int) -> tuple[int, dict | None]:
    """(the epic, the ids of its map) that this story is for, or the issue about the checks of an epic's map. (0, None): neither."""
    issue = rec(read(f"/repos/{repo}/issues/{number}", (404,)))
    if not issue or "pull_request" in issue:
        return 0, None
    if waits := flow_checks.waiting_epic(repo, number):
        return waits, None
    found = re.search(r"(?m)^epic:[ \t]*['\"]?#(\d{1,9})\b", _header(text(issue.get("body")))) if "story" in labels_of(issue) else None
    return (int(found.group(1)), None) if found and epic_maps.from_portal(repo, int(found.group(1))) else (0, None)


def _ids(repo: str, product, map_id, epic, pr, story=None) -> tuple[dict, int, int]:
    """(the map's ids in the portal, the epic or 0, the story or 0), from what the wake said or from what stands on GitHub."""
    n = 0
    if story is not None:
        n = checked(repo, story)[1]
        epic = epic if epic is not None else _epic_of(repo, n)[0] or None
        if epic is None:
            raise GateReadError("not_a_map", f"{repo}#{n} is not a story of an epic whose map was approved in the Product Portal. Go on with it as the rules of the stories skill say.")
    if epic is None and pr is not None:
        pull = rec(read(f"/repos/{repo}/pulls/{checked(repo, pr)[1]}"))
        head = rec(pull.get("head"))
        named = re.match(r"fleet/epic-map-(\d{1,9})-v", text(head.get("ref"))) if same_login(text(rec(head.get("repo")).get("full_name")), repo) else None
        if named is None:
            for closes in fleet_attempts.stories_of(text(pull.get("body")), repo):
                if of := _epic_of(repo, closes)[0]:
                    return _ids(repo, product, map_id, of, None, closes)
            # One that repairs a check or adds the test workflow closes nothing. Flo wrote on it for which epic she asked for its review.
            of = [n for c in read_all(f"/repos/{repo}/issues/{int(pr)}/comments") if trusted(repo, c) and is_int(n := rec(read_marker(text(c.get("body")), MARK)).get("epic")) and n > 0]
            if of:
                return _ids(repo, product, map_id, of[-1], None)
            raise GateReadError("not_a_map", f"{repo}#{int(pr)} is not the pull request of an epic's map. It closes no story of such an epic either. Go on with it as the rules of flow-ops say for any other.")
        epic = int(named.group(1))
    ids = epic_maps.portal_ids(product, map_id)
    if ids is None and epic is not None:
        ids = epic_maps.from_portal(repo, checked(repo, epic)[1])
    if ids is None:
        raise GateReadError("input_invalid", "give product_id and map_id of a map approved in the Product Portal, or an epic that has one")
    return ids, int(epic or 0), n


def _find_epic(e: _Epic, data: dict) -> int:
    """The issue of the map's epic, or 0. The same places plan_ops_save_epic looks in, so none is made twice."""
    about = rec(data.get("epic"))
    if is_int(about.get("number")) and about["number"] > 0:
        there = rec(read(f"/repos/{e.repo}/issues/{int(about['number'])}", (404,)))
        if there and "pull_request" not in there and "epic" in labels_of(there):
            return int(about["number"])
    if text(about.get("id")) and (issue := find(e.repo, "epic", "fleet-epic", {"product": e.ids["product"], "epic": about["id"]})):
        return int(issue["number"])
    return next((n for key, n in keys_of(e.repo, "epic", "fleet-epic") if re.fullmatch(r"epic-\d+", key) and epic_maps.from_portal(e.repo, n) == e.ids), 0)


def _epic_text(e: _Epic, issue: dict, data: dict) -> None:
    """The epic's header and its map, by the portal's own check. What it says about Rev's review comes later."""
    said, product = text(issue.get("body")), e.ids["product"]
    got = _asked(lambda: fleet_portal.call("POST", f"/api/products/{product}/ready", {"stories": [{"markdown": said, "map": json.dumps(data)}]}))
    result = (records(got.get("stories")) or [{}])[0]
    other = next((w for w in result.get("warnings") or [] if isinstance(w, str) and w.startswith("the approval of ")), None)
    if other:
        e.tell("map_of_another_epic", e.number, digest(other)[:32], f"{other[0].upper()}{other[1:]}. The product team decides which epic the map is for.")
    wrong = [w[:300] for w in result.get("errors") or [] if isinstance(w, str) and not ABOUT_REVIEW.match(w)][:12]
    if wrong:
        e.wake("epic_text", "archie", e.number, said + json.dumps(wrong), f"the text of epic #{e.number} is not valid yet: {'; '.join(wrong)[:600]}",
               f"Correct the text of epic #{e.number} of {e.repo}: the Ready check does not take it as it is. {_data(task='fix-epic', **e.names, errors=wrong)} Then wake Flo with repo, epic, product_id and map_id.")


def _checks(pull: dict, named: list[str]) -> tuple[str, list[str]]:
    """green, running, failed or none, with the names of the checks."""
    repo, sha = pull["repo"], pull["head"]
    bad = checks_not_green(repo, pull["base"], sha, named)
    if not bad or bad == [NO_CHECKS]:
        return ("none" if bad else "green"), bad
    over = {text(r.get("name")): r.get("status") == "completed" for r in read_all(f"/repos/{repo}/commits/{sha}/check-runs", "check_runs")}
    over.update({text(s.get("context")): s.get("state") != "pending" for s in read_all(f"/repos/{repo}/commits/{sha}/status", "statuses")})
    failed = [n for n in bad if over.get(n)]
    return ("failed", failed) if failed else ("running", bad)


def _round(pull: dict, reviewer: str) -> dict:
    """Rev's last verdict on this very commit; empty when there is none."""
    base, out = f"/repos/{pull['repo']}", []
    for at, posts in (("submitted_at", read_all(f"{base}/pulls/{pull['number']}/reviews")), ("created_at", read_all(f"{base}/issues/{pull['number']}/comments"))):
        out += [(text(p.get(at)), v, text(p.get("html_url"))) for p in posts if same_login(text(rec(p.get("user")).get("login")), reviewer) and (v := parse_verdict(text(p.get("body")))) and v["head_sha"] == pull["head"] and v["pr"] == pull["number"]]
    last = max(out, key=lambda o: o[0]) if out else None
    return {**last[1], "url": last[2], "at": last[0]} if last else {}


def _map(e: _Epic, data: dict, merge) -> None:
    """The approved map on the default branch: saved, its checks awaited, reviewed by Rev and merged by the gate."""
    there = epic_maps.map_file(e.repo, e.number, epic_maps.default_branch(e.repo))
    if not there or not epic_maps.same_map(data, epic_maps.as_data(there[1])):
        try:
            made = flow_plan.save_map(e.repo, e.number, product=e.ids["product"], map_id=e.ids["map"])
        except GateReadError as err:
            if err.error != "map_changed_by_someone":
                raise
            e.tell("map_changed_by_someone", e.number, digest(err.reason)[:32], f"{err.reason[0].upper()}{err.reason[1:]}")
        if not made["saved"]:
            if made["opened"]:
                e.did.append(f"opened pull request #{made['pr']} with the map")
            _map_pull(e, int(made["pr"]), merge)
    if epic_maps.from_portal(e.repo, e.number) != e.ids:  # merged by hand: Archie's tool and later runs find the map by this
        epic_maps.note_portal(e.repo, e.number, e.ids)
    if flow_plan.show_map(e.repo, e.number)["posted"]:
        e.did.append("the map is shown on the epic")


def _map_pull(e: _Epic, pr: int, merge) -> None:
    e.at["pr"], began = pr, _now()
    if e.checks == "fixed":
        marks = e.marks(pr)
        ran, before = max(((at, key) for s, key, at in marks if s == "checks_again"), default=(0.0, ""))
        if ran > max((at for s, _, at in marks if s == "map_checks"), default=ran) and read_pull(e.repo, pr)["head"] != before:
            e.checks = ""  # said again: the checks were started again for it already
    while True:
        pull = read_pull(e.repo, pr)
        e.at["head_sha"] = pull["head"]
        if pull["state"] != "open":
            if merge(e.repo, pr, e.limit)["merged"]:
                return
            e.tell("map_pull_closed", pr, pull["head"], f"The pull request of the approved map was closed and not merged. Open it again if the map is still wanted. {GOES_ON}")
        settings = read_settings(e.repo, pull["default_branch"])
        state, names = _checks(pull, settings["required_checks"])
        waited = _now() - began
        if state == "green":
            break
        if state == "failed":
            _solve(e, pull, "map_checks_failed", names, "do not pass")
        elif state == "none" and waited >= NO_CHECKS_SECONDS:
            if not e.checks and flow_checks.no_workflows(e.repo) and not _test_workflow(e, merge, waited):
                _sleep(LOOK_SECONDS)
                continue
            _solve(e, pull, "map_without_checks", [], "no check runs on this pull request, although the repo has workflows")
        elif state == "running" and (waited >= WAIT_SECONDS or e.checks) and _slow(e, pull, waited):
            _solve(e, pull, "map_checks_slow", names, "have not ended, or were never reported")
        else:
            _sleep(LOOK_SECONDS)
            continue
        began = _now()  # they were started again
    done = merge(e.repo, pr, e.limit)
    if done["merged"]:
        e.did.append(f"merged pull request #{pr}")
        return
    reviewer = reviewer_login(settings)
    last, why = _round(pull, reviewer), text(done.get("reason"))
    outcome = text(last.get("outcome"))
    if why in FOR_REV and outcome in ("", "review_error", "approve"):
        # A failed round is another reason to ask than none, so it does not wait for the first wake to grow old.
        about = f"{pull['head']} {why if why == 'late_blocker_accepted' else ''} {last.get('url', '') if outcome == 'review_error' else ''}"
        event = _event("review-requested", f"{pr}-{pull['head'][:12]}", repo=e.repo, pr=pr, head_sha=pull["head"], payload={k: v for k, v in e.names.items() if k != "repo"})
        e.wake("map_review", "rev", pr, about, f"the approved map waits for a review of pull request #{pr} at {pull['head'][:12]}; its checks are green.",
               f"Review pull request #{pr} of {e.repo} with review_run_round. {event}", same=pull["head"])
    if why == "checks_not_green":
        e.stop("map_checks_slow", "again", "A check started again while this was read. Call this tool again now, in this run, with the same values, but without checks and needs.")
    about = f"{pull['head']} no blocker"
    if outcome == "send_back" and not any(k.get("severity") == "blocker" for k in records(rec(last.get("carry")).get("kept"))):
        # What is less than a blocker is a note on an approved map (process/review-loop.md). Rev counts it so when he looks again.
        event = _event("review-requested", f"{pr}-{pull['head'][:12]}", repo=e.repo, pr=pr, head_sha=pull["head"], payload={k: v for k, v in e.names.items() if k != "repo"})
        e.wake("map_review", "rev", pr, about, f"pull request #{pr} was sent back without a blocker, and on a map the team approved the rest is a note.",
               f"Review pull request #{pr} of {e.repo} with review_run_round. {event}")
    if outcome in ("send_back", "close_rethink", "needs_human", "needs_split"):
        kept = [one_line(text(k.get("finding")))[:300] for k in records(rec(last.get("carry")).get("kept")) if text(k.get("finding"))][:10]
        e.tell("map_sent_back", pr, pull["head"], f"Rev did not pass the approved map ({outcome}; {last.get('url') or 'see the report on this pull request'}). What the team approved is locked, so no agent may change this file. The product team decides: "
               f"either Rev is right, then ask Archie for a changed map in the Product Portal, approve it there and tell Flo to go on that one; or the map stays as it is, then someone who may write to the repo merges this pull request. {GOES_ON}"
               + "".join(f"\n- {k}" for k in kept), findings=kept)
    if why == "github_refused" and done.get("status") in (405, 409) and not any(s == "checks_again" and at > _now() - DAY for s, _, at in e.marks(pr)):
        # The branch is behind the default one, which a rule can forbid. Rev and the checks look at the new commit.
        _run_again(e, pull)
        return _map_pull(e, pr, merge)
    who = FOR_PERSON.get(why, "Someone of the product team who may write to the repo has to settle that on this pull request")
    e.tell("map_not_merged", pr, f"{pull['head'][:24]}-{why}"[:80], f"The merge gate does not let the approved map in: {why}{': ' + text(done.get('why')) if done.get('why') else ''}. {who}. {GOES_ON}", reason=why)


def _run_again(e: _Epic, pull: dict) -> None:
    """Every check runs again, on a new commit. Written down first, so that it can never happen more often than counted."""
    pr = pull["number"]
    e._write(pr, "checks_again", pull["head"], "Flo starts the checks of this pull request again, with a new commit. The approved map stays as it is.")
    try:
        sha = flow_checks.commit_again(e.repo, e.number, pr, pull["head"])
    except GateReadError as err:
        if err.error != "commit_refused":
            raise
        e.tell("map_checks_failed", pr, digest(pull["head"] + err.reason)[:32], f"{err.reason} {GOES_ON}")
    e.did.append(f"started the checks of pull request #{pr} again at {sha[:12]}")
    for _ in range(8):  # GitHub can show the commit before for a moment, and its checks say nothing about this one
        if read_pull(e.repo, pr)["head"] == sha:
            return
        _sleep(LOOK_SECONDS)
    e.stop("map_checks_slow", "again", "GitHub does not show the new commit on the pull request yet. Call this tool again now, in this run, with the same values, but without checks and needs.")


def _slow(e: _Epic, pull: dict, waited: float) -> bool:
    """Whether checks run for so long that someone has to look. Before that Flo looks again in this same run, which costs nothing."""
    first = next((at for s, k, at in e.marks(pull["number"]) if (s, k) == ("checks_run_long", pull["head"])), None)
    if waited < WAIT_SECONDS:
        return first is not None
    if first is None:
        e._write(pull["number"], "checks_run_long", pull["head"], f"The checks of this pull request still run after {WAIT_SECONDS / 60:g} minutes. Flo looks again.")
    if first is None or _now() - first < 1.5 * WAIT_SECONDS:
        e.stop("map_checks_slow", "again", "The checks still run, and nothing wakes you when they end. Call this tool again now, in this run, with the same values, but without checks and needs; it waits for them.")
    return True


def _solve(e: _Epic, pull: dict, step: str, names: list[str], what: str) -> None:
    """Returns when the checks were started again. Else it ends with the agent to wake who can get them to pass, or with a person to tell."""
    pr, said, e.checks = pull["number"], e.checks, ""
    e._answered(pr)
    every = since_go(e.marks(pr))
    marks = [m for m in every if m[2] > _now() - DAY]
    asked = {a: max((at for s, k, at in marks if (s, k) == ("map_checks", digest(f"{a} {pr}")[:32])), default=0.0) for a in ("thanos", "cody")}
    runs = [at for s, _, at in marks if s == "checks_again"]
    told = max((at for s, _, at in marks if s in ("map_checks_failed", "map_without_checks", "map_checks_slow", "map_checks-stuck")), default=0.0)
    checks = flow_checks.facts(e.repo, pull["head"], names)
    listed = f"these checks of the approved map {what}: {', '.join(names)[:400]}" if names else what

    def person(why: str):
        e.tell(step, pr, digest(pull["head"] + why)[:32], f"{listed[0].upper()}{listed[1:]}. {why} {GOES_ON}", checks=checks)

    if asked["cody"] and said not in ("person", "thanos"):
        _repair(e, pr)
    if said == "person":
        person(e.needs or "The agent who looked at them says that a person has to act, and not what to do: look at the checks.")
    last = max(asked, key=lambda a: asked[a])
    open_ = asked[last] > max([*runs, 0.0])
    # A wake that is old came to nothing, or its answer was lost, and a person can have done something.
    answered = open_ and not e.again and (told > asked[last] or _now() - asked[last] >= LONGER.get(last, AGAIN_SECONDS))
    # Nothing was found wrong: they were cut off, or the repo got its workflows after this commit.
    try_first = not runs and all(c["conclusion"] in flow_checks.CUT_OFF for c in checks)
    if said == "fixed" or (not said and (answered or try_first)):
        if (total := sum(s == "checks_again" for s, _, _ in every)) >= MOST_IN_ALL:
            e.tell(f"map_checks{STOPPED}", pr, "checks", f"{listed[0].upper()}{listed[1:]}. They were started again {total} times in all, each time after an agent had looked at them, so Flo does not start them again by herself. Someone who may write to the repo has to look at them. {GOES_ON}", checks=checks)
        if len(runs) < MOST_RUNS:
            return _run_again(e, pull)
        person(f"They were started again {len(runs)} times in a day, each time after an agent had looked at them. Someone who may write to the repo has to look at them.")
    agent = said or (last if open_ else flow_checks.owner(checks))
    other = asked["cody" if agent == "thanos" else "thanos"]
    issue: list[int] = []
    make = lambda: issue.append(flow_checks.issue_for_cody(e.repo, e.number, pr, f"{listed}. {e.needs}".strip()))  # noqa: E731
    instead = e.ask("map_checks", agent, pr, f"{agent} {pr}", f"{listed}.", since=max([*runs, other, 0.0]), **({"first": make} if agent == "cody" else {}))
    if instead and instead["do"] == "tell_team":
        e.tell(f"map_checks{instead.get('as', '-stuck')}", pr, instead["key"], instead["why"], checks=checks)
    if instead:
        e.stop(step, "wait", instead["why"], checks=checks)
    data = {"type": "checks-failed", "task": "fix-checks", **e.names, "pr": pr, "head_sha": pull["head"], "checks": checks, **({"needs": e.needs} if e.needs else {})}
    where = ""
    if branch := flow_story._branch(e.repo, pr):
        data["map_branch"] = branch
        where = f"Pull request #{pr} is on branch `{branch}`. It holds the approved map, so nobody pushes there. A repair goes on a branch and pull request of its own. "
    try:
        n = flow_checks.repair_pull(e.repo, e.number, pr) if agent == "cody" else 0
    except GateReadError:
        n = 0  # the wake is written down already, so what cannot be read stops nothing
    if n and (fix := flow_story._branch(e.repo, n)):
        data.update(repair_pr=n, branch=fix)
        where += f"Pull request #{n} is open for the repair: push to its branch `{fix}`, and give workspace_open that `branch`. "
    if issue:
        data["issue"] = issue[0]
    e.stop(step, "wake", f"{listed}.", checks=checks, wakes=[{"agent": agent, "message":
           f"Pull request #{pr} of {e.repo} cannot be merged: {what if not names else 'its checks ' + what}. Please find out why and get them to pass. {where}{_data(**data)} At the end wake Flo as your rule sheet says under checks-failed."}])


def _repair(e: _Epic, pr: int) -> None:
    """Ends with what Cody's repair of the checks waits for, also when he did not say that there is one."""
    n = flow_checks.repair_pull(e.repo, e.number, pr)
    pull = read_pull(e.repo, n) if n else {}
    if not n or pull["draft"]:
        return
    settings = read_settings(e.repo, pull["default_branch"])
    last = _round(pull, reviewer_login(settings))
    outcome, why = text(last.get("outcome")), f"pull request #{n} repairs the checks that the approved map waits for."
    if _checks(pull, settings["required_checks"])[0] != "green" or outcome not in ("", "review_error", "approve"):
        return
    if outcome == "approve":
        e.stop("repair_review", "call", f"Rev approved it: {why} Call the tool in call. When it merges, go on with the next in its answer.", call={"tool": "flow_ops_merge", "arguments": {"repo": e.repo, "pr": n}})
    event = _event("review-requested", f"{n}-{pull['head'][:12]}", repo=e.repo, pr=n, head_sha=pull["head"], payload={k: v for k, v in e.names.items() if k != "repo"})
    e.wake("repair_review", "rev", n, f"{pull['head']} {last.get('url', '') if outcome else ''}", why, f"Review pull request #{n} of {e.repo} with review_run_round. {event}")


def _test_workflow(e: _Epic, merge, waited: float) -> bool:
    """The repo has nothing that checks a pull request, so Flo adds the test workflow through a pull request of its own, which Rev reviews and the
    gate decides. False: look at the checks again. True: there is something for an agent to solve."""
    there = flow_checks.test_pull(e.repo)
    if there is None:
        e.stop("map_without_checks", "call", f"No check runs on pull requests of {e.repo}, and the fleet merges nothing without one. Call the tool in call. When it answers pull-request, call this tool again with the same values; "
               "otherwise call this tool with checks and needs as it answered.", call={"tool": "add_test_workflow", "arguments": {"repo": e.repo, "registered": True}})
    n = int(there["number"])
    if there.get("state") != "open":
        if not there.get("merged_at"):
            e.checks, e.needs = "person", f"Someone closed pull request #{n}, which adds a test workflow. Someone who may write to the repo has to open it again, or add a workflow that checks pull requests."
        return True
    pull = read_pull(e.repo, n)
    settings = read_settings(e.repo, pull["default_branch"])
    state = _checks(pull, settings["required_checks"])[0]
    if state in ("running", "none") and waited < WAIT_SECONDS:
        return False
    done = merge(e.repo, n, e.limit)
    if done["merged"]:
        e.did.append(f"merged pull request #{n} with the test workflow")
        e.checks = "fixed"
        return True
    last = _round(pull, reviewer_login(settings))
    if state == "green" and done.get("reason") in FOR_REV and text(last.get("outcome")) in ("", "review_error", "approve"):
        event = _event("review-requested", f"{n}-{pull['head'][:12]}", repo=e.repo, pr=n, head_sha=pull["head"], payload={k: v for k, v in e.names.items() if k != "repo"})
        e.wake("test_workflow_review", "rev", n, f"{pull['head']} {last.get('url', '')}", f"pull request #{n} adds the test workflow that the approved map waits for.", f"Review pull request #{n} of {e.repo} with review_run_round. {event}", same=pull["head"])
    e.checks, e.needs = "cody", f"Pull request #{n} adds a test workflow and cannot be merged: {'its checks are not green' if state != 'green' else text(done.get('reason'))} {last.get('url', '')}".strip()
    return True


def _stories(e: _Epic, board: dict, sync=None) -> list[dict]:
    """The epic's story issues, without those closed as not planned."""
    states, out = {str(s.get("story")).rpartition("#")[2]: s for s in records(board.get("stories")) if str(s.get("story")).rpartition("#")[0].lower() in ("", e.repo.lower())}, []
    for page in range(1, 31):
        batch = records(read(f"/repos/{e.repo}/issues?state=all&labels=story&per_page=100&page={page}"))
        for issue in batch:
            header = _header(text(issue.get("body")))
            if "pull_request" in issue or not re.search(rf"(?m)^epic:[ \t]*['\"]?#{e.number}\b", header) or issue.get("state_reason") == "not_planned":
                continue
            known = rec(states.get(str(issue["number"])))
            unblocked = flow_story.goes_on(e, int(issue["number"]), known, issue.get("state") == "open", sync)
            out.append({"number": int(issue["number"]), "title": one_line(text(issue.get("title"))), "map": _field(header, "map"), "demo": _field(header, "demo"), "needs": _refs(header, "dependencies", e.repo), "hours": _field(header, "size_hours"),
                        "phase": known.get("phase"), "since": text(known.get("updatedAt")), "done": known.get("state") == "done" or (issue.get("state") == "closed" and not known), "state": text(known.get("state")),
                        # Blocked: a person makes it go on. Lost twice: it is tried anew after a while, and after the last time only when the team answered.
                        "stopped": flow_story.gave_up(e.marks(int(issue["number"]))) if known.get("state") == "released" else False,
                        "held": ("blocked" in labels_of(issue) and not unblocked) or flow_story.held(e.repo, issue, known, e.marks) or (known.get("state") == "released" and e.cody_live(int(issue["number"])))})
        if len(batch) < 100:
            return sorted(out, key=lambda s: s["number"])
    raise GateReadError("incomplete_read", f"{e.repo} has too many stories to read")


def _places(e: _Epic, board: dict, stories: list[dict]) -> dict:
    """The portal is told the demo of every open story at once, and not when it starts: a demo whose stories it does not know looks like one that only
    shows what others built. The board as it is then. A portal that does not take this, as older ones, holds up nothing."""
    linked = {n for m in records(board.get("maps")) for d in records(m.get("demos")) for s in records(d.get("stories")) if (n := flow_story.number_of(s))}
    new = [{"story": f"{e.repo}#{s['number']}", "map": s["map"], "demo": s["demo"], "ready": False} for s in stories if s["map"] and s["demo"] and not s["done"] and s["number"] not in linked]
    if not new:
        return board
    path = f"/api/products/{e.ids['product']}/stories"
    try:
        status, _ = fleet_portal.call("POST", f"{path}/next", {"stories": new})
    except fleet_portal.PortalError:
        return board
    return _asked(lambda: fleet_portal.call("GET", path)) if status == 200 else board


def _all_stories(e: _Epic, shape: dict, said: str, stories: list[dict], green: set[str]) -> None:
    """Every demo has a story, and the epic lists them all."""
    bare = [{"demo": s["id"], "name": s["name"]} for s in shape["slices"] if s["id"] not in {i["demo"] for i in stories} | green]
    if bare:
        e.wake("stories_missing", "archie", e.number, said + json.dumps([e.ids, bare]), f"these demos of the approved map have no story yet: {', '.join(d['demo'] for d in bare)}.",
               f"Write the stories of epic #{e.number} of {e.repo} for the demos that have none, and add them to the epic's stories list. {_data(task='write-stories', **e.names, demos=bare)} Then wake Flo with repo, epic, product_id, map_id and stories.", demos=bare)
    listed = {n.lower() for n in _refs(_header(said), "stories", e.repo)}
    left = [s["number"] for s in stories if f"{e.repo}#{s['number']}".lower() not in listed]
    if left:
        e.wake("stories_not_listed", "archie", e.number, said + json.dumps(left), f"the epic does not list its stories {', '.join(f'#{n}' for n in left)}, so they can never be Ready.",
               f"Add these stories to the stories list in the header of epic #{e.number} of {e.repo}: read them and give them to plan_ops_save_stories again, which lists every story of the epic. {_data(task='list-stories', **e.names, stories=left)} Then wake Flo with repo, epic, product_id, map_id and stories.", stories=left)


def _reports(e: _Epic) -> tuple[list[tuple[dict, str]], dict]:
    """(Rev's reports on the epic with their addresses, oldest first; the count of failed rounds). It counts as epic_jurors.py does."""
    reviewer = reviewer_login(read_settings(e.repo, epic_maps.default_branch(e.repo)))
    if not reviewer:
        raise GateReadError("reviewer_identity_not_configured", "Set SDLC_REVIEWER_LOGIN or review.reviewer_login, so Rev's reports on the epic can be found.")
    reports, events, team, failed_at = [], [], {}, ""
    agents, wrote = {reviewer.lower()}, None
    for post in sorted(read_all(f"/repos/{e.repo}/issues/{e.number}/comments"), key=lambda c: text(c.get("created_at"))):
        user, said = rec(post.get("user")), text(post.get("body"))
        who = text(user.get("login"))
        if user.get("type") == "Bot" and who.lower() != "github-actions[bot]" and read_marker(said, epic_maps.SHOWN):
            e.stays = False  # another map needs another answer
        if same_login(who, reviewer):
            found = parse_epic_verdict(said)
            if found and found["epic"] == e.number:
                reports.append((found, text(post.get("html_url"))))
                e.answered, e.stays = False, e.stays and found["outcome"] == "review_error"
                if found["outcome"] in ("send_back", "needs_human"):
                    events.append({"kind": "review", "id": f"{found['text_sha256']}:{found.get('round')}"})
                elif found["outcome"] == "review_error" and found.get("jurors"):
                    events.append({"kind": "juror"})
                if found["outcome"] != "pass_to_approval" and found["outcome"] != "not_ready":
                    failed_at = text(post.get("created_at"))
        elif read_marker(said, MARK) is not None and not fleet_attempts.is_go(said):
            if trusted(e.repo, post):
                agents.add(who.lower())
        elif fleet_attempts.is_go(said) and fleet_attempts.go_of(post, agents, wrote := fleet_attempts.coders(e.repo) if wrote is None else wrote) > failed_at and trusted(e.repo, post):
            events.append({"kind": "comment", "team": True})
            e.answered = True  # like a comment of the team, so Rev judges the text again
        elif who and said.strip() and user.get("type") == "User" and not post.get("performed_via_github_app") and "<!-- fleet-" not in said:
            team[who] = team[who] if who in team else may_write(e.repo, who)
            events.append({"kind": "comment", "team": team[who]})
            e.answered = e.answered or team[who]
            e.stays = e.stays or (team[who] and bool(MAP_STAYS.search(said)))
    return reports, {**fleet_attempts.count(events, fleet_attempts.check_limit(e.limit)), "stopped_at": failed_at}


def _review(e: _Epic, said: str) -> None:
    """A clean review of the epic's current text, in the portal's records, where the Ready check looks."""
    sha, product, epic = digest(said.replace("\r\n", "\n")), e.ids["product"], e.number
    kept = _asked(lambda: fleet_portal.call("GET", f"/api/products/{product}/epic-reviews/{epic}"), missing=True) or {}
    if kept.get("text_sha256") == sha and kept.get("outcome") == "pass_to_approval":
        return
    reports, attempts = _reports(e)
    key = digest(f"{e.go}")[:32]
    if attempts["stopped"] and e.go and _iso(e.go) > attempts["stopped_at"] and (GONE_ON, key) not in {(st, k) for st, k, _ in e.marks(epic)}:
        e.goes_on(epic, e.go, "The team wrote to Flo, so the epic goes on.")
        reports, attempts = _reports(e)
    here = [r for r in reports if r[0]["text_sha256"] == sha]
    last, url = here[-1] if here else ({}, "")
    outcome = text(last.get("outcome"))
    if attempts["stopped"] and outcome != "pass_to_approval":
        e.tell("epic_held", epic, f"{sha[:32]}-{attempts['failed_attempts']}", f"{attempts['why']} {GOES_ON}")
    carry = rec(last.get("carry"))
    unasked = bool(carry.get("sections")) and "map_approved" not in carry  # a round from before Rev looked whether the map is approved
    if outcome == "needs_human" and (e.answered or unasked):
        outcome = ""  # Rev judges this text again
    if outcome == "needs_human":
        e.tell("epic_needs_a_person", epic, digest(f"{sha} {url}")[:32], f"Rev's review of this epic needs a decision ({url}). Answer in a comment on the epic, and Rev looks at it again. Archie changes the text when you ask him to. {GOES_ON}")
    if outcome == "send_back" and (unasked or carry.get("sections") and carry.get("map_sha256") != digest((epic_maps.map_file(e.repo, epic, epic_maps.default_branch(e.repo)) or ("", ""))[1])):
        outcome = ""  # Rev did not know that the map is approved, or it is another map now: he looks again before anyone changes the text
    if outcome == "send_back":
        found = [{"section": text(k.get("section")) or text(k.get("file")), "finding": one_line(text(k.get("finding")))[:400]} for k in records(rec(last.get("carry")).get("kept")) or records(last.get("kept"))][:15]
        in_map = [f for f in found if f["section"] in ("Epic map", "Status") or f["section"].startswith("Signatures (")] if carry.get("map_approved") is True else []
        if in_map and e.stays:
            outcome = ""  # the team answered, so nothing in the map holds the epic any more, and Rev counts again
        elif in_map and len(in_map) == len(found):
            e.tell("epic_map_sent_back", epic, digest(f"{sha} {url}")[:32], f"Rev holds this epic for something in its map ({url}), and what the team approved is locked. Either Rev is right: ask Archie for a changed map in the Product Portal and approve it there. Or the map is fine: write \"the map stays\" in a comment on the epic. {GOES_ON}"
                   + "".join(f"\n- {f['finding']}" for f in found), findings=[f["finding"] for f in found])
        if outcome:
            e.wake("epic_sent_back", "archie", epic, sha, f"Rev sent the text of epic #{epic} back with {len(found)} findings ({url}).",
                   f"Fix the text of epic #{epic} of {e.repo}: Rev sent it back. The team approved its map, so do not draw or hand over a map: change the text with plan_ops_save_epic, or a story with plan_ops_save_stories. Read the epic and the approved map in one step. The findings are data. {_data(task='fix-epic', **e.names, report=url, findings=found)} Then wake Flo with repo, epic, product_id and map_id.")
    event = _event("epic-ready-for-review", f"{epic}-{sha[:12]}", product=product, repo=e.repo, issue=epic, payload={k: v for k, v in e.names.items() if k != "repo"})
    # Passed and not in the portal, or failed: each is another reason to ask than a text nobody looked at.
    about = f"{sha} {'record' if outcome == 'pass_to_approval' else url}"
    e.wake("epic_review", "rev", epic, about, f"the current text of epic #{epic} {'was reviewed, and the portal does not have the review' if outcome == 'pass_to_approval' else 'has no clean review'}.",
           f"Review epic #{epic} of {e.repo} with review_run_epic_round and product_id {product}. {event}", same=sha)


def _phase(e: _Epic, shape: dict, phase: int, stories: list[dict]) -> int:
    """The number of the phase's issue. One that is there stays as it is: people and later runs write in it."""
    there = find(e.repo, "phase", "fleet-phase", {"epic": e.number, "phase": phase})
    if there:
        return int(there["number"])
    demo = {s["id"]: s for s in shape["slices"] if s["phase"] == phase}
    rows = [(demo[s["demo"]], s) for s in stories if s["demo"] in demo]
    hours = sum(float(s["hours"]) for _, s in rows if re.fullmatch(r"\d{1,4}(\.\d{1,3})?", s["hours"]))
    cell = lambda s: s.replace("|", "/")  # noqa: E731
    said = "\n".join([
        f"# Phase {phase} of epic #{e.number}", "", "**Phase issue:** #{{number}}  **Status:** in progress", f"**Product:** {e.ids['product']}",
        f"**Epic map:** #{e.number} version {shape['version']}, approved in the Product Portal as `{e.ids['map']}`  **Phase:** {phase} of {len(shape['phases'])} (longest chain)", "**Time box:** unset", "",
        "## Working at end of this phase (copied from the approved map)", shape["phases"][phase], "", "## Planned", "| Slice (Demo n) | Story | Size (h) | Depends on |", "|---|---|---|---|",
        *(f"| Demo {d['demo']} · {cell(d['name'])} | #{s['number']} {cell(s['title'])} | {s['hours'] or '-'} | {', '.join(s['needs']).replace(f'{e.repo}#', '#') or '-'} |" for d, s in rows),
        "", f"**Estimated hours:** {hours:g} (a forecast; nothing is trimmed to fit it)", "", "## Status", "", "**Done:** nothing yet", "**Next:** the stories above", "**Branch:** none"])
    made = flow_plan.save_phase(e.repo, e.number, phase, f"Phase {phase} of epic #{e.number}: {shape['title']}", said)
    e.did.append(f"opened the phase issue #{made['number']}")
    return int(made["number"])


def _start(e: _Epic, shape: dict, stories: list[dict], green: set[str]) -> None:
    """The Ready check, the phase issue, and a place for each story that may start."""
    repo, product = e.repo, e.ids["product"]
    left = [s for s in stories if not s["done"]]
    if not left:
        e.stop("stories_done", "none", "Every story of this epic is done, and so are the checks of its demos. A demo that a person has to try waits for the team in the Product Portal, and when they answered you are woken.")
    ask, wrong = [s["number"] for s in left if s["state"] != "running" and not s["held"]], {}
    for n in range(0, len(ask), 20):
        for one in flow_plan.check_ready(repo, product, ask[n:n + 20])["stories"]:
            if not one["ready"]:
                wrong[one["story"]] = one["errors"]
    place = {s["id"]: s for s in shape["slices"]}
    wait = lambda s: s["number"] in wrong or s["held"]  # noqa: E731
    may = lambda s: s["demo"] in place and not wait(s) and all(d in green for d in place[s["demo"]]["after"])  # noqa: E731
    phases = sorted({place[s["demo"]]["phase"] for s in left if may(s)})
    wakes, started, waiting, issues, unread = [], [], [], {}, None
    for phase in phases:
        try:
            number = _phase(e, shape, phase, stories)
        except GateReadError as err:
            unread = unread or err  # the stories of the other phases start all the same
            continue
        issues[phase] = number
        given = [{"story": f"{repo}#{s['number']}", "map": s["map"], "demo": s["demo"], **({"done": True} if s["done"] else {"ready": False} if wait(s) else {"depends_on": s["needs"]})}
                 for s in stories if s["map"] and s["demo"] and (s["done"] or wait(s) or rec(place.get(s["demo"])).get("phase") == phase)]
        try:
            got = _asked(lambda: fleet_portal.call("POST", f"/api/products/{product}/stories/next", {"phase": number, "stories": given}))
        except GateReadError as err:
            unread = unread or err
            continue
        for story in got.get("start") or []:
            n, on = int(str(story).rpartition("#")[2]), story in (got.get("resumed") or [])
            started.append(n)
            one = next(s for s in stories if s["number"] == n)
            wakes.append(flow_story._cody(e, one, f"{'Go on with the pull request of' if on else 'Build'} story #{n} of {repo}, and nothing else.", "build-story", phase=number, **flow_story.start_more(e, one)))
        waiting += records(got.get("waiting"))
    more = {"phases": issues, "started": started, "waiting": waiting[:15]}
    fix = [{"story": n, "errors": [w[:250] for w in errors[:3]]} for n, errors in list(wrong.items())[:12]]
    if wrong:
        said = "; ".join(f"#{n}: {' '.join(errors)[:300]}" for n, errors in wrong.items())[:1200]
        asked = ("stories_not_ready", "archie", e.number, json.dumps(sorted(wrong.items())), f"these stories are not Ready: {said}")
        message = (f"Correct these stories of epic #{e.number} of {repo}: the Ready check does not take them. {_data(task='fix-stories', **e.names, stories=fix)} "
                   "Then wake Flo with repo, epic, product_id, map_id and stories.")
        more["not_ready"] = sorted(wrong)
        if not wakes and not unread:  # else what could not be read is said, and not hidden behind a wait for Archie
            e.wake(*asked, message, **more)
        if e.ask(*asked) is None:
            wakes.append({"agent": "archie", "message": message})
    if unread and not wakes:
        raise unread
    if wakes:
        e.stop("stories_start", "wake", "These stories have their place. When the factory refuses the wake of one, call stories_finish with released for it." + (f" Those of another phase could not start yet: {unread.reason}" if unread else ""), wakes=wakes, **more, **({"then": "again"} if unread else {}))
    e.stop("stories_running", "none", "No other story may start now. Flo is woken when one goes on or a demo changes.", **more)


def _walk(e: _Epic, epic: int, merge, sync=None, heard: dict | None = None) -> None:
    data = epic_maps.approved_map(e.ids)
    e.number = epic or _find_epic(e, data)
    if not e.number:
        e.wake("epic_missing", "archie", 0, "", "the approved map has no epic issue in the repo yet.",
               f"Save the epic of the approved map as an issue of {e.repo} with plan_ops_save_epic. One that is there already is not made twice. {_data(task='save-epic', **e.names)} Then wake Flo with repo, epic, product_id and map_id.")
    issue = read_issue(e.repo, e.number)
    if issue.get("state") != "open" and not flow_story.closed_as_done(e, issue):
        e.tell("epic_closed", e.number, "closed", f"This epic is closed, so nothing is built from its map. If it is still wanted, open it again and then {NOW}: she does not look by herself at a closed epic.")
    # The map was drawn before its epic had an issue, so the epic it is saved for decides and not a number on it.
    # A late wake can name a map that a later one of the same epic has replaced.
    now = epic_maps.from_portal(e.repo, e.number)
    if now and now != e.ids and (later := epic_maps.approved_map(now, needed=False)) and later.get("version", 0) > data.get("version", 0) and rec(later.get("epic")).get("id") == rec(data.get("epic")).get("id"):
        _end_turn(e)
        e.ids, data = now, later
        e.at.update(product_id=now["product"], map_id=now["map"])
        _take_turn(e)
    shape = epic_maps.view({**data, "epic": {**rec(data.get("epic")), "number": e.number}}, e.number)
    product, heard = e.ids["product"], heard or {}
    board = _asked(lambda: fleet_portal.call("GET", f"/api/products/{product}/stories"))
    stories = _stories(e, board, sync)
    board = _places(e, board, stories)
    # What is being built goes on first: nothing that is wrong with the epic holds it up.
    cloud = flow_cloud.set_up(e, heard) if not stories or any(not s["done"] for s in stories) else []
    steps = flow_story.progress(e, stories, heard, merge, sync) + cloud
    wakes: list[dict] = []
    try:
        if any(s["done"] for s in stories):
            board = _asked(lambda: fleet_portal.call("GET", f"/api/products/{product}/stories"))
            wakes = flow_story.demos(e, board, stories)
            board = _asked(lambda: fleet_portal.call("GET", f"/api/products/{product}/stories"))
        green = {text(d.get("demo")) for m in records(board.get("maps")) if m.get("map") == e.ids["map"] for d in records(m.get("demos")) if d.get("state") == "done"}
        if flow_story.close_done(e, issue, shape, stories, green):
            _map(e, data, merge)
            e.stop("stories_done", "none", "Every story and every demo of this epic is done, so its issue is closed. It opens again when a demo is not right, a story is added or the team approves a changed map.")
        _epic_text(e, issue, data)
        _map(e, data, merge)
        said = text(issue.get("body"))
        _all_stories(e, shape, said, stories, green)
        _review(e, said)
        _start(e, shape, stories, green)
    except _Stop as found:
        raise _Stop(flow_story.joined(steps, {**found.step, "did": e.did}, wakes, stories)) from None
    except GateReadError as err:
        if not wakes and not any(s.get("wakes") for s in steps):
            raise
        # Those wakes are written down as given, so they are given.
        raise _Stop(flow_story.joined(steps, {"step": "epic_unread", "do": "none", "why": f"{err.error}: {err.reason}", **e.at, **e.names, "did": e.did}, wakes, stories)) from None


def _tell_portal(e: _Epic, found: dict) -> None:
    """The portal wakes Flo again when nothing moves, and has to know when a person decides. A portal that cannot be told changes no step."""
    if found["do"] != "again":
        if e.turn:
            e.turn.rest()  # what is told now ends the turn, and nothing may take it again behind it
        _say(e.ids, found["step"], found["do"], found["why"][:600], list(e.waits.values()), **({"did": e.did[-1][:200]} if e.did else {}), **({"on": f"{e.repo}#{int(found['said_on'])}"} if found.get("said_on") else {}), **({"acted": _iso(e.acted)} if e.acted else {}))
        e.turn = None
    _end_turn(e)


def _say(ids: dict, step: str, do: str, why: str = "", waits: list | None = None, **more) -> dict:
    try:
        status, got = fleet_portal.call("POST", f"/api/products/{ids['product']}/map-steps/{ids['map']}", {"step": step, "do": do, "why": why, **({"waits": waits} if waits else {}), **more})
    except fleet_portal.PortalError:
        return {}
    return rec(got) if status == 200 else {}


class _Turn:
    """The turn at one map, taken again every few minutes for as long as this run works."""

    def __init__(self, ids: dict):
        self.ids, self._over = dict(ids), threading.Event()
        self._thread = threading.Thread(target=self._renew, daemon=True)
        self._thread.start()

    def _renew(self) -> None:
        while not self._over.wait(RENEW_SECONDS):
            _say(self.ids, "turn:start", "turn")

    def rest(self) -> None:
        self._over.set()
        self._thread.join()


def _take_turn(e: _Epic) -> None:
    """Two runs that look at once would each wake the same agent. A portal that does not know of turns, or does not answer, holds up nobody."""
    until = _now() + TURN_SECONDS
    while True:
        got = _say(e.ids, "turn:start", "turn")
        if got.get("turn") is not False:
            e.last = rec(got.get("last"))
            e.ended, e.out_of_steps = rec(got.get("ended")), got["out_of_steps"] if isinstance(got.get("out_of_steps"), list) else []
            e.stopped = rec(got.get("stopped"))
            e.live = rec(got.get("live"))
            e.turn = _Turn(e.ids) if got.get("turn") is True else None
            return
        if _now() >= until:
            raise _Stop({"step": "turn", "do": "again", "why": "Another run of yours is still looking at this map. Call this tool again with the same arguments.", **e.at, "did": e.did})
        _sleep(TURN_LOOK_SECONDS)


def _end_turn(e: _Epic) -> None:
    """Gives back the turn this run has, at the map it was taken for."""
    if e.turn:
        e.turn.rest()
        _say(e.turn.ids, "turn:end", "turn")
        e.turn = None


def _review_again(e: _Epic, pr: int) -> None:
    """The pull request of a story, whose review could not be held: Rev is asked again, as for every other one."""
    pull = read_pull(e.repo, pr)
    if pull["state"] != "open" or pull["draft"]:
        e.stop("story_review", "none", f"Pull request #{pr} is closed or a draft, so no review waits.")
    event = _event("review-requested", f"{pr}-{pull['head'][:12]}", repo=e.repo, pr=pr, head_sha=pull["head"])
    e.wake("story_review", "rev", pr, pull["head"], f"pull request #{pr} waits for a review.", f"Review pull request #{pr} of {e.repo} with review_run_round. {event}")


def _heard(e: _Epic, story: int, agent, outcome, sha, run) -> dict:
    """What the agent who woke Flo said about its story."""
    who = next((a for a in ("cody", "rev", "thanos", "tessa") if (agent or "").lower().endswith(a)), "rev" if e.review_failed else "")
    if story and run and who:
        try:  # so that its cost counts toward this story; the portal reads the cost itself
            fleet_portal.call("POST", "/api/runs/finish", {"productId": e.ids["product"], "runId": run[:128], "agent": who, "story": f"{e.repo}#{story}"})
        except fleet_portal.PortalError:
            pass
    return {"story": story, "agent": who, "outcome": one_line(outcome or "")[:40], "needs": e.needs, "sha": sha or ""} if story or who == "thanos" else {}


def next_step(merge, repo, product=None, map_id=None, epic=None, pr=None, again=None, limit=None, checks=None, needs=None, review_failed=None, story=None, agent=None, outcome=None, sha=None, run=None, go_at=None, sync=None) -> dict:
    """`merge`: flow_ops_merge's own function. The step, with what is to be done: wake, again, call, wait, tell_team or none."""
    if checks not in (None, "", "fixed", "cody", "thanos", "person") or not isinstance(needs or "", str):
        raise GateReadError("input_invalid", "checks is fixed, cody, thanos or person, and needs one sentence")
    if not isinstance(review_failed or "", str):
        raise GateReadError("input_invalid", "review_failed is the reason of the review-outcome")
    if any(not isinstance(v or "", str) for v in (agent, outcome, sha, run)):
        raise GateReadError("input_invalid", "agent, outcome, sha and run are texts, as the wake gave them")
    repo = checked(repo, 1 if epic is None else epic)[0]
    failed = _needs(review_failed)[:300] if review_failed else ""
    n = 0
    try:
        ids, epic, n = _ids(repo, product, map_id, epic, None if story is not None else pr, story)
    except GateReadError as err:
        if err.error != "not_a_map" or not failed or pr is None:
            raise
        ids = None
    e = _Epic(repo, ids or {"product": None, "map": None}, again is True, limit, checks or "", _needs(needs) if needs else "", failed)
    e.go = _go_time(go_at)
    try:
        if ids:
            _take_turn(e)
        _walk(e, epic, merge, sync, _heard(e, n, agent, outcome, sha, run)) if ids else _review_again(e, int(pr))
    except _Stop as found:
        if ids and found.step["step"] != "turn":
            _tell_portal(e, found.step.pop("portal", None) or found.step)
        return found.step
    except GateReadError as err:
        if ids and err.error in UNREADABLE:
            _say(ids, GITHUB_DOWN, "none", err.reason[:600])
        raise
    finally:
        _end_turn(e)  # it failed: the next one need not wait for this one
    raise GateReadError("no_step", "no step was found")
