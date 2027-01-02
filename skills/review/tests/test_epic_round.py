"""A whole epic round against a GitHub that keeps what is posted."""
import base64
import hashlib
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

import epic_jurors
import epic_round
import fleet_write
import portal_record
import review
from fleet_epic import hash_epic_text
from fleet_github import GateReadError
from fleet_markers import format_marker, parse_epic_verdict
from tests.fake_factory import FakeFactory
from tests.fake_github import FakeGitHub
from tests.test_attempts import DEV, PAGE, REPO, REV, STRANGER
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
        with FakeGitHub(self.answers, {"SDLC_REVIEWER_LOGIN": REV["login"]}), FakeFactory(answer) as factory, mock.patch.object(fleet_write, "send", send):
            got = json.loads(next(t for t in review.tools() if t["name"] == "review_run_epic_round")["handler"]({"repo": REPO, "epic": EPIC, **more}, {}))
        return got, factory

    def edit(self, old, new):
        self.answers[ISSUE] = {**self.answers[ISSUE], "body": self.answers[ISSUE]["body"].replace(old, new)}

    def test_a_clean_round_passes_once(self):
        got, factory = self.round(juror())
        self.assertEqual((got["outcome"], got["posted"], len(factory.started), got["recorded"]), ("pass_to_approval", True, 3, False), got)
        said, event = got["wake_flow"], json.loads(got["wake_flow"][got["wake_flow"].index("{"):])
        self.assertIn(f"epic #{EPIC} of {REPO}: pass_to_approval", said)
        self.assertEqual((event["type"], event["repo"], event["epic"], event["payload"]), ("epic-review-outcome", REPO, EPIC, {"outcome": "pass_to_approval"}))
        got, factory = self.round(juror())
        self.assertEqual((got["already_reviewed"], factory.started, self.posts), (True, [], 1))

    def test_a_round_needs_no_file_that_is_loaded_while_it_runs(self):
        # The factory forgets the skill's modules and takes its folder off the path once the skill is loaded.
        folder = Path(review.__file__).resolve().parent
        own = {p.stem for p in folder.glob("*.py")}
        path = [p for p in sys.path if p and Path(p).resolve() != folder]
        with mock.patch.object(sys, "path", path), mock.patch.dict(sys.modules):
            for name in own:
                sys.modules.pop(name, None)
            got, _ = self.round(juror([BUG]))
            self.assertEqual((got["outcome"], got["posted"]), ("send_back", True), got)
            self.edit("Only new orders.", "Orders and returns.")
            got, _ = self.round(juror([BUG]))  # it comes back, so it gets a vote of its own
            self.assertEqual(got["posted"], True, got)

    def test_a_model_that_failed_in_pass_1_is_asked_last_in_pass_2(self):
        got, factory = self.round(lambda prompt, model, n: (0, None) if model == "model-c" else juror([BUG])(prompt, model, n))
        self.assertEqual((got["outcome"], len(factory.started), [s["model"] for s in factory.started].count("model-c")), ("send_back", 7, 1), got)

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
        self.assertTrue(got["kept"][0]["finding"].endswith(LATE["finding"]), "found again it has an instruction first")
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

    def approve(self, words="", portal=True, sha=None, by="acme-flow[bot]"):
        """Flo's records on the epic, as her tools write them. `words` stand in the map itself, below her own."""
        said = json.dumps({"kind": "epic-map", "approval": {"required": True, "state": "proposed"}})
        self.answers[f"/repos/{REPO}/contents/docs/epic-maps/epic-{EPIC}.json?ref=main"] = {"content": base64.b64encode(said.encode()).decode()}
        flo = {"login": by, "type": "Bot"}
        how = "The team approved it in the Product Portal as `epic-1`, so nobody has to approve it again." if portal else "When Rev's review of the epic is clean, a person of the product team approves the map."
        for n, body in enumerate(("The map.\n\n" + format_marker("fleet-epic-map", {"v": 1, "epic": EPIC, "portal": {"product": "shop", "map": "epic-1"}}),
                                  f"The epic map on main. {how}\n\n{words}\n\n" + format_marker("fleet-epic-map-shown", {"v": 1, "epic": EPIC, "sha256": sha or hashlib.sha256(said.encode()).hexdigest()}))):
            self.answers[COMMENTS] = [*self.answers[COMMENTS], {"id": 900 + n, "user": flo, "body": body, "created_at": f"2026-01-0{n + 1}T00:00:00Z"}]

    def test_the_jurors_do_not_see_story_numbers_a_map_was_drawn_with(self):
        # A map is drawn before its stories have issues. Three jurors held an epic over "#1, #2" in the map and "#3, #4" in the epic, which nobody can change.
        told = json.dumps({"template": "epic-map-v3", "stories": ["#901"], "demos": [{"id": "d1", "name": "See the chores", "stories": ["#901", "#902"]}, "odd"]})
        shown = json.loads(epic_round._as_approved(told))
        self.assertEqual((shown.get("stories"), shown["demos"]), (None, [{"id": "d1", "name": "See the chores"}, "odd"]))
        self.assertEqual([json.loads(epic_round._as_approved(odd)) for odd in ('{"demos": 3}', "[1]")], [{"demos": 3, "approval": {"state": "approved"}}, [1]])
        given = {"map_approved": True, "round": 1, "sections": ["Stories"], "part": (1, 1), "pieces": [{"file": "Stories", "map": False, "text": "- #3"}], "voter_list": []}
        for said in (epic_jurors.review_prompt("juror-1", given), epic_jurors.vote_prompt("voter-1", given)):
            self.assertIn("those in the epic are the right ones", said)

    def test_an_epic_sent_back_when_jurors_still_saw_the_numbers_is_reviewed_anew(self):
        self.approve()
        got, _ = self.round(juror([{**BUG, "severity": "blocker"}]))
        self.assertEqual(got["outcome"], "send_back", got)
        again, _ = self.round(juror([]))
        self.assertTrue(again.get("already_reviewed"), again)
        body = self.answers[COMMENTS][-1]["body"]
        self.assertIn(',"map_numbers":"hidden"', body)
        self.answers[COMMENTS][-1]["body"] = body.replace(',"map_numbers":"hidden"', "")
        got, _ = self.round(juror([]))
        self.assertEqual((got["outcome"], got.get("already_reviewed")), ("pass_to_approval", None))

    def test_only_a_map_the_team_approved_is_softened_and_shown_as_approved(self):
        self.edit("## Scope", "## Signatures (epic version 1)\n\nNone.\n\n## Epic map\n\nThe map.\n\n## Scope")
        start = dict(self.answers)
        found = [{"severity": "bug", "section": s, "finding": f"about {s}"} for s in ("Epic map", "Signatures (epic version 1)")]
        lie = "The team approved it in the Product Portal as `epic-1`"
        for how, outcome in (({}, "pass_to_approval"), ({"portal": False, "words": lie}, "send_back"), ({"sha": "0" * 64}, "send_back"), ({"by": "github-actions[bot]"}, "send_back")):
            with self.subTest(how):
                self.answers, self.posts = dict(start), 0
                self.approve(**how)
                got, factory = self.round(juror(found))
                self.assertEqual(got["outcome"], outcome, got)
                self.assertEqual('"state": "approved"' in factory.started[0]["prompt"], outcome != "send_back")
                got, _ = self.round(juror([*found, {**BUG, "severity": "blocker"}]))
                self.assertTrue(got["already_reviewed"])

    def test_a_verdict_from_before_the_approval_was_asked_for_is_held_again_in_full(self):
        self.edit("## Scope", "## Epic map\n\nThe map.\n\n## Scope")
        for approved in (True, False):
            with self.subTest(approved):
                before = dict(self.answers)
                self.assertEqual(self.round(juror([BUG]))[0]["outcome"], "send_back")
                self.answers[COMMENTS][-1]["body"] = self.answers[COMMENTS][-1]["body"].replace(',"map_approved":false', "")
                if approved:
                    self.approve()
                    self.answers[COMMENTS][0]["body"] = self.answers[COMMENTS][0]["body"].replace(hashlib.sha256(b"").hexdigest(), hashlib.sha256(base64.b64decode(self.answers[f"/repos/{REPO}/contents/docs/epic-maps/epic-{EPIC}.json?ref=main"]["content"])).hexdigest())
                got, _ = self.round(juror([{"severity": "bug", "section": "Epic map", "finding": "again"}, {"severity": "nit", "section": "Slices", "finding": "new"}]))
                self.assertEqual((got["outcome"], got["round"]), ("pass_to_approval" if approved else "send_back", 2), got)
                self.answers, self.posts = before, 0

    def test_the_team_can_say_that_the_map_stays(self):
        self.edit("## Scope", "## Epic map\n\nThe map.\n\n## Scope")
        self.approve()
        block = juror([{"severity": "blocker", "section": "Epic map", "finding": "no demo shows it"}])
        self.assertEqual(self.round(block)[0]["outcome"], "send_back")
        self.answers[COMMENTS].append({"id": 98, "user": STRANGER, "body": "The map stays", "created_at": "2026-03-01T00:00:00Z"})
        self.assertTrue(self.round(block)[0]["already_reviewed"], "only the team decides that")
        self.answers[COMMENTS].append({"id": 99, "user": DEV, "body": "The map stays.", "created_at": "2026-03-01T00:01:00Z"})
        got, factory = self.round(block)
        self.assertEqual((got["outcome"], len(factory.started)), ("pass_to_approval", 3), got)

    def test_the_teams_answer_outlives_a_failed_round_and_is_for_that_map_only(self):
        self.edit("## Scope", "## Epic map\n\nThe map.\n\n## Scope")
        self.approve()
        shown = {**self.answers[COMMENTS][-1], "created_at": "2026-01-31T00:01:00Z"}
        block = juror([{"severity": "blocker", "section": "Epic map", "finding": "no demo shows it"}])
        self.round(block)
        start = list(self.answers[COMMENTS])
        say = lambda words: self.answers.update({COMMENTS: [*start, {"id": 99, "user": DEV, "body": words, "created_at": "2026-02-01T00:00:30Z"}]})  # noqa: E731
        start[-1]["created_at"] = "2026-01-31T00:00:00Z"
        for words in ("The map stays wrong until demo two is changed.", "> the map stays"):
            say(words)
            self.assertTrue(self.round(block)[0]["already_reviewed"], words)
        say("The map stays as it is")
        self.assertEqual(self.round(lambda p, m, n: (0, "junk"))[0]["outcome"], "review_error")
        self.assertEqual(self.round(block)[0]["outcome"], "pass_to_approval")
        say("The map stays")
        self.answers[COMMENTS].append({**shown, "created_at": "2026-02-02T00:00:00Z"})
        self.assertTrue(self.round(block)[0]["already_reviewed"], "a map shown later needs its own answer")
        say("The map stays")
        self.answers[COMMENTS].append({**shown, "user": {"login": "github-actions[bot]", "type": "Bot"}, "created_at": "2026-02-02T00:00:00Z"})
        self.assertEqual(self.round(block)[0]["outcome"], "pass_to_approval", "a workflow shows no map")

    def test_a_new_note_on_the_map_is_written_down_in_a_later_round(self):
        self.edit("## Scope", "## Epic map\n\nThe map.\n\n## Scope")
        self.approve()
        self.round(juror([BUG]))
        self.edit("Only new orders.", "Orders and returns.")
        self.assertEqual(self.round(juror([{"severity": "bug", "section": "Epic map", "finding": "a new thought"}]))[0]["outcome"], "pass_to_approval")
        self.assertIn("nit section Epic map — a new thought", self.answers[COMMENTS][-1]["body"])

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
        with FakeGitHub(self.answers, {"SDLC_REVIEWER_LOGIN": REV["login"]}):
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
