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
        self.assertEqual(([{**s, "stories": []} for s in old["slices"]], old["file"]), (new["slices"], "docs/epic-maps/epic-40.yaml"))
        said = epic_maps.as_text(new)
        self.assertIn("**3 slices (demos) · 2 phases (longest chain)**", said)
        self.assertIn("  D1 --> D3", said)

    def test_the_story_numbers_a_map_was_drawn_with_are_not_used(self):
        demos = [{**d, "stories": [f"{REPO}#{n}"]} for n, d in enumerate(a_map()["demos"], 1)]
        for template in ("epic-map-v2", "epic-map-v3"):
            shape = epic_maps.view(a_map(template=template, demos=demos))
            self.assertEqual([s["stories"] for s in shape["slices"]], [[], [], []])
            said = epic_maps.as_text(shape)
            self.assertNotIn("Stories", said)
            self.assertNotIn(f"{REPO}#1", said)
        old = epic_maps.view({"kind": "epic-map", "template": "epic-map-v1", "version": 1, "epic": {"number": EPIC, "title": "Guest checkout"}, "phases": a_map()["phases"][:1],
                              "slices": [{"id": "A", "demo": 1, "name": "n", "phase": 1, "demo_line": "d", "stories": [f"{REPO}#1"]}]})
        self.assertIn(f"| - | {REPO}#1 |", epic_maps.as_text(old))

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
        self.assertIn("version 2", hub.pulls[0]["title"])
        hub.files.update(hub.branches["fleet/epic-map-40-v1"])
        hub.pulls[0]["state"] = "closed"
        self.assertTrue(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["saved"])
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map=a_map(2, note="x"))["error"], "map_version_not_raised")
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=41, map=a_map(3))["error"], "map_invalid")

    def test_what_a_person_changed_on_the_branch_stays(self):
        hub = handed()
        call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
        there = hub.branches["fleet/epic-map-40-v1"]
        there["docs/epic-maps/epic-40.json"] = mine = there["docs/epic-maps/epic-40.json"].replace("Guest checkout", "Guest checkout, fixed")
        got = call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["error"], there["docs/epic-maps/epic-40.json"]), ("map_changed_by_someone", mine))
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map=a_map(2))["error"], "map_changed_by_someone", "a higher version alone does not know of it")
        with hub:
            epic_maps.hand_over(REPO, EPIC, a_map(3), replaces=fleet_issues.digest(mine))
        hub.pulls[0]["title"] = "The map, please look"
        self.assertEqual(call(hub, "flow_ops_save_map", repo="Example/Widget".lower(), epic=EPIC)["pr"], 90)
        self.assertEqual((json.loads(there["docs/epic-maps/epic-40.json"])["version"], hub.pulls[0]["title"], "version 3" in hub.pulls[0]["body"]), (3, "The map, please look", True))
        hub.pulls[0]["body"] = "mine"
        call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
        self.assertEqual(hub.pulls[0]["body"], "mine")

    def test_a_map_nobody_can_read_a_version_from_is_replaced(self):
        for said, error in (('version: "7"\n', "map_version_not_raised"), ("kind: epic-map\n", None)):
            hub = Hub()
            hub.files["docs/epic-maps/epic-40.yaml"] = said
            old = {"kind": "epic-map", "template": "epic-map-v1", "version": 2, "epic": {"number": EPIC, "title": "T"}, "phases": [{"phase": 1, "working": "w"}],
                   "slices": [{"id": "A", "demo": 1, "name": "n", "phase": 1, "demo_line": "d", "stories": [], "depends_on": []}]}
            self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map=old).get("error"), error)

    def test_a_yaml_map_is_not_replaced_by_an_older_one(self):
        hub = Hub()
        hub.files["docs/epic-maps/epic-40.yaml"] = "kind: epic-map\nversion: 7 # x\n"
        old = {"kind": "epic-map", "template": "epic-map-v1", "version": 1, "epic": {"number": EPIC, "title": "T"}, "phases": [{"phase": 1, "working": "w"}],
               "slices": [{"id": "A", "demo": 1, "name": "n", "phase": 1, "demo_line": "d", "stories": [], "depends_on": []}]}
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map=old)["error"], "map_version_not_raised")
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map={**old, "version": 8})["pr"], 90)

    def test_a_long_map_comes_in_parts(self):
        whole, hub = a_map(), Hub()
        head = {k: whole[k] for k in ("kind", "template", "version", "epic")}
        shares = [{**head, "phases": whole["phases"], "demos": whole["demos"][:2]}, {**head, "demos": whole["demos"][2:], "edges": whole["edges"]}]
        given = {"repo": REPO, "epic": EPIC, "parts": 2}
        self.assertEqual(call(hub, "flow_ops_save_map", **given, part=2, map=shares[1])["error"], "map_not_handed_over")
        self.assertEqual(call(hub, "flow_ops_save_map", **given, part=1, map=shares[0])["saved"], False)
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["error"], "map_not_handed_over", "half a map is none")
        self.assertEqual(call(hub, "flow_ops_save_map", **given, part=2, map=shares[1])["pr"], 90)
        self.assertEqual(json.loads(hub.branches["fleet/epic-map-40-v1"]["docs/epic-maps/epic-40.json"]), whole)
        self.assertTrue(call(hub, "flow_ops_save_map", **given, part=1, map=shares[0])["already"])
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["pr"], 90, "a part sent twice breaks nothing")

    def test_a_map_from_the_portal_need_not_name_its_issue(self):
        given = a_map(epic={"id": "e", "title": "Guest checkout", "outcome": "guests can pay"})
        hub = Hub()
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map=given)["pr"], 90)
        self.assertEqual(json.loads(hub.branches["fleet/epic-map-40-v1"]["docs/epic-maps/epic-40.json"]), given, "it stays the map that was approved")
        hub.files.update(hub.branches["fleet/epic-map-40-v1"])
        self.assertEqual(len(call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)["slices"]), 3)

    def test_the_map_approved_in_the_portal_takes_the_place_of_what_is_there(self):
        path, at = "docs/epic-maps/epic-40.json", "docs/epic-maps/epic-40.yaml"
        given = a_map(epic={"id": "e", "number": 104, "title": "Guest checkout", "outcome": "guests can pay"})
        answer = {"productId": "shop", "map": "epic-3", "approved": True, "data": given}
        ask = {"repo": REPO, "epic": EPIC, "product_id": "shop", "map_id": "epic-3"}
        for there in ({}, {path: epic_maps.file_text(a_map(1))}, {path: epic_maps.file_text(a_map(3))}, {at: "version: 2\n"}):
            hub = Hub()
            hub.files.update(there)
            with mock.patch.object(fleet_portal, "call", lambda method, where: (200, answer)):
                got = call(hub, "flow_ops_save_map", **ask)
                self.assertEqual((got.get("pr"), got.get("branch"), got.get("path")), (90, "fleet/epic-map-40-v1-epic-3", path), got)
                self.assertEqual(json.loads(hub.branches[got["branch"]][path]), given)
                writes = len(hub.writes)
                self.assertEqual((call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["pr"], call(hub, "flow_ops_save_map", **ask)["pr"], len(hub.writes)), (90, 90, writes), "again makes nothing new")
                hub.files.update(hub.branches[got["branch"]])
                self.assertTrue(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["saved"])
                self.assertEqual(call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)["approved_in"], "portal")
                # It was merged, and then another map took its place: the branch of the merged one has nothing left to merge.
                hub.pulls[0]["state"], hub.files[path] = "closed", epic_maps.file_text(a_map(4))
                got = call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
                self.assertEqual((got["pr"], got["branch"], json.loads(hub.branches[got["branch"]][path])), (91, "fleet/epic-map-40-v1-epic-3-2", given))
                with hub:
                    epic_maps.hand_over(REPO, EPIC, a_map(9))
                writes = len(hub.writes)
                self.assertEqual((call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["error"], len(hub.writes)), ("epic_unapproved", writes), "one that nobody approved does not replace it")
            self.assertIn("`epic-3` of the product `shop`", hub.comments[EPIC][0]["body"])

    def test_a_branch_whose_pull_request_was_never_made_is_used_again(self):
        hub = handed()
        hub.branches["fleet/epic-map-40-v1"] = {}
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["branch"], "fleet/epic-map-40-v1")

    def test_an_open_pull_request_of_an_earlier_map_gets_the_approved_one(self):
        hub, path, other = handed(), "docs/epic-maps/epic-40.json", {}
        call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
        maps = {"epic-3": a_map(1, note="x"), "epic-4": a_map(1, note="y")}
        with mock.patch.object(fleet_portal, "call", lambda method, where: (200, {"productId": "shop", "map": where.rsplit("/", 1)[1], "approved": True, "data": maps[where.rsplit("/", 1)[1]], **other})):
            for one, data in maps.items():
                got = call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, product_id="shop", map_id=one)
                self.assertEqual((got.get("pr"), json.loads(hub.branches["fleet/epic-map-40-v1"][path])), (90, data), got)
            hub.branches["fleet/epic-map-40-v1"][path] = "{}"
            got = call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
            self.assertEqual((got["error"], "cannot take a change" in got["reason"]), ("map_changed_by_someone", True))
            other["approved"] = False
            self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)["error"], "epic_unapproved", "it is asked again each time")

    def test_only_an_approved_map_is_saved_from_the_portal(self):
        yes = {"productId": "shop", "map": "epic-3", "approved": True, "data": a_map(2)}
        ask = {"repo": REPO, "epic": EPIC, "product_id": "shop", "map_id": "epic-3"}
        for answer in ((200, {**yes, "approved": False}), (200, {**yes, "productId": "other"}), (404, {}), (200, {k: v for k, v in yes.items() if k != "data"})):
            hub = Hub()
            with mock.patch.object(fleet_portal, "call", lambda method, where: answer):  # noqa: B023
                self.assertEqual((call(hub, "flow_ops_save_map", **ask)["error"], hub.writes), ("epic_unapproved", []))
        for bad in ({"map": a_map(2)}, {"map_id": None}, {"product_id": None}, {"map_id": "../x"}):
            self.assertEqual(call(Hub(), "flow_ops_save_map", **{**ask, **bad})["error"], "input_invalid")

    def test_an_older_map_does_not_replace_a_newer_one(self):
        hub = handed(2)
        call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC)
        self.assertEqual(call(hub, "flow_ops_save_map", repo=REPO, epic=EPIC, map=a_map(1))["error"], "map_version_not_raised")
        self.assertIn("version 2", hub.pulls[0]["title"])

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
        hub.files["docs/epic-maps/epic-40.yaml"] = epic_maps.file_text(a_map())
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["posted"], got["label"], hub.labels(), len(got["slices"])), (True, "epic-map:proposed", ["epic-map:proposed"], 3))
        self.assertIn(f"(https://github.example/{REPO}/blob/{'c' * 40}/docs/epic-maps/epic-40.yaml)", hub.comments[EPIC][0]["body"])
        hub.label(EPIC, "epic-map:approved", PO)
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["posted"], got["label"], hub.labels()), (False, "epic-map:approved", ["epic-map:approved"]))
        hub.files["docs/epic-maps/epic-40.yaml"] = epic_maps.file_text(a_map(2))
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["posted"], got["approval_taken_back"], hub.labels()), (True, True, ["epic-map:proposed"]))
        for who, given in ((FLO, {}), (STRANGER, {}), (PO, {"take_back_approval": True})):
            hub.label(EPIC, "epic-map:approved", who)
            got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC, **given)
            self.assertEqual((got["posted"], got["approval_taken_back"], hub.labels()), (False, True, ["epic-map:proposed"]), who)

    def test_an_approval_given_while_the_new_map_is_shown_is_for_the_old_one(self):
        hub, real = Hub(), Hub.write
        hub.files["docs/epic-maps/epic-40.yaml"] = epic_maps.file_text(a_map())

        def write(self, method, path, body, org):
            if path.endswith("/comments"):
                self.label(EPIC, "epic-map:approved", PO)
            return real(self, method, path, body, org)
        with mock.patch.object(Hub, "write", write):
            got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC)
        self.assertEqual((got["label"], hub.labels()), ("epic-map:proposed", ["epic-map:proposed"]))

    def test_a_new_format_map_is_approved_in_the_portal_and_no_label_is_touched(self):
        hub = Hub()
        hub.files["docs/epic-maps/epic-40.json"] = epic_maps.file_text(a_map())
        hub.label(EPIC, "epic-map:approved", PO)
        got = call(hub, "flow_ops_show_map", repo=REPO, epic=EPIC, take_back_approval=True)
        said = hub.comments[EPIC][0]["body"]
        self.assertEqual((got["posted"], got["approved_in"], hub.labels(), "Product Portal" in said, "epic-map:approved" in said), (True, "portal", ["epic-map:approved"], True, False))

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

    def test_a_note_below_or_a_label_taken_off_makes_no_second_issue(self):
        hub, given = Hub(), {"repo": REPO, "epic": EPIC, "phase": 1, "title": "P", "text": "x"}
        call(hub, "flow_ops_save_phase", **given)
        hub.issues[41].update(title="The owner's title", labels=[])
        self.assertEqual(call(hub, "flow_ops_save_phase", **given)["number"], 41)
        self.assertEqual((hub.issues[41]["title"], hub.labels(41)), ("The owner's title", ["phase"]))
        hub.issues[41]["body"] += "\n\nA note of the owner."
        self.assertEqual((call(hub, "flow_ops_save_phase", **given)["error"], max(hub.issues)), ("text_changed", 41))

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
        hub.files["docs/epic-maps/epic-40.yaml"] = "{}"
        got, sent = self.ask(hub, (200, {"stories": [{"ref": "#51", "ready": False, "errors": ["no goal"]}]}))
        self.assertEqual((got["stories"][0]["ready"], got["stories"][0]["errors"]), (False, ["no goal"]))
        self.assertEqual(sent, [("POST", "/api/products/shop/ready", {"stories": [{"markdown": hub.issues[51]["body"], "epic": "epic text", "map": "{}"}]})])
        hub.files["docs/epic-maps/epic-40.json"] = "{}"
        self.assertEqual(self.ask(hub, (200, {"stories": [{}]}))[1][0][2]["stories"][0]["map"], "{}", "the portal compares it with the approved one")
        hub.issue(52, '---\nkind: story\nepic: "#999"\n---\n')
        long = {"ready": False, "errors": ["e" * 900] * 60, "unverified": ["u"]}
        got, _ = self.ask(hub, (200, {"stories": [long, {"ready": True}]}), (52, 51))
        self.assertEqual(([s["ready"] for s in got["stories"]], got["stories"][0]["errors_left_out"] > 0), ([False, True], True))
        self.assertLess(len(json.dumps(got)), 20_000)
        hub.files["docs/epic-maps/epic-40.json"], sizes = "x" * 150_000, []
        with mock.patch.object(fleet_portal, "call", lambda method, path, body: sizes.append(len(body["stories"])) or (200, {"stories": [{"ready": True}] * len(body["stories"])})):
            got = call(hub, "flow_ops_check_ready", repo=REPO, product_id="shop", stories=[51] * 5)
        self.assertEqual((sizes, len(got["stories"])), ([2, 2, 1], 5), "a long map is sent in several requests")
        for answer in ((500, {}), (200, {"stories": []}), (200, {"ready": True})):
            self.assertFalse(self.ask(hub, answer)[0]["ok"], "no answer is no yes")


if __name__ == "__main__":
    unittest.main()
