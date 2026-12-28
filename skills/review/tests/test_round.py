"""A whole review round against stand-ins for GitHub, which keeps what is posted, and for the factory's helper runs."""
import json
import re
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

import fleet_write
import review
import review_round
from fleet_markers import parse_verdict
from tests.fake_factory import FakeFactory
from tests.fake_github import FakeGitHub
from tests.test_attempts import PAGE, PR, REPO, REV, STRANGER, verdict
from tests.test_jurors import BEFORE, HEAD, repo

BUG = {"severity": "bug", "file": "src/a.py", "line": 5, "finding": "five is wrong"}
COMMENTS, REVIEWS = f"/repos/{REPO}/issues/{PR}/comments", f"/repos/{REPO}/pulls/{PR}/reviews"


class Live(FakeGitHub):
    """Keeps what is posted, so the next read shows it. `lose` drops the answers to that many writes after they happened."""

    def __init__(self, answers, lose=0, drop=0, refuse=None):
        super().__init__(answers, {"FLEET_REVIEWER_LOGIN": REV["login"]})
        self.used = False
        self.writes, self.lose, self.drop, self.refuse = [], lose, drop, refuse
        self.real = fleet_write.send

    def __enter__(self):
        if self.used:  # a second call meets the same GitHub
            self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.server.RequestHandlerClass)
            self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.used = True
        return super().__enter__()

    def send(self, method, path, body):
        self.writes.append((method, path.rsplit("/", 1)[-1], body))
        if self.refuse and path.endswith(self.refuse[0]):
            return self.refuse[1], {}
        if self.drop:
            self.drop -= 1
            raise fleet_write.WriteLost("GitHub gave no usable answer")
        n, at = len(self.writes), f"2026-01-02T00:{len(self.writes):02}:00Z"
        if path == REVIEWS:
            made = {"id": n, "user": REV, "state": "APPROVED", "commit_id": body["commit_id"], "body": body["body"], "submitted_at": at}
        else:
            made = {"id": n, "user": REV, "body": body["body"], "created_at": at, "updated_at": at, "html_url": f"https://github.example/{n}"}
        self.answers[path + PAGE] = [*self.answers[path + PAGE], made]
        if self.lose:
            self.lose -= 1
            raise fleet_write.WriteLost("GitHub gave no usable answer")
        return 201, made


def juror(findings=(), vote="keep"):
    def reply(prompt, model, n):
        if "MERGED LIST" in prompt:
            return 0, {"votes": [{"finding_id": i, "vote": vote} for i in dict.fromkeys(re.findall(r'"id": "([^"]+)"', prompt))]}
        return 0, {"findings": list(findings)}
    return reply


def run(live, answer, **more):
    with live, FakeFactory(answer) as factory, mock.patch.object(review_round, "send", live.send), mock.patch.object(fleet_write, "send", live.send):
        got = json.loads(next(t for t in review.tools() if t["name"] == "review_run_round")["handler"]({"repo": REPO, "pr": PR, **more}, {}))
    return got, factory


def kinds(live):
    return [w[1] for w in live.writes]


class RoundTest(unittest.TestCase):
    def test_a_clean_round_approves_the_commit_and_posts_the_report(self):
        live = Live(repo())
        got, factory = run(live, juror())
        self.assertEqual((got["outcome"], got["approved"], got["posted"], got["started"], kinds(live)), ("approve", True, True, 3, ["reviews", "comments"]), got)
        self.assertEqual((live.writes[0][2]["commit_id"], live.writes[0][2]["event"]), (HEAD, "APPROVE"))
        said = live.writes[1][2]["body"]
        record = parse_verdict(said)
        self.assertEqual((record["outcome"], record["kind"], record["head_sha"], record["pr"]), ("approve", "no_findings", HEAD, PR))
        self.assertIn("<!-- sdlc-review:", said, "this is what makes the factory wake Flo")
        again, factory = run(live, juror())
        self.assertEqual((again["already_reviewed"], again["outcome"], factory.started, len(live.writes)), (True, "approve", [], 2), "a second wake pays for nothing")

    def test_what_the_jury_keeps_goes_back_and_is_never_approved(self):
        live = Live(repo())
        got, factory = run(live, juror([BUG]))
        self.assertEqual((got["outcome"], got["approved"], got["failed_attempts"], len(factory.started), kinds(live)), ("send_back", False, 1, 6, ["comments"]), got)
        self.assertEqual(got["kept"][0]["finding"], BUG["finding"])
        live = Live(repo())
        got, _ = run(live, juror([BUG], "drop"))
        self.assertEqual((got["outcome"], kinds(live)), ("approve", ["reviews", "comments"]))

    def test_the_next_round_knows_the_last_one_from_github_alone(self):
        live = Live(repo())
        run(live, juror([BUG]))
        first = live.answers[COMMENTS + PAGE][-1]
        first["body"] = first["body"].replace(HEAD, BEFORE)  # It was about the commit before.
        got, factory = run(live, juror())
        self.assertEqual((got["outcome"], got["round"], got["failed_attempts"]), ("approve", 2, 1), got)
        self.assertIn("five is wrong", factory.started[0]["prompt"], "the jurors check what was kept")

    def test_a_failed_round_is_posted_and_keeps_what_was_open(self):
        live = Live(repo([(REV, verdict("send_back", 1).replace('"v":1', '"v":1,"carry":{"kept":[{"id":"m1","severity":"bug","file":"src/a.py","line":5,"finding":"five is wrong"}],"open_questions":[],"late_blockers":[]}'))]))
        got, _ = run(live, lambda p, m, n: (0, "no idea"))
        self.assertEqual((got["outcome"], got["approved"], kinds(live)), ("review_error", False, ["comments"]), got)
        self.assertEqual(parse_verdict(live.writes[0][2]["body"])["carry"]["kept"][0]["finding"], "five is wrong")
        got, factory = run(live, juror())
        self.assertEqual((got["outcome"], got.get("already_reviewed")), ("approve", None), "a failed round is held again")

    def test_nothing_is_posted_when_no_round_was_held(self):
        for change, want in (({"green": False}, "checks_not_green"),):
            live = Live(repo(**change))
            got, factory = run(live, juror())
            self.assertEqual((got["outcome"], got["posted"], factory.started, live.writes), (want, False, [], []))
        live = Live(repo())
        live.answers[f"/repos/{REPO}/pulls/{PR}"]["draft"] = True
        got, factory = run(live, juror())
        self.assertEqual((got["outcome"], got["posted"], factory.started, live.writes), ("pull_request_is_draft", False, [], []))
        got, factory = run(Live(repo()), juror(), config={"juror_count": 0})
        self.assertEqual((got["outcome"], got["posted"], factory.started), ("no_jurors", False, []), "without jurors there is no approval")

    def test_a_push_or_a_draft_meanwhile_voids_the_verdict(self):
        path = f"/repos/{REPO}/pulls/{PR}"
        for change in ({"head": {"sha": BEFORE}}, {"draft": True}, {"state": "closed"}):
            live = Live(repo())
            now = live.answers[path]
            reads = {"n": 0}
            real = review_round._open

            def late(*args):
                live.answers[path] = {**now, **change}
                return real(*args)
            with mock.patch.object(review_round, "_open", late):
                got, _ = run(live, juror())
            self.assertEqual((got["ok"], live.writes), (False, []), change)

    def test_a_lost_answer_is_looked_up_and_not_sent_twice(self):
        live = Live(repo(), lose=2)
        got, _ = run(live, juror())
        self.assertEqual((got["outcome"], got["approved"], kinds(live)), ("approve", True, ["reviews", "comments"]), got)
        live = Live(repo(), drop=1)
        got, _ = run(live, juror())
        self.assertEqual((got["error"], kinds(live)), ("approval_not_given", ["reviews"]), "no report says approve when the approval is not there")
        live = Live(repo(), refuse=("/comments", 403))
        got, _ = run(live, juror())
        self.assertEqual(got["error"], "comment_not_posted")
        live.refuse = None
        got, factory = run(live, juror())
        self.assertEqual((got["already_reviewed"], factory.started, kinds(live)), (True, [], ["reviews", "comments", "comments"]), "the report follows without a new round")

    def test_only_revs_own_records_count(self):
        live = Live(repo([(STRANGER, verdict("approve", 1).replace(BEFORE, HEAD))]))
        got, factory = run(live, juror([BUG]))
        self.assertEqual((got["outcome"], got["round"], len(factory.started)), ("send_back", 1, 6))

    def test_nobody_reviews_their_own_work(self):
        live = Live(repo())
        live.answers[f"/repos/{REPO}/pulls/{PR}"]["user"] = REV
        got, factory = run(live, juror())
        self.assertEqual((got["error"], factory.started, live.writes), ("author_cannot_approve", [], []))

    def test_an_accepted_late_blocker_gets_a_new_round_on_the_same_commit(self):
        live = Live(repo())
        run(live, juror([BUG]))
        got, factory = run(live, juror(), accepted_late_blockers=["abcdef012345"])
        self.assertEqual((got["round"], len(factory.started)), (2, 3), got)

    def test_a_secret_in_a_finding_is_not_posted(self):
        live = Live(repo())
        leak = "gh" + "p_" + "a" * 36
        got, _ = run(live, juror([{**BUG, "finding": f"{leak} is in the file"}]))
        self.assertNotIn(leak, json.dumps(live.writes))
        self.assertEqual(kinds(live), ["comments"])


if __name__ == "__main__":
    unittest.main()
