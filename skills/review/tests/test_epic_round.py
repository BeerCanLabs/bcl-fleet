"""A whole epic round against a GitHub that keeps what is posted."""
import json
import unittest
from unittest import mock

import epic_jurors
import epic_round
import fleet_write
import portal_record
import review
from fleet_epic import hash_epic_text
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
        self.assertRegex(self.answers[COMMENTS][-1]["body"], r"(?s)### Merged findings.*nobody can tell when it is done.*votes: [^\n]*=keep.*kept by: voter-1", "a person has to see what the jury kept")
        got, factory = self.round(juror())
        self.assertEqual((got["outcome"], factory.started), ("epic_held", []))
        self.answers[COMMENTS].append({"id": 99, "user": DEV, "body": "go on", "created_at": "2026-03-01T00:00:00Z"})
        self.assertEqual(self.round(juror())[0]["outcome"], "pass_to_approval", "a person started it again")

    def test_a_blocker_found_late_in_a_failed_round_is_checked_in_the_next(self):
        self.assertEqual(self.round(juror([BUG]))[0]["outcome"], "send_back")
        self.edit("Only new orders.", "Orders and returns.")
        for n in (2, 3):
            found = juror([LATE, BUG])
            got, _ = self.round(lambda prompt, model, k: (0, "no ballot") if "MERGED LIST" in prompt else found(prompt, model, k))
            self.assertEqual((got["outcome"], got["failed_attempts"]), ("review_error", n), got)
        got, factory = self.round(juror())
        for said in (LATE["finding"], BUG["finding"]):
            self.assertEqual(factory.started[0]["prompt"].count(said), 1, said)

    def test_a_late_blocker_of_the_last_attempt_is_not_lost_when_that_round_fails(self):
        for n in range(1, 5):
            self.assertEqual(self.round(juror([BUG]))[0]["failed_attempts"], n)
            self.edit("## Scope\n\n", f"## Scope\n\n{n} ")
        found = juror([LATE])
        got, _ = self.round(lambda prompt, model, k: (0, "no ballot") if "MERGED LIST" in prompt else found(prompt, model, k))
        self.assertEqual((got["outcome"], got["failed_attempts"]), ("review_error", 5), got)
        self.assertEqual(self.round(juror())[0]["outcome"], "epic_held")
        self.answers[COMMENTS].append({"id": 99, "user": DEV, "body": "go on", "created_at": "2026-03-01T00:00:00Z"})
        _, factory = self.round(juror())
        self.assertIn(LATE["finding"], factory.started[0]["prompt"])

    def test_after_a_late_blocker_in_a_failed_round_the_next_reviews_everything(self):
        """Whatever made the round fail, however much was found, and also when the epic needs most of the runs a juror may have."""
        filler, start = "slice text " + "y" * 80 + "\n", dict(self.answers)
        many = [{**LATE, "finding": f"blocker number {n} " + "<" * 300, "rule": "r" * 2_000} for n in range(18)]
        sections = "".join(f"\n\n## Part {n} {'long name ' * 4}\n\ntext" for n in range(60))
        junk = lambda some: lambda prompt, model, k: (0, "junk") if some in prompt else (0, {"findings": found})  # noqa: E731
        for lines, more, found, fails in ((0, "", many, "juror-2"), (640, "", many, "juror-2"), (320, "", [LATE], "part 2 of"), (0, sections, [{**LATE, "section": f"Part {n} {'long name ' * 4}".strip()} for n in range(60)], "juror-2"),
                                          (0, f"\n\n## {'<' * 600}\n\ntext", [{**LATE, "section": "<" * 600}], "juror-2"), (0, "", [LATE, {"severity": "nit", "section": "Outcome", "finding": "a nit on what did not change"}], ""), (0, "", [LATE], None)):
            self.answers, self.posts = dict(start), 0
            self.edit("## Slices\n\n", "## Slices\n\n" + filler * lines)
            self.answers[ISSUE] = {**self.answers[ISSUE], "body": self.answers[ISSUE]["body"] + more}
            self.assertEqual(self.round(juror([BUG]))[0]["outcome"], "send_back")
            self.edit("Only new orders.", "Orders and returns.")
            if fails is None:
                with mock.patch.object(epic_jurors, "_sha_now", lambda *a: None):
                    got, _ = self.round(juror(found))
            else:
                got, _ = self.round(junk(fails) if fails else juror(found))
            self.assertEqual(got["outcome"], "review_error", got)
            carry = parse_epic_verdict(self.answers[COMMENTS][-1]["body"])["carry"]
            self.assertEqual((carry["everything"], [k["finding"] for k in carry["kept"]]), (True, [BUG["finding"]]))
            before = list(self.answers[COMMENTS])
            got, factory = self.round(juror([{"severity": "nit", "section": "Outcome", "finding": "a nit"}]))
            self.assertEqual((got["outcome"], all("review everything again" in s["prompt"] for s in factory.started)), ("pass_to_approval", True), "nothing is out of scope, and nothing is too long")
            self.assertNotIn("everything", parse_epic_verdict(self.answers[COMMENTS][-1]["body"])["carry"], "a round that gave a verdict ends it")
            self.answers[COMMENTS] = before
            self.assertEqual(self.round(juror([{**LATE, "section": found[0]["section"]}]))[0]["outcome"], "send_back", "found again it goes back to Archie")

    def test_a_changed_map_puts_every_section_in_question(self):
        path = f"/repos/{REPO}/contents/docs/epic-maps/epic-{EPIC}.json?ref=main"
        self.answers[path] = {"content": "e30="}
        self.round(juror())
        self.answers[path] = {"content": "e30K"}
        got, factory = self.round(juror())
        self.assertEqual(got["round"], 2)
        self.assertRegex(factory.started[0]["prompt"], r"(?s)CHANGED SECTIONS.{0,80}\nHeader\nOutcome\nScope\nSlices\n")

    def test_a_text_that_only_moved_is_read_again(self):
        self.round(juror())
        self.answers[ISSUE] = {**self.answers[ISSUE], "body": "---\noutcome: orders ship on time\n---\n\n## Slices\n\nOne.\n\n## Scope\n\nOnly new orders.\n"}
        _, factory = self.round(juror())
        self.assertRegex(factory.started[0]["prompt"], r"(?s)CHANGED SECTIONS.{0,80}\nHeader\nOutcome\nSlices\nScope\n")

    def test_a_question_for_the_owner_is_shown_until_its_section_changes(self):
        ask = {"severity": "owner-decision", "section": "Slices", "finding": "who pays?"}
        self.assertEqual(self.round(juror([BUG, ask]))[0]["open_questions"][0]["finding"], "who pays?")
        self.edit("Only new orders.", "Orders.")
        got, _ = self.round(juror())
        self.assertEqual((got["outcome"], len(got["open_questions"])), ("pass_to_approval", 1))
        self.assertIn("who pays?", self.answers[COMMENTS][-1]["body"].split("<!-- fleet-")[0])
        self.edit("One.", "One, paid by us.")
        self.assertEqual(self.round(juror())[0]["open_questions"], [])

    def test_a_new_map_alone_answers_no_question(self):
        self.round(juror([{"severity": "owner-decision", "section": "Slices", "finding": "who pays?"}]))
        self.answers[f"/repos/{REPO}/contents/docs/epic-maps/epic-{EPIC}.json?ref=main"] = {"content": "e30="}
        self.assertEqual(len(self.round(juror())[0]["open_questions"]), 1)

    def test_a_failed_read_before_posting_is_tried_again(self):
        real, reads = fleet_write.read_all, []

        def flaky(path, *more):
            reads.append(1)
            if len(reads) < 3:
                raise GateReadError("github_unreachable", "away")
            return real(path, *more)
        with mock.patch.object(fleet_write, "read_all", flaky), mock.patch.object(fleet_write.time, "sleep"):
            self.assertEqual((self.round(juror())[0]["posted"], self.posts), (True, 1))

    def test_a_failed_read_at_the_end_loses_no_paid_round(self):
        real, reads = epic_jurors._text_now, []

        def flaky(*args):
            reads.append(1)
            if len(reads) in (3, 4):
                raise GateReadError("github_unreachable", "away")
            return real(*args)
        with mock.patch.object(epic_jurors, "_text_now", flaky), mock.patch.object(epic_round.time, "sleep"):
            self.assertTrue(self.round(juror())[0]["posted"])

    def test_an_epic_closed_meanwhile_gets_no_verdict(self):
        real = epic_jurors.run

        def then_closed(*args, **more):
            got = real(*args, **more)
            self.answers[ISSUE] = {**self.answers[ISSUE], "state": "closed"}
            return got
        with mock.patch.object(epic_jurors, "run", then_closed):
            self.assertEqual((self.round(juror())[0]["outcome"], self.posts), ("epic_not_open", 0))

    def test_two_runs_at_once_give_one_verdict(self):
        real = epic_jurors.run
        for mine, other, said, posts in (([], "send_back", "send_back", 0), ([BUG], "send_back", "send_back", 0), ([], "pass_to_approval", "pass_to_approval", 0), ([BUG], "pass_to_approval", "send_back", 1)):
            self.setUp()

            def then_another(*args, **more):
                got = real(*args, **more)
                if len(self.answers[COMMENTS]) == 0:
                    self.answers[COMMENTS].append({"id": 50, "user": REV, "body": record(other), "created_at": "2026-02-01T00:00:00Z"})  # noqa: B023
                return got
            with mock.patch.object(epic_jurors, "run", then_another):
                got, _ = self.round(juror(mine))
            self.assertEqual((got["outcome"], self.posts), (said, posts), (mine, other))

    def test_a_pass_that_came_a_moment_later_does_not_hide_a_send_back(self):
        self.answers = github([(REV, record("send_back")), (REV, record("pass_to_approval"))])
        got, factory = self.round(juror())
        self.assertEqual((got["outcome"], got["already_reviewed"], factory.started), ("send_back", True, []))
        with FakeGitHub(self.answers, {"FLEET_REVIEWER_LOGIN": REV["login"]}):
            self.assertEqual(portal_record._posted_record(REPO, EPIC)[0]["outcome"], "send_back", "the portal gets the same")
        self.answers = github([(REV, record("send_back")), (REV, record("pass_to_approval", n=2))])
        self.assertEqual(self.round(juror())[0]["outcome"], "pass_to_approval", "a later round is a later round")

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
            got, _ = self.round(juror())
            self.assertEqual((got["outcome"], got["posted"], self.posts), ("text_changed", False, 0))

    def test_the_portal_gets_the_round_and_may_be_away(self):
        with mock.patch.object(portal_record, "record", lambda *a: {"outcome": "pass_to_approval", "text_sha256": hash_epic_text(TEXT)}):
            self.assertTrue(self.round(juror(), product_id="shop")[0]["recorded"])
        with mock.patch.object(portal_record, "record", lambda *a: {"outcome": "send_back", "text_sha256": hash_epic_text(TEXT)}):
            self.assertFalse(self.round(juror(), product_id="shop")[0]["recorded"], "the portal got another round")

        def away(*args):
            raise GateReadError("portal_unreachable", "away")
        with mock.patch.object(portal_record, "record", away):
            got, factory = self.round(juror(), product_id="shop")
        self.assertEqual((got["ok"], got["recorded"], factory.started), (True, False, []), "a second call only records")


if __name__ == "__main__":
    unittest.main()
