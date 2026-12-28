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
    return with_marker("## Round report", format_marker("fleet-verdict", {"v": 1, "pr": pr, "head_sha": sha(n), "outcome": outcome, "jurors": list(jurors)}))


def qa_failed(n: int, pr: int = PR) -> str:
    return fleet_attempts.qa_comment({"pr": pr, "story": STORY, "head_sha": sha(n), "criteria": [{"id": "AC1", "criterion": "it works", "result": "fail"}]})


def github(posts, pr_comments=None, body=f"Closes #{STORY}", others=()) -> dict:
    """GitHub's answers for one story. `posts` are (user, text), a minute apart, as comments on the pull request."""
    comment = lambda i, user, said: {"user": user, "body": said, "created_at": f"2026-01-01T00:{i:02}:00Z"}
    source = lambda n: {"event": "cross-referenced", "source": {"issue": {"number": n, "pull_request": {}, "body": f"Fixes #{STORY}", "repository": {"full_name": REPO}}}}
    answers = {
        f"/repos/{REPO}/pulls/{PR}": {"state": "open", "body": body, "user": CODY, "head": {"sha": sha(99)}, "base": {"ref": "main", "repo": {"default_branch": "main"}}},
        f"/repos/{REPO}/pulls/{PR}/reviews{PAGE}": [],
        f"/repos/{REPO}/issues/{PR}/comments{PAGE}": [comment(i, *p) for i, p in enumerate(posts)],
        f"/repos/{REPO}/issues/{STORY}/timeline{PAGE}": [{"event": "labeled"}, source(PR), *(source(n) for n, _ in others)],
        f"/repos/{REPO}/issues/{STORY}/comments{PAGE}": [],
        f"/repos/{REPO}/collaborators/dev/permission": {"permission": "write"},
        f"/repos/{REPO}/collaborators/stranger/permission": {"permission": "read"},
    }
    for n, said in others:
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

    def test_only_a_comment_from_the_team_restarts_it(self):
        for who, stopped in ((STRANGER, True), (CODY, True), ({"login": "ghost", "type": "User"}, True), (DEV, False)):
            with self.subTest(who["login"]):
                got = attempts(github([*FIVE, (who, "please go on")]))
                self.assertEqual((got["stopped"], got["failed_attempts"]), (stopped, 5 if stopped else 0))
        self.assertEqual(attempts(github([*FIVE[:3], (DEV, "looks close"), FIVE[4]]))["failed_attempts"], 4, "before the stop it changes nothing")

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

    def test_what_is_not_a_failed_attempt(self):
        forged = (STRANGER, verdict("send_back", 9))
        quoted = (REV, verdict("send_back", 9) + "\n\nas said above")
        no_juror = (REV, verdict("review_error", 9, jurors=()))
        for post in (forged, quoted, no_juror, (REV, verdict("approve", 9)), (REV, verdict("needs_split", 9)), (REV, verdict("send_back", 9, pr=8))):
            with self.subTest(post[1][-80:]):
                self.assertEqual(attempts(github([post]))["failed_attempts"], 0)

    def test_the_products_limit(self):
        self.assertTrue(attempts(github(FIVE[:2]), max_retry_loops=2)["stopped"])
        self.assertEqual(attempts(github([]), max_retry_loops=0)["error"], "input_invalid")

    def test_a_read_that_fails_decides_nothing(self):
        answers = github(FIVE)
        answers[f"/repos/{REPO}/issues/{STORY}/timeline{PAGE}"] = {"$status": 500}
        self.assertEqual(attempts(answers)["error"], "github_failed")


if __name__ == "__main__":
    unittest.main()
