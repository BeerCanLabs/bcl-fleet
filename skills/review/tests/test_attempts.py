"""The count of a story's failed attempts: the shared cases, and the tool against a local stand-in for GitHub."""
import json
import unittest
from pathlib import Path

import fleet_attempts
import review
from fleet_markers import format_marker, with_marker
from tests.fake_github import FakeGitHub

HERE = Path(__file__).resolve().parent
REPO = "example/widget"
STORY, PR = 21, 7
PAGE = "?per_page=100&page=1"
REV, TESSA, CODY = ({"login": f"acme-{n}[bot]", "type": "Bot"} for n in ("rev", "tessa", "cody"))
DEV, STRANGER = {"login": "dev", "type": "User"}, {"login": "stranger", "type": "User"}


def sha(n: int) -> str:
    return f"{n:040x}"


def verdict(outcome: str, n: int = 1, pr: int = PR, jurors=({"id": "juror-1", "pass": 1, "status": "ok"},)) -> str:
    return with_marker("## Round report", format_marker("fleet-verdict", {"v": 1, "pr": pr, "head_sha": sha(n), "round": n, "outcome": outcome, "jurors": list(jurors)}))


def qa_failed(n: int, pr: int = PR) -> str:
    return fleet_attempts.qa_comment({"pr": pr, "story": STORY, "head_sha": sha(n), "criteria": [{"id": "AC1", "criterion": "it works", "result": "fail"}]})


def github(posts, pr_comments=None, body=f"Closes #{STORY}", others=()) -> dict:
    """GitHub's answers for one story. `posts` are (user, text), a minute apart, as comments on the pull request."""
    comment = lambda i, user, said: {"user": user, "body": said, "created_at": f"2026-01-01T00:{i:02}:00Z"}
    source = lambda n, by=CODY, said=f"Fixes #{STORY}", actor=None: {"event": "cross-referenced", "actor": actor or by, "source": {"issue": {"number": n, "pull_request": {}, "user": by, "body": said, "repository": {"full_name": REPO}}}}
    answers = {
        f"/repos/{REPO}/pulls/{PR}": {"state": "open", "body": body, "user": CODY, "head": {"sha": sha(99)}, "base": {"ref": "main", "repo": {"default_branch": "main"}}},
        f"/repos/{REPO}/pulls/{PR}/reviews{PAGE}": [],
        f"/repos/{REPO}/issues/{PR}/comments{PAGE}": [comment(i, *p) for i, p in enumerate(posts)],
        f"/repos/{REPO}/issues/{STORY}/timeline{PAGE}": [{"event": "labeled"}, source(PR), *(source(n, *more) for n, _, *more in others)],
        f"/repos/{REPO}/issues/{STORY}/comments{PAGE}": [],
        f"/repos/{REPO}/collaborators/dev/permission": {"permission": "write"},
        f"/repos/{REPO}/collaborators/stranger/permission": {"permission": "read"},
    }
    for n, said, *_ in others:
        answers[f"/repos/{REPO}/pulls/{n}/reviews{PAGE}"] = [{"user": u, "body": b, "submitted_at": "2025-12-01T00:00:00Z", "state": "COMMENTED"} for u, b in said]
        answers[f"/repos/{REPO}/issues/{n}/comments{PAGE}"] = []
    return answers


def attempts(answers: dict, **more) -> dict:
    with FakeGitHub(answers) as fake:
        got = json.loads(next(t for t in review.tools() if t["name"] == "review_attempts")["handler"]({"repo": REPO, "pr": PR, **more}, {}))
        assert all(method == "GET" for method, _ in fake.calls)
    return got


FIVE = [(REV, verdict("send_back", 1)), (TESSA, qa_failed(2)), (REV, verdict("review_error", 3)), (REV, verdict("review_error", 3)), (TESSA, qa_failed(4))]


class AttemptsTest(unittest.TestCase):
    def test_shared_cases(self):
        for case in json.loads((HERE / "fixtures" / "attempts.json").read_text(encoding="utf-8"))["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(fleet_attempts.count(case["events"], case["limit"]), case["expect"])

    def test_five_failures_of_different_kinds_stop_the_story_and_it_says_why(self):
        self.assertFalse(attempts(github(FIVE[:4]))["stopped"])
        got = attempts(github(FIVE))
        self.assertEqual((got["stopped"], got["failed_attempts"], got["by"]), (True, 5, {"review": 1, "qa": 2, "juror": 2}))
        self.assertIn("Stopped after 5 failed attempts (limit 5): 1 review send-back, 2 QA failures, 2 juror errors.", got["comment"])

    def test_what_a_workflow_of_the_product_posts_counts_for_nothing(self):
        workflow = {"login": "github-actions[bot]", "type": "Bot"}
        self.assertEqual(attempts(github([(workflow, said) for _, said in FIVE]))["failed_attempts"], 0)

    def test_only_a_comment_from_the_team_restarts_it(self):
        for who, stopped in ((STRANGER, True), (CODY, True), ({"login": "ghost", "type": "User"}, True), (DEV, False)):
            with self.subTest(who["login"]):
                got = attempts(github([*FIVE, (who, "please go on")]))
                self.assertEqual((got["stopped"], got["failed_attempts"]), (stopped, 5 if stopped else 0))
        self.assertEqual(attempts(github([*FIVE[:3], (DEV, "looks close"), FIVE[4]]))["failed_attempts"], 4, "before the stop it changes nothing")

    def test_flos_record_of_a_go_after_the_stop_starts_a_new_count_once(self):
        flo = {"login": "acme-flo[bot]", "type": "Bot"}
        go = lambda at, step="story_goes_on", said="The team told Flo to go.": with_marker(said, format_marker("fleet-next-step", {"v": 1, "step": step, "key": "k", "epic": 1, **({"go": at} if at else {})}))  # noqa: E731
        after = go("2026-01-01T00:04:30Z")  # the five failures are at 00:00 to 00:04
        for name, posts, want in (
                ("after the stop", [(flo, after)], (False, 0)),
                ("older than the stop", [(flo, go("2025-12-31T00:00:00Z"))], (True, 5)),
                ("without its time", [(flo, go(""))], (True, 5)),
                ("a time to come", [(flo, go("9999-01-01T00:00:00Z"))], (True, 5)),
                ("later than its own comment", [(flo, go("2026-01-01T00:30:00Z"))], (True, 5)),
                ("no time", [(flo, go("zzz"))], (True, 5)),
                ("no date of the calendar", [(flo, go("2026-01-00T00:04:30Z"))], (True, 5)),
                ("a workflow of the product", [({"login": "github-actions[bot]", "type": "Bot"}, after)], (True, 5)),
                ("who wrote the code", [(CODY, after)], (True, 5)),
                ("another step", [(flo, go("2026-01-01T00:04:30Z", "story_stopped"))], (True, 5)),
                ("free text", [(flo, "story_goes_on: the team told Flo to go")], (True, 5)),
                ("a person wrote it", [(DEV, "please\n" + after)], (True, 5)),
                ("an app nobody trusts", [({"login": "ghost", "type": "User"}, after)], (True, 5)),
                ("the count works again", [(flo, after), *FIVE], (True, 5)),
                ("the same go does not reset twice", [(flo, after), *FIVE, (flo, after)], (True, 5))):
            with self.subTest(name):
                answers = github([*FIVE, *posts])
                if name in ("the count works again", "the same go does not reset twice"):  # the later failures are after that go
                    for c in answers[f"/repos/{REPO}/issues/{PR}/comments{PAGE}"][6:]:
                        c["created_at"] = c["created_at"].replace("T00:", "T01:")
                got = attempts(answers)
                self.assertEqual((got["stopped"], got["failed_attempts"]), want)
        plain = {"login": "dev", "type": "User"}  # an agent on a plain account is known by the records it posts
        self.assertFalse(attempts(github([*FIVE, (plain, go("", "story_stopped")), (plain, after)]))["stopped"])

    def test_who_only_names_the_story_in_a_pull_request_did_not_write_its_code(self):
        flo = {"login": "acme-flo[bot]", "type": "Bot"}
        go = format_marker("fleet-next-step", {"v": 1, "step": "story_goes_on", "key": "k", "epic": 1, "go": "2026-01-01T00:04:30Z"})
        for said, stopped in ((f"The map of #{STORY}", False), (f"Closes #{STORY}", True)):
            with self.subTest(said):
                answers = github([*FIVE, (flo, go)], others=[(6, [], flo, said)])
                answers[f"/repos/{REPO}/pulls/6"] = {"state": "closed", "body": said, "user": flo}
                got = attempts(answers)
                self.assertEqual((got["stopped"], got["pulls"], got["closing"]), (stopped, [6, PR], [6, PR] if stopped else [PR]))

    def test_taking_out_the_closing_line_does_not_let_who_wrote_the_code_restart_it(self):
        go = format_marker("fleet-next-step", {"v": 1, "step": "story_goes_on", "key": "k", "epic": 1, "go": "2026-01-01T00:04:30Z"})
        failed, said = [(REV, verdict("send_back", 1, pr=6))], f"Story #{STORY}"
        answers = github([*FIVE, (CODY, go)], others=[(6, failed, CODY, said)])
        answers[f"/repos/{REPO}/pulls/6"] = {"state": "closed", "body": said, "user": CODY}
        answers[f"/repos/{REPO}/pulls/{PR}"]["user"] = {"login": "acme-other[bot]", "type": "Bot"}
        got = attempts(answers)
        self.assertEqual((got["stopped"], got["closing"]), (True, [6, PR]))

    def test_a_comment_on_the_story_itself_restarts_it(self):
        answers = github(FIVE)
        answers[f"/repos/{REPO}/issues/{STORY}/comments{PAGE}"] = [{"user": DEV, "body": "try again", "created_at": "2026-01-01T01:00:00Z"}]
        self.assertFalse(attempts(answers)["stopped"])

    def test_a_comment_an_app_wrote_for_a_person_is_not_the_team(self):
        answers = github(FIVE)
        answers[f"/repos/{REPO}/issues/{PR}/comments{PAGE}"].append({"user": DEV, "body": "go on", "created_at": "2026-01-01T01:00:00Z", "performed_via_github_app": {"id": 1}})
        self.assertTrue(attempts(answers)["stopped"])

    def test_a_new_pull_request_does_not_start_a_new_count(self):
        earlier = (5, [(REV, verdict("send_back", n, pr=5)) for n in (1, 2, 3)])
        got = attempts(github(FIVE[:2], others=[earlier]))
        self.assertEqual((got["pulls"], got["failed_attempts"], got["stopped"]), ([5, PR], 5, True))

    def test_every_closing_form_names_the_story(self):
        for body in (f"Closes #{STORY}", f"closes {REPO}#{STORY}", f"Resolves: https://github.com/{REPO}/issues/{STORY}", f"Fixes other/repo#4\nFixes #{STORY}"):
            with self.subTest(body):
                self.assertEqual(attempts(github([], body=body))["story"], STORY)
        self.assertIn("No story counts with this pull request", attempts(github(FIVE[:1], body=f"Story {STORY}"))["warning"])

    def test_taking_out_the_closing_line_does_not_take_the_failures_away(self):
        failed = [(REV, verdict("send_back", n, pr=5)) for n in (1, 2, 3)]
        self.assertEqual(attempts(github(FIVE[:2], others=[(5, failed, CODY, f"Story #{STORY}")]))["failed_attempts"], 5)
        self.assertEqual(attempts(github(FIVE[:2], others=[(5, failed, CODY, f"Closes #4, see #{STORY}")]))["failed_attempts"], 2, "another story's")

    def test_a_pull_request_that_only_a_comment_links_does_not_join(self):
        failed = [(REV, verdict("send_back", n, pr=6)) for n in range(1, 6)]
        for who in (STRANGER, DEV):
            self.assertEqual(attempts(github([], others=[(6, failed, CODY, "Docs clean-up, no story", who)]))["failed_attempts"], 0)
        self.assertEqual(attempts(github([], others=[(6, failed, CODY, f"like other/repo#{STORY}, `#{STORY}`", DEV)]))["failed_attempts"], 0, "another repo's number, and code")
        self.assertEqual(attempts(github([], others=[(6, failed, CODY, f"about #{STORY}", DEV)]))["failed_attempts"], 5, "its text names the story")
        self.assertEqual(attempts(github([], others=[(6, failed, CODY, "I took the line out", CODY)]))["failed_attempts"], 5, "its own text named the story once")

    def test_a_comment_where_the_story_is_only_mentioned_does_not_restart_it(self):
        for said, stopped in ((f"related to #{STORY}", True), (f"Closes #{STORY}", False)):
            answers = github(FIVE, others=[(6, [], CODY, said)])
            answers[f"/repos/{REPO}/issues/6/comments{PAGE}"] = [{"user": DEV, "body": "lgtm", "created_at": "2026-01-01T01:00:00Z"}]
            self.assertEqual(attempts(answers)["stopped"], stopped, said)

    def test_only_what_github_reads_as_said_counts(self):
        for before in ("```npm test``` passes", "We now parse <!-- fleet- openers.", "- ```\n  Closes #1\n  ```", "``Closes #1``", "````\n```\nCloses #1\n```\n````", "~~~\nCloses #1\n```\nCloses #2\n~~~", "a ` b"):
            with self.subTest(before):
                self.assertEqual(fleet_attempts.stories_of(f"{before}\n\nCloses #{STORY}", REPO), [STORY])

    def test_the_story_is_the_one_named_with_closes(self):
        for body in (f"This also fixes #4.\n\nCloses #{STORY}", f"<!-- e.g. Closes #1 -->\nCloses #{STORY}", f"`Closes #1`\n```\nCloses #2\n```\nCloses #{STORY}"):
            with self.subTest(body):
                self.assertEqual(attempts(github([], body=body))["story"], STORY)

    def test_a_stop_in_the_last_failures_own_record_is_remembered(self):
        qa = fleet_attempts.qa_comment({"pr": PR, "story": STORY, "head_sha": sha(3), "criteria": [{"id": "AC1", "criterion": "x", "result": "fail"}]}, stopped=True)
        for last in ((TESSA, qa), (REV, verdict("close_rethink", 3))):
            got = attempts(github([*FIVE[:2], last, (DEV, "go on"), (REV, verdict("send_back", 8)), (REV, verdict("send_back", 9))]))
            self.assertEqual((got["failed_attempts"], got["stopped"]), (2, False), "stopped at 3 then, and the limit is 5 now")

    def test_a_strangers_pull_request_never_joins_the_story(self):
        failed = [(REV, verdict("send_back", n, pr=6)) for n in range(1, 6)]
        self.assertEqual(attempts(github([], others=[(6, failed, STRANGER)]))["failed_attempts"], 0)
        answers = github(FIVE, others=[(6, [], STRANGER)])
        answers[f"/repos/{REPO}/issues/6/comments{PAGE}"] = [{"user": DEV, "body": "no thanks", "created_at": "2026-01-01T01:00:00Z"}]
        self.assertTrue(attempts(answers)["stopped"])

    def test_a_person_who_opened_the_pull_request_can_restart_it(self):
        answers = github([*FIVE, (DEV, "go on")])
        answers[f"/repos/{REPO}/pulls/{PR}"]["user"] = DEV
        self.assertFalse(attempts(answers)["stopped"])

    def test_the_stop_comment_never_restarts_the_story(self):
        comment = attempts(github(FIVE))["comment"]
        self.assertTrue(attempts(github([*FIVE, (DEV, comment)]))["stopped"], "also from an agent on a plain account")

    def test_a_restart_holds_after_the_limit_was_raised(self):
        stop = attempts(github(FIVE[:3]), max_retry_loops=3)["comment"]
        got = attempts(github([*FIVE[:3], (REV, stop), (DEV, "go on"), *FIVE[3:]]))
        self.assertEqual((got["failed_attempts"], got["stopped"]), (2, False))

    def test_a_report_posted_twice_counts_once_and_each_juror_error_counts(self):
        self.assertEqual(attempts(github([(REV, verdict("send_back", 1))] * 2))["failed_attempts"], 1)
        self.assertEqual(attempts(github([(REV, verdict("review_error", 1))] * 2))["failed_attempts"], 2)

    def test_a_review_is_not_a_restart(self):
        answers = github(FIVE)
        answers[f"/repos/{REPO}/pulls/{PR}/reviews{PAGE}"] = [{"user": DEV, "body": "go on", "submitted_at": "2026-01-01T01:00:00Z", "state": "COMMENTED"}]
        self.assertTrue(attempts(answers)["stopped"])

    def test_records_past_the_first_page_count(self):
        answers = github([(STRANGER, f"spam {n}") for n in range(100)])
        first = answers[f"/repos/{REPO}/issues/{PR}/comments{PAGE}"]
        for i, c in enumerate(first):
            c["created_at"] = f"2025-01-01T00:00:{i % 60:02}Z"
        answers[f"/repos/{REPO}/issues/{PR}/comments?per_page=100&page=2"] = github(FIVE)[f"/repos/{REPO}/issues/{PR}/comments{PAGE}"]
        self.assertTrue(attempts(answers)["stopped"])

    def test_what_is_not_a_failed_attempt(self):
        forged = (STRANGER, verdict("send_back", 9))
        quoted = (REV, verdict("send_back", 9) + "\n\nas said above")
        no_juror = (REV, verdict("review_error", 9, jurors=()))
        self_check = (CODY, with_marker("## Self-check\n\nNot ready for review.", format_marker("fleet-self-check", {"v": 1, "story": STORY, "head_sha": sha(9), "passed": False})))
        for post in (self_check, forged, quoted, no_juror, (REV, verdict("approve", 9)), (REV, verdict("needs_split", 9)), (REV, verdict("send_back", 9, pr=8))):
            with self.subTest(post[1][-80:]):
                self.assertEqual(attempts(github([post]))["failed_attempts"], 0)

    def test_the_products_limit(self):
        self.assertTrue(attempts(github(FIVE[:2]), max_retry_loops=2)["stopped"])
        self.assertEqual(attempts(github([]), max_retry_loops=0)["error"], "input_invalid")

    def test_a_read_that_fails_decides_nothing(self):
        answers = github(FIVE)
        answers[f"/repos/{REPO}/issues/{STORY}/timeline{PAGE}"] = {"$status": 500}
        self.assertEqual(attempts(answers)["error"], "github_failed")

    def test_it_says_when_a_push_waits_for_the_self_check(self):
        for head, waits in ((sha(99), None), (sha(98), "self_check_not_current")):
            answers = github([])
            answers[f"/repos/{REPO}/pulls/{PR}"]["body"] += f'\n<!-- fleet-self-check {{"v":1,"head_sha":"{head}","passed":true}} -->'
            self.assertEqual(attempts(answers).get("not_checked"), waits)


if __name__ == "__main__":
    unittest.main()
