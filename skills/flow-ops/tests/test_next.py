"""The parts of flow_ops_next_step. The whole way, with the portal and the other agents' tools, is portal/test/approved-map-chain.test.ts."""
import re
import threading
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

import epic_maps
import fleet_portal
import flow_checks
import flow_cloud
import flow_next
import flow_ops
import flow_story
from fleet_github import GateReadError
from fleet_markers import format_marker
from tests import fake_hub
from tests.fake_hub import EPIC, REPO, Hub

IDS = {"product": "widget-shop", "map": "epic-104"}


class NextTest(unittest.TestCase):
    def test_lists_of_issues_are_read_in_both_ways_of_writing_them(self):
        for said in ('stories: ["#41", "o/other#7", "#42 (stubbed)"]', 'stories:\n  - "#41"\n  - o/other#7 (its API)\n  - "#42 (stubbed)"\nnext: "#9"', "stories: # all\n- '#41'\n- 'o/other#7'"):
            self.assertEqual(flow_next._refs(f"kind: epic\n{said}\nepic: '#5'", "stories", REPO), [f"{REPO}#41", "o/other#7"], said)
        self.assertEqual(flow_next._refs("stories: []\nepic: '#5'", "stories", REPO), [])
        self.assertEqual([flow_next._field(h, "demo") for h in ('demo: "d1"', "demo: d1 # first", "slice: d1")], ["d1", "d1", ""])

    def test_a_check_that_runs_is_no_failed_one(self):
        pull = {"repo": REPO, "head": "a" * 40, "base": "main"}
        runs = [{"name": "unit", "status": "completed", "conclusion": "failure"}, {"name": "e2e", "status": "in_progress"}]
        for bad, want in (([], ("green", [])), ([flow_next.NO_CHECKS], ("none", [flow_next.NO_CHECKS])), (["e2e"], ("running", ["e2e"])), (["unit", "e2e"], ("failed", ["unit"])), (["never-reported"], ("running", ["never-reported"]))):
            with mock.patch.object(flow_next, "checks_not_green", return_value=bad), mock.patch.object(flow_next, "read_all", side_effect=lambda path, key=None: runs if key == "check_runs" else []):
                self.assertEqual(flow_next._checks(pull, []), want)

    def test_an_agent_is_woken_again_only_after_a_while_and_three_times_a_day(self):
        now, e = 1_000_000.0, flow_next._Epic(REPO, IDS, False, None)
        ago = lambda *minutes: [now - 60 * m for m in minutes]  # noqa: E731
        for said, again, want in (([], False, "wake"), (ago(5), False, "wait"), (ago(5), True, "wake"), (ago(57), False, "wait"), (ago(61), False, "wake"), (ago(190, 120, 61), False, "tell_team"), (ago(190, 120, 61), True, "tell_team"), (ago(3000, 2900, 2800), False, "wake")):
            e.again, wrote = again, []
            with mock.patch.object(e, "marks", return_value=[]), mock.patch.object(e, "_said", side_effect=lambda on, step, key: [] if step.endswith("-stuck") else said), mock.patch.object(e, "_write", side_effect=lambda *a: wrote.append(a)), mock.patch.object(flow_next, "_now", return_value=now):
                with self.assertRaises(flow_next._Stop) as got:
                    e.wake("map_review", "rev", 7, "abc", "it waits for a review.", "Review it.")
            self.assertEqual((got.exception.step["do"], len(wrote)), (want, 0 if want == "wait" else 1), (said, again))

    def test_what_was_asked_five_times_in_all_is_not_asked_again_until_the_team_answers(self):
        now, day = 10_000_000.0, flow_next.DAY
        about = lambda url: f"{'a' * 40} {url}"  # noqa: E731
        key = lambda said: flow_next.digest(said)[:32]  # noqa: E731
        for same, went_on, answered, want in (("", None, 0.0, "map_review-stopped"), ("a" * 40, None, 0.0, "map_review-stopped"), ("", 2.5, 0.0, "map_review"), ("a" * 40, 2.5, 0.0, "map_review"), ("a" * 40, None, now - 60, "map_review")):
            e, wrote = flow_next._Epic(REPO, IDS, False, None), []
            # Five tries on five days, each one after a report of its own when `same` is what stays.
            written = [{"step": "map_review", "key": key(about(f"report-{n}") if same else "abc"), "at": now - (6 - n) * day, **({"same": key(same)} if same else {})} for n in range(5)]
            if went_on:
                written.insert(4, {"step": flow_next.GONE_ON, "key": "k", "at": now - went_on * day})
            if answered:
                written.append({"step": "map_review-stopped", "key": "k", "at": now - 120})
            with mock.patch.object(e, "written", side_effect=lambda on: list(written)), mock.patch.object(flow_story, "word_since", return_value=answered), mock.patch.object(flow_next, "_now", return_value=now), \
                    mock.patch.object(e, "_write", side_effect=lambda on, step, k, said, **more: (wrote.append(step), written.append({"step": step, "key": k, "at": now, **more}))):
                step = self._step(lambda: e.wake("map_review", "rev", 7, about("report-5") if same else "abc", "it waits for a review.", "Review it.", same=same))
                again = self._step(lambda: e.wake("map_review", "rev", 7, about("report-5") if same else "abc", "it waits for a review.", "Review it.", same=same))
            self.assertEqual((step["step"], step["do"], wrote), (want, "tell_team" if want.endswith("stopped") else "wake", [*([flow_next.GONE_ON] if answered else []), want]), (same, went_on, answered))
            self.assertEqual(e.acted, answered)
            if want.endswith("stopped"):
                self.assertEqual((again["step"], again["posted"]), (want, False), "it is said once")
                self.assertIn("Flo does not ask Rev again by herself", step["why"])
        # Without an issue to write on, the portal's count says it.
        for times, go, want in ((4, 0.0, None), (5, 0.0, "-stopped"), (5, now - 60, None)):
            e.go, e.last = go, {"step": "epic_missing", "at": flow_next._iso(now - 2 * day), "times": times}
            with mock.patch.object(flow_next, "_now", return_value=now):
                got = e._lately("epic_missing", "archie", "no epic yet.")
            self.assertEqual(got and got.get("as"), want)

    def test_an_older_comment_is_said_anew_without_the_button_that_is_gone(self):
        old = "Story #5 does not go on: its rounds are used up. Then, on the map's page in the Product Portal, press Tell Flo to go."
        self.assertEqual(flow_next.anew(old, flow_story.SETTLED), f"Story #5 does not go on: its rounds are used up. {flow_story.SETTLED} {flow_next.GOES_ON}")
        older = "Story #5 could not be deployed. X. When that is settled and it was the deploy that failed, run the product's CI/CD job again. Then, on the map's page in the Product Portal, press Tell Flo to go."
        self.assertEqual(flow_next.anew(older), f"Story #5 could not be deployed. X. When that is settled and it was the deploy that failed, run the product's CI/CD job again. {flow_next.GOES_ON}")
        now = f"Look. {flow_story.SETTLED} {flow_next.GOES_ON}"
        self.assertEqual(flow_next.anew(now, flow_story.SETTLED), now)
        self.assertEqual(flow_next.anew("Look. Nothing has to be pressed after that: Flo looks again by herself and goes on."), f"Look. {flow_next.GOES_ON}")

    def test_a_text_says_what_it_takes_after_a_week_without_progress(self):
        self.assertIn("no longer after a week without progress. From then on, and to have her look at once, write to her on the map's page", flow_next.GOES_ON)
        before = "Look. After that Flo goes on. She looks once a day by herself; to have her look at once, write to her on the map's page in the Product Portal."
        self.assertEqual(flow_next.anew(before), f"Look. {flow_next.GOES_ON}")
        self.assertEqual(flow_next.anew(f"Look. {flow_next.GOES_ON}"), f"Look. {flow_next.GOES_ON}")

    def test_a_successful_deploy_starts_a_stopped_one_again_once_for_each_and_three_times_at_most(self):
        now, commit = flow_next._now(), "a" * 40
        mark = lambda step, ago, **more: {"step": step, "key": "k", "at": now - ago, **more}  # noqa: E731
        five = [mark("story_not_deployed", 9000 - n) for n in range(5)]
        gone = [mark(flow_next.GONE_ON, 9900, by="deploy"), mark(flow_next.GONE_ON, 9800, by="deploy"), mark(flow_next.GONE_ON, 9700, by="deploy")]

        def look(written, ago=None, state="success", context="thanos/deploy/test", by=("acme-thanos[bot]", "Bot"), newer=()):
            e, wrote = flow_next._Epic(REPO, IDS, False, None), []
            e.number = EPIC
            said = [*newer, *([{"context": context, "state": state, "updated_at": flow_next._iso(now - ago), "creator": {"login": by[0], "type": by[1]}}] if ago else [])]
            with mock.patch.object(e, "written", return_value=written), mock.patch.object(e, "_write", lambda on, step, key, text, **more: wrote.append((step, more))), mock.patch.object(flow_story.epic_maps, "default_branch", return_value="main"), \
                    mock.patch.object(flow_story, "told", return_value=["It could not be deployed. X."]), mock.patch.object(flow_story, "read", lambda path, *_: said if "/statuses" in path else self.fail(path)):
                step = self._step(lambda: flow_story._still_waits(e, {"number": 5}, 9, "story_not_deployed", commit=commit))
            return wrote, step.get("why", ""), e.acted
        self.assertEqual(look(five, 60), ([(flow_next.GONE_ON, {"by": "deploy"})], "", 0.0), "no person did it")
        failed = {"context": "thanos/deploy/test", "state": "failure", "updated_at": flow_next._iso(now - 30), "creator": {"login": "acme-thanos[bot]", "type": "Bot"}}
        for found in (look(five), look(five, 20000), look(five, 60, "failure"), look(five, 60, context="ci/build"), look(five, 60, context="thanos/deploy/pr-7"), look(five, 60, by=("pat", "User")),
                      look(five, 60, by=("github-actions[bot]", "Bot")), look(five, 60, newer=[failed])):
            self.assertEqual(found[0], [])
            self.assertIn(flow_story.RUN_AGAIN, found[1])
        wrote, why, _ = look([*gone, *five], 60)
        self.assertEqual(wrote, [], "no end of runs by it")
        self.assertIn(flow_story.SAY_SO, why)
        self.assertEqual(len(look([*gone, mark(flow_next.GONE_ON, 9600), *five], 60)[0]), 1, "a person answered since")

    def test_a_finding_with_an_instruction_gives_cody_no_other_fix(self):
        f = {"severity": "bug", "file": "a.py", "line": 1, "finding": "Do exactly this: y.", "suggested_fix": "add"}
        self.assertEqual([k.get("suggested_fix") for k in flow_story._to_repair({"carry": {"kept": [{**f, "instruction": "y"}, f]}})], [None, "add"])

    def test_while_his_run_is_there_nobody_is_woken_a_second_time_whatever_the_time(self):
        now, day = flow_next._now(), flow_next.DAY
        for state in ("BLOCKED_BUDGET_EXCEEDED", "WORKING"):
            e = flow_next._Epic(REPO, IDS, True, None)
            e.number, key = EPIC, flow_next.digest("t")[:32]
            e.live = {f"epic_review:9:{key}": state, "epic_missing:0:": state, "cody_story:5": state}
            e.last = {"step": "epic_missing", "at": flow_next._iso(now - 3 * day), "times": 5}
            with mock.patch.object(e, "marks", return_value=[("epic_review", key, now - 3 * day)]), mock.patch.object(e, "written", return_value=[]), mock.patch.object(e, "_write"):
                self.assertEqual(e.ask("epic_review", "rev", 9, "t", "x.")["do"], "wait")
                self.assertEqual(e._lately("epic_missing", "archie", "x.")["do"], "wait")
                self.assertIsNone(e.ask("epic_review", "rev", 9, "t", "x.", since=float("inf")), "he has just answered")
            s = {"number": 5, "phase": 61, "since": flow_next._iso(now - 3 * day), "state": "running", "held": False}
            with mock.patch.object(e, "marks", return_value=[]), mock.patch.object(flow_story, "pulls_of", return_value=[]):
                self.assertEqual(self._step(lambda: flow_story._building(e, s, None, {}, now - 3 * day, "x"))["do"], "wait")
                self.assertEqual(bool(self._step(lambda: flow_story._still_builds(e, s, {"agent": "rev"}))), state.startswith("BLOCKED"), "who answers after his run had the work from him")
                self.assertEqual(self._step(lambda: flow_story._still_builds(e, s, {"agent": "cody"})), {})
            self.assertIn("cody_story:5", e.waits, "the portal goes on looking for its end")

    def test_when_github_does_not_answer_the_portal_is_told(self):
        said = []
        for error, want in (("github_unreachable", ["github_down"]), ("github_failed", ["github_down"]), ("head_moved", [])):
            said.clear()
            with mock.patch.object(flow_next, "_ids", return_value=(IDS, EPIC, 0)), mock.patch.object(flow_next, "_take_turn"), mock.patch.object(flow_next, "_walk", side_effect=GateReadError(error, "x")), \
                    mock.patch.object(flow_next, "_say", lambda ids, step, *a, **k: said.append(step)), self.assertRaises(GateReadError):
                flow_next.next_step(None, REPO, product=IDS["product"], map_id=IDS["map"], epic=EPIC)
            self.assertEqual(said, want)

    def test_a_story_whose_runs_come_to_nothing_stops_after_five_in_all_and_a_comment_starts_it(self):
        day, c1, c2 = flow_next.DAY, "a" * 40, "b" * 40
        t = lambda d: 1_000_000.0 + d * day  # noqa: E731
        empty = [("story_retry", "1", t(1)), ("story_lost", "2", t(1.1)), ("story_retry", "3", t(2)), ("story_lost", "4", t(2.1))]
        repair = [("story_sent_back", c1, t(0.1)), ("story_sent_back", c1, t(0.2)), ("story_sent_back", c1, t(3))]
        for name, here, there, want in (("days apart", empty, [], 4), ("a start of the story is nothing new", [*empty, ("stories_start", "x", t(2.5))], [], 4), ("the team answered", [*empty, (flow_next.GONE_ON, "k", t(2.2))], [], 0),
                                        ("Rev looked at a new commit since", empty, [("story_review", c2, t(2.05))], 1), ("the same commit sent back again", [("story_lost", "1", t(0.3))], repair, 3),
                                        ("a new commit that was sent back", [("story_lost", "1", t(0.3))], [*repair, ("story_sent_back", c2, t(4))], 0)):
            e = flow_next._Epic(REPO, IDS, False, None)
            with mock.patch.object(flow_story, "pulls_of", return_value=[{"number": 7}]), mock.patch.object(e, "marks", side_effect=lambda on: here if on == 5 else there):
                self.assertEqual(flow_story._empty_runs(e, 5), want, name)
        said, asked = [], []
        e = flow_next._Epic(REPO, IDS, False, None)
        s = {"number": 5, "phase": 61, "since": "", "state": "running", "held": False}
        with mock.patch.object(flow_story, "pulls_of", return_value=[]), mock.patch.object(e, "marks", return_value=empty), mock.patch.object(e, "_write", side_effect=lambda on, step, key, why, **_: said.append((on, step))), \
                mock.patch.object(fleet_portal, "call", lambda method, path, body=None: asked.append((path.rpartition("/")[2], body.get("outcome"))) or (200, {"retry": True})):
            step = self._step(lambda: flow_story._lost(e, s, None, "there is no pull request", ""))
        self.assertEqual((step["step"], step["do"], said, asked[0], s["state"], s["held"]), ("story_lost-stopped", "tell_team", [(5, "story_lost-stopped")], ("finish", "released"), "released", True))
        self.assertIn("5 runs of Cody for it came to nothing", step["why"])
        stopped = [*empty, ("story_lost-stopped", "runs", t(3))]
        known = {"state": "released", "updatedAt": "2020-01-01T00:00:00Z"}
        self.assertTrue(flow_story.held(REPO, {"number": 5}, known, lambda _: stopped), "no time starts it again")
        self.assertFalse(flow_story.held(REPO, {"number": 5}, known, lambda _: [*stopped, (flow_next.GONE_ON, "k", t(4))]))

    def test_a_run_that_a_person_stopped_in_the_factory_is_started_again_only_when_the_team_says_so(self):
        now = 10_000_000.0
        iso = lambda ago: flow_next._iso(now - ago)  # noqa: E731
        ref = f"map_review:7:{flow_next.digest('abc')[:32]}"
        for name, stopped, answered, want in (("stopped after the wake", 60, 0.0, "map_review-cancelled"), ("stopped days ago", 5 * flow_next.DAY, 0.0, "map_review-cancelled"), ("stopped before it", 900, 0.0, "map_review"), ("the team answered", 60, now - 30, "map_review")):
            e = flow_next._Epic(REPO, IDS, False, None)
            e.stopped = {ref: iso(stopped)}
            written = [{"step": "map_review", "key": flow_next.digest("abc")[:32], "at": now - (stopped + 600 if stopped > 900 else 600)}]
            if answered:
                written.append({"step": "map_review-cancelled", "key": "k", "at": now - 50})
            with mock.patch.object(e, "written", side_effect=lambda on: list(written)), mock.patch.object(flow_story, "word_since", return_value=answered), mock.patch.object(flow_next, "_now", return_value=now), \
                    mock.patch.object(e, "_write", side_effect=lambda on, step, k, said, **more: written.append({"step": step, "key": k, "at": now, **more})):
                wake = lambda: self._step(lambda: e.wake("map_review", "rev", 7, "abc", "it waits for a review.", "Review it."))  # noqa: E731
                step, later = wake(), None
                if want.endswith("cancelled"):
                    e.stopped = {}  # the portal forgets it, and what stands on GitHub still holds
                    later = wake()
            self.assertEqual(step["step"], want, name)
            if later:
                self.assertEqual((step["do"], later["step"], later["posted"]), ("tell_team", want, False))
                self.assertIn("A person stopped Rev's run for this in the factory", step["why"])
        # Cody's run for a story: it keeps its place until somebody of the team answers, and then it starts again.
        for marks, stopped, want in (([], iso(60), ("story_run-cancelled", "tell_team", [])), ([], iso(900), None), ([("story_run-cancelled", "k", now - 50)], "", ("story_run-cancelled", "tell_team", [])),
                                     ([("story_run-cancelled", "k", now - 50), (flow_next.GONE_ON, "g", now - 30)], iso(60), ("story_goes_on", "none", ["released"]))):
            e, asked = flow_next._Epic(REPO, IDS, False, None), []
            e.stopped = {"cody_story:5": stopped} if stopped else {}
            s = {"number": 5, "phase": 61, "since": iso(600), "state": "running", "held": False}
            with mock.patch.object(e, "marks", return_value=marks), mock.patch.object(e, "_write"), mock.patch.object(flow_story, "told", return_value=["x"]), mock.patch.object(flow_next, "_now", return_value=now), \
                    mock.patch.object(fleet_portal, "call", lambda method, path, body=None: asked.append(body.get("outcome")) or (200, {})):
                if want is None:
                    flow_story._cut(e, s)
                    continue
                step = self._step(lambda: flow_story._cut(e, s))
            self.assertEqual((step["step"], step["do"], [a for a in asked if a]), want)

    def test_what_was_asked_three_times_is_asked_again_a_day_later(self):
        now, e = 10_000_000.0, flow_next._Epic(REPO, IDS, False, None)
        iso = lambda ago: flow_next._iso(now - ago)  # noqa: E731
        with mock.patch.object(flow_next, "_now", return_value=now):
            for ago, want in ((2 * 3600, "tell_team"), (25 * 3600, None)):
                e.last = {"step": "epic_missing", "at": iso(ago), "times": 3}
                got = e._lately("epic_missing", "archie", "no epic yet.")
                self.assertEqual(got and got["do"], want)
                if got:
                    self.assertIn("Flo asks Archie again by herself", got["why"])
                    self.assertNotIn("press", got["why"])

    def test_a_comment_of_the_team_says_that_a_story_goes_on(self):
        people, hub = {"type": "User"}, Hub()
        stop = format_marker(flow_next.MARK, {"v": 1, "step": "story_held", "key": "k", "epic": EPIC})
        said = lambda login, body, minute, **who: {"id": minute, "user": {"login": login, **(who or people)}, "body": body, "created_at": f"2026-01-01T00:{minute:02}:00Z"}  # noqa: E731
        flo = lambda minute: said("acme-flow[bot]", f"**This waits for a person.** Look.\n\n{stop}", minute, type="Bot")  # noqa: E731
        for posts, goes in (([flo(5)], False), ([said("pat", "Before.", 4), flo(5)], False), ([flo(5), said("pat", "Done.", 6)], True), ([flo(5), said("acme-flow[bot]", "Done.", 6, type="Bot")], False),
                            ([flo(5), said("stranger", "Done.", 6)], False), ([flo(5), said("coder", f"x\n\n{stop}", 6), said("coder", "Done.", 7)], False)):
            e, wrote = flow_next._Epic(REPO, IDS, False, None), []
            e.number, hub.comments[EPIC] = EPIC, posts
            with hub, mock.patch.object(flow_next.flow_story, "pulls_of", return_value=[]), mock.patch.object(flow_next.flow_story, "may_write", side_effect=lambda repo, who: who != "stranger"), mock.patch.object(flow_next, "trusted", return_value=True), \
                    mock.patch.object(e, "_write", side_effect=lambda on, step, *a, **more: wrote.append((on, step, more["go"]))):
                flow_next.flow_story.goes_on(e, EPIC, {"state": "running"})
            self.assertEqual(wrote, [(EPIC, "story_goes_on", "2026-01-01T00:06:00Z")] if goes else [], posts[-1])

    def test_rev_is_asked_again_at_once_when_his_review_could_not_be_held_but_not_for_ever(self):
        now, e = 1_000_000.0, flow_next._Epic(REPO, IDS, False, None, review_failed="the factory could not be reached")
        for agent, said, want in (("rev", [now - 60], "wake"), ("rev", [now - 180, now - 120, now - 60], "tell_team"), ("archie", [now - 60], "wait")):
            wrote = []
            with mock.patch.object(e, "marks", return_value=[]), mock.patch.object(e, "_said", side_effect=lambda on, step, key: [] if step.endswith("-stuck") else said), mock.patch.object(e, "_write", side_effect=lambda *a: wrote.append(a[-1])), mock.patch.object(flow_next, "_now", return_value=now):
                with self.assertRaises(flow_next._Stop) as got:
                    e.wake("map_review", agent, 7, "abc", "it waits for a review.", "Review it.")
            self.assertEqual(got.exception.step["do"], want)
            self.assertEqual(["could not be reached" in w for w in wrote], [True] if agent == "rev" else [])

    def test_a_storys_review_that_could_not_be_held_is_asked_for_again_and_only_then(self):
        wrote, pull = [], {"number": 7, "state": "open", "draft": False, "head": "c" * 40, "default_branch": "main"}
        with mock.patch.object(flow_next, "read", return_value={"head": {"ref": "story-12", "repo": {"full_name": REPO}}}), mock.patch.object(flow_next, "read_pull", side_effect=lambda *_: pull), \
                mock.patch.object(flow_next, "read_all", return_value=[]), mock.patch.object(flow_next._Epic, "marks", return_value=[]), mock.patch.object(flow_next._Epic, "_write", side_effect=lambda *a: wrote.append(a)), mock.patch.object(flow_next, "_tell_portal") as told:
            got = flow_next.next_step(None, REPO, pr=7, review_failed="no juror answered")
            self.assertEqual((got["do"], [w["agent"] for w in got["wakes"]], wrote[0][0]), ("wake", ["rev"], 7))
            self.assertIn("no juror answered", got["why"])
            pull["draft"] = True
            self.assertEqual(flow_next.next_step(None, REPO, pr=7, review_failed="no juror answered")["do"], "none")
            with self.assertRaises(GateReadError) as other:
                flow_next.next_step(None, REPO, pr=7)
        self.assertEqual((other.exception.error, told.call_count, len(wrote)), ("not_a_map", 0, 1))

    def test_a_corrected_epic_is_another_reason_to_ask_for_its_stories(self):
        e, asked = flow_next._Epic(REPO, IDS, False, None), []
        e.number = EPIC
        shape = {"slices": [{"id": "d1", "name": "Sign in"}]}
        for said in ("no header", "no header", "a whole header"):
            with mock.patch.object(e, "wake", side_effect=lambda step, agent, on, about, *a, **k: asked.append((step, about))):
                flow_next._all_stories(e, shape, said, [], set())
        self.assertEqual({step for step, _ in asked}, {"stories_missing"})
        self.assertEqual(asked[0], asked[1])
        self.assertNotEqual(asked[1], asked[2])

    def test_a_go_after_the_stop_takes_up_a_held_epic_once(self):
        rev = {"login": "acme-rev[bot]", "type": "Bot"}
        sha = flow_next.digest("the epic")

        def review(go, posts=0):
            hub, e = Hub(), flow_next._Epic(REPO, IDS, False, None)
            e.number, e.go = EPIC, go
            hub.clock = 3600  # what Flo writes now is later than the reports
            for n in range(1, 6):
                said = format_marker("fleet-epic-verdict", {"v": 1, "epic": EPIC, "text_sha256": sha, "round": n, "outcome": "needs_human" if n == 5 else "send_back", "send_backs": n, "jurors": [{"id": "juror-1"}]})
                hub.comments[EPIC].append({"id": n, "user": rev, "body": f"report\n\n{said}", "created_at": f"2026-01-01T00:0{n}:00Z"})
            hub.env = {"SDLC_REVIEWER_LOGIN": rev["login"]}
            steps = []
            with hub, mock.patch.object(fleet_portal, "call", return_value=(404, {})):
                for _ in range(1 + posts):
                    with self.assertRaises(flow_next._Stop) as got:
                        flow_next._review(e, "the epic")
                    steps.append(got.exception.step)
            return steps, [c["body"] for c in hub.comments[EPIC] if "story_goes_on" in c["body"]]

        stopped = datetime(2026, 1, 1, 0, 5, tzinfo=timezone.utc).timestamp()
        for go in (0.0, stopped - 60):
            steps, written = review(go)
            self.assertEqual(([s["step"] for s in steps], written), (["epic_held"], []), go)
            self.assertIn("A comment from someone on the team starts it again", steps[0]["why"])
            self.assertNotIn("Tell Flo to go", steps[0]["why"])
        steps, written = review(stopped + 60, 1)
        self.assertEqual((steps[0]["step"], steps[0]["do"], [w["agent"] for w in steps[0].get("wakes", [])], len(written)), ("epic_review", "wake", ["rev"], 1), steps)

    def test_a_workflow_that_shows_a_map_does_not_undo_the_teams_answer(self):
        for who, stays in (("acme-flow[bot]", False), ("github-actions[bot]", True)):
            hub, e = Hub(), flow_next._Epic(REPO, IDS, False, None)
            e.number = EPIC
            hub.env = {"SDLC_REVIEWER_LOGIN": "acme-rev[bot]"}
            e.stays = True  # as the team said before
            hub.comments[EPIC].append({"id": 1, "user": {"login": who, "type": "Bot"}, "body": format_marker(flow_next.epic_maps.SHOWN, {"v": 1, "epic": EPIC, "sha256": "0" * 64}), "created_at": "2026-01-01T00:01:00Z"})
            with hub:
                flow_next._reports(e)
            self.assertEqual(e.stays, stays, who)

    def test_a_go_from_a_time_to_come_is_refused(self):
        now = datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp()
        with mock.patch.object(flow_next, "_now", return_value=now):
            for said, want in (("2025-12-31T23:00:00Z", now - 3600), ("2026-01-01T00:04:00Z", now), (None, 0.0), ("zzz", 0.0)):
                self.assertEqual(flow_next._go_time(said), want, said)
            with self.assertRaises(GateReadError) as got:
                flow_next._go_time("2026-01-01T00:10:00Z")
        self.assertEqual(got.exception.error, "input_invalid")

    def test_a_wake_about_something_else_is_named_as_such(self):
        hub = Hub()
        hub.pulls.append({"number": 7, "state": "open", "title": "x", "head": {"ref": "work/x", "sha": "a" * 40, "repo": {"full_name": REPO}}, "base": {"ref": "main", "repo": {"full_name": REPO}}, "user": {"login": "x", "type": "Bot"}})
        hub.issue(7)
        with hub, self.assertRaises(GateReadError) as got:
            flow_next._ids(REPO, None, None, None, 7)
        self.assertEqual(got.exception.error, "not_a_map")
        for given in ({}, {"epic": EPIC}, {"product_id": "widget-shop"}):
            self.assertEqual(fake_hub.call(hub, flow_ops.tools, "flow_ops_next_step", repo=REPO, **given)["error"], "input_invalid", given)

    def test_checks_run_again_only_on_the_branch_flo_made_for_this_map(self):
        head, sent, refuse = "a" * 40, [], set()

        def send(method, path, body):
            sent.append((method, path.removeprefix(f"/repos/{REPO}/"), body))
            return (422, {}) if path.rpartition("/git/")[2] in refuse else (201, {"sha": ("e" if path.endswith("trees") else "f") * 40})

        def go(ref, files=None, repo=REPO):
            sent.clear()
            branch = lambda sha: {"commit": {"sha": sha, "commit": {"tree": {"sha": f"tree-{sha[0]}"}}}}  # noqa: E731
            answers = {f"/repos/{REPO}/pulls/7": {"head": {"ref": ref, "repo": {"full_name": repo}}}, f"/repos/{REPO}/branches/main": branch("b" * 40)}
            with mock.patch.object(flow_checks, "read", side_effect=lambda path, ok=(): answers.get(path) or branch(head)), mock.patch.object(flow_checks, "send", side_effect=send), \
                    mock.patch.object(flow_checks, "read_all", return_value=files or [{"filename": f"docs/epic-maps/epic-{EPIC}.json", "sha": "blob"}]), mock.patch.object(flow_checks.epic_maps, "default_branch", return_value="main"):
                return flow_checks.commit_again(REPO, EPIC, 7, head)

        mine = f"fleet/epic-map-{EPIC}-v1"
        self.assertEqual(go(mine), "f" * 40)
        self.assertEqual(sent[0][2], {"base_tree": "tree-b", "tree": [{"path": f"docs/epic-maps/epic-{EPIC}.json", "mode": "100644", "type": "blob", "sha": "blob"}]})
        self.assertEqual(sent[1][2]["parents"], [head, "b" * 40])
        self.assertEqual(sent[2], ("PATCH", f"git/refs/heads/{mine}", {"sha": "f" * 40, "force": False}))
        go(mine, [{"filename": "src/a.ts", "sha": "x"}])
        self.assertEqual((len(sent), sent[0][2]["tree"], sent[0][2]["parents"]), (2, "tree-a", [head]), "a branch with other files keeps exactly those files")
        for ref, repo in (("main", REPO), ("work/x", REPO), (f"fleet/epic-map-{EPIC}9-v1", REPO), (f"{mine}/../../main", REPO), (mine, "stranger/widget")):
            with self.assertRaises(GateReadError) as got:
                go(ref, repo=repo)
            self.assertEqual((got.exception.error, sent), ("not_a_map", []), (ref, repo))
        refuse.add(f"refs/heads/{mine}")
        with self.assertRaises(GateReadError) as got:
            go(mine)
        self.assertEqual(got.exception.error, "commit_refused")

    def test_the_portal_is_told_the_step_and_a_portal_that_cannot_be_told_changes_nothing(self):
        def walk(e, epic, merge, *_):
            e.stop("map_checks", do, "Because.")
        post = lambda step, do, why="": mock.call("POST", "/api/products/widget-shop/map-steps/epic-104", {"step": step, "do": do, "why": why})  # noqa: E731
        for do, answer, told in (("wait", (200, {}), post("map_checks", "wait", "Because.")), ("tell_team", (404, {}), post("map_checks", "tell_team", "Because.")), ("wake", fleet_portal.PortalError("addon_action_not_granted", "no"), post("map_checks", "wake", "Because.")), ("again", (200, {"turn": True}), post("turn:end", "turn"))):
            with mock.patch.object(flow_next, "_walk", side_effect=walk), mock.patch.object(fleet_portal, "call", side_effect=[answer, answer]) as call:
                self.assertEqual(flow_next.next_step(None, REPO, IDS["product"], IDS["map"], EPIC)["do"], do)
            self.assertEqual(call.call_args_list, [post("turn:start", "turn"), told])

    def test_one_run_at_a_time_looks_at_a_map(self):
        clock, walked = [1_000_000.0], []

        def walk(e, *_):
            walked.append(e.last)
            e.stop("map_checks", "wait", "Because.")

        def go(answers, walks=walk):
            walked.clear()
            with mock.patch.object(flow_next, "_walk", side_effect=walks), mock.patch.object(flow_next, "_now", side_effect=lambda: clock[0]), mock.patch.object(flow_next, "_sleep", side_effect=lambda s: clock.__setitem__(0, clock[0] + s)), \
                    mock.patch.object(fleet_portal, "call", side_effect=lambda method, path, body: (200, next(answers) if body == {"step": "turn:start", "do": "turn", "why": ""} else {"recorded": True}) if not calls.append(body["step"]) else None) as _:
                return flow_next.next_step(None, REPO, IDS["product"], IDS["map"], EPIC)

        calls = []
        last = {"step": "epic_missing", "at": "2026-12-31T10:00:00Z"}
        self.assertEqual(go(iter([{"turn": False}, {"turn": False}, {"turn": True, "last": last}]))["do"], "wait")
        self.assertEqual((walked, calls), ([last], ["turn:start"] * 3 + ["map_checks"]))
        calls.clear()
        always = iter(lambda: {"turn": False}, None)
        self.assertEqual((go(always)["do"], walked, set(calls)), ("again", [], {"turn:start"}), "it does not look, and it does not end the turn of the other one")
        calls.clear()

        def fails(*_):
            raise GateReadError("github_unavailable", "no")
        with self.assertRaises(GateReadError):
            go(iter([{"turn": True}]), fails)
        self.assertEqual(calls, ["turn:start", "turn:end"], "a run that failed holds up nobody")

    def test_a_run_ends_the_turn_it_took_and_takes_that_of_the_map_it_goes_on_with(self):
        calls, free = [], {"epic-104": True, "epic-105": True}

        def portal(method, path, body):
            at = path.rpartition("/")[2]
            calls.append((at, body["step"]))
            return 200, {"turn": free[at]} if body["step"] == "turn:start" else {"recorded": True}

        def walk(e, *_):
            later = {"product": IDS["product"], "map": "epic-105"}
            with mock.patch.object(epic_maps, "approved_map", side_effect=lambda ids, needed=True: {"version": 2 if ids == later else 1, "epic": {"id": "e"}}), mock.patch.object(epic_maps, "from_portal", return_value=later), \
                    mock.patch.object(flow_next, "read_issue", return_value={"state": "open"}), mock.patch.object(epic_maps, "view", side_effect=lambda *_: e.stop("map_checks", "wait", "Because.")):
                real(e, EPIC, None)

        def go():
            calls.clear()
            clock = [1_000_000.0]
            with mock.patch.object(flow_next, "_walk", side_effect=walk), mock.patch.object(fleet_portal, "call", side_effect=portal), mock.patch.object(flow_next, "_now", side_effect=lambda: clock[0]), mock.patch.object(flow_next, "_sleep", side_effect=lambda s: clock.__setitem__(0, clock[0] + 600)):
                return flow_next.next_step(None, REPO, IDS["product"], IDS["map"], EPIC)["step"]
        real = flow_next._walk
        self.assertEqual(go(), "map_checks")
        self.assertEqual(calls, [("epic-104", "turn:start"), ("epic-104", "turn:end"), ("epic-105", "turn:start"), ("epic-105", "map_checks")])
        free["epic-105"] = False
        self.assertEqual(go(), "turn", "another run looks at the later map already")
        self.assertEqual((calls[:2], {c for c in calls[2:]}), ([("epic-104", "turn:start"), ("epic-104", "turn:end")], {("epic-105", "turn:start")}))

    def test_the_turn_is_kept_while_the_run_works_and_not_after(self):
        calls, said = [], threading.Event()

        def portal(method, path, body):
            calls.append(body["step"])
            if calls.count("turn:start") == 3:
                said.set()
            return 200, {"turn": True}

        def walk(e, *_):
            self.assertTrue(said.wait(10), "it says that it still works")
            e.stop("map_checks", "wait", "Because.")
        with mock.patch.object(flow_next, "RENEW_SECONDS", 0.01), mock.patch.object(flow_next, "_walk", side_effect=walk), mock.patch.object(fleet_portal, "call", side_effect=portal):
            flow_next.next_step(None, REPO, IDS["product"], IDS["map"], EPIC)
            time.sleep(0.05)
        self.assertGreaterEqual(calls.count("turn:start"), 3)
        self.assertEqual(calls[-1], "map_checks", "nothing takes it again after the step was told")

    def test_a_portal_from_before_the_turns_records_only_real_steps(self):
        recorded = []

        def older(method, path, body):  # as it checked them
            if not re.fullmatch(r"[a-z_-]{1,60}", body["step"]):
                return 400, {"error": "step_invalid"}
            recorded.append(body["step"])
            return 200, {"recorded": True}
        for do in ("wait", "again"):
            recorded.clear()
            with mock.patch.object(flow_next, "_walk", side_effect=lambda e, *_: e.stop("map_checks", do, "Because.")), mock.patch.object(fleet_portal, "call", side_effect=older):
                self.assertEqual(flow_next.next_step(None, REPO, IDS["product"], IDS["map"], EPIC)["do"], do)
            self.assertEqual(recorded, ["map_checks"] if do == "wait" else [])

    def test_before_there_is_an_epic_the_portal_knows_whom_flo_woke(self):
        now, e = 1_000_000.0, flow_next._Epic(REPO, IDS, False, None)
        at = lambda minutes: datetime.fromtimestamp(now - 60 * minutes, timezone.utc).isoformat()  # noqa: E731
        for last, again, want in (({}, False, "wake"), ({"step": "epic_missing", "at": at(5)}, False, "wait"), ({"step": "epic_missing", "at": at(5)}, True, "wake"), ({"step": "epic_missing", "at": at(61)}, False, "wake"), ({"step": "map_review", "at": at(5)}, False, "wake")):
            e.last, e.again = last, again
            with mock.patch.object(flow_next, "_now", return_value=now), self.assertRaises(flow_next._Stop) as got:
                e.wake("epic_missing", "archie", 0, "", "the epic is not on GitHub yet.", "Write it.")
            self.assertEqual(got.exception.step["do"], want, (last, again))

    def test_a_run_that_ended_is_no_reason_to_wait_and_after_three_a_person_looks(self):
        now = 1_000_000.0
        at = lambda minutes: datetime.fromtimestamp(now - 60 * minutes, timezone.utc).isoformat()  # noqa: E731
        written = [("epic_review", flow_next.digest("text")[:32], now - 300)]
        for agent, on, over, times, want, woken in (("archie", 0, 1, 2, "wake", True), ("archie", 0, 6, 2, "wait", False), ("archie", 7, 6, 0, "wait", False), ("archie", 0, 1, 3, "tell_team", None), ("archie", 0, False, 3, "wait", False), ("archie", 7, 1, 0, "wake", True), ("archie", 7, False, 0, "wait", False), ("cody", 7, 1, 0, "wait", None)):
            e = flow_next._Epic(REPO, IDS, False, None)
            e.last = {"step": "epic_review", "at": at(5), "times": times}
            e.ended = {f"epic_review:{on}:{written[0][1] if on else ''}": at(over)} if over else {}
            with mock.patch.object(flow_next, "_now", return_value=now), mock.patch.object(e, "marks", return_value=written), mock.patch.object(e, "_write"), self.assertRaises(flow_next._Stop) as got:
                e.wake("epic_review", agent, on, "text" if on else "", "it is not there.", "Do it.")
            self.assertEqual((got.exception.step["do"], next((w["woken"] for w in e.waits.values()), None)), (want, woken), (agent, on, over, times))

    def test_the_portal_hears_of_every_wait_of_a_call(self):
        def walk(e, *_):
            with mock.patch.object(e, "marks", return_value=[("story_test", flow_next.digest("b")[:32], flow_next._now() - 60)]), mock.patch.object(e, "_write"):
                e.ask("story_review", "rev", 7, "a", "Because.")
                e.ask("story_test", "tessa", 8, "b", "Because.")
                e.ask("map_checks", "cody", 9, "c", "Because.")
            e.stop("story_review", "wake", "Because.", wakes=[{"agent": "rev", "message": "m"}], **more)
        for more in ({}, {"portal": {"step": "story_held", "do": "tell_team", "why": "A person."}}):
            with mock.patch.object(flow_next, "_walk", side_effect=walk), mock.patch.object(fleet_portal, "call", return_value=(200, {})) as call:
                flow_next.next_step(None, REPO, IDS["product"], IDS["map"], EPIC)
            said = call.call_args_list[-1].args[2]
            self.assertEqual(said["do"], "tell_team" if more else "wake")
            self.assertEqual([(w["agent"], w["ref"].split(":")[:2], w["woken"]) for w in said["waits"]], [("rev", ["story_review", "7"], True), ("tessa", ["story_test", "8"], False)])

    def test_who_solves_a_check(self):
        for check, who in (({"name": "x", "app": "google-cloud-build"}, "thanos"), ({"name": "AWS CodeBuild us-east-1 (shop)"}, "thanos"), ({"name": "preview / deploy"}, "thanos"), ({"name": "widget-shop-pr (my-project)", "conclusion": "never reported"}, "thanos"), ({"name": "lint", "app": "github-actions"}, "cody"), ({"name": "build"}, "cody"), ({"name": "build-pr (node 20)", "app": "github-actions"}, "cody")):
            self.assertEqual(flow_checks.owner([check]), who, check)

    def test_failed_checks_have_a_next_step_each_time_and_an_end(self):
        now, sha = 1_000_000.0, "a" * 40
        key = lambda agent: flow_next.digest(f"{agent} 7")[:32]  # noqa: E731
        asked, ran, told = (lambda m, a="thanos": ("map_checks", key(a), now - 60 * m)), (lambda m: ("checks_again", "7", now - 60 * m)), (lambda m: ("map_checks_failed", "k", now - 60 * m))
        lint, build = {"name": "lint", "conclusion": "failure"}, {"name": "b", "app": "google-cloud-build", "conclusion": "action_required"}
        for check, checks, again, marks, want in (
            (build, "", False, [], "wake thanos"), (lint, "", False, [], "wake cody"), ({"name": "lint", "conclusion": "cancelled"}, "", False, [], "run"),
            (build, "", False, [asked(5)], "wait"), (build, "fixed", False, [asked(5)], "run"), (build, "cody", False, [asked(5)], "wake cody"), (build, "person", False, [asked(5)], "tell_team"),
            (build, "", False, [asked(31)], "run"), (lint, "", False, [asked(31, "cody")], "wait"), (lint, "", False, [asked(121, "cody")], "run"),  # a lost wake; Cody has longer
            (build, "", False, [asked(9), told(5)], "run"),  # a person did what they were told and says go
            (build, "", False, [asked(9), ran(5)], "wake thanos"), (build, "cody", False, [asked(9, "cody"), ran(8), asked(5)], "wake cody"),
            (build, "fixed", False, [asked(300), ran(290), asked(200), ran(190), asked(100), ran(90), asked(5)], "tell_team"),
            (build, "", False, [asked(300), ran(290), asked(200), ran(190), asked(100), ran(90)], "tell_team"), (build, "", True, [asked(300), ran(290), asked(200), ran(190), asked(100), ran(90)], "tell_team"),
            (build, "", False, [asked(3000), ran(2900), asked(2800), ran(2700), asked(2600), ran(2500)], "wake thanos"),
        ):
            e, wrote, got = flow_next._Epic(REPO, IDS, again, None, checks, "Turn it on." if checks == "person" else ""), [], "run"
            e.number = EPIC
            with mock.patch.object(e, "marks", return_value=marks), mock.patch.object(e, "_write", side_effect=lambda *a: wrote.append(a)), mock.patch.object(flow_next, "_now", return_value=now), \
                    mock.patch.object(flow_checks, "facts", return_value=[check]), mock.patch.object(flow_checks, "commit_again", return_value="f" * 40), mock.patch.object(flow_checks, "issue_for_cody", return_value=60), mock.patch.object(flow_checks, "repair_pull", return_value=0), mock.patch.object(flow_next, "read_pull", return_value={"head": "f" * 40}):
                try:
                    flow_next._solve(e, {"number": 7, "head": sha}, "map_checks_failed", [check["name"]], "do not pass")
                except flow_next._Stop as stop:
                    got = " ".join([stop.step["do"], *(w["agent"] for w in stop.step.get("wakes", []))])
            self.assertEqual((got, len(wrote)), (want, 0 if want == "wait" else 1), (check, checks, again, marks))

    def test_the_wake_about_failed_checks_names_the_pull_request_and_its_branch(self):
        pulls = {7: "fleet/epic-map-40-v1", 9: "agent/repair"}
        github = lambda path, *_: {"state": "open", "head": {"ref": pulls[int(path.rsplit("/", 1)[1])], "repo": {"full_name": REPO}}}
        for agent, repair in (("google-cloud-build", 0), ("github-actions", 0), ("github-actions", 9)):
            e = flow_next._Epic(REPO, IDS, False, None)
            e.number = EPIC
            with mock.patch.object(flow_story, "read", side_effect=github), mock.patch.object(e, "marks", return_value=[]), mock.patch.object(e, "_write"), \
                    mock.patch.multiple(flow_checks, facts=lambda *_: [{"name": "b", "conclusion": "failure", "app": agent}], issue_for_cody=lambda *_: 60, repair_pull=lambda *_: repair):
                with self.assertRaises(flow_next._Stop) as got:
                    flow_next._solve(e, {"number": 7, "head": "a" * 40}, "map_checks_failed", ["b"], "do not pass")
            said = got.exception.step["wakes"][0]["message"]
            self.assertIn("Pull request #7 is on branch `fleet/epic-map-40-v1`", said)
            self.assertIn('"map_branch": "fleet/epic-map-40-v1"', said)
            if repair:
                self.assertIn("Pull request #9 is open for the repair: push to its branch `agent/repair`", said)
                self.assertIn('"branch": "agent/repair"', said)
                self.assertIn('"repair_pr": 9', said)
            else:
                self.assertNotIn('"branch":', said)

    def test_a_repair_that_cannot_be_read_does_not_lose_the_wake(self):
        e, wrote = flow_next._Epic(REPO, IDS, False, None), []
        e.number = EPIC
        with mock.patch.object(flow_story, "read", side_effect=GateReadError("github_failed", "no")), mock.patch.object(e, "marks", return_value=[]), mock.patch.object(e, "_write", side_effect=lambda *a: wrote.append(a)), \
                mock.patch.multiple(flow_checks, facts=lambda *_: [{"name": "b", "conclusion": "failure"}], issue_for_cody=lambda *_: 60, repair_pull=mock.Mock(side_effect=GateReadError("github_failed", "no"))):
            with self.assertRaises(flow_next._Stop) as got:
                flow_next._solve(e, {"number": 7, "head": "a" * 40}, "map_checks_failed", ["b"], "do not pass")
        self.assertEqual(([w["agent"] for w in got.exception.step["wakes"]], len(wrote)), (["cody"], 1))

    def test_checks_that_run_again_are_waited_for_and_a_repair_is_reviewed(self):
        """A whole wait on one map's pull request, with GitHub and the clock played."""
        for name, given in {
            "slow, and fixed said again": {"minutes": 20, "calls": ["fixed", "fixed"], "want": ["run", "again", "wake rev"]},
            "GitHub shows the new commit late": {"lag": 20, "calls": ["fixed"], "want": ["run", "wake rev"]},
            "a branch that was behind, shown late": {"lag": 20, "behind": True, "calls": [""], "want": ["run", "wake rev"]},
            "Cody's issue could not be made": {"app": "", "broken": 1, "calls": ["", ""], "want": ["issue_not_saved", "wake cody"]},
            "Cody's repair waits for its review": {"app": "", "repair": 9, "calls": ["", "", ""], "want": ["wake cody", "wake rev", "wait"]},
            "Cody says fixed while his repair waits": {"app": "", "repair": 9, "calls": ["", "fixed"], "want": ["wake cody", "wake rev"]},
            "Rev approved Cody's repair": {"app": "", "repair": 9, "round": {"outcome": "approve"}, "calls": ["", "fixed"], "want": ["wake cody", "call"]},
            "Rev sent the approved map back for a note": {"calls": ["fixed", "", "", "failed", "failed", "failed"], "sent": "bug", "want": ["run", "wake rev", "wait", "wait", "wake rev", "wake rev", "tell_team"]},
            "Rev found a blocker in it": {"calls": ["fixed"], "sent": "blocker", "want": ["run", "tell_team"]},
            "the push failed": {"lost": 1, "calls": ["fixed", "fixed"], "want": ["map_not_saved", "run", "wake rev"]},
        }.items():
            now, old, thanos = [1_000_000.0], "a" * 40, flow_next.digest("thanos 7")[:32]
            head, seen_at, got = [old], [0.0], []
            marks = [("map_checks", thanos, now[0] - 300)] if given["calls"][0] == "fixed" else []
            broken, lost = [given.get("broken", 0)], [given.get("lost", 0)]

            def pull(repo, n):
                shown = "c" * 40 if n == 9 else head[0] if now[0] >= seen_at[0] else old
                return {"number": n, "repo": REPO, "state": "open", "draft": False, "head": shown, "base": "main", "default_branch": "main"}

            def commit(*_):
                if lost[0]:
                    lost[0] -= 1
                    raise GateReadError("map_not_saved", "GitHub answered 502")
                head[0], seen_at[0] = "b" * 40, now[0] + given.get("lag", 0)
                got.append("run")
                return head[0]

            def checks(p, _):
                if p["head"] == old and not given.get("behind"):
                    return "failed", ["x"]
                return ("running", ["x"]) if p["head"] == "b" * 40 and now[0] - seen_at[0] < 60 * given.get("minutes", 0) else ("green", [])

            def issue(*_):
                if broken[0]:
                    broken[0] -= 1
                    raise GateReadError("issue_not_saved", "GitHub answered 502")
                return 60

            merge = lambda repo, n, limit: {"merged": False, **({"reason": "github_refused", "status": 405} if pull(repo, n)["head"] == old else {"reason": "no_approval"})}  # noqa: E731
            for said in given["calls"]:
                e = flow_next._Epic(REPO, IDS, False, None, "" if said == "failed" else said, review_failed="no juror answered" if said == "failed" else "")
                e.number = EPIC
                with mock.patch.multiple(flow_next, read_pull=pull, _checks=checks, _now=lambda: now[0], _sleep=lambda s: now.__setitem__(0, now[0] + s), _round=lambda p, _: given.get("round", {}) if p["number"] == 9 else {"outcome": "send_back", "carry": {"kept": [{"severity": given["sent"], "finding": "x"}]}} if "sent" in given else {}, read_settings=lambda *_: {"required_checks": [], "reviewer_login": "rev"}), \
                        mock.patch.multiple(flow_checks, commit_again=commit, issue_for_cody=issue, repair_pull=lambda *_: given.get("repair", 0), facts=lambda *_: [{"name": "x", "conclusion": "failure", "app": given.get("app", "google-cloud-build")}]), \
                        mock.patch.object(e, "marks", side_effect=lambda _: list(marks)), mock.patch.object(e, "written", return_value=[]), mock.patch.object(e, "_write", side_effect=lambda on, step, key, text, **_: marks.append((step, key, now[0]))):
                    try:
                        flow_next._map_pull(e, 7, merge)
                    except flow_next._Stop as stop:
                        got.append(" ".join([stop.step["do"], *(w["agent"] for w in stop.step.get("wakes", []))]))
                        for wake in stop.step.get("wakes", []):
                            self.assertTrue(wake["agent"] != "rev" or '"map_id"' in wake["message"], "Rev gives Flo back what she needs to go on")
                    except GateReadError as err:
                        got.append(err.error)
            self.assertEqual(got, given["want"], name)

    def test_the_repair_is_the_open_pull_request_that_closes_codys_issue(self):
        pulls = [{"number": 8, "body": "Closes #61", "user": {"type": "Bot"}}, {"number": 9, "body": "Closes #60", "user": {"type": "Bot"}}]
        with mock.patch.object(flow_checks, "find", return_value={"number": 60}), mock.patch.object(flow_checks, "read", return_value=pulls):
            self.assertEqual(flow_checks.repair_pull(REPO, EPIC, 7), 9)
        with mock.patch.object(flow_checks, "find", return_value=None):
            self.assertEqual(flow_checks.repair_pull(REPO, EPIC, 7), 0)

    def test_cody_is_told_the_branch_of_the_open_pull_request(self):
        e, story, pull = flow_next._Epic(REPO, IDS, False, None), {"number": 12}, {"state": "open", "head": {"ref": "agent/first-run", "repo": {"full_name": REPO}}}
        with mock.patch.object(flow_story, "read", side_effect=lambda *_: pull):
            said = flow_story._cody(e, story, "Repair it.", "fix-story", pr=7)["message"]
            self.assertIn("is never removed, also when a finding asks for it; answer that finding with this rule.", said)
            self.assertNotIn("never removed", flow_story._cody(e, story, "Build it.", "build-story")["message"])
            self.assertIn('"branch": "agent/first-run"', said)
            self.assertIn("Give workspace_open the `branch`", said)
            pull["head"]["repo"] = {"full_name": "stranger/fork"}
            self.assertNotIn("branch", flow_story._cody(e, story, "Repair it.", "fix-story", pr=7)["message"])
            pull["head"]["repo"] = {"full_name": REPO}
            pull["state"] = "closed"  # what is merged is repaired on a new branch
            self.assertNotIn("branch", flow_story._cody(e, story, "Repair it.", "fix-story", pr=7)["message"])
            self.assertNotIn("branch", flow_story._cody(e, story, "Build it.", "build-story")["message"])
        with mock.patch.object(flow_story, "read", side_effect=GateReadError("github_failed", "GitHub answered 502")):
            self.assertIn("Repair it.", flow_story._cody(e, story, "Repair it.", "fix-story", pr=7)["message"])

    def test_the_place_to_deploy_is_asked_for_until_the_portal_has_it_or_a_person_has_to_act(self):
        marks, now, wrote = [], [1_000_000.0], [0.0]

        def look(setup, heard=None, again=False, go=0.0, status=200):
            e = flow_next._Epic(REPO, IDS, again, None)
            e.number, e.go = EPIC, go
            now[0] += 60
            with mock.patch.object(fleet_portal, "call", lambda *_: (status, {"deploy": True, **({"setup": setup} if setup else {})})), mock.patch.object(flow_next, "_now", lambda: now[0]), \
                    mock.patch.object(flow_cloud.flow_story, "word_since", lambda e, on, since: wrote[0] if wrote[0] > since else 0.0), \
                    mock.patch.object(e, "marks", lambda _: list(marks)), mock.patch.object(e, "written", return_value=[]), mock.patch.object(e, "_write", lambda on, step, key, said, **_: marks.append((step, key, now[0]))):
                found = flow_cloud.set_up(e, heard or {})
            return [(s["do"], s["step"]) for s in found], e.no_deploy_yet, found
        waits, heard = {"state": "waits"}, lambda outcome, needs="": {"story": 0, "agent": "thanos", "outcome": outcome, "needs": needs}  # noqa: E731
        # It is there, the product is not deployed, or the portal does not say: nothing is held up.
        for said in (look({"state": "there"}), look(None), look(None, status=503)):
            self.assertEqual(said[:2], ([], False))
        first = look(waits)
        self.assertEqual(first[:2], ([("wake", "cloud_setup")], True))
        self.assertIn('"type": "deploy-setup"', first[2][0]["wakes"][0]["message"])
        self.assertEqual(look(waits)[:2], ([], True), "he is at it")
        self.assertEqual(look(waits, heard("failed", "not all there yet"))[0], [("wake", "cloud_setup")], "he goes on at once")
        # An answer of a story's deploy is not about this.
        self.assertEqual(look(waits, {"story": 7, "agent": "thanos", "outcome": "person"})[0], [])
        stopped = look({"state": "failed"}, heard("person", "Permission denied."))
        self.assertEqual((stopped[0], "Permission denied." in stopped[2][0]["why"]), ([("tell_team", "cloud_needs_a_person")], True))
        for _ in range(3):
            self.assertEqual(look({"state": "failed"})[0], [("tell_team", "cloud_needs_a_person")], "nobody is woken")
        self.assertEqual(len([m for m in marks if m[0] == "cloud_needs_a_person"]), 1, "said once")
        self.assertEqual(look({"state": "failed"}, go=now[0] + 30)[0], [("wake", "cloud_setup")], "the team told Flo to go")
        # It stops again. Nobody has to say that it is settled: he is asked again after an hour, and then after longer. A comment of the team is enough at once.
        look({"state": "failed"}, heard("person", "Permission denied."))
        now[0] += 3600
        self.assertEqual(look({"state": "failed"})[0], [("tell_team", "cloud_needs_a_person")], "two stops: two hours")
        now[0] += 3600
        self.assertEqual(look({"state": "failed"})[0], [("wake", "cloud_setup")])
        look({"state": "failed"}, heard("person", "Permission denied."))
        wrote[0] = now[0] + 1
        self.assertEqual(look({"state": "failed"})[0], [("wake", "cloud_setup")], "the team wrote on the epic")
        # Three times in a day, then it waits for the next one.
        for _ in range(2):
            self.assertEqual(look(waits, heard("failed"))[0], [("wake", "cloud_setup")])
        self.assertEqual(look(waits, heard("failed"))[0], [("tell_team", "cloud_setup-stuck")])
        self.assertEqual(look(waits)[0], [("tell_team", "cloud_needs_a_person")])
        marks.clear()
        missing = {"state": "missing", "why": "A fleet admin connects a cloud once."}
        self.assertEqual([look(missing)[0], look(missing)[0], len(marks)], [[("tell_team", "cloud_missing")]] * 2 + [1])
        self.assertEqual(look(waits)[0], [("wake", "cloud_setup")], "goes on by itself once a cloud is connected")

    def test_a_demo_with_an_open_story_that_the_portal_does_not_know_is_not_checked(self):
        story = lambda n, demo, done: {"number": n, "map": "epic-1", "demo": demo, "done": done}  # noqa: E731
        demo = {"demo": "add", "name": "Add an item", "stories": [], "to_check": True}
        board = {"maps": [{"map": "epic-1", "demos": [demo]}]}

        def checked(*stories, board=board):
            e, sent = flow_next._Epic(REPO, {"product": "shop", "map": "epic-1"}, False, None), []

            def portal(method, path, body=None):
                sent.append(body)
                return 200, {"demo": {**demo, "to_check": None}}
            with mock.patch.object(fleet_portal, "call", portal), mock.patch.object(flow_story, "_seen", lambda *_: ("a" * 40, "https://x.example", 0)), \
                    mock.patch.object(flow_story, "_address", lambda *_: ""), mock.patch.object(flow_story, "_to_try", lambda *_: [{"agent": "tessa"}]):
                return flow_story.demos(e, board, list(stories)), len(sent)
        self.assertEqual(checked(story(4, "list", True), story(5, "add", False)), ([], 0))
        self.assertEqual(checked(story(4, "list", True))[1], 1, "a demo that truly has no stories is checked as before")
        ready = {"maps": [{"map": "epic-1", "demos": [{**demo, "to_check": None, "try_it": {"steps": []}}]}]}
        self.assertEqual(checked(story(5, "add", False), board=ready)[0], [], "nor offered to try")
        self.assertEqual(checked(story(5, "add", True), board=ready)[0], [{"agent": "tessa"}])

    def test_the_issues_of_what_is_done_are_closed_and_others_words_stay(self):
        hub, e = Hub(), flow_next._Epic(REPO, IDS, False, None)
        e.number = EPIC
        shape = {"slices": [{"id": "cart", "phase": 1}, {"id": "pay", "phase": 2}]}
        story = lambda n, demo, done=True: {"number": n, "demo": demo, "done": done}  # noqa: E731
        text = lambda n, phase, done="nothing yet": f"# Phase {phase}\n\n**Phase issue:** #{n}  **Status:** in progress\n\n**Done:** {done}\n**Next:** the stories above\n\n" + format_marker("fleet-phase", {"v": 1, "epic": EPIC, "phase": phase}) + "\n\nPat: thanks"  # noqa: E731
        for n, phase, done in ((61, 1, "nothing yet"), (62, 2, "the cart, says Pat"), (63, 3, "nothing yet")):
            hub.issue(n, text(n, phase, done), ("phase",), fake_hub.FLO)
        hub.issue(64, text(64, 1).replace(f'"epic":{EPIC}', '"epic":99').replace(f'"epic": {EPIC}', '"epic": 99'), ("phase",), fake_hub.FLO)
        asked = []

        def close(stories, green, of=shape):
            with hub, mock.patch.object(fleet_portal, "call", side_effect=lambda method, path, body: asked.append((path.rpartition("/")[2], body["phase"])) or (409, {})):
                got = flow_story.close_done(e, dict(hub.issues[EPIC]), of, stories, green)
            return got, [hub.issues[n]["state"] for n in (61, 62, 63, 64, EPIC)]

        o, c = "open", "closed"
        self.assertEqual(close([story(51, "cart"), story(52, "pay", False)], {"cart"}), (False, [c, o, o, o, o]), "each phase on its own")
        self.assertIn("**Status:** Done\n\n**Done:** #51 and every demo of this phase\n**Next:** nothing, this phase is done\n", hub.issues[61]["body"])
        self.assertTrue(hub.issues[61]["body"].endswith("Pat: thanks"))
        self.assertEqual(close([story(51, "cart"), story(52, "pay")], {"cart"}), (False, [c, o, o, o, o]), "a demo waits for a person")
        self.assertEqual(close([story(51, "cart"), story(52, "pay")], {"cart", "pay"}), (True, [c, c, c, o, c]), "also a phase that the map no longer has")
        self.assertIn("**Done:** the cart, says Pat\n", hub.issues[62]["body"])
        self.assertEqual((asked, hub.cards), ([("close-phase", n) for n in (61, 62, 63)], {61: "Done", 62: "Done", 63: "Done", EPIC: "Done"}))
        with hub:
            self.assertTrue(flow_story.closed_as_done(e, hub.issues[EPIC]))
            self.assertFalse(flow_story.closed_as_done(e, {**hub.issues[EPIC], "closed_by": fake_hub.PO}))
        before = len(hub.writes)
        close([story(51, "cart"), story(52, "pay")], {"cart", "pay"})
        self.assertEqual(len(hub.writes), before, "nothing is done twice")
        changed = {"slices": [*shape["slices"], {"id": "tax", "phase": 1}]}
        self.assertEqual(close([story(51, "cart"), story(52, "pay")], {"cart", "pay"}, changed), (False, [o, c, c, o, o]), "the team approved a changed map")
        self.assertIn("**Status:** in progress\n\n**Done:** #51\n**Next:** the stories above\n", hub.issues[61]["body"])
        hub.issues[61]["state"] = c  # by a person
        self.assertEqual(close([story(51, "cart"), story(52, "pay")], {"cart", "pay"}, changed)[1][0], c)

    def test_a_phase_issue_that_cannot_be_changed_holds_up_no_story(self):
        hub, e = Hub(), flow_next._Epic(REPO, IDS, False, None)
        e.number = EPIC
        shape = {"slices": [{"id": "cart", "phase": 1}, {"id": "pay", "phase": 2}]}
        hub.issue(61, "**Status:** in progress\n\n" + format_marker("fleet-phase", {"v": 1, "epic": EPIC, "phase": 1}), ("phase",), fake_hub.FLO)
        with hub, mock.patch.object(fleet_portal, "call", return_value=(200, {})), mock.patch.object(flow_story, "_change", side_effect=GateReadError("http_502", "GitHub did not answer")):
            self.assertFalse(flow_story.close_done(e, dict(hub.issues[EPIC]), shape, [{"number": 51, "demo": "cart", "done": True}, {"number": 52, "demo": "pay", "done": False}], {"cart"}))
            with self.assertRaises(GateReadError):  # nothing is left to build, and the epic is not closed over an open phase
                flow_story.close_done(e, dict(hub.issues[EPIC]), shape, [{"number": 51, "demo": "cart", "done": True}], {"cart", "pay"})
        self.assertEqual(hub.issues[EPIC]["state"], "open")

    def test_phase_issues_that_cannot_be_read_hold_up_no_story(self):
        e = flow_next._Epic(REPO, IDS, False, None)
        e.number = EPIC
        shape = {"title": "T", "version": 1, "phases": {1: "a", 2: "b"}, "slices": [{"id": "cart", "name": "Cart", "phase": 1, "after": []}, {"id": "pay", "name": "Pay", "phase": 2, "after": []}]}
        story = lambda n, demo, done=False: {"number": n, "title": "t", "map": "epic-104", "demo": demo, "needs": [], "hours": "1", "phase": None, "since": "", "done": done, "state": "", "held": False}  # noqa: E731
        unread = GateReadError("github_failed", "GitHub answered 502 for the phase issue.")
        with mock.patch.object(flow_story, "read", side_effect=unread):
            self.assertFalse(flow_story.close_done(e, {"state": "open"}, shape, [story(51, "cart", True), story(52, "pay")], {"cart"}))
            with self.assertRaises(GateReadError):  # the epic is not closed over phases that nobody saw
                flow_story.close_done(e, {"state": "open"}, shape, [story(51, "cart", True)], {"cart", "pay"})

        def start(broken, refused=()):
            asked = []

            def phase(_e, _shape, n, _stories):
                if n in broken:
                    raise unread
                return 60 + n

            def portal(method, path, body=None):
                asked.append(body["phase"])
                return (503, {"error": "busy"}) if body["phase"] in refused else (200, {"start": [f"{REPO}#{50 + body['phase'] - 60}"]})
            with mock.patch.object(flow_next, "_phase", phase), mock.patch.object(fleet_portal, "call", portal), mock.patch.object(flow_story, "start_more", return_value={}), \
                    mock.patch.object(flow_next.flow_plan, "check_ready", lambda repo, product, of: {"stories": [{"story": n, "ready": True, "errors": []} for n in of]}):
                try:
                    flow_next._start(e, shape, [story(51, "cart"), story(52, "pay")], set())
                except flow_next._Stop as found:
                    return found.step["started"], [w["agent"] for w in found.step["wakes"]], found.step.get("then"), asked
        self.assertEqual(start(()), ([51, 52], ["cody", "cody"], None, [61, 62]))
        self.assertEqual(start((1,)), ([52], ["cody"], "again", [62]))
        self.assertEqual(start((2,)), ([51], ["cody"], "again", [61]))
        self.assertEqual(start((), (62,)), ([51], ["cody"], "again", [61, 62]), "a place that was taken has its wake")
        with self.assertRaises(GateReadError):
            start((1, 2))
        # A story that is not Ready, whose Archie was woken before, does not hide that the other one could not start.
        not_ready = lambda repo, product, of: {"stories": [{"story": n, "ready": n != 52, "errors": ["No estimate."]} for n in of]}  # noqa: E731

        def beside(answer):
            with mock.patch.object(flow_next, "_phase", side_effect=unread), mock.patch.object(flow_next.flow_plan, "check_ready", not_ready), mock.patch.object(e, "ask", return_value=answer):
                return self._step(lambda: flow_next._start(e, shape, [story(51, "cart"), story(52, "pay")], set()))
        with self.assertRaises(GateReadError):
            beside({"do": "wait", "why": "Archie was woken"})
        found = beside(None)
        self.assertEqual(([w["agent"] for w in found["wakes"]], found.get("then")), (["archie"], "again"))

    def _step(self, work):
        try:
            work()
        except flow_next._Stop as found:
            return found.step
        return {}

    def test_codys_end_is_known_from_the_factory_and_he_is_woken_again_at_once_but_never_while_he_works(self):
        now = flow_next._now()
        iso = lambda ago: datetime.fromtimestamp(now - ago, timezone.utc).isoformat()  # noqa: E731
        pull = {"number": 7}

        def look(ended=None, since=600, retry=True, steps=False, pr=pull):
            e, asked = flow_next._Epic(REPO, IDS, False, None), []
            e.number, e.now = EPIC, now
            e.ended = {"cody_story:5": iso(ended)} if ended is not None else {}
            e.out_of_steps = ["cody_story:5"] if steps else []
            s = {"number": 5, "phase": 61, "since": iso(since).replace("+00:00", "Z"), "state": "running", "held": False}
            with mock.patch.object(e, "_write"), mock.patch.object(e, "marks", return_value=[]), mock.patch.object(flow_story, "pulls_of", return_value=[]), mock.patch.object(flow_story, "_branch", return_value=""), \
                    mock.patch.object(fleet_portal, "call", lambda method, path, body=None: asked.append((path.rpartition("/")[2], body.get("outcome"))) or (200, {"retry": retry})):
                step = self._step(lambda: flow_story._building(e, s, pr, {}, now - since, "its pull request is still a draft"))
            return step, asked, list(e.waits.values())
        for pr in (pull, None):
            step, asked, waits = look(pr=pr)
            self.assertEqual((step["step"], step["do"], asked), ("story_building", "wait", []), "he still works, as far as anybody knows")
            self.assertEqual(waits, [{"agent": "cody", "ref": "cody_story:5", "woken": False}], "the portal looks for the end of his run")
            step, asked, waits = look(ended=60, pr=pr)
            self.assertEqual((step["step"], step["do"], [w["agent"] for w in step["wakes"]], asked), ("story_retry", "wake", ["cody"], [("finish", "lost")]))
            self.assertEqual(waits, [{"agent": "cody", "ref": "cody_story:5", "woken": True}], "his new run is waited for")
        self.assertEqual(look(ended=900)[0]["do"], "wait", "that was the run before this one")
        self.assertIn("used all the steps", look(ended=60, steps=True)[0]["why"])
        step, _, waits = look(ended=60, retry=False)
        self.assertEqual((step["do"], waits), ("tell_team", []), "the second time a person looks, as before, and the portal wakes nobody for it")

    def test_a_repair_whose_run_ended_is_given_again_within_the_same_limits(self):
        now, commit = flow_next._now(), "a" * 40
        iso = lambda ago: datetime.fromtimestamp(now - ago, timezone.utc).isoformat().replace("+00:00", "Z")  # noqa: E731

        def look(ended, go):
            e, asked = flow_next._Epic(REPO, IDS, False, None), []
            e.number, e.ended = EPIC, {"cody_story:5": iso(ended)} if ended else {}
            s = {"number": 5, "phase": 61, "since": iso(600), "state": "running", "held": False}

            def portal(method, path, body=None):
                asked.append(body)
                return 200, ({"go": go, "reason": "its rounds are used up"} if body.get("no_live_run") else {"go": False, "again": True})
            with mock.patch.object(e, "_write"), mock.patch.object(e, "marks", return_value=[("story_checks", commit, now - 590)]), mock.patch.object(flow_story, "_branch", return_value=""), \
                    mock.patch.object(flow_story, "pulls_of", return_value=[]), mock.patch.object(fleet_portal, "call", portal):
                return self._step(lambda: flow_story._send_back(e, s, {"number": 7}, commit, "story_checks", "a check fails.", {}, [], "Repair it."))["do"], sum(bool(b.get("no_live_run")) for b in asked)
        self.assertEqual(look(None, True), ("wait", 0))
        self.assertEqual(look(700, True), ("wait", 0), "the end of an earlier run")
        self.assertEqual(look(60, True), ("wake", 1))
        self.assertEqual(look(60, False), ("tell_team", 1), "the portal's budgets decide as before")

    def test_which_version_tessa_was_asked_for_decides_whether_she_is_woken(self):
        commit, a, b = "c" * 40, "a" * 40, "b" * 40
        now = flow_next._now()
        mark = lambda step, key, ago, **more: {"step": step, "key": key, "at": now - ago, **more}  # noqa: E731
        key = lambda said: flow_next.digest(said)[:32]  # noqa: E731
        deploy, there = mark("story_deploy", key(commit), 900), lambda v, ago=600: mark(flow_story.DEPLOYED, f"{commit} {v}", ago)
        test = lambda v, ago=590, **more: mark("story_test", key(f"{commit} {v}"), ago, **({"version": v} if not more else {}))  # noqa: E731

        def look(written, sha, status="ahead", by="thanos", outcome="deployed"):
            e, wrote = flow_next._Epic(REPO, IDS, False, None), []
            e.number = EPIC

            def read(path, missing=()):
                return {"status": status} if "/compare/" in path else {"merge_commit_sha": commit}
            with mock.patch.object(e, "written", return_value=written), mock.patch.object(e, "_write", lambda on, step, k, said, same="", **more: wrote.append((step, more))), mock.patch.object(flow_story, "read", read), \
                    mock.patch.object(flow_story, "qa_of", return_value=None), mock.patch.object(flow_story, "told", return_value=[]), mock.patch.object(fleet_portal, "call", return_value=(200, {"repository": REPO})):
                step = self._step(lambda: flow_story._merged(e, {"number": 5, "since": "", "phase": 61}, {"number": 9}, {"agent": by, "outcome": outcome, "sha": sha}, None))
            return step["step"], step["do"], wrote, step["why"]
        # The first result.
        step, do, wrote, _ = look([deploy], a)
        self.assertEqual((step, do, wrote), ("story_test", "wake", [(flow_story.DEPLOYED, {}), ("story_test", {"version": a})]), "the version is written down with the wake")
        for old in ({}, {"old": True}):  # a record from before it held the version counts the same
            asked = [deploy, there(a), test(a, **old)]
            self.assertEqual(look(asked, a)[1:3], ("wait", []), "the same result again")
            self.assertEqual(look(asked, b, "behind")[1:3], ("wait", []), "a late result of an older version")
            self.assertEqual(look(asked, b)[1], "wake", "a later version runs there now")
            step, do, wrote, why = look([*asked, mark("story_deploy", key(commit), 300)], a)
            self.assertEqual((do, "had to be deployed again" in why), ("wake", True))
            self.assertEqual(look([*asked, mark("story_deploy", key(commit), 300)], b, "behind")[1], "wake", "the answer to a new deploy is never late")
        # Flo's run broke off after she had written down what is deployed.
        for written in ([deploy, there(a)], [deploy, there(a), test(a), there(b, 300)]):
            step, do, wrote, why = look(written, written[-1]["key"][-40:])
            self.assertEqual((step, do, [w[0] for w in wrote]), ("story_test", "wake", ["story_test"]))
            self.assertNotIn("deployed again", why)
        self.assertNotIn("came to nothing", look([deploy, there(a)], a)[3], "nothing was tried before")
        step, do, wrote, _ = look([deploy, there(a), test(a), there(b, 300)], a, "behind")
        self.assertEqual((do, wrote), ("wake", [("story_test", {"version": b})]), "she is asked for the later one")

    def test_a_story_in_a_repo_that_is_not_deployed_says_on_its_issue_what_is_missing_and_wakes_nobody(self):
        main = "example/main-repo"

        def look(**environment):
            hub, e = Hub(), flow_next._Epic(REPO, IDS, False, None)
            e.number = EPIC
            hub.issue(51, "story", ("story",))
            portal = lambda method, path, body=None: (200, {"deploy": True, "repository": main, **environment} if path.endswith("/environment") else {})  # noqa: E731
            with hub, mock.patch.object(fleet_portal, "call", portal), mock.patch.object(e, "written", return_value=[]), mock.patch.object(flow_story, "qa_of", return_value=None), \
                    mock.patch.object(flow_story, "read", return_value={"merge_commit_sha": "c" * 40}):
                merged = lambda: self._step(lambda: flow_story._merged(e, {"number": 51, "since": "", "phase": 61}, {"number": 9}, {}, None))  # noqa: E731
                steps = [merged()]
            return steps[0], [c["body"] for c in hub.comments[51]]
        step, said = look()
        self.assertEqual((step["step"], step["do"], step["said_on"], "wakes" in step, len(said)), ("story_repo_not_deployed", "tell_team", 51, False, 1))
        for words in (main, REPO, "neither deployed nor tested", "a CI/CD job"):
            self.assertIn(words, said[0])
        for other in ({"repository": REPO.upper()}, {"repository": None}, {"deploy": False}):
            with mock.patch.object(flow_next._Epic, "_write"):
                self.assertEqual(look(**other)[0]["step"], "story_deploy", other)

    def test_the_portal_is_told_the_demo_of_every_open_story_and_an_older_one_holds_up_nothing(self):
        stories = [{"number": n, "map": "epic-1", "demo": d, "done": done} for n, d, done in ((4, "list", True), (5, "add", False), (6, "add", False), (7, "", False))]
        before, after = {"maps": [{"map": "epic-1", "demos": [{"demo": "add", "stories": [{"story": "6"}]}]}]}, {"maps": []}
        e = flow_next._Epic(REPO, {"product": "shop", "map": "epic-1"}, False, None)
        for status, want in ((200, after), (400, before)):
            sent = []
            with mock.patch.object(fleet_portal, "call", lambda method, path, body=None: sent.append(body) or (status if method == "POST" else 200, after)):
                self.assertEqual(flow_next._places(e, before, stories), want)
            self.assertEqual(sent[0], {"stories": [{"story": f"{REPO}#5", "map": "epic-1", "demo": "add", "ready": False}]})

    def test_the_address_of_a_demo_is_the_one_thanos_posted(self):
        sha, later = "a" * 40, "b" * 40
        status = lambda **more: {"context": "thanos/deploy/test", "state": "success", "target_url": "https://shop.example", "creator": {"login": "acme-thanos[bot]", "type": "Bot"}, **more}  # noqa: E731
        e = flow_next._Epic(REPO, {"product": "shop", "map": "epic-1"}, False, None)
        for mark, said, want in ((later, [status()], "https://shop.example"), ("-", [status()], ""), (later, [], ""), (later, [status(target_url="http://shop.example")], ""), (later, [status(state="failure")], ""),
                                 (later, [status(creator={"login": "pat", "type": "User"})], ""), (later, [status(context="thanos/deploy/pr-7"), status()], "https://shop.example")):
            asked = []
            with mock.patch.object(e, "marks", lambda _: [(flow_story.DEPLOYED, f"{sha} {mark}", 1.0)]), mock.patch.object(flow_story, "read", lambda path, *_: asked.append(path) or said):
                self.assertEqual(flow_story._address(e, 9, sha), want)
            self.assertTrue(all(later in p for p in asked))

    def test_a_merged_repair_brings_flo_back_to_the_epic(self):
        hub = Hub()
        with hub:
            n = flow_checks.issue_for_cody(REPO, EPIC, 7, "lint fails.")
            self.assertEqual((flow_checks.issue_for_cody(REPO, EPIC, 7, "again."), flow_checks.waiting_epic(REPO, n), flow_checks.waiting_epic(REPO, EPIC)), (n, EPIC, 0))


if __name__ == "__main__":
    unittest.main()
