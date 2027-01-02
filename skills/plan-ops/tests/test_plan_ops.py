import json
import re
import unittest
from pathlib import Path
from unittest import mock

import epic_maps
import fleet_portal
import issue_docs
import plan_ops
from fleet_issues import digest
from fleet_markers import format_marker
from tests import fake_hub
from tests.fake_hub import ARCHIE, EPIC, FLO, PO, REPO, STRANGER, Hub, a_map

HERE = Path(plan_ops.__file__).resolve().parent
STORY = {"repo": REPO, "epic": EPIC, "key": "pay", "title": "Pay as a guest", "text": '---\nkind: story\nref: "#{{number}}"\nepic: "#40"\n---\nPay.'}

CONTENT = {**issue_docs.EPIC_EXAMPLE, "title": "Guest checkout"}
CART = {k: v for k, v in issue_docs.STORY_EXAMPLE[0].items() if k != "key"} | {"key": "cart"}
NEW = {"repo": REPO, "epic": EPIC, "stories": [CART]}


def an_epic(number=EPIC, product="shop", said=None, epic_map=None):
    """The text plan_ops_save_epic writes."""
    said = said or CONTENT
    return issue_docs.epic_text(issue_docs.epic_header(said, epic_map or {}, product, [], 1, number), {}, "")


def call(hub, name, **arguments):
    return fake_hub.call(hub, plan_ops.tools, name, **arguments)


class PlanOpsTest(unittest.TestCase):
    def test_an_epic_is_made_once_and_names_itself(self):
        hub, given = Hub(ARCHIE), {"repo": REPO, "key": "guest-checkout", "title": "Guest checkout", "text": "---\nkind: epic\nnumber: {{number}}\n---\n"}
        got = call(hub, "plan_ops_save_epic", **given)
        self.assertEqual((got["number"], got["created"], hub.labels(41)), (41, True, ["epic"]))
        self.assertIn("\nnumber: 41\n", hub.issues[41]["body"])
        self.assertEqual(call(hub, "plan_ops_save_epic", **given)["created"], False)
        seen = call(hub, "plan_ops_read_issue", repo=REPO, number=41)["text_sha256"]
        self.assertEqual(seen, got["text_sha256"])
        self.assertEqual(call(hub, "plan_ops_save_epic", **{**given, "text": "b"})["error"], "text_changed")
        self.assertTrue(call(hub, "plan_ops_save_epic", **{**given, "text": "b"}, replaces_sha256=seen)["changed"])
        self.assertEqual(call(hub, "plan_ops_save_epic", **{**given, "key": "Other Name"})["error"], "input_invalid")

    def test_the_text_of_an_epic_that_is_there_makes_no_second_one(self):
        hub, given = Hub(ARCHIE), {"repo": REPO, "key": "guest-checkout", "title": "Guest checkout", "text": "---\nkind: epic\nnumber: {{number}}\n---\n"}
        self.assertEqual(call(hub, "plan_ops_save_epic", **given)["number"], 41)
        for head in ("number: 41", 'number: "41"', 'number: "#41"', "number: 41  # the first one", 'epic_map: "docs/epic-maps/epic-41.json"'):
            got = call(hub, "plan_ops_save_epic", **{**given, "key": "shop", "text": f"---\nkind: epic\n{head}\n---\n"})
            self.assertEqual((got["error"], max(hub.issues)), ("epic_known", 41), head)
            self.assertIn("give product_id, map and content", got["reason"])
            self.assertIn("that same key and replaces_sha256. The header of a new epic has number: {{number}}.", got["reason"])
        self.assertEqual(call(hub, "plan_ops_save_epic", **{**given, "key": "shop", "text": "\n \n---\nkind: epic\nnumber: 41\n---\n"})["error"], "epic_known", "after blank lines")
        for head in ("number: 0", "number: 9999", "title: epic 41", "epic_map: docs/epic-maps/epic-{{number}}.yaml # like docs/epic-maps/epic-41.yaml", "number: {{number}} # not 41"):
            self.assertTrue(call(hub, "plan_ops_save_epic", **{**given, "key": f"k{max(hub.issues)}", "text": f"---\nkind: epic\n{head}\n---\n"})["created"], head)

    def test_a_changed_map_of_an_epic_finds_the_issue_the_epic_has(self):
        epic = {"id": "guest-checkout", "title": "Guest checkout", "outcome": "guests can pay"}
        maps = {"epic-1": a_map(epic=epic), "epic-2": a_map(epic={**epic, "title": "Guest checkout and gifts"}), "epic-3": a_map(epic={**epic, "id": "returns"}), "epic-4": a_map(epic={**epic, "id": "old", "number": EPIC})}
        hub, given = Hub(ARCHIE), {"repo": REPO, "content": CONTENT, "product_id": "shop"}

        def portal(method, where):
            _, _, _, product, _, one = where.split("/")
            return 200, {"productId": product, "map": one, "approved": True, "data": maps[one]}
        with mock.patch.object(fleet_portal, "call", portal):
            first = call(hub, "plan_ops_save_epic", **given, map="epic-1")
            self.assertEqual((first["number"], first["created"]), (41, True))
            again = call(hub, "plan_ops_save_epic", **given, map="epic-2")
            self.assertEqual((again["number"], again["created"], again["changed"]), (41, False, False))
            other = call(hub, "plan_ops_save_epic", **{**given, "content": {**CONTENT, "why": "Pay, also for gifts."}}, map="epic-2")
            self.assertEqual((other["error"], "#41 " in other["reason"], max(hub.issues)), ("text_changed", True, 41), "it says which issue the epic has")
            self.assertIn('"epic": 41, "product_id": "shop", "map_id": "epic-2"', other["reason"], "and whom to wake when nothing is to change")
            changed = call(hub, "plan_ops_save_epic", **{**given, "content": {**CONTENT, "why": "Pay, also for gifts."}}, map="epic-2", replaces_sha256=first["text_sha256"])
            self.assertEqual((changed["number"], changed["changed"]), (41, True))
            self.assertEqual(call(hub, "plan_ops_save_epic", **given, map="epic-3")["number"], 42, "another epic")
            self.assertEqual(call(hub, "plan_ops_save_epic", **{**given, "product_id": "other"}, map="epic-1")["number"], 43, "another product")
            hub.issues[EPIC]["labels"] = [{"name": "epic"}]
            known = call(hub, "plan_ops_save_epic", **given, map="epic-4")
            self.assertEqual((known["error"], f"#{EPIC}," in known["reason"], max(hub.issues)), ("epic_known", True, 43))
            self.assertIn('"epic": 40, "product_id": "shop", "map_id": "epic-4"', known["reason"])
            maps["epic-5"] = a_map(epic={**epic, "id": "made-up", "number": 999})
            self.assertEqual(call(hub, "plan_ops_save_epic", **given, map="epic-5")["number"], 44, "a number that is no issue stops nothing")
            maps["epic-6"] = a_map(epic={"title": "No id"})
            self.assertEqual(call(hub, "plan_ops_save_epic", **given, map="epic-6")["error"], "map_invalid")
            for bad in ({}, {"map": "epic-1", "key": "k"}, {"map": "epic-1", "text": "x"}, {"map": "epic-1", "content": None}):
                self.assertEqual(call(hub, "plan_ops_save_epic", **{**given, **bad})["error"], "input_invalid")
        with mock.patch.object(fleet_portal, "call", lambda method, where: (200, {"productId": "shop", "map": "epic-9", "approved": False})):
            self.assertEqual((call(hub, "plan_ops_save_epic", **given, map="epic-9")["error"], max(hub.issues)), ("epic_unapproved", 44))

    def test_an_epic_saved_with_its_map_as_the_key_is_found_too(self):
        maps = {"epic-1": a_map(), "epic-2": a_map(2), "epic-3": a_map(epic={"id": "returns", "title": "Returns"})}
        hub, given, away, broken = Hub(ARCHIE), {"repo": REPO, "content": CONTENT}, [], []

        def portal(method, where):
            one = where.rsplit("/", 1)[1]
            if one in away:
                raise fleet_portal.PortalError("portal_unreachable", "away")
            if one in broken:
                return broken[1]
            return (200, {"productId": where.split("/")[3], "map": one, "approved": True, "data": maps[one]}) if one in maps else (404, {})
        self.assertEqual([call(hub, "plan_ops_save_epic", repo=REPO, title="Guest checkout", text="Pay.", key=k)["number"] for k in ("epic-9", "epic-1")], [41, 42])
        with mock.patch.object(fleet_portal, "call", portal):
            for one in ("epic-1", "epic-2"):
                got = call(hub, "plan_ops_save_epic", **given, product_id="shop", map=one)
                self.assertEqual((got["error"], "#42 " in got["reason"], max(hub.issues)), ("epic_known", True, 42), "it does not say which map it is of")
            with hub:
                epic_maps.note_portal(REPO, 42, {"product": "shop", "map": "epic-1"})
            seen = digest(hub.issues[42]["body"])
            self.assertEqual(call(hub, "plan_ops_save_epic", **given, product_id="shop", map="epic-1")["error"], "text_changed", "its text is not replaced unseen")
            for one in ("epic-1", "epic-2"):
                got = call(hub, "plan_ops_save_epic", **given, product_id="shop", map=one, replaces_sha256=seen)
                self.assertEqual((got["number"], got["created"]), (42, False))
            away.append("epic-1")
            self.assertEqual((call(hub, "plan_ops_save_epic", **given, product_id="shop", map="epic-3")["error"], max(hub.issues)), ("portal_unreachable", 42), "nobody knows, so nothing is made")
            away.clear()
            broken.append("epic-1")
            for answer in ((503, {}), (404, {}), (200, {"approved": False, "reason": "a newer revision"})):
                broken[1:] = [answer]
                got = call(hub, "plan_ops_save_epic", **given, product_id="shop", map="epic-3")
                self.assertEqual((got["error"], "#42 " in got["reason"], max(hub.issues)), ("epic_known", True, 42), "nor when it does not give the map")
            broken.clear()
            with hub:
                epic_maps.note_portal(REPO, 42, {"product": "shop", "map": "epic-2"})
            maps["epic-1"] = a_map(epic={"id": "gone", "title": "Another"})
            self.assertEqual(call(hub, "plan_ops_save_epic", **given, product_id="shop", map="epic-2")["number"], 42, "the note says which map it is of, and not the key")
            self.assertEqual(call(hub, "plan_ops_save_epic", **given, product_id="shop", map="epic-3")["number"], 43)
            self.assertEqual(call(hub, "plan_ops_save_epic", **given, product_id="other", map="epic-1")["number"], 44, "the epic of another product is not this one")

    def test_a_person_s_issue_with_the_same_record_is_not_taken_over(self):
        hub, given = Hub(ARCHIE), {"repo": REPO, "key": "k", "title": "T", "text": "x"}
        hub.issue(41, 'mine\n\n<!-- fleet-epic {"v":1,"key":"k"} -->', ["epic"], STRANGER)
        self.assertEqual(call(hub, "plan_ops_save_epic", **given)["number"], 42)

    def test_stories_come_only_after_a_person_approved_the_map(self):
        hub, path = Hub(ARCHIE), "docs/epic-maps/epic-40.yaml"
        show = lambda: hub.comments[EPIC].append({"id": hub.now(), "user": FLO, "body": format_marker(epic_maps.SHOWN, {"v": 1, "epic": EPIC, "sha256": digest(hub.files[path])}), "created_at": hub.now()})  # noqa: E731
        hub.label(EPIC, "epic-map:approved", PO)
        self.assertEqual(call(hub, "plan_ops_save_story", **STORY)["error"], "epic_unapproved", "there is no map")
        hub.issues[EPIC]["labels"], hub.files[path] = [], "{}"
        show()
        for who in (FLO, STRANGER):
            hub.label(EPIC, "epic-map:approved", who)
            self.assertEqual(call(hub, "plan_ops_save_story", **STORY)["error"], "epic_unapproved", who)
            hub.issues[EPIC]["labels"] = []
        self.assertEqual((hub.writes, max(hub.issues)), ([], EPIC))
        hub.label(EPIC, "epic-map:approved", PO)
        got = call(hub, "plan_ops_save_story", **STORY)
        self.assertEqual((got["number"], hub.labels(41)), (41, ["story"]))
        hub.files[path] = "{ }"
        self.assertEqual(call(hub, "plan_ops_save_story", **{**STORY, "key": "tax"})["error"], "epic_unapproved", "the approval is for the map before")
        show()
        self.assertEqual(call(hub, "plan_ops_save_story", **{**STORY, "key": "tax"})["error"], "epic_unapproved", "and came before this one was shown")
        self.assertTrue(call(hub, "plan_ops_save_story", **{**STORY, "text": "fixed"}, replaces_sha256=got["text_sha256"])["changed"], "one that is there may be fixed while a new map waits")

    def test_the_label_approves_no_new_format_map(self):
        hub, path = Hub(ARCHIE), "docs/epic-maps/epic-40.json"
        hub.files[path] = "{}"
        hub.comments[EPIC].append({"id": 1, "user": FLO, "body": format_marker(epic_maps.SHOWN, {"v": 1, "epic": EPIC, "sha256": digest("{}")}), "created_at": hub.now()})
        hub.label(EPIC, "epic-map:approved", PO)
        self.assertEqual(call(hub, "plan_ops_save_story", **STORY)["error"], "input_invalid", "it is for the other maps")
        got = call(hub, "plan_ops_save_stories", **NEW)
        self.assertEqual((got["error"], "Product Portal" in got["reason"], hub.writes), ("epic_unapproved", True, []))

    def test_for_a_map_in_the_portal_the_approval_there_counts(self):
        path, here = "docs/epic-maps/epic-40.json", a_map(epic={"id": "e", "title": "Guest checkout"})
        yes = {"productId": "shop", "map": "epic-3", "approved": True, "revision": 2, "epicNumber": None, "data": here}
        given, asked = {**NEW, "product_id": "shop", "map": "epic-3"}, []

        def ask(answer, file=json.dumps(here), at=path):
            hub = Hub(ARCHIE)
            hub.issues[EPIC]["body"] = an_epic()
            if file is not None:
                hub.files[at] = file
            with mock.patch.object(fleet_portal, "call", lambda method, where: asked.append((method, where)) or answer):
                got = call(hub, "plan_ops_save_stories", **given)
            got["number"] = got["stories"][0]["number"] if got["ok"] else None
            self.assertEqual(max(hub.issues), got["number"] or EPIC)
            return got
        for answer, number in (((200, yes), 41), ((200, {**yes, "epicNumber": 7}), 41), ((200, {**yes, "approved": False, "reason": "a newer revision"}), None),
                               ((200, {**yes, "map": "epic-4"}), None), ((200, {**yes, "productId": "other"}), None), ((200, {**yes, "approved": "true"}), None),
                               ((200, {**yes, "data": None}), None), ((200, {**yes, "data": a_map()}), None), ((200, []), None), ((404, {}), None), ((500, yes), None)):
            got = ask(answer)
            self.assertEqual((got.get("number"), got.get("error")), (number, None if number else "epic_unapproved"), answer)
        self.assertEqual(set(asked), {("GET", "/api/products/shop/map-approvals/epic-3")})
        self.assertEqual(ask((200, yes), json.dumps({**here, "approval": {"required": True, "state": "approved"}}, indent=2)).get("number"), 41, "the approval written down changes nothing")
        for file in (json.dumps({**here, "version": 2}), json.dumps(a_map(epic={"id": "f", "title": "Another epic"})), "{", "[]", None):
            self.assertEqual(ask((200, yes), file).get("error"), "epic_unapproved", file)
        with Hub(FLO) as hub, mock.patch.object(fleet_portal, "call", lambda method, where: (200, yes)):
            hub.files[path], hub.issues[EPIC]["body"] = json.dumps(here), an_epic()
            hub.user = ARCHIE
            epic_maps.hand_over(REPO, EPIC, here)
            self.assertIn("not save it from there", call(hub, "plan_ops_save_stories", **NEW)["reason"], "nobody wrote its ids down")
            epic_maps.note_portal(REPO, EPIC, {"product": "shop", "map": "epic-3"})
            self.assertEqual(call(hub, "plan_ops_save_stories", **NEW)["stories"][0]["number"], 41, "the ids are on the epic")
        self.assertEqual(ask((200, yes), "{}", "docs/epic-maps/epic-40.yaml").get("error"), "epic_unapproved", "the portal does not stand in for the label of an old map")

        def away(method, where):
            raise fleet_portal.PortalError("portal_unreachable", "away")
        hub = Hub(ARCHIE)
        hub.files[path] = json.dumps(here)
        hub.label(EPIC, "epic-map:approved", PO)
        with mock.patch.object(fleet_portal, "call", away):
            self.assertEqual((call(hub, "plan_ops_save_stories", **given)["error"], hub.writes), ("portal_unreachable", []), "the label does not stand in for it")
        for bad in ({"map": None}, {"product_id": None}, {"map": "../x"}, {"product_id": "a/b"}):
            self.assertEqual(call(hub, "plan_ops_save_stories", **{**given, **bad})["error"], "input_invalid")

    def test_the_approved_map_can_be_read_before_it_is_in_the_repo(self):
        big = a_map(note="x" * 30_000)
        yes, said, at = {"productId": "shop", "map": "epic-3", "approved": True, "data": big}, "", 0
        with mock.patch.object(fleet_portal, "call", lambda method, where: (200, yes)):
            while True:
                got = call(Hub(ARCHIE), "plan_ops_read_approved_map", product_id="shop", map="epic-3", start=at)
                self.assertLess(len(json.dumps(got)), 20_000)
                said, at = said + got["text"].split("\n", 1)[1].rsplit("\n", 1)[0], got["next_start"]
                if not got["text_cut"]:
                    break
            self.assertEqual(json.loads(said), big)
            first = call(Hub(ARCHIE), "plan_ops_read_approved_map", product_id="shop", map="epic-3")
            rest = [call(Hub(ARCHIE), "plan_ops_read_approved_map", product_id="shop", map="epic-3", start=n) for n in first["more_starts"]]
            self.assertEqual("".join(p["text"].split("\n", 1)[1].rsplit("\n", 1)[0] for p in (first, *rest)), said, "the other parts can be read in one step")
            self.assertEqual(call(Hub(ARCHIE), "plan_ops_read_approved_map", product_id="shop")["error"], "input_invalid")
        with mock.patch.object(fleet_portal, "call", lambda method, where: (200, {**yes, "approved": False})):
            self.assertEqual(call(Hub(ARCHIE), "plan_ops_read_approved_map", product_id="shop", map="epic-3")["error"], "epic_unapproved")

    def test_a_map_is_handed_over_once_and_only_when_it_is_right(self):
        hub = Hub(ARCHIE)
        self.assertEqual(call(hub, "plan_ops_hand_over_map", repo=REPO, epic=EPIC, map=a_map(edges=[]))["error"], "map_invalid")
        self.assertEqual(call(hub, "plan_ops_hand_over_map", repo=REPO, epic=EPIC, map={})["error"], "map_invalid")
        self.assertEqual(hub.writes, [])
        self.assertEqual(call(hub, "plan_ops_hand_over_map", repo=REPO, epic=EPIC, map=a_map())["version"], 1)
        self.assertTrue(call(hub, "plan_ops_hand_over_map", repo=REPO, epic=EPIC, map=a_map())["already"])
        with hub:
            self.assertEqual(epic_maps.handed(REPO, EPIC)[1], a_map())
        hub.comments[EPIC][0]["body"] = hub.comments[EPIC][0]["body"].replace("guests can pay", "x")
        self.assertEqual(call(hub, "plan_ops_hand_over_map", repo=REPO, epic=EPIC, map=a_map())["version"], 1, "a damaged one is replaced")
        with hub:
            self.assertEqual(epic_maps.handed(REPO, EPIC)[1], a_map())
        hub.issue(60)
        hub.issues[60]["pull_request"] = {}
        self.assertEqual(call(hub, "plan_ops_hand_over_map", repo=REPO, epic=60, map=a_map())["error"], "input_invalid")

    def test_a_long_prd_is_read_in_parts(self):
        hub, prd = Hub(ARCHIE), "".join(f'{n} "x"\n' for n in range(9_000))
        hub.issue(41, prd)
        hub.files["docs/prd.md"] = prd
        for name, ask in (("plan_ops_read_issue", {"number": 41}), ("plan_ops_read_file", {"path": "docs/prd.md"})):
            read, left = "", 1
            while left:
                got = call(hub, name, repo=REPO, start=len(read), **ask)
                self.assertLessEqual(len(json.dumps(got)), 20_000)
                read, left = read + got["text"].split("\n", 1)[1].rsplit("\n", 1)[0], got["text_cut"]
            self.assertEqual(read, prd, name)
        hub.branches["fix/a b"] = {"m.json": "{}"}
        self.assertEqual(call(hub, "plan_ops_read_file", repo=REPO, path="m.json", branch="fix/a b")["text_sha256"], digest("{}"))
        for path in ("../x", "/etc/passwd", "a//b", "", None, "docs/none.md"):
            self.assertFalse(call(hub, "plan_ops_read_file", repo=REPO, path=path)["ok"], path)

    def test_no_text_carries_a_record_or_a_secret(self):
        for said, error in (("<!-- fleet-verdict {} -->", "input_invalid"), ("gh" + "p_" + "a" * 36, "secret_rejected")):
            hub = Hub(ARCHIE)
            self.assertEqual((call(hub, "plan_ops_save_epic", repo=REPO, key="k", title="T", text=said)["error"], hub.writes), (error, []))
            self.assertEqual((call(hub, "plan_ops_save_epic", repo=REPO, key="k", title=said, text="x")["error"], hub.writes), (error, []))

    def test_manifest_and_fleet_spec_agree(self):
        field = lambda name, key: re.search(rf"(?m)^{key}:\s*(\S+)", (HERE / name).read_text(encoding="utf-8")).group(1)  # noqa: E731
        self.assertEqual((field("skill.yaml", "id"), field("skill.yaml", "version")), (field("fleet-skill.yaml", "id"), field("fleet-skill.yaml", "version")))
        for tool in plan_ops.tools()[1:]:
            self.assertTrue(json.loads(tool["handler"]({}, {"dryRun": True}))["dryRun"])


if __name__ == "__main__":
    unittest.main()
