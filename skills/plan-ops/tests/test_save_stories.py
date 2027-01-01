"""Archie writes content; the tools write epics and stories that pass the portal's Ready check, once each."""
import copy
import json
import re
import unittest
from pathlib import Path
from unittest import mock

import fleet_issues
import fleet_portal
import issue_docs
import plan_ops
from fleet_issues import digest
from tests import fake_hub
from tests.fake_hub import ARCHIE, REPO, Hub, a_map

#: Copies of process/templates: the factory runs these tests on the skill's folder alone (scripts/pack-skill.mjs, SHARED_FILES).
TEMPLATES = Path(__file__).resolve().parent / "fixtures"
IDS = {"product_id": "shop", "map": "epic-3"}
BACK, FRONT = issue_docs.STORY_EXAMPLE
TEN = [f"d{n}" for n in range(1, 11)]


def ten_demos():
    demos = [{"id": d, "demo": n, "name": f"Demo {n}", "lane_id": "back" if n % 2 else "front", "phase": 1, "demo_line": f"you see {n}", "stories": []} for n, d in enumerate(TEN, 1)]
    return a_map(epic={"id": "e", "title": "Guest checkout", "outcome": "Guests can pay."}, phases=[{"phase": 1, "working": "paying works"}], demos=demos, edges=[])


def a_story(key, after=(), **change):
    return {**copy.deepcopy(BACK), "key": key, "title": f"Story {key}", "after": list(after), **change}


class Case(unittest.TestCase):
    def setUp(self):
        self.map, self.hub = ten_demos(), Hub(ARCHIE)
        patch = mock.patch.object(fleet_portal, "call", lambda method, where: (200, {"productId": "shop", "map": where.rsplit("/", 1)[1], "approved": True, "data": self.map}))
        patch.start()
        self.addCleanup(patch.stop)

    def epic(self, **more):
        return fake_hub.call(self.hub, plan_ops.tools, "plan_ops_save_epic", **{"repo": REPO, **IDS, "content": issue_docs.EPIC_EXAMPLE, **more})

    def ready_epic(self):
        number = self.epic()["number"]
        self.hub.files[f"docs/epic-maps/epic-{number}.json"] = json.dumps(self.map)
        return number

    def stories(self, stories, epic=41, **more):
        return fake_hub.call(self.hub, plan_ops.tools, "plan_ops_save_stories", **{"repo": REPO, "epic": epic, "stories": stories, **IDS, **more})

    def body(self, number):
        return self.hub.issues[number]["body"]


class ContentTest(Case):
    def test_the_examples_in_the_instructions_pass_and_fit(self):
        said = plan_ops.instructions({}, {})
        self.assertLess(len(json.dumps(said)), 20_000)
        for one in (issue_docs.EPIC_EXAMPLE, issue_docs.STORY_EXAMPLE):
            self.assertIn(json.dumps(one, indent=1), said)
        self.map["demos"][0]["id"] = "pay"
        self.ready_epic()
        self.assertEqual([s["state"] for s in self.stories(issue_docs.STORY_EXAMPLE)["stories"]], ["created", "created"])

    def test_the_texts_have_every_key_and_heading_of_the_templates(self):
        self.ready_epic()
        ui = {"new_screen": True, "screen": "Pay"}
        self.stories([a_story("d1", ui=ui), {**FRONT, "key": "d2", "after": ["d1"], "api_contract": {"role": "consumes", "name": "POST /payments", "defined_by": "d1"}}])
        keys = lambda said: set(re.findall(r"(?m)^(?:# )?([a-z_]+):", said.split("\n---\n")[0]))  # noqa: E731
        heads = lambda said: [re.sub(r"[ (<].*", "", h) for h in re.findall(r"(?m)^## (.*)", said)]  # noqa: E731
        for name, number in (("epic", 41), ("story", 43)):
            template, optional = (TEMPLATES / f"{name}.md").read_text(encoding="utf-8"), {"draft_architecture_check"}
            self.assertEqual(keys(template) - optional, keys(self.body(number)), name)
            self.assertEqual(set(heads(template)), set(heads(self.body(number))), name)
        self.assertIn("screen: \"Pay\"", self.body(42))

    def test_every_error_of_an_epic_comes_at_once_and_nothing_is_saved(self):
        got = self.epic(content={"title": "x", "scope": {"in": []}, "why": "<why>", "details": "## Mine", "number": 3})
        self.assertEqual((got["error"], self.hub.writes), ("input_invalid", []))
        for part in ("content.title", "content.success_measure", "content.scope.in", "content.scope.out", "without angle brackets", "may not have a heading", "content.number: is no field"):
            self.assertIn(part, got["reason"])

    def test_every_error_of_every_story_comes_at_once_and_nothing_is_saved(self):
        self.ready_epic()
        before = len(self.hub.writes)
        vague = a_story("d1", acceptance_criteria=[{**BACK["acceptance_criteria"][0], "then": "it works properly"}])
        no_lens = {**a_story("d2"), "layer": "frontend", "api_contract": {"role": "defines"}, "lenses": {**BACK["lenses"], "security": ""}}
        got = self.stories([vague, no_lens, a_story("tax"), a_story("d3", ["d9"]), a_story("d4", replaces_sha256="0" * 64), a_story("d5", goal="As a <user>, I pay so that I am done"), a_story("d6", ["d6"]), a_story("d7", size_hours="4"), a_story("d8"), a_story("d8")])
        self.assertEqual((got["error"], len(self.hub.writes)), ("input_invalid", before))
        for part in ("story d1.acceptance_criteria[1].then: is vague", "story d2.api_contract.name", "is backend", "verify visual, e2e or manual", "accessibility", "where it runs", "story d2.lenses.security", "story tax: the key names no demo",
                     "story d3: needs d9", "story d4.replaces_sha256", "story d5.goal", "story d6: needs itself", "story d7.size_hours", "story d8: key is"):
            self.assertIn(part, got["reason"])
        self.assertIn("in a circle: d1, d2", self.stories([a_story("d1", ["d2"]), a_story("d2", ["d1"])])["reason"])
        self.assertEqual(self.stories([a_story("d1"), a_story("d2", notes="gh" + "p_" + "a" * 36)])["error"], "secret_rejected")
        self.assertEqual(len(self.hub.writes), before, "a secret in the second stops the first too")
        for bad in ([], "x", [1], None):
            self.assertEqual(self.stories(bad)["error"], "input_invalid")


class StoriesTest(Case):
    def test_ten_demos_in_one_call_in_the_order_they_need_each_other(self):
        self.ready_epic()
        given = [a_story(d, TEN[n + 1:n + 2]) for n, d in enumerate(TEN)]  # each needs the one after it
        got = self.stories(given)
        self.assertEqual([s["key"] for s in got["stories"]], TEN[::-1])
        self.assertEqual([s["number"] for s in got["stories"]], list(range(42, 52)))
        self.assertEqual((got["demos_without_stories"], got["epic_text_sha256"]), ([], digest(self.body(41))))
        self.assertEqual(issue_docs.listed(self.body(41)), [f"#{n}" for n in range(42, 52)])
        self.assertIn("## Stories\n- #42 Story d10\n", self.body(41))
        self.assertIn('dependencies: ["#50"]', self.body(51))
        for line in ('ref: "#51"', 'epic: "#41"', 'slice: "back"', 'map: "epic-3"', 'demo: "d1"', 'product: "shop"', f'repos: ["{REPO}"]', "version: 1"):
            self.assertIn(f"\n{line}\n", self.body(51))
        self.assertIn(json.dumps({"repo": REPO, "epic": 41, "product_id": "shop", "map_id": "epic-3", "stories": list(range(42, 52))}), got["next"]["message"])
        self.assertLess(len(json.dumps(got)), 20_000)
        writes = len(self.hub.writes)
        again = self.stories(given)
        self.assertEqual(({s["state"] for s in again["stories"]}, again["next"], len(self.hub.writes)), ({"unchanged"}, got["next"], writes))

    def test_it_goes_on_after_a_failure_in_the_middle(self):
        given = [a_story(d, TEN[:n][-1:]) for n, d in enumerate(TEN)]
        for broken in (1, 2, 11, 12, 20, 21):  # two writes for each story, and the 21st for the epic
            for how in ("dropped", "lost"):
                with self.subTest(write=broken, how=how):
                    self.hub = Hub(ARCHIE)
                    self.ready_epic()
                    send, count = self.hub.send, [0]

                    def failing(*args):
                        count[0] += 1
                        if count[0] == broken:
                            setattr(self.hub, how, True)
                        return send(*args)
                    self.hub.send = failing
                    first = self.stories(given)
                    self.hub.send = send
                    if not first["ok"]:
                        self.assertEqual(first["error"], "issue_not_saved")
                        self.assertIn("Call this again with the same stories", first["reason"])
                    got = self.stories(given)
                    self.assertTrue(got["ok"], got)
                    self.assertEqual((sorted(s["number"] for s in got["stories"]), max(self.hub.issues)), (list(range(42, 52)), 51), "none is there twice")
                    self.assertEqual(issue_docs.listed(self.body(41)), [f"#{n}" for n in range(42, 52)])
                    self.assertFalse([n for n in range(41, 52) if "{{number}}" in self.body(n)])

    def test_what_was_saved_before_a_failure_is_on_the_epic(self):
        self.ready_epic()
        real = fleet_issues.save
        with mock.patch.object(plan_ops, "save", lambda *a, **k: real(*a, **k) if a[3]["key"] != "d3" else (_ for _ in ()).throw(plan_ops.GateReadError("issue_not_saved", "GitHub answered 502."))):
            got = self.stories([a_story(d) for d in TEN])
        self.assertIn("d1 #42, d2 #43", got["reason"])
        self.assertEqual(issue_docs.listed(self.body(41)), ["#42", "#43"])

    def test_a_list_of_github_that_is_behind_loses_no_story(self):
        self.ready_epic()
        get = self.hub.get
        self.hub.get = lambda path: [i for i in get(path) if i["number"] == 41] if "/issues?" in path else get(path)
        got = self.stories([a_story(d) for d in TEN])
        self.assertEqual((issue_docs.listed(self.body(41)), got["demos_without_stories"]), ([f"#{n}" for n in range(42, 52)], []))

    def test_demos_without_a_story_come_before_flo(self):
        self.ready_epic()
        got = self.stories([a_story("d1"), a_story("d1-2")])
        self.assertEqual(got["demos_without_stories"], TEN[1:])
        self.assertNotIn("message", got["next"])
        self.assertIn("d2, d3", got["next"]["do"])
        self.assertIn('demo: "d1"', self.body(43))
        got = self.stories([a_story(d, ["d1-2"]) for d in TEN[1:]])
        self.assertIn(f'"stories": {list(range(42, 53))}', got["next"]["message"], "with those of the first call")
        self.assertEqual(issue_docs.listed(self.body(41)), [f"#{n}" for n in range(42, 53)])

    def test_a_story_that_is_there_is_left_or_changed_by_one_who_read_it(self):
        self.ready_epic()
        seen = self.stories([a_story("d1")])["stories"][0]["text_sha256"]
        new = a_story("d1", goal="As a guest, I can pay by card so that I am done.")
        got = self.stories([new, a_story("d2")])
        self.assertEqual(([s["state"] for s in got["stories"]], "d1: there already" in got["note"], digest(self.body(42))), (["kept", "created"], True, seen))
        for _ in range(2):  # the second is the same call again, as after a failure
            got = self.stories([{**new, "replaces_sha256": seen}])
            self.assertTrue(got["ok"], got)
        self.assertEqual((got["stories"][0]["state"], issue_docs.version_of(self.body(42)), max(self.hub.issues)), ("unchanged", 2, 43))
        self.assertIn("replaces_sha256: is not", self.stories([a_story("d1", goal="As a guest, I can pay with points.", replaces_sha256=seen)])["reason"])

    def test_a_demo_with_a_story_under_another_key_gets_no_second_one_unseen(self):
        self.ready_epic()
        self.stories([a_story("d1")])
        self.hub.issues[42]["body"] = self.body(42).replace('"key":"d1"', '"key":"sign-it"')
        got = self.stories([a_story("d1")])
        self.assertEqual((got["error"], "sign-it (#42)" in got["reason"], max(self.hub.issues)), ("input_invalid", True, 42))
        self.assertEqual(self.stories([a_story("sign-it", title="Story d1")])["stories"][0]["state"], "unchanged")

    def test_a_story_closed_as_not_planned_leaves_the_epic(self):
        self.ready_epic()
        self.stories([a_story("d1"), a_story("d2")])
        self.hub.issues[42].update(state="closed", state_reason="not_planned")
        got = self.stories([a_story("d1"), a_story("d1-2")])
        self.assertEqual([s["state"] for s in got["stories"]], ["closed", "created"])
        self.assertEqual((issue_docs.listed(self.body(41)), got["demos_without_stories"]), (["#43", "#44"], TEN[2:]))

    def test_a_story_without_its_label_is_found(self):
        self.ready_epic()
        self.stories([a_story("d1")])
        self.hub.issues[42]["labels"] = []
        self.assertEqual((self.stories([a_story("d1")])["stories"][0]["state"], max(self.hub.issues)), ("unchanged", 42))

    def test_an_epic_with_a_text_of_its_own_is_saved_first(self):
        self.ready_epic()
        self.hub.issues[41]["body"] = "Pay as a guest."
        got = self.stories([a_story("d1")])
        self.assertEqual((got["error"], "plan_ops_save_epic" in got["reason"], digest("Pay as a guest.") in got["reason"], max(self.hub.issues)), ("epic_unfinished", True, True, 41))


class NewProductTest(Case):
    """A new product that deploys gets what a deploy needs in one of its first stories (process/definition-of-done.md)."""

    def setUp(self):
        super().setUp()
        self.more = {"newDeploy": True}
        patch = mock.patch.object(fleet_portal, "call", lambda method, where: (200, {"productId": "shop", "map": "epic-3", "approved": True, "data": self.map, **self.more}))
        patch.start()
        self.addCleanup(patch.stop)

    def has(self, number):
        said = [c["then"] for c in issue_docs.DEPLOY_CRITERIA]
        found = [then for then in said if then in self.body(number)]
        self.assertIn(len(found), (0, len(said)), "all of them or none")
        return bool(found)

    def needs(self, number):
        return json.loads(re.search(r"(?m)^dependencies: (.*)$", self.body(number)).group(1))

    def saved(self, stories, epic=41):
        got = self.stories(stories, epic)
        self.assertTrue(got["ok"], got)
        return {s["key"]: s["number"] for s in got["stories"]}

    def carry(self, numbers):
        return [k for k, n in numbers.items() if self.has(n)]

    def drawn(self, *ids, edges=()):
        """The demos in this order, each numbered by the end of its id."""
        demo = lambda d: {"id": d, "demo": int(d[1:]), "name": d, "lane_id": "back", "phase": 1, "demo_line": f"you see {d}", "stories": []}  # noqa: E731
        self.map = a_map(epic={"id": "e", "title": "Guest checkout", "outcome": "Guests can pay."}, phases=[{"phase": 1, "working": "a"}],
                         demos=[demo(d) for d in ids], edges=[{"from": a, "to": b} for a, b in edges])

    def two_demos(self):
        """d1, then d2. The map lists d2 first, so that only the demo number and the edge say which comes first."""
        self.drawn("d2", "d1", edges=[("d1", "d2")])
        return self.ready_epic()

    def test_one_story_of_the_first_demo_gets_it_and_keeps_it(self):
        front = {**FRONT, "key": "d1", "after": [], "api_contract": {"role": "none"}}
        for why, given, first in (("the demo number", [a_story("d2"), a_story("d1")], "d1"), ("backend first", [front, a_story("d1-2")], "d1-2"),
                                  ("no needs first", [a_story("d1", ["d1-2 (stubbed)"]), a_story("d1-2")], "d1-2")):
            with self.subTest(why):
                self.hub = Hub(ARCHIE)
                self.two_demos()
                n = self.saved(given)
                self.assertEqual(self.carry(n), [first])
        self.assertEqual(self.needs(n["d1"]), [f"#{n['d1-2']} (stubbed)"], "no need is added, moved or removed")
        writes = len(self.hub.writes)
        self.assertEqual(({s["state"] for s in self.stories(given)["stories"]}, len(self.hub.writes)), ({"unchanged"}, writes))
        # Changed after it was built: the story keeps them, and Archie's copy of them is not there twice.
        self.hub.files["Dockerfile"] = "FROM node:24.1.0"
        read_back = [*a_story("d1")["acceptance_criteria"], *issue_docs.DEPLOY_CRITERIA]
        self.saved([a_story("d1-2", goal="As a guest, I can pay with no account.", acceptance_criteria=read_back, replaces_sha256=digest(self.body(n["d1-2"])))])
        self.assertTrue(self.has(n["d1-2"]))
        self.assertEqual(self.body(n["d1-2"]).count(issue_docs.DEPLOY_CRITERIA[0]["then"]), 2)  # header and list

    def test_a_later_call_gets_it_when_the_first_one_had_no_story_of_a_first_demo(self):
        self.two_demos()
        self.assertEqual(self.carry(self.saved([a_story("d2")])), [])
        self.assertEqual(self.carry(self.saved([a_story("d1")])), ["d1"])
        self.assertEqual(self.carry(self.saved([a_story("d1-2")])), [], "one is enough")

    def test_a_call_that_stopped_half_way_still_gets_it(self):
        self.two_demos()
        send, count = self.hub.send, [0]

        def failing(*args):
            count[0] += 1
            self.hub.dropped = count[0] == 3  # after the two writes of one story
            return send(*args)
        self.hub.send = failing
        given = [a_story("d2"), a_story("d1")]
        self.assertFalse(self.stories(given)["ok"])
        self.hub.send = send
        self.assertEqual(self.carry(self.saved(given)), ["d1"])

    def test_a_first_story_closed_as_not_planned_is_replaced(self):
        self.two_demos()
        n = self.saved([a_story("d1"), a_story("d2")])
        self.hub.issues[n["d1"]].update(state="closed", state_reason="not_planned")
        self.assertEqual(self.carry(self.saved([a_story("d1-2")])), ["d1-2"])

    def test_a_changed_map_that_puts_a_demo_before_it_moves_it_there(self):
        self.drawn("d2")
        self.ready_epic()
        n = self.saved([a_story("d2")])
        self.assertEqual((n["d2"], self.has(42)), (42, True))
        epic = 41
        self.drawn("d1", "d2", edges=[("d1", "d2")])
        self.hub.files[f"docs/epic-maps/epic-{epic}.json"] = json.dumps(self.map)
        self.assertEqual(self.carry(self.saved([a_story("d1")])), ["d1"])

    def test_any_other_product_is_left_as_it_is(self):
        for why, more, files in (("not new, or not deployed", {}, {}), ("the repo builds already", {"newDeploy": True}, {"Dockerfile": "FROM node:24.1.0"})):
            with self.subTest(why):
                self.hub, self.more = Hub(ARCHIE), more
                self.hub.files.update(files)
                self.ready_epic()
                got = self.stories([a_story("d1"), a_story("d2")])
                self.assertEqual([self.has(s["number"]) for s in got["stories"]], [False, False])
                self.assertNotIn("note", got)

    def test_an_open_or_done_story_of_another_epic_is_enough(self):
        self.two_demos()
        first = self.saved([a_story("d1")])["d1"]
        self.hub.issues[first]["body"] = self.body(first).replace('"epic":41', '"epic":7').replace('"epic": 41', '"epic": 7')
        for state in ("open", "closed"):
            self.hub.issues[first]["state"] = state
            n = self.saved([a_story(f"d1-{2 if state == 'open' else 3}")])
            self.assertEqual((self.carry(n), [self.needs(i) for i in n.values()]), ([], [[]]))

    def test_every_story_of_an_approved_map_can_start_some_day(self):
        """Flo starts a story when what it needs is done and so is every demo before its own (flow_next._start)."""
        edges = [("d1", "d3"), ("d2", "d3"), ("d3", "d4")]
        front = lambda key, by: {**FRONT, "key": key, "after": [], "api_contract": {"role": "consumes", "name": "POST /payments", "defined_by": by}}  # noqa: E731
        self.drawn("d4", "d3", "d2", "d1", edges=edges)
        epic = self.ready_epic()
        n = self.saved([front("d1", "d1-2"), a_story("d1-2", ["d2 (stubbed)"]), a_story("d2"), a_story("d3", ["d1 (stubbed)"])], epic)
        n |= self.saved([a_story("d4", ["d3"]), a_story("d2-2", ["d1 (stubbed)"]), a_story("d1-3", ["d4 (stubbed)"])], epic)
        of = {number: key.split("-")[0] for key, number in n.items()}
        done: set[int] = set()
        while True:
            green = {d for d in of.values() if all(i in done for i, x in of.items() if x == d)}
            start = [i for i, d in of.items() if i not in done and all(int(x[1:]) in done for x in self.needs(i) if "stubbed" not in x) and all(a in green for a, b in edges if b == d)]
            if not start:
                break
            done |= set(start)
        self.assertEqual(done, set(of), "nothing waits for ever")


class EpicTest(Case):
    def test_the_answer_wakes_flo(self):
        got = self.epic()
        self.assertIn('{"repo": "example/widget", "epic": 41, "product_id": "shop", "map_id": "epic-3"}', got["next"]["message"])
        self.assertIn('title: "Guest checkout"', self.body(41), "from the map")
        self.assertIn("\nnumber: 41\n", self.body(41))
        self.assertIn('epic_map: "docs/epic-maps/epic-41.json"', self.body(41))

    def test_a_lost_or_dropped_write_is_finished_by_the_same_call(self):
        for broken in (1, 2):
            for how in ("dropped", "lost"):
                with self.subTest(write=broken, how=how):
                    self.hub = Hub(ARCHIE)
                    send, count = self.hub.send, [0]

                    def failing(*args):
                        count[0] += 1
                        if count[0] == broken:
                            setattr(self.hub, how, True)
                        return send(*args)
                    self.hub.send = failing
                    self.epic()
                    self.hub.send = send
                    got = self.epic(content={**issue_docs.EPIC_EXAMPLE})
                    self.assertEqual((got.get("number"), max(self.hub.issues), "{{number}}" in self.body(41)), (41, 41, False), got)

    def test_an_epic_that_was_sent_back_keeps_its_stories_and_wakes_flo_again(self):
        self.ready_epic()
        self.stories([a_story("d1"), a_story("d2")])
        better = {**issue_docs.EPIC_EXAMPLE, "success_measure": "30 of 100 carts are paid by guests."}
        self.assertEqual(self.epic(content=better)["error"], "text_changed")
        got = self.epic(content=better, replaces_sha256=digest(self.body(41)))
        self.assertEqual((got["changed"], issue_docs.version_of(self.body(41)), issue_docs.listed(self.body(41))), (True, 2, ["#42", "#43"]))
        self.assertIn("- #42 Story d1\n- #43 Story d2\n", self.body(41))
        self.assertIn("new review by Rev", got["next"]["message"])
        self.assertIn('"stories": [42, 43]', got["next"]["message"])
        self.assertEqual(self.stories([a_story("d1")])["epic_text_sha256"], digest(self.body(41)), "and nothing else changes it")
        self.assertFalse(self.epic(content=better)["changed"])


if __name__ == "__main__":
    unittest.main()
