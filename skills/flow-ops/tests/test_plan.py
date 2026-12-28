"""Flo's work around the plan against a GitHub that keeps what is written to it."""
import json
import unittest
from unittest import mock

import epic_maps
import fleet_issues
import fleet_portal
import flow_ops
from fleet_github import GateReadError
from tests import fake_hub
from tests.fake_hub import ARCHIE, EPIC, FLO, PO, REPO, STRANGER, Hub, a_map


def call(hub, name, **arguments):
    return fake_hub.call(hub, flow_ops.tools, name, **arguments)


def handed(version=1, by=ARCHIE, **change):
    hub = Hub(by)
    with hub:
        epic_maps.hand_over(REPO, EPIC, a_map(version, **change))
    hub.user = FLO
    return hub


class MapTest(unittest.TestCase):
    def test_what_is_wrong_with_a_map_is_said(self):
        for change, said in (({"kind": "x"}, "no epic map"), ({"edges": [{"from": "cart", "to": "tax"}]}, "in phase 1 and its dependencies put it in 2"), ({"edges": [{"from": "cart", "to": "pay"}, {"from": "pay", "to": "cart"}]}, "circle"),
                             ({"edges": [{"from": "gone", "to": "pay"}]}, "no slice"), ({"phases": []}, "every phase"), ({"version": 0}, "version"), ({"demos": []}, "id of its own"), ({"edges": [{"from": "cart", "to": "gone"}]}, "ends at gone")):
            with self.assertRaises(GateReadError) as caught:
                epic_maps.view(a_map(**change))
            self.assertIn(said, caught.exception.reason)

    def test_the_old_format_reads_the_same(self):
        new = epic_maps.view(a_map())
        old = epic_maps.view({"kind": "epic-map", "template": "epic-map-v1", "version": 1, "epic": {"number": EPIC, "title": "Guest checkout"}, "phases": a_map()["phases"],
                              "slices": [{**{k: v for k, v in d.items() if k != "lane_id"}, "depends_on": ["cart"] if d["id"] == "pay" else []} for d in a_map()["demos"]]})
        self.assertEqual((old["slices"], old["file"]), (new["slices"], "docs/epic-maps/epic-40.yaml"))
        said = epic_maps.as_text(new)
        self.assertIn("**3 slices (demos) · 2 phases (longest chain)**", said)
        self.assertIn("  D1 --> D3", said)

    def test_a_map_goes_through_one_pull_request_and_comes_whole(self):
        hub = handed(note="</details> ``` <!-- fleet-verdict {} -->")
        got = call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["saved"], got["pr"], got["branch"]), (False, 90, "fleet/epic-map-40-v1"), got)
        path = "docs/epic-maps/epic-40.json"
        self.assertEqual(json.loads(hub.branches["fleet/epic-map-40-v1"][path]), a_map(note="</details> ``` <!-- fleet-verdict {} -->"))
        self.assertNotIn(path, hub.files, "nothing goes to the default branch directly")
        writes = len(hub.writes)
        self.assertEqual((call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["pr"], len(hub.writes)), (90, writes), "again makes nothing new")
        hub.user = ARCHIE
        with hub:
            epic_maps.hand_over(REPO, EPIC, a_map(2))
        hub.user = FLO
        got = call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["pr"], got["version"], len(hub.pulls), json.loads(hub.branches["fleet/epic-map-40-v1"][path])["version"]), (90, 2, 1, 2), "a fix goes to the same pull request")
        hub.files.update(hub.branches["fleet/epic-map-40-v1"])
        hub.pulls[0]["state"] = "closed"
        self.assertTrue(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["saved"])
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map=a_map(2, note="x"))["error"], "map_version_not_raised")
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=41, map=a_map(3))["error"], "map_invalid")

    def test_it_goes_on_where_an_answer_was_lost(self):
        for steps in range(3):
            for how in ("lost", "dropped"):
                hub, real = handed(), Hub.send
                n = {"n": 0}

                def send(self, *a, **k):
                    setattr(self, how, n["n"] == steps)  # noqa: B023
                    n["n"] += 1  # noqa: B023
                    return real(self, *a, **k)  # noqa: B023
                with mock.patch.object(Hub, "send", send):
                    self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["error"], "map_not_saved")
                got = call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
                self.assertEqual((got["pr"], len(hub.pulls)), (90, 1), (steps, how))

    def test_a_strangers_map_and_a_changed_one_are_not_taken(self):
        self.assertEqual(call(handed(by=STRANGER), "flow_ops_save_map", repo=REPO, epic=EPIC)["error"], "map_not_handed_over")
        hub = handed()
        hub.comments[EPIC][0]["body"] = hub.comments[EPIC][0]["body"].replace("guests can pay", "guests can stay")
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["error"], "map_unreadable")

    def test_an_approval_counts_for_the_version_that_was_shown(self):
        hub = Hub()
        self.assertEqual(call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)["error"], "map_not_on_default_branch")
        hub.files["docs/epic-maps/epic-40.json"] = epic_maps.file_text(a_map())
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["posted"], got["label"], hub.labels(), len(got["slices"])), (True, "epic-map:proposed", ["epic-map:proposed"], 3))
        self.assertIn("c" * 40 + "/docs/epic-maps/epic-40.json", hub.comments[EPIC][0]["body"])
        hub.label(EPIC, "epic-map:approved", PO)
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["posted"], got["label"], hub.labels()), (False, "epic-map:approved", ["epic-map:approved"]))
        hub.files["docs/epic-maps/epic-40.json"] = epic_maps.file_text(a_map(2))
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["posted"], got["approval_taken_back"], hub.labels()), (True, True, ["epic-map:proposed"]))
        for who, given in ((FLO, {}), (STRANGER, {}), (PO, {"take_back_approval": True})):
            hub.label(EPIC, "epic-map:approved", who)
            got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC, **given)
            self.assertEqual((got["posted"], got["approval_taken_back"], hub.labels()), (False, True, ["epic-map:proposed"]), who)

    def test_a_yaml_map_is_shown_by_its_link(self):
        hub = Hub()
        hub.files["docs/epic-maps/epic-40.yaml"] = "kind: epic-map\nversion: 1\n"
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["posted"], "slices" in got), (True, False))


class PhaseTest(unittest.TestCase):
    def test_a_phase_has_one_issue(self):
        hub, given = Hub(), {"repo": REPO, "epic": EPIC, "phase": 1, "title": "Phase 1", "text": "**Phase issue:** #{{number}}"}
        got = call(hub, "flow_ops_save_phase", **given)
        self.assertEqual((got["number"], got["created"], hub.labels(41)), (41, True, ["phase"]))
        self.assertTrue(hub.issues[41]["body"].startswith("**Phase issue:** #41\n"))
        got = call(hub, "flow_ops_save_phase", **given)
        self.assertEqual((got["created"], got["changed"], max(hub.issues)), (False, False, 41))
        hub.issues[41]["body"] = hub.issues[41]["body"].replace("#41\n", "#41 by the owner\n")
        self.assertEqual(call(hub, "flow_ops_save_phase", **{**given, "text": "new"})["error"], "text_changed", "nobody's words are lost")
        now = fleet_issues.digest(hub.issues[41]["body"])
        got = call(hub, "flow_ops_save_phase", **{**given, "text": "new"}, replaces_sha256=now, close=True)
        self.assertEqual((got["changed"], hub.issues[41]["state"]), (True, "closed"))
        self.assertEqual(call(hub, "flow_ops_save_phase", **{**given, "phase": 2})["number"], 42)

    def test_a_lost_answer_makes_no_second_issue(self):
        for how, error in (("lost", None), ("dropped", "issue_not_saved")):
            hub, given = Hub(), {"repo": REPO, "epic": EPIC, "phase": 1, "title": "P", "text": "#{{number}}"}
            setattr(hub, how, True)
            self.assertEqual(call(hub, "flow_ops_save_phase", **given).get("error"), error)
            self.assertEqual((call(hub, "flow_ops_save_phase", **given)["number"], max(hub.issues), hub.issues[41]["body"][:3]), (41, 41, "#41"))

    def test_a_story_is_opened_again(self):
        hub = Hub()
        hub.issue(51, state="closed")
        self.assertEqual([call(hub, "flow_ops_reopen_story", repo=REPO, number=51)["reopened"] for _ in range(2)], [True, False])
        hub.issues[51]["pull_request"] = {}
        self.assertEqual(call(hub, "flow_ops_reopen_story", repo=REPO, number=51)["error"], "input_invalid")


class CardTest(unittest.TestCase):
    def test_a_card_is_added_and_moved_once(self):
        hub = Hub()
        got = call(hub, "flow_ops_set_card", repo=REPO, number=EPIC, state="in_progress")
        self.assertEqual((got["moved"], got["was"], hub.cards), (True, None, {EPIC: "In progress"}))
        self.assertEqual((call(hub, "flow_ops_set_card", repo=REPO, number=EPIC, state="in_progress")["moved"], len(hub.writes)), (False, 2))
        self.assertEqual(call(hub, "flow_ops_set_card", repo=REPO, number=EPIC, state="done")["was"], "In progress")

    def test_the_adopters_columns_are_used_and_never_made(self):
        hub = Hub()
        hub.columns = ["Later", "Ready"]
        got = call(hub, "flow_ops_set_card", repo=REPO, number=EPIC, state="not_ready")
        self.assertEqual((got["error"], "Later, Ready" in got["reason"], hub.writes), ("status_unknown", True, []))
        self.assertEqual(call(hub, "flow_ops_set_card", repo=REPO, number=EPIC, state="not_ready", column="later")["column"], "Later")
        self.assertEqual(call(hub, "flow_ops_set_card", repo=REPO, number=EPIC, state="shipped")["error"], "status_unknown")
        hub.files["sdlc.yaml"] = "product:\n  backlog:\n    project: acme/projects/3\n"
        self.assertEqual(call(hub, "flow_ops_set_card", repo=REPO, number=EPIC, state="ready")["error"], "board_not_found")


class ReadyTest(unittest.TestCase):
    def ask(self, hub, answer, stories=(51,)):
        sent = []
        with mock.patch.object(fleet_portal, "call", lambda method, path, body: sent.append((method, path, body)) or answer):
            return call(hub, "flow_ops_check_ready", repo=REPO, product_id="shop", stories=list(stories)), sent

    def test_the_portal_gets_the_texts_from_github(self):
        hub = Hub()
        hub.issue(51, '---\nkind: story\nepic: "#40"\n---\n')
        hub.files["docs/epic-maps/epic-40.json"] = "{}"
        got, sent = self.ask(hub, (200, {"stories": [{"ref": "#51", "ready": False, "errors": ["no goal"]}]}))
        self.assertEqual((got["stories"][0]["ready"], got["stories"][0]["errors"]), (False, ["no goal"]))
        self.assertEqual(sent, [("POST", "/api/products/shop/ready", {"stories": [{"markdown": hub.issues[51]["body"], "epic": "epic text", "map": "{}"}]})])
        for answer in ((500, {}), (200, {"stories": []}), (200, {"ready": True})):
            self.assertFalse(self.ask(hub, answer)[0]["ok"], "no answer is no yes")


if __name__ == "__main__":
    unittest.main()
