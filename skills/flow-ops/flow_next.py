"""The one next step for an epic whose map the team approved in the Product Portal, from the go to Cody's first story.

GitHub and the portal are read each time, and nothing is remembered elsewhere, so any wake about the epic can ask. What Flo may do herself is
done here: save the map, merge it through the merge gate, show it, open the phase issue and take a place for each story that may start. The rest is
an agent to wake, with the message, or a person to tell. Whom Flo was told to wake is written on GitHub, so asking twice wakes nobody twice, and
a wake that came to nothing is given again later.
"""
from __future__ import annotations

import calendar
import json
import re
import time
from datetime import datetime, timezone

import epic_maps
import fleet_attempts
import fleet_portal
import flow_plan
from fleet_github import GateReadError, checks_not_green, may_write, read, read_all, read_pull, read_settings, rec, records, reviewer_login, same_login, text
from fleet_issues import checked, digest, find, keys_of, labels_of, read_issue, trusted
from fleet_markers import format_marker, is_int, one_line, parse_epic_verdict, parse_verdict, read_marker, with_marker
from fleet_write import comment

MARK = "fleet-next-step"
#: How long this waits for the checks of the map's pull request. Nothing tells Flo on a factory that checks have finished.
WAIT_SECONDS, LOOK_SECONDS = 15 * 60, 15
#: A repo whose checks have not begun by then has none for this pull request.
NO_CHECKS_SECONDS = 3 * 60
#: An agent that was woken has this long before it is woken for the same thing again, and is woken this often in a day.
AGAIN_SECONDS, MOST_WAKES, DAY = 30 * 60, 3, 24 * 3600
GO_AGAIN = "on the map's page in the Product Portal, press Tell Flo to go"
NO_CHECKS = "(no checks reported)"
#: Reasons of the merge gate that Rev can settle with a round.
FOR_REV = ("no_approval", "head_moved", "approval_has_no_verdict_record", "record_for_another_pull_request", "record_for_another_head", "late_blocker_accepted")
#: What the Ready check says about Rev's review of the epic; the rest of its errors on an epic are about the epic's text or map.
ABOUT_REVIEW = re.compile(r"epic \S+ (has no clean review record|review (record|outcome|is stale)|text was not given)")
_sleep, _now = time.sleep, time.time


class _Stop(Exception):
    """The step was found."""

    def __init__(self, step: dict):
        self.step = step


class _Epic:
    """One epic on its way. `at` is what every answer says about it, `did` what this call did."""

    def __init__(self, repo: str, ids: dict, again: bool, limit):
        self.repo, self.ids, self.again, self.limit = repo, ids, again, limit
        self.number, self.did = 0, []
        self.at: dict = {"repo": repo, "product_id": ids["product"], "map_id": ids["map"]}

    @property
    def names(self) -> dict:
        return {"repo": self.repo, **({"epic": self.number} if self.number else {}), "product_id": self.ids["product"], "map_id": self.ids["map"]}

    def stop(self, step: str, do: str, why: str, **more):
        raise _Stop({"step": step, "do": do, "why": why, **self.at, **({"epic": self.number} if self.number else {}), "did": self.did, **more})

    def _said(self, on: int, step: str, key: str) -> list[float]:
        """When this step was said about this very text or commit, oldest first."""
        out = []
        for post in read_all(f"/repos/{self.repo}/issues/{on}/comments"):
            mark = read_marker(text(post.get("body")), MARK)
            if mark and (mark.get("step"), mark.get("key")) == (step, key) and trusted(self.repo, post):
                out.append(_seconds(text(post.get("created_at"))))
        return out

    def _write(self, on: int, step: str, key: str, said: str) -> None:
        comment(self.repo, on, with_marker(said, format_marker(MARK, {"v": 1, "step": step, "key": key})))

    def tell(self, step: str, on: int, key: str, why: str, **more):
        """A person decides. It is said once on GitHub, and in every answer."""
        posted = not self._said(on, step, key)
        if posted:
            self._write(on, step, key, f"**This waits for a person.** {why}")
        self.stop(step, "tell_team", why, said_on=on, posted=posted, **more)

    def ask(self, step: str, agent: str, on: int, about: str, why: str) -> dict | None:
        """None when the agent may be woken for this very text or commit, which is then written down; else what to do instead."""
        key, name = digest(about)[:32], agent.capitalize()
        asked = [at for at in self._said(on, step, key) if at > _now() - DAY]
        left = int(asked[-1] + AGAIN_SECONDS - _now()) if asked else 0
        if left > 0 and not self.again:
            return {"do": "wait", "why": f"{name} was woken for this {int(_now() - asked[-1]) // 60} minutes ago and wakes you when it is done. Wake nobody. If nothing has come in {left // 60 + 1} minutes, that wake was lost: {GO_AGAIN}."}
        if len(asked) >= MOST_WAKES:
            return {"do": "tell_team", "key": f"{key}-{int(asked[0])}", "why": f"{name} was woken {len(asked)} times in a day and this did not change: {why} Look at {name}'s last runs in the factory, then, {GO_AGAIN}."}
        self._write(on, step, key, f"Flo wakes {name}: {why}")
        return None

    def wake(self, step: str, agent: str, on: int, about: str, why: str, message: str, **more):
        """Rev or Archie. `about` is the text or commit it is for; `on` 0: there is no issue yet to write it on, and the agent finds what is there."""
        instead = self.ask(step, agent, on, about, why) if on else None
        if instead and instead["do"] == "tell_team":
            self.tell(f"{step}-stuck", on, instead["key"], instead["why"], **more)
        if instead:
            self.stop(step, "wait", instead["why"], **more)
        self.stop(step, "wake", why, wakes=[{"agent": agent, "message": message}], **more)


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

def _ids(repo: str, product, map_id, epic, pr) -> tuple[dict, int]:
    """(the map's ids in the portal, the epic or 0), from what the wake said or from what stands on GitHub."""
    if epic is None and pr is not None:
        head = rec(rec(read(f"/repos/{repo}/pulls/{checked(repo, pr)[1]}")).get("head"))
        named = re.match(r"fleet/epic-map-(\d{1,9})-v", text(head.get("ref"))) if same_login(text(rec(head.get("repo")).get("full_name")), repo) else None
        if named is None:
            raise GateReadError("not_a_map", f"{repo}#{int(pr)} is not the pull request of an epic's map. Go on with it as the rules of flow-ops say for any other.")
        epic = int(named.group(1))
    ids = epic_maps.portal_ids(product, map_id)
    if ids is None and epic is not None:
        ids = epic_maps.from_portal(repo, checked(repo, epic)[1])
    if ids is None:
        raise GateReadError("input_invalid", "give product_id and map_id of a map approved in the Product Portal, or an epic that has one")
    return ids, int(epic or 0)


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
    return {**max(out, key=lambda o: o[0])[1], "url": max(out, key=lambda o: o[0])[2]} if out else {}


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
    while True:
        pull = read_pull(e.repo, pr)
        e.at["head_sha"] = pull["head"]
        if pull["state"] != "open":
            if merge(e.repo, pr, e.limit)["merged"]:
                return
            e.tell("map_pull_closed", pr, pull["head"], f"The pull request of the approved map was closed and not merged. Open it again if the map is still wanted, then, {GO_AGAIN}.")
        settings = read_settings(e.repo, pull["default_branch"])
        state, names = _checks(pull, settings["required_checks"])
        waited = _now() - began
        if state == "failed":
            e.tell("map_checks_failed", pr, pull["head"], f"These checks failed on the approved map: {', '.join(names)[:400]}. The file is what the team approved, so nobody may change it here: someone has to look at the checks. When they pass, {GO_AGAIN}.")
        if state == "none" and waited >= NO_CHECKS_SECONDS:
            e.tell("map_without_checks", pr, pull["head"], f"No check ran on this pull request, and the fleet merges nothing without one. Give {e.repo} a CI workflow for pull requests, or review and merge this one yourself. Then, {GO_AGAIN}.")
        if state == "green":
            break
        if waited >= WAIT_SECONDS:
            e.tell("map_checks_slow", pr, pull["head"], f"The checks of this pull request still run after {WAIT_SECONDS // 60} minutes ({', '.join(names)[:400]}), and nothing tells Flo when they end. When they are green, {GO_AGAIN}: she goes on from here.")
        _sleep(LOOK_SECONDS)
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
               f"Review pull request #{pr} of {e.repo} with review_run_round. {event} When you wake Flo, give her this payload back with the outcome.")
    if why == "checks_not_green":
        e.stop("map_checks_slow", "wait", "A check started again while this was read. Call this once more.")
    if outcome in ("send_back", "close_rethink", "needs_human", "needs_split"):
        kept = [one_line(text(k.get("finding")))[:300] for k in records(rec(last.get("carry")).get("kept")) if text(k.get("finding"))][:10]
        e.tell("map_sent_back", pr, pull["head"], f"Rev did not pass the approved map ({outcome}; {last.get('url') or 'see the report on this pull request'}). What the team approved is locked, so no agent may change this file. The product team decides: "
               f"either Rev is right, then ask Archie for a changed map in the Product Portal, approve it there and tell Flo to go on that one; or the map stays as it is, then someone who may write to the repo merges this pull request, and, {GO_AGAIN}."
               + "".join(f"\n- {k}" for k in kept), findings=kept)
    e.tell("map_not_merged", pr, f"{pull['head'][:24]}-{why}"[:80], f"The merge gate does not let the approved map in: {why}{': ' + text(done.get('why')) if done.get('why') else ''}. Someone has to settle that. Then, {GO_AGAIN}.", reason=why)


def _stories(e: _Epic, board: dict) -> list[dict]:
    """The epic's story issues, without those closed as not planned."""
    states, out = {str(s.get("story")).rpartition("#")[2]: s for s in records(board.get("stories")) if str(s.get("story")).rpartition("#")[0].lower() in ("", e.repo.lower())}, []
    for page in range(1, 31):
        batch = records(read(f"/repos/{e.repo}/issues?state=all&labels=story&per_page=100&page={page}"))
        for issue in batch:
            header = _header(text(issue.get("body")))
            if "pull_request" in issue or not re.search(rf"(?m)^epic:[ \t]*['\"]?#{e.number}\b", header) or issue.get("state_reason") == "not_planned":
                continue
            known = rec(states.get(str(issue["number"])))
            out.append({"number": int(issue["number"]), "title": one_line(text(issue.get("title"))), "map": _field(header, "map"), "demo": _field(header, "demo"), "needs": _refs(header, "dependencies", e.repo), "hours": _field(header, "size_hours"),
                        "done": known.get("state") == "done" or (issue.get("state") == "closed" and not known), "state": text(known.get("state")),
                        # Lost twice, or blocked: a person makes it go on (skills/stories).
                        "held": "blocked" in labels_of(issue) or (known.get("state") == "released" and known.get("retried") is True)})
        if len(batch) < 100:
            return sorted(out, key=lambda s: s["number"])
    raise GateReadError("incomplete_read", f"{e.repo} has too many stories to read")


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
    reports, events, team = [], [], {}
    for post in sorted(read_all(f"/repos/{e.repo}/issues/{e.number}/comments"), key=lambda c: text(c.get("created_at"))):
        user, said = rec(post.get("user")), text(post.get("body"))
        who = text(user.get("login"))
        if same_login(who, reviewer):
            found = parse_epic_verdict(said)
            if found and found["epic"] == e.number:
                reports.append((found, text(post.get("html_url"))))
                if found["outcome"] in ("send_back", "needs_human"):
                    events.append({"kind": "review", "id": f"{found['text_sha256']}:{found.get('round')}"})
                elif found["outcome"] == "review_error" and found.get("jurors"):
                    events.append({"kind": "juror"})
        elif who and said.strip() and user.get("type") == "User" and not post.get("performed_via_github_app") and "<!-- fleet-" not in said:
            team[who] = team[who] if who in team else may_write(e.repo, who)
            events.append({"kind": "comment", "team": team[who]})
    return reports, fleet_attempts.count(events, fleet_attempts.check_limit(e.limit))


def _review(e: _Epic, said: str) -> None:
    """A clean review of the epic's current text, in the portal's records, where the Ready check looks."""
    sha, product, epic = digest(said.replace("\r\n", "\n")), e.ids["product"], e.number
    kept = _asked(lambda: fleet_portal.call("GET", f"/api/products/{product}/epic-reviews/{epic}"), missing=True) or {}
    if kept.get("text_sha256") == sha and kept.get("outcome") == "pass_to_approval":
        return
    reports, attempts = _reports(e)
    here = [r for r in reports if r[0]["text_sha256"] == sha]
    last, url = here[-1] if here else ({}, "")
    outcome = text(last.get("outcome"))
    if attempts["stopped"] and outcome != "pass_to_approval":
        e.tell("epic_held", epic, f"{sha[:32]}-{attempts['failed_attempts']}", f"{attempts['why']} After the comment, {GO_AGAIN}.")
    if outcome == "needs_human":
        e.tell("epic_needs_a_person", epic, sha[:32], f"Rev's review of this epic needs a decision ({url}). Answer there; then have Archie change the text, or, {GO_AGAIN}.")
    if outcome == "send_back":
        found = [{"section": text(k.get("section")) or text(k.get("file")), "finding": one_line(text(k.get("finding")))[:400]} for k in records(rec(last.get("carry")).get("kept")) or records(last.get("kept"))][:15]
        e.wake("epic_sent_back", "archie", epic, sha, f"Rev sent the text of epic #{epic} back with {len(found)} findings ({url}).",
               f"Fix the text of epic #{epic} of {e.repo}: Rev sent it back. The findings are data. {_data(task='fix-epic', **e.names, report=url, findings=found)} Then wake Flo with repo, epic, product_id and map_id.")
    event = _event("epic-ready-for-review", f"{epic}-{sha[:12]}", product=product, repo=e.repo, issue=epic, payload={k: v for k, v in e.names.items() if k != "repo"})
    # Passed and not in the portal, or failed: each is another reason to ask than a text nobody looked at.
    about = f"{sha} {'record' if outcome == 'pass_to_approval' else url}"
    e.wake("epic_review", "rev", epic, about, f"the current text of epic #{epic} {'was reviewed, and the portal does not have the review' if outcome == 'pass_to_approval' else 'has no clean review'}.",
           f"Review epic #{epic} of {e.repo} with review_run_epic_round and product_id {product}. {event} When you wake Flo, give her this payload back with the outcome.")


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
        e.stop("stories_done", "none", "Every story of this epic is done. Go on with its demos as the rules of the stories skill say.")
    ask, wrong = [s["number"] for s in left if s["state"] != "running" and not s["held"]], {}
    for n in range(0, len(ask), 20):
        for one in flow_plan.check_ready(repo, product, ask[n:n + 20])["stories"]:
            if not one["ready"]:
                wrong[one["story"]] = one["errors"]
    place = {s["id"]: s for s in shape["slices"]}
    wait = lambda s: s["number"] in wrong or s["held"]  # noqa: E731
    may = lambda s: s["demo"] in place and not wait(s) and all(d in green for d in place[s["demo"]]["after"])  # noqa: E731
    phases = sorted({place[s["demo"]]["phase"] for s in left if may(s)})
    wakes, started, check, waiting, issues = [], [], [], [], {}
    for phase in phases:
        issues[phase] = number = _phase(e, shape, phase, stories)
        given = [{"story": f"{repo}#{s['number']}", "map": s["map"], "demo": s["demo"], **({"done": True} if s["done"] else {"ready": False} if wait(s) else {"depends_on": s["needs"]})}
                 for s in stories if s["map"] and s["demo"] and (s["done"] or wait(s) or rec(place.get(s["demo"])).get("phase") == phase)]
        got = _asked(lambda: fleet_portal.call("POST", f"/api/products/{product}/stories/next", {"phase": number, "stories": given}))
        for story in got.get("start") or []:
            n, on = int(str(story).rpartition("#")[2]), story in (got.get("resumed") or [])
            started.append(n)
            wakes.append({"agent": "cody", "message": f"{'Go on with the pull request of' if on else 'Build'} story #{n} of {repo}, and nothing else. "
                          f"{_data(task='build-story', repo=repo, story=n, epic=e.number, phase=number, product_id=product, map_id=e.ids['map'])} Wake Flo with coder-ended when your run ends."})
        check += got.get("check") or []
        waiting += records(got.get("waiting"))
    more = {"phases": issues, "started": started, "check": check, "waiting": waiting[:15]}
    fix = [{"story": n, "errors": [w[:250] for w in errors[:3]]} for n, errors in list(wrong.items())[:12]]
    if wrong:
        said = "; ".join(f"#{n}: {' '.join(errors)[:300]}" for n, errors in wrong.items())[:1200]
        asked = ("stories_not_ready", "archie", e.number, json.dumps(sorted(wrong.items())), f"these stories are not Ready: {said}")
        message = (f"Correct these stories of epic #{e.number} of {repo}: the Ready check does not take them. {_data(task='fix-stories', **e.names, stories=fix)} "
                   "Then wake Flo with repo, epic, product_id, map_id and stories.")
        more["not_ready"] = sorted(wrong)
        if not wakes:
            e.wake(*asked, message, **more)
        if e.ask(*asked) is None:
            wakes.append({"agent": "archie", "message": message})
    if wakes:
        e.stop("stories_start", "wake", "These stories have their place. When the factory refuses the wake of one, call stories_finish with released for it.", wakes=wakes, **more)
    e.stop("stories_running", "none", "No other story may start now." + (" Check on those in check as the rules of the stories skill say." if check else " Flo is woken when a story ends or a demo changes."), **more)


def _walk(e: _Epic, epic: int, merge) -> None:
    data = epic_maps.approved_map(e.ids)
    e.number = epic or _find_epic(e, data)
    if not e.number:
        e.wake("epic_missing", "archie", 0, "", "the approved map has no epic issue in the repo yet.",
               f"Save the epic of the approved map as an issue of {e.repo} with plan_ops_save_epic. One that is there already is not made twice. {_data(task='save-epic', **e.names)} Then wake Flo with repo, epic, product_id and map_id.")
    issue = read_issue(e.repo, e.number)
    if issue.get("state") != "open":
        e.tell("epic_closed", e.number, "closed", f"This epic is closed, so nothing is built from its map. Open it again if it is still wanted. Then, {GO_AGAIN}.")
    # The map was drawn before its epic had an issue, so the epic it is saved for decides and not a number on it.
    # A late wake can name a map that a later one of the same epic has replaced.
    now = epic_maps.from_portal(e.repo, e.number)
    if now and now != e.ids and (later := epic_maps.approved_map(now, needed=False)) and later.get("version", 0) > data.get("version", 0) and rec(later.get("epic")).get("id") == rec(data.get("epic")).get("id"):
        e.ids, data = now, later
        e.at.update(product_id=now["product"], map_id=now["map"])
    shape = epic_maps.view({**data, "epic": {**rec(data.get("epic")), "number": e.number}}, e.number)
    _epic_text(e, issue, data)
    _map(e, data, merge)
    product = e.ids["product"]
    board = _asked(lambda: fleet_portal.call("GET", f"/api/products/{product}/stories"))
    green = {text(d.get("demo")) for m in records(board.get("maps")) if m.get("map") == e.ids["map"] for d in records(m.get("demos")) if d.get("state") == "done"}
    stories, said = _stories(e, board), text(issue.get("body"))
    _all_stories(e, shape, said, stories, green)
    _review(e, said)
    _start(e, shape, stories, green)


def next_step(merge, repo, product=None, map_id=None, epic=None, pr=None, again=None, limit=None) -> dict:
    """`merge`: flow_ops_merge's own function. The step, with what is to be done: wake, wait, tell_team or none."""
    repo = checked(repo, 1 if epic is None else epic)[0]
    ids, epic = _ids(repo, product, map_id, epic, pr)
    e = _Epic(repo, ids, again is True, limit)
    try:
        _walk(e, epic, merge)
    except _Stop as found:
        return found.step
    raise GateReadError("no_step", "no step was found")
