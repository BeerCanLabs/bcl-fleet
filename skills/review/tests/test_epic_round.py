"""A whole epic round against a GitHub that keeps what is posted."""
import json
import unittest
from unittest import mock

import epic_jurors
import fleet_write
import portal_record
import review
from fleet_github import GateReadError
from fleet_markers import parse_epic_verdict
from tests.fake_factory import FakeFactory
from tests.fake_github import FakeGitHub
from tests.test_attempts import DEV, PAGE, REPO, REV
from tests.test_epic_jurors import BUG, EPIC, TEXT, github, record
from tests.test_round import juror

COMMENTS, ISSUE = f"/repos/{REPO}/issues/{EPIC}/comments{PAGE}", f"/repos/{REPO}/issues/{EPIC}"
LATE = {"severity": "blocker", "section": "Outcome", "finding": "nobody can tell when it is done"}


class EpicRoundTest(unittest.TestCase):
    def setUp(self):
        self.answers, self.posts = github(), 0

    def round(self, answer, **more):
        def send(method, path, body, org=""):
            self.posts += 1
            made = {"id": self.posts, "user": REV, "body": body["body"], "created_at": f"2026-02-01T00:{self.posts:02}:00Z", "html_url": "https://github.example/c"}
            self.answers[COMMENTS] = [*self.answers[COMMENTS], made]
            return 201, made
        with FakeGitHub(self.answers, {"FLEET_REVIEWER_LOGIN": REV["login"]}), FakeFactory(answer) as factory, mock.patch.object(fleet_write, "send", send):
            got = json.loads(next(t for t in review.tools() if t["name"] == "review_run_epic_round")["handler"]({"repo": REPO, "epic": EPIC, **more}, {}))
        return got, factory

    def edit(self, old, new):
        self.answers[ISSUE] = {**self.answers[ISSUE], "body": self.answers[ISSUE]["body"].replace(old, new)}

    def test_a_clean_round_passes_once(self):
        got, factory = self.round(juror())
        self.assertEqual((got["outcome"], got["posted"], len(factory.started), got["recorded"]), ("pass_to_approval", True, 3, False), got)
        got, factory = self.round(juror())
        self.assertEqual((got["already_reviewed"], factory.started, self.posts), (True, [], 1))

    def test_the_next_round_checks_the_fix_and_only_what_changed(self):
        self.assertEqual(self.round(juror([BUG]))[0]["outcome"], "send_back")
        self.edit("Only new orders.", "Orders and returns.")
        got, factory = self.round(juror())
        prompt = factory.started[0]["prompt"]
        self.assertEqual((got["outcome"], got["round"], got["failed_attempts"]), ("pass_to_approval", 2, 1), got)
        self.assertIn("returns are missing", prompt)
        self.assertRegex(prompt, r"(?s)CHANGED SECTIONS.{0,80}\nScope\n[^\n]*END")

    def test_a_blocker_found_late_goes_back_to_archie_until_the_limit(self):
        for n in range(1, 5):
            got, _ = self.round(juror([BUG if n == 1 else LATE]))
            self.assertEqual((got["outcome"], got["failed_attempts"]), ("send_back", n), got)
            self.edit("## Slices\n\n", f"## Slices\n\n{n} ")
        self.assertEqual(got["kept"][0]["finding"], LATE["finding"])
        # Named again it is a finding of the last round, so the jury votes on it like on any other.
        self.answers[COMMENTS][-1]["body"] = self.answers[COMMENTS][-1]["body"].replace(LATE["finding"], "something else").replace('"section":"Outcome"', '"section":"Slices"')
        before = list(self.answers[COMMENTS])
        got, factory = self.round(juror([LATE], "drop"))
        self.assertEqual((got["outcome"], len(factory.started)), ("pass_to_approval", 6), "on the last attempt only the jury can hold the epic")
        self.answers[COMMENTS] = before
        self.assertEqual(self.round(juror([LATE]))[0]["outcome"], "needs_human")
        got, factory = self.round(juror())
        self.assertEqual((got["outcome"], factory.started), ("epic_held", []))
        self.answers[COMMENTS].append({"id": 99, "user": DEV, "body": "go on", "created_at": "2026-03-01T00:00:00Z"})
        self.assertEqual(self.round(juror())[0]["outcome"], "pass_to_approval", "a person started it again")

    def test_a_changed_map_puts_every_section_in_question(self):
        path = f"/repos/{REPO}/contents/docs/epic-maps/epic-{EPIC}.json?ref=main"
        self.answers[path] = {"content": "e30="}
        self.round(juror())
        self.answers[path] = {"content": "e30K"}
        got, factory = self.round(juror())
        self.assertEqual(got["round"], 2)
        self.assertRegex(factory.started[0]["prompt"], r"(?s)CHANGED SECTIONS.{0,80}\nHeader\nOutcome\nScope\nSlices\n")

    def test_a_failed_round_forgets_nothing(self):
        self.round(juror([BUG]))
        self.edit("Only new orders.", "Orders.")
        self.assertEqual(self.round(lambda p, m, n: (0, "no idea"))[0]["outcome"], "review_error")
        carry = parse_epic_verdict(self.answers[COMMENTS][-1]["body"])["carry"]
        self.assertEqual((carry["kept"][0]["finding"], bool(carry["sections"])), (BUG["finding"], True))
        got, factory = self.round(juror())
        self.assertIn("returns are missing", factory.started[0]["prompt"])

    def test_a_report_from_before_this_tool_is_read(self):
        self.answers = github([(REV, record("send_back", "other text"))])
        got, factory = self.round(juror())
        self.assertEqual((got["outcome"], got["round"]), ("pass_to_approval", 2))
        self.answers = github([(REV, record("pass_to_approval"))])
        self.assertTrue(self.round(juror())[0]["already_reviewed"])

    def test_text_that_changes_meanwhile_voids_the_round(self):
        real = epic_jurors.run

        def then_edited(*args, **more):
            got = real(*args, **more)
            self.edit("One.", "Two.")
            return got
        with mock.patch.object(epic_jurors, "run", then_edited):
            self.assertEqual((self.round(juror())[0]["error"], self.posts), ("text_changed", 0))

    def test_the_portal_gets_the_round_and_may_be_away(self):
        with mock.patch.object(portal_record, "record", lambda *a: {"recorded": True}):
            self.assertTrue(self.round(juror(), product_id="shop")[0]["recorded"])

        def away(*args):
            raise GateReadError("portal_unreachable", "away")
        with mock.patch.object(portal_record, "record", away):
            got, factory = self.round(juror(), product_id="shop")
        self.assertEqual((got["ok"], got["recorded"], factory.started), (True, False, []), "a second call only records")


if __name__ == "__main__":
    unittest.main()
