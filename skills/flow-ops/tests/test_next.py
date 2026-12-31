"""The parts of flow_ops_next_step. The whole way, with the portal and the other agents' tools, is portal/test/approved-map-chain.test.ts."""
import unittest
from unittest import mock

import flow_next
import flow_ops
from fleet_github import GateReadError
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
        for said, again, want in (([], False, "wake"), (ago(5), False, "wait"), (ago(5), True, "wake"), (ago(31), False, "wake"), (ago(90, 60, 31), False, "tell_team"), (ago(90, 60, 31), True, "tell_team"), (ago(3000, 2900, 2800), False, "wake")):
            e.again, wrote = again, []
            with mock.patch.object(e, "_said", side_effect=lambda on, step, key: [] if step.endswith("-stuck") else said), mock.patch.object(e, "_write", side_effect=lambda *a: wrote.append(a)), mock.patch.object(flow_next, "_now", return_value=now):
                with self.assertRaises(flow_next._Stop) as got:
                    e.wake("map_review", "rev", 7, "abc", "it waits for a review.", "Review it.")
            self.assertEqual((got.exception.step["do"], len(wrote)), (want, 0 if want == "wait" else 1), (said, again))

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

    def test_a_wake_about_something_else_is_named_as_such(self):
        hub = Hub()
        hub.pulls.append({"number": 7, "state": "open", "title": "x", "head": {"ref": "work/x", "sha": "a" * 40, "repo": {"full_name": REPO}}, "base": {"ref": "main", "repo": {"full_name": REPO}}, "user": {"login": "x", "type": "Bot"}})
        with hub, self.assertRaises(GateReadError) as got:
            flow_next._ids(REPO, None, None, None, 7)
        self.assertEqual(got.exception.error, "not_a_map")
        for given in ({}, {"epic": EPIC}, {"product_id": "widget-shop"}):
            self.assertEqual(fake_hub.call(hub, flow_ops.tools, "flow_ops_next_step", repo=REPO, **given)["error"], "input_invalid", given)


if __name__ == "__main__":
    unittest.main()
