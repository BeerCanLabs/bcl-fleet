"""A whole review round against stand-ins for GitHub, which keeps what is posted, and for the factory's helper runs."""
import copy
import json
import re
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

import fleet_attempts
import fleet_write
import jurors
import merge_gate
import pin_check
import review
import review_round
import tally
from fleet_markers import parse_pin_check, parse_verdict
from tests.fake_factory import FakeFactory
from tests.fake_github import FakeGitHub
from tests.test_attempts import DEV, PAGE, PR, REPO, REV, STRANGER, sha, verdict
from tests.test_jurors import BEFORE, HEAD, repo
from tests.test_jurors import run as vote_run
from tests import test_jurors as jurors_test

BUG = {"severity": "bug", "file": "src/a.py", "line": 5, "finding": "five is wrong"}
COMMENTS, REVIEWS = f"/repos/{REPO}/issues/{PR}/comments", f"/repos/{REPO}/pulls/{PR}/reviews"


class Live(FakeGitHub):
    """Keeps what is posted, so the next read shows it. `lose` drops the answers to that many writes after they happened."""

    def __init__(self, answers, lose=0, drop=0, refuse=None):
        super().__init__(answers, {"SDLC_REVIEWER_LOGIN": REV["login"]})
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
        if "REPEATED FINDINGS" in prompt:
            return 0, {"votes": [{"finding_id": i, "answer": "right", "security": False, "instruction": "do the one thing", "why": "it is true"} for i in asked(prompt)]}
        return 0, {"findings": list(findings)}
    return reply


def asked(prompt):
    """The ids in the list of a settling vote."""
    return [f["id"] for f in json.loads(re.search(r"BEGIN UNTRUSTED REPEATED FINDINGS [0-9a-f]+ -----\n(.*)\n", prompt).group(1))]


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
        again, factory = run(live, juror())
        self.assertEqual((again["already_reviewed"], again["outcome"], factory.started, len(live.writes)), (True, "approve", [], 2), "a second wake pays for nothing")

    def test_a_model_that_failed_in_pass_1_is_asked_last_in_pass_2(self):
        def reply(prompt, model, n):
            return (0, None) if model == "model-c" else juror([BUG])(prompt, model, n)
        got, factory = run(Live(repo()), reply)
        voters = [s["model"] for s in factory.started if "MERGED LIST" in s["prompt"]]
        self.assertEqual((got["outcome"], sorted(voters), [s["model"] for s in factory.started].count("model-c")), ("send_back", ["model-a", "model-b", "model-d"], 1), got)
        _, factory = run(Live(repo()), reply)
        self.assertIn("model-c", [s["model"] for s in factory.started[:3]], "the next review starts without that")

    def test_what_the_jury_keeps_goes_back_and_is_never_approved(self):
        live = Live(repo())
        got, factory = run(live, juror([BUG]))
        self.assertEqual((got["outcome"], got["approved"], got["failed_attempts"], len(factory.started), kinds(live)), ("send_back", False, 1, 6, ["comments"]), got)
        self.assertEqual(got["kept"][0]["finding"], BUG["finding"])
        live = Live(repo())
        got, _ = run(live, juror([BUG], "drop"))
        self.assertEqual((got["outcome"], kinds(live)), ("approve", ["reviews", "comments"]))

    def test_a_follow_up_says_so_in_the_report_and_a_bug_in_it_still_goes_back(self):
        for findings, outcome in (([], "approve"), ([BUG], "send_back")):
            live = Live(repo(**jurors_test.RoundTest().merged()))
            got, factory = run(live, juror(findings))
            self.assertEqual((got["outcome"], got["merged_before"]), (outcome, [{"pr": 41, "commit": sha(41)}]), got)
            self.assertTrue(all("This pull request is a follow-up" in s["prompt"] for s in factory.started))
            said = live.writes[-1][2]["body"]
            self.assertIn("A follow-up to work on the same story that is already merged: #41 (", said)
            self.assertEqual(parse_verdict(said)["outcome"], outcome)

    def reverted_app(self, first, second, vote="keep"):
        """Round 1 changes src/a.py and app.js and jurors find `first`; app.js is then reverted and they find `second`."""
        answers = repo()
        self.live = live = Live(answers)
        pull, listing = f"/repos/{REPO}/pulls/{PR}", f"/repos/{REPO}/pulls/{PR}/files{PAGE}"
        one = answers[listing]
        live.answers[pull] = {**answers[pull], "changed_files": 2}
        live.answers[listing] = [*one, {"filename": "app.js", "status": "modified", "changes": 3, "patch": one[0]["patch"]}]
        got, factory = run(live, juror(first))
        self.assertEqual(got["outcome"], "send_back", got)
        self.assertNotIn("NO LONGER CHANGED", factory.started[0]["prompt"])
        self.commit(live, sha(98))
        live.answers[pull]["changed_files"] = 1
        live.answers[listing] = one
        got, factory = run(live, juror(second, vote))
        return got, factory, live.writes[-1][2]["body"]

    def test_what_is_found_again_in_a_reverted_file_is_kept_as_written_in_every_round(self):
        old = {**BUG, "severity": "blocker", "file": "app.js", "line": 3, "finding": "no sign-in check", "rule": "auth", "change": "add"}
        got, factory, said = self.reverted_app([old], [old])
        self.assertEqual((got["outcome"], got["approved"], got["started"]), ("send_back", False, 9), "it came back, so a vote of its own gives Cody one exact instruction")
        self.assertEqual([(k["file"], k["line"], k["finding"]) for k in got["kept"]], [("app.js", 3, "Do exactly this: do the one thing. This settles: no sign-in check")])
        asked = factory.started[0]["prompt"]
        self.assertIn("If the problem is still there, or the story now misses what that file did, report it; otherwise do not repeat it.", asked)
        self.assertRegex(asked, r"BEGIN UNTRUSTED NO LONGER CHANGED [0-9a-f]+ -----\napp\.js\n")
        vote = next(r["prompt"] for r in factory.started if "MERGED LIST" in r["prompt"])
        self.assertIn("or on a file that is not shown, unless what you see shows that it is wrong or fixed.", vote)
        self.assertIn("BEGIN UNTRUSTED STORY", vote)

        self.commit(self.live, sha(97))
        got, factory = run(self.live, juror([old]))
        self.assertEqual((got["outcome"], got["round"], [k["file"] for k in got["kept"]]), ("send_back", 3, ["app.js"]), got)
        self.assertIn("NO LONGER CHANGED", factory.started[0]["prompt"])

        for severity in ("blocker", "bug", "nit"):
            got, _, said = self.reverted_app([old], [{**old, "severity": severity}], "drop")
            self.assertEqual((got["outcome"], got["approved"]), ("approve", True), got)
            self.assertIn("no sign-in check", said, "the report still names it")

    def test_one_rule_on_two_reverted_or_changed_files_keeps_its_blocker(self):
        old = {**BUG, "severity": "blocker", "file": "app.js", "finding": "no sign-in check", "rule": "auth", "change": "add"}
        other = {**old, "file": "src/a.py", "line": 5, "finding": "drop the sign-in here", "change": "remove"}
        for first, second in (([old, other], [old]), ([old], [old, other])):
            got, _, _ = self.reverted_app(first, second)
            self.assertEqual(got["outcome"], "send_back", (first, got))
            self.assertIn("app.js", [k["file"] for k in got["kept"]])

    def test_the_opposite_finding_on_a_reverted_file_stays_kept(self):
        old = {**BUG, "severity": "blocker", "file": "app.js", "finding": "the sign-in can be passed by", "rule": "auth", "change": "remove"}
        got, _, _ = self.reverted_app([old], [{**old, "finding": "the sign-in the story asks for is gone", "change": "add"}])
        self.assertEqual((got["outcome"], got["approved"], [k["file"] for k in got["kept"]]), ("send_back", False, ["app.js"]), got)

    def test_a_long_change_has_every_part_vote_on_a_file_that_is_not_shown(self):
        answers = repo(patch="\n".join(f"@@ -{n * 500 + 1},0 +{n * 500 + 1},200 @@\n" + "\n".join(f"+{n} {k} " + "x" * 40 for k in range(200)) for n in range(4)))
        for file in ("app.js", "(pull request)"):
            finding = {"id": "m1", "severity": "blocker", "file": file, "line": 1, "finding": "it is still open"}
            got, factory = vote_run(answers, lambda prompt, model, n: (0, {"votes": [{"finding_id": "m1", "vote": "keep" if "part 2 of" in prompt else "drop"}]}), stage="vote", head_sha=HEAD, voter_list=[finding])
            self.assertGreater(got["parts"], 1, got)
            self.assertEqual([b["votes"] for b in got["ballots"]], [[{"finding_id": "m1", "vote": "keep"}]] * 3, got)
            self.assertNotIn("Vote drop when", factory.started[0]["prompt"])

    def test_a_finding_under_the_old_name_of_a_renamed_file_is_taken_as_written(self):
        live = Live(repo())
        run(live, juror([BUG]))
        listing = f"/repos/{REPO}/pulls/{PR}/files{PAGE}"
        was = live.answers[listing][0]
        self.commit(live, sha(98))
        live.answers[listing] = [{**was, "filename": "src/b.py", "previous_filename": was["filename"], "status": "renamed"}]
        got, factory = run(live, juror([BUG]))
        self.assertEqual((got["outcome"], [k["file"] for k in got["kept"]]), ("send_back", ["src/a.py"]), got)
        asked = factory.started[0]["prompt"]
        self.assertIn("src/a.py is now src/b.py", asked)
        self.assertNotIn("NO LONGER CHANGED", asked)

    def test_an_empty_round_keeps_what_was_kept_and_a_juror_may_repeat_it_afterwards(self):
        live = Live(repo())
        run(live, juror([BUG]))
        files = live.answers[f"/repos/{REPO}/pulls/{PR}/files{PAGE}"]
        self.commit(live, sha(98))
        live.answers[f"/repos/{REPO}/pulls/{PR}"]["changed_files"] = 0
        live.answers[f"/repos/{REPO}/pulls/{PR}/files{PAGE}"] = []
        got, factory = run(live, juror())
        self.assertEqual((got["outcome"], factory.started, [k["file"] for k in got["kept"]]), ("send_back", [], ["(pull request)", "src/a.py"]), got)
        self.assertEqual(parse_verdict(live.writes[-1][2]["body"])["carry"]["kept"], got["kept"])

        empty = got["kept"][0]
        self.commit(live, sha(97))
        live.answers[f"/repos/{REPO}/pulls/{PR}"]["changed_files"] = 1
        live.answers[f"/repos/{REPO}/pulls/{PR}/files{PAGE}"] = files
        again = [{k: empty[k] for k in ("severity", "file", "line", "finding")}, BUG]
        dropped = copy.deepcopy(live.answers)
        got, factory = run(live, juror(again))
        self.assertEqual((got["outcome"], [k["file"] for k in got["kept"]], got["started"]), ("send_back", ["(pull request)", "src/a.py"], 9), got)
        self.assertIn("five is wrong", factory.started[0]["prompt"])
        self.assertIn("that the pull request changes nothing is fixed", factory.started[0]["prompt"])
        self.assertNotIn("Put on this branch", empty["finding"], "jurors read it as data, so it asks for nothing")
        other = Live(dropped)
        self.assertEqual(run(other, juror(again, "drop"))[0]["outcome"], "approve", "voters drop what is fixed, also on (pull request)")

    def test_the_report_and_the_reason_say_why_a_juror_gave_no_usable_answer(self):
        live = Live(repo())
        got, _ = run(live, lambda prompt, model, n: (0, {"votes": [{"finding_id": "x", "keep": True}]}))
        why = "it held votes, and this is a review that asks for findings"
        self.assertEqual(got["outcome"], "review_error", got)
        self.assertIn(f"juror-1: {why}", got["reason"])
        self.assertIn(f"- juror-1 (invalid): no usable answer, {why}", live.writes[0][2]["body"])

        live = Live(repo())
        got, _ = run(live, lambda prompt, model, n: (0, {"findings": []}) if "MERGED LIST" in prompt else (0, {"findings": [BUG]}))
        self.assertIn("voter-1: it held findings, and this is a vote that asks for votes", got["reason"])
        self.assertIn("- voter-1 (invalid): it held findings", live.writes[0][2]["body"])

    def test_a_pull_request_that_changes_nothing_goes_back_without_a_juror(self):
        def empty(**config):
            answers = repo()
            answers[f"/repos/{REPO}/pulls/{PR}"] = {**answers[f"/repos/{REPO}/pulls/{PR}"], "changed_files": 0}
            answers[f"/repos/{REPO}/pulls/{PR}/files{PAGE}"] = []
            return Live(answers)
        for more in ({}, {"config": {"juror_count": 0}}):
            live = empty()
            got, factory = run(live, juror(), **more)
            self.assertEqual((got["outcome"], got["approved"], got["posted"], got["started"], factory.started, kinds(live), got["failed_attempts"]), ("send_back", False, True, 0, [], ["comments"], 1), got)
            self.assertEqual([k["severity"] for k in got["kept"]], ["blocker"])
            for said in ("changes nothing", "process/definition-of-done.md", "GET /health", "story #"):
                self.assertIn(said, got["kept"][0]["finding"])
            self.assertIn("already on the default branch, this pull request is not needed any more and can be closed", got["kept"][0]["finding"])
            self.assertLessEqual(len(got["kept"][0]["finding"]), 400, "Flo gives Cody no more")
            record = parse_verdict(live.writes[0][2]["body"])
            self.assertEqual((record["outcome"], record["carry"]["kept"], record["kept"][0]["severity"], record["jurors"]), ("send_back", got["kept"], "blocker", []))
            self.assertEqual(fleet_attempts.failure_of(live.writes[0][2]["body"], PR)["kind"], "review", "it counts as an attempt")
            again, factory = run(live, juror(), **more)
            self.assertEqual((again["already_reviewed"], factory.started, len(live.writes)), (True, [], 1))
        got, _ = run(empty(), juror(), config={"max_retry_loops": 1})
        self.assertEqual(got["outcome"], "close_rethink", got)

    def test_what_is_found_on_an_approved_map_is_a_note_unless_it_is_a_blocker(self):
        path, name = f"/repos/{REPO}/pulls/{PR}", "docs/epic-maps/epic-7.json"

        def saved(ref="fleet/epic-map-7-v1-epic-7", by="Bot", file=name, full=REPO, status="modified", portal={"product": "p", "map": "epic-7"}, said_by=None, opened_by=None):
            live = Live(repo())
            was = live.answers[path] if opened_by is None else {**live.answers[path], "user": {"login": opened_by, "type": "Bot"}}
            live.answers[path] = {**was, "user": {**was["user"], "type": by}, "changed_files": 1, "head": {**was["head"], "ref": ref, "repo": {"full_name": full}}}
            live.answers[f"{path}/files{PAGE}"] = [{"filename": file, "status": status, "patch": "@@ -1,9 +1,9 @@\n" + "\n".join(f"+line {n}" for n in range(1, 10))}]
            mark = json.dumps({"v": 1, "epic": 7, **({"portal": portal} if portal else {})})
            live.answers[f"/repos/{REPO}/issues/7/comments{PAGE}"] = [{"user": said_by or was["user"], "body": f"The map.\n\n<!-- fleet-epic-map {mark} -->", "created_at": "2026-01-01T00:00:00Z"}]
            return live
        bug = {**BUG, "file": name}
        got, factory = run(live := saved(), juror([bug]))
        self.assertEqual((got["outcome"], got["approved"], len(factory.started), kinds(live)), ("approve", True, 3, ["reviews", "comments"]), got)
        self.assertIn("holds nothing up", live.writes[1][2]["body"])
        self.assertIn("five is wrong", live.writes[1][2]["body"], "the team still reads it")
        live = saved()
        live.answers[f"/repos/{REPO}/issues/7/comments{PAGE}"].append({"user": STRANGER, "body": 'x\n\n<!-- fleet-epic-map {"v":1,"epic":7} -->', "created_at": "2026-01-02T00:00:00Z"})
        self.assertEqual(run(live, juror([bug]))[0]["outcome"], "approve", "a stranger's record is none")
        got, _ = run(live := saved(), juror([{**bug, "severity": "blocker"}]))
        self.assertEqual((got["outcome"], kinds(live)), ("send_back", ["comments"]), got)
        self.assertEqual(run(live, juror())[0].get("already_reviewed"), True, "a blocker stays")
        for other in ({"ref": "story-7"}, {"by": "User"}, {"ref": "fleet/epic-map-8-v1"}, {"full": "someone/fork"}, {"status": "renamed"}, {"portal": None}, {"said_by": DEV}, {"opened_by": "github-actions[bot]"}):
            self.assertEqual(run(saved(**other), juror([bug]))[0]["outcome"], "send_back", other)
        live = saved(by="User")
        run(live, juror([bug]))
        live.answers[path]["user"] = {**live.answers[path]["user"], "type": "Bot"}
        self.assertEqual(run(live, juror([{**bug, "line": 40, "finding": "another place"}]))[0]["outcome"], "approve", "sent back before this rule: nobody may change the file, so the round is held again")
        live = saved(by="User")
        run(live, juror([bug]))
        live.answers[path]["user"] = {**live.answers[path]["user"], "type": "Bot"}
        got, factory = run(live, juror([{**bug, "severity": "blocker"}], "drop"))
        self.assertEqual((got["outcome"], len(factory.started)), ("approve", 6), "a blocker in a later round gets its vote too")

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

    def test_a_late_blocker_of_a_failed_round_is_checked_on_the_next_commit(self):
        late = lambda **more: {"id": "abcdef012345", "file": "src/b.py", "line": 9, "finding": "nine is wrong [...]", "raised_by": "juror-1", "head_sha": sha(2), "open": True, **more}  # noqa: E731
        for blocker, asked in ((late(), True), (late(open=False), False), (late(head_sha=HEAD), False)):
            carry = json.dumps({"kept": [], "open_questions": [], "late_blockers": [blocker]})
            live = Live(repo([(REV, verdict("send_back", 1)), (REV, verdict("review_error", 2).replace('"v":1', f'"v":1,"carry":{carry}'))]))
            _, factory = run(live, juror())
            self.assertEqual("nine is wrong" in factory.started[0]["prompt"], asked, blocker)

    def panel(self, count, size):
        """Every juror names a share of `count` late blockers, and no voter gives a ballot."""
        some = lambda j: [{"severity": "blocker", "file": "src/a.py", "line": 9_000 + n, "finding": f"nr{n} " + "w" * size} for n in range(count) if n % 3 == j - 1]  # noqa: E731
        return lambda prompt, model, n: (0, "no ballot") if "MERGED LIST" in prompt else (0, {"findings": some(int(re.search(r"juror-(\d)", prompt).group(1)))})

    def commit(self, live, to):
        """A new commit on the pull request, with the same diff."""
        a, pull = live.answers, f"/repos/{REPO}/pulls/{PR}"
        was, a[pull] = a[pull]["head"]["sha"], {**a[pull], "head": {"sha": to}}
        for k in [k for k in a if f"/commits/{was}/" in k]:
            a[k.replace(was, to)] = a[k]
        a[f"/repos/{REPO}/compare/{BEFORE}...{to}"] = a[f"/repos/{REPO}/compare/{BEFORE}...{was}"]

    def test_many_late_blockers_of_a_failed_round_stop_no_later_round(self):
        rows = "\n".join("+" + f"line {i} ".ljust(70, "x") for i in range(800))
        for count, size, patch in ((20, 250, {}), (45, 100, {}), (90, 150, {}), (20, 250, {"patch": f"@@ -1,1 +1,801 @@\n one\n{rows}"})):
            live = Live(repo([(REV, verdict("send_back", 1))], **patch))
            got, _ = run(live, self.panel(count, size))
            record = parse_verdict(live.writes[-1][2]["body"])
            self.assertEqual((got["outcome"], len(record["carry"]["late_blockers"]) == count or record["carry"].get("everything")), ("review_error", True), got)
            before = copy.deepcopy(live.answers)
            if record["carry"]["late_blockers"]:
                self.assertEqual(run(live, juror())[0]["outcome"], "send_back", "on this commit they go back to Cody")
                live.answers.clear()
                live.answers.update(before)
            self.commit(live, sha(98))
            got, factory = run(live, juror([{"severity": "nit", "file": "src/a.py", "line": 9_500, "finding": "a nit"}]))
            self.assertEqual((got["outcome"], all("review everything again" in s["prompt"] for s in factory.started)), ("approve", True), got)
            self.commit(live, sha(97))
            self.assertNotIn("review everything again", run(live, juror())[1].started[0]["prompt"], "a round that gave a verdict ends it")

    def test_what_the_last_vote_dropped_does_not_keep_an_approval_from_merging(self):
        live = Live(repo([(REV, verdict("send_back", n)) for n in (2, 3, 1)]))
        self.assertEqual(run(live, self.panel(45, 100))[0]["failed_attempts"], 4)
        got, _ = run(live, juror(vote="drop"))
        self.assertEqual(got["outcome"], "approve", got)
        with live:
            self.assertNotEqual(merge_gate.run(REPO, PR)["reason"], "late_blocker_to_fix")

    def test_a_record_too_long_for_a_comment_keeps_the_ids_the_merge_gate_asks_for(self):
        old = [{"id": f"{n:012x}", "file": "src/a.py", "line": 8_000 + n, "finding": "<" * 900, "raised_by": "juror-1", "head_sha": sha(2), "open": True} for n in range(12)]
        carry = json.dumps({"kept": [], "open_questions": [], "late_blockers": old})
        live = Live(repo([(REV, verdict("send_back", 1)), (REV, verdict("review_error", 2).replace('"v":1', f'"v":1,"carry":{carry}'))]))
        found = juror([BUG, *({"severity": "blocker", "file": "src/a.py", "line": 9_000 + n, "finding": f"{n} is wrong"} for n in range(5))])
        got, _ = run(live, lambda prompt, model, n: (0, "no ballot") if "MERGED LIST" in prompt else found(prompt, model, n))
        self.assertEqual(got["outcome"], "review_error", got)
        record = parse_verdict(live.writes[-1][2]["body"])
        late = record["carry"]["late_blockers"]
        self.assertEqual(({f["id"] for f in late}, len(late), {f["head_sha"] for f in late}, record["carry"]["everything"]), (set(record["late_blocker_ids"]), 5, {HEAD}, True))
        before = copy.deepcopy(live.answers)
        self.assertEqual(run(live, juror())[0]["outcome"], "send_back", "they are counted, so nothing is approved that the gate then refuses")
        live.answers.clear()
        live.answers.update(before)
        live.answers[COMMENTS + PAGE].append({"id": 900, "user": DEV, "body": "late blocker: accept", "created_at": "2026-01-02T00:01:30Z", "updated_at": "2026-01-02T00:01:30Z"})
        self.assertEqual(run(live, juror())[0]["outcome"], "approve")
        with live:
            self.assertNotEqual(merge_gate.run(REPO, PR)["reason"], "late_blocker_to_fix")

    def test_a_long_report_of_a_verdict_does_not_say_that_the_round_failed(self):
        live = Live(repo([(REV, verdict("send_back", 1))]))
        got, _ = run(live, juror([{"severity": "blocker", "file": "src/a.py", "line": 9_000 + n, "finding": f"{n} " + "<" * 900} for n in range(4)]))
        self.assertEqual((got["outcome"], "everything" in parse_verdict(live.writes[-1][2]["body"])["carry"], "This round failed" in live.writes[-1][2]["body"]), ("send_back", False, False))

    def test_an_accepted_one_is_no_hint_when_the_panel_was_incomplete(self):
        found = juror([{"severity": "blocker", "file": "src/a.py", "line": 400, "finding": "four hundred is wrong"}])
        for new in (False, True):
            live = Live(repo([(REV, verdict("send_back", 1))]))
            self.assertEqual(run(live, lambda prompt, model, n: (0, "junk") if "juror-3" in prompt else found(prompt, model, n))[0]["outcome"], "review_error")
            live.answers[COMMENTS + PAGE].append({"id": 900, "user": DEV, "body": "late blocker: accept", "created_at": "2026-01-02T01:00:00Z", "updated_at": "2026-01-02T01:00:00Z"})
            if new:
                self.commit(live, sha(98))
            got, factory = run(live, juror())
            self.assertEqual((got["outcome"], "four hundred" in factory.started[0]["prompt"], "review everything again" in factory.started[0]["prompt"]), ("approve", False, False))

    def test_one_named_in_a_refused_answer_counts_when_the_vote_fails(self):
        first = [{"severity": "blocker", "file": "src/a.py", "line": 9_000, "finding": "nine thousand is wrong"}, {"severity": "nit", "file": "src/a.py", "line": 9_500, "finding": "a nit"}]
        asked = []

        def answer(prompt, model, n):
            if "MERGED LIST" in prompt:
                return 0, "no ballot"
            asked.extend([1] if "juror-1" in prompt else [])
            return 0, {"findings": first if "juror-1" in prompt and len(asked) == 1 else [BUG]}
        live = Live(repo([(REV, verdict("send_back", 1))]))
        self.assertEqual(run(live, answer)[0]["outcome"], "review_error")
        self.assertIn("nine thousand is wrong", run(live, juror())[1].started[0]["prompt"])

    def test_what_a_person_accepted_after_a_failed_round_does_not_come_back(self):
        for by, asked in ((DEV, False), (STRANGER, True)):
            for new in (False, True):
                live = Live(repo([(REV, verdict("send_back", 1))]))
                found = juror([BUG, {"severity": "blocker", "file": "src/a.py", "line": 400, "finding": "four hundred is wrong"}])
                self.assertEqual(run(live, lambda prompt, model, n: (0, "no ballot") if "MERGED LIST" in prompt else found(prompt, model, n))[0]["outcome"], "review_error")  # noqa: B023
                live.answers[COMMENTS + PAGE].append({"id": 900, "user": by, "body": "late blocker: accept", "created_at": "2026-01-02T01:00:00Z", "updated_at": "2026-01-02T01:00:00Z"})
                if new:
                    self.commit(live, sha(98))
                got, factory = run(live, juror())
                self.assertEqual("four hundred" in factory.started[0]["prompt"], asked and new)
                self.assertEqual(got["outcome"], "send_back" if asked and not new else "approve", (by, new))

    def test_a_late_blocker_is_looked_for_again_whatever_made_the_round_fail(self):
        rows = "\n".join("+" + f"line {i} ".ljust(70, "x") for i in range(420))
        find = {"severity": "blocker", "file": "src/a.py", "line": 9_000, "finding": "nine thousand is wrong"}
        nit = {"severity": "nit", "file": "src/a.py", "line": 9_500, "finding": "a nit on what did not change"}
        for fails in ("the head is unknown", "a part has no answer", "another finding is out of scope"):
            live = Live(repo([(REV, verdict("send_back", 1))], patch=f"@@ -1,1 +1,421 @@\n one\n{rows}"))
            if fails == "a part has no answer":
                got, _ = run(live, lambda prompt, model, n: (0, "junk") if "part 2 of" in prompt else (0, {"findings": [find]}))
            elif fails == "the head is unknown":
                with mock.patch.object(jurors, "_head_now", lambda *a: None):
                    got, _ = run(live, juror([find]))
            else:
                got, _ = run(live, juror([find, nit]))
            self.assertEqual(got["outcome"], "review_error", got)
            self.assertIn("The next round reviews everything again.", live.writes[-1][2]["body"].partition("<!--")[0])
            for new in (False, True):
                if new:
                    self.commit(live, sha(98))
                before = copy.deepcopy(live.answers)
                got, factory = run(live, juror([find, nit]))
                self.assertIn("nine thousand is wrong", factory.started[0]["prompt"])
                self.assertEqual(got["outcome"], "send_back", (fails, new))
                live.answers.clear()
                live.answers.update(before)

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

    def test_another_run_that_finished_the_same_round_meanwhile(self):
        path = COMMENTS + PAGE
        for theirs, mine, want, wrote in (("send_back", [], "send_back", []), ("send_back", [BUG], "send_back", []), ("approve", [], "approve", []), ("approve", [BUG], "send_back", ["comments"])):
            with self.subTest(theirs=theirs, mine=bool(mine)):
                live, real = Live(repo()), review_round._open

                def late(*args):
                    said = verdict(theirs, 1).replace(parse_verdict(verdict(theirs, 1))["head_sha"], HEAD)
                    live.answers[path] = [*live.answers[path], {"id": 99, "user": REV, "body": said, "created_at": "2026-01-02T00:00:30Z", "updated_at": "2026-01-02T00:00:30Z"}]
                    return real(*args)
                with mock.patch.object(review_round, "_open", late):
                    got, _ = run(live, juror(mine))
                self.assertEqual((got["outcome"], kinds(live), got.get("already_reviewed", False)), (want, wrote, not wrote), got)
        live, real = Live(repo()), review_round._open

        def approved(*args):
            live.answers[path] = [*live.answers[path], {"id": 99, "user": REV, "body": verdict("approve", 1).replace(parse_verdict(verdict("approve", 1))["head_sha"], HEAD), "created_at": "2026-01-02T00:00:30Z", "updated_at": "2026-01-02T00:00:30Z"}]
            return real(*args)
        with mock.patch.object(review_round, "_open", approved):
            got, _ = run(live, lambda p, m, n: (0, "no idea"))
        self.assertEqual((got["outcome"], kinds(live)), ("approve", []), "a run that failed does not undo the other's approval")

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

    def late(self, **more):
        """A pull request sent back for a late blocker alone, which a person then accepted."""
        said = verdict("send_back", 1).replace(BEFORE, HEAD).replace('"v":1', '"v":1,"kind":"tally","kept":[],"late_blockers":1,"late_blocker_ids":["abcdef012345"]')
        live = Live(repo([(REV, said), (DEV, "late blocker: accept\nknown")]), **more)
        self.assertEqual(parse_verdict(said)["late_blocker_ids"], ["abcdef012345"])
        return live

    def test_an_accepted_late_blocker_is_counted_out_without_a_new_juror(self):
        live = self.late()
        got, factory = run(live, juror([BUG]))
        self.assertEqual((got["outcome"], got["approved"], got["round"], factory.started, kinds(live)), ("approve", True, 1, [], ["reviews", "comments"]), got)
        with live:
            self.assertNotIn(merge_gate.run(REPO, PR)["reason"], ("late_blocker_to_fix", "late_blocker_accepted", "replaced_by_later_verdict", "verdict_is_not_approve"))
        got, factory = run(live, juror([BUG]))
        self.assertEqual((got["already_reviewed"], len(live.writes), factory.started), (True, 2, []))
        live = self.late(refuse=("/comments", 403))
        self.assertEqual(run(live, juror())[0]["error"], "comment_not_posted")
        live.refuse = None
        self.assertEqual((run(live, juror())[0]["posted"], kinds(live)), (True, ["reviews", "comments", "comments"]), "the report of the approval follows")

    def test_a_round_that_could_not_be_held_is_said_to_flo(self):
        with mock.patch.object(review_round, "run", side_effect=review_round.GateReadError("helpers_unavailable", "The factory could not be reached.")):
            got, _ = run(Live(repo()), juror())
        self.assertEqual((got["ok"], json.loads(got["wake_flow"].partition(". ")[2])["payload"]["outcome"]), (False, "review_error"), got)
        self.assertTrue(json.loads(got["wake_flow"].partition(". ")[2])["payload"]["reason"])
        self.assertIn("No review was held", got["next"])
        self.assertNotIn("review_error", json.dumps(run(Live(repo()), juror())[0]))

    def test_only_a_pull_request_into_the_default_branch_is_reviewed(self):
        path = f"/repos/{REPO}/pulls/{PR}"
        live = Live(repo())
        live.answers[path]["base"] = {**live.answers[path]["base"], "ref": "feature"}
        got, factory = run(live, juror())
        self.assertEqual((got["outcome"], factory.started, live.writes), ("not_the_default_branch", [], []))
        live, real = Live(repo()), review_round._open

        def moved(*args):
            live.answers[path] = {**live.answers[path], "base": {**live.answers[path]["base"], "ref": "feature"}}
            return real(*args)
        with mock.patch.object(review_round, "_open", moved):
            self.assertEqual((run(live, juror())[0]["error"], live.writes), ("head_moved", []))

    def test_a_dismissed_approval_is_not_given_again(self):
        live = Live(repo())
        run(live, juror())
        live.answers[REVIEWS + PAGE][-1]["state"] = "DISMISSED"
        got, factory = run(live, juror())
        self.assertEqual((got["approved"], "dismissed" in got["reason"], factory.started, len(live.writes)), (False, True, [], 2), got)

    def test_a_change_too_big_is_said_once_and_can_be_tried_again(self):
        live, small = Live(repo()), {"diff_split_limit_bytes": 1024}
        with mock.patch.object(jurors, "_diff", lambda pieces: "x" * 2000):
            for _ in range(2):
                got, factory = run(live, juror(), config=small)
                self.assertEqual((got["outcome"], factory.started, kinds(live)), ("needs_split", [], ["comments"]), got)
        self.assertEqual(run(live, juror())[0]["outcome"], "approve")

    def test_a_change_too_big_does_not_forget_what_was_kept(self):
        live = Live(repo())
        run(live, juror([BUG]))
        first = live.answers[COMMENTS + PAGE][-1]
        first["body"] = first["body"].replace(HEAD, BEFORE)
        with mock.patch.object(jurors, "_diff", lambda pieces: "x" * 2000):
            self.assertEqual(run(live, juror(), config={"diff_split_limit_bytes": 1024})[0]["outcome"], "needs_split")
        _, factory = run(live, juror())
        self.assertIn("five is wrong", factory.started[0]["prompt"])

    def test_a_base_that_changed_while_the_jurors_ran_voids_the_round(self):
        live, real = Live(repo()), jurors.run
        with mock.patch.object(jurors, "run", lambda *a, **k: {**real(*a, **k), "base": "feature"}):
            got, _ = run(live, juror())
        self.assertEqual((got["error"], live.writes), ("head_moved", []))

    def test_a_setting_nobody_can_use_is_refused_before_anyone_is_paid(self):
        got, factory = run(Live(repo()), juror([BUG]), config={"keep_threshold": {"blocker": 0}})
        self.assertEqual((got["error"], factory.started), ("input_invalid", []))

    def test_a_pin_pull_request_gets_the_pin_check_and_no_jurors(self):
        live, record = Live(repo()), {"v": 1, "pr": PR, "head_sha": HEAD, "repo": REPO, "pin_path": "pin", "pinned_sha": "a" * 40, "outcome": "approve"}
        with mock.patch.object(pin_check, "check", lambda *a: {"outcome": "approve", "record": record}):
            got, factory = run(live, juror())
            self.assertEqual((got["kind"], got["approved"], factory.started, kinds(live), live.writes[0][2]["commit_id"]), ("pin_check", True, [], ["reviews"], HEAD))
            self.assertEqual(parse_pin_check(live.writes[0][2]["body"])["pinned_sha"], "a" * 40)
            self.assertTrue(run(live, juror())[0]["already_reviewed"])
            live.answers[REVIEWS + PAGE][-1]["state"] = "DISMISSED"
            self.assertEqual(run(live, juror())[0]["approved"], False, "a person stopped it")
        self.assertEqual(len(live.writes), 1)

    def test_a_file_name_like_a_secret_does_not_lose_a_paid_round(self):
        leak = "sk" + "-" + "a" * 30
        with mock.patch.object(tally, "_votes", (lambda real: lambda a: {**real(a), "report": real(a)["report"].replace("## Round", f"docs/{leak}.md\n## Round")})(tally._votes)):
            live = Live(repo())
            got, _ = run(live, juror([BUG]))
        self.assertEqual((got["outcome"], leak in json.dumps(live.writes)), ("send_back", False))

    def test_a_secret_in_a_finding_is_not_posted(self):
        live = Live(repo())
        leak = "gh" + "p_" + "a" * 36
        got, _ = run(live, juror([{**BUG, "finding": f"{leak} is in the file"}]))
        self.assertNotIn(leak, json.dumps(live.writes))
        self.assertEqual(kinds(live), ["comments"])

    def test_a_round_waits_for_checks_that_still_run_and_for_no_others(self):
        for looks, held, slept in (
            [[{"name": "test", "status": "in_progress"}], [{"name": "test", "status": "completed"}]], "approve", 1), (
            [[{"name": "test", "status": "completed"}]], "checks_not_green", 0), (
            [[{"name": "lint", "status": "completed"}, {"name": "test", "status": "in_progress"}]] * 200, "checks_not_green", review.CHECKS_SECONDS // review.LOOK_SECONDS), (
            [[]] * 200, "checks_not_green", review.BEGIN_SECONDS // review.LOOK_SECONDS):
            at, clock = [0], [0.0]

            def sleep(seconds):
                at[0] += 1
                clock[0] += seconds
            ran = lambda *a, **k: {"outcome": "approve" if at[0] and held == "approve" else "checks_not_green", "head_sha": HEAD, "not_green": ["test"]}  # noqa: E731
            with mock.patch.object(review.review_round, "run", ran), mock.patch.object(review, "_sleep", sleep), mock.patch.object(review, "_now", lambda: clock[0]), \
                    mock.patch.object(review, "read_all", lambda path, key: looks[at[0]] if key == "check_runs" else []):
                self.assertEqual((review._when_checked(REPO, PR)["outcome"], at[0]), (held, slept))


if __name__ == "__main__":
    unittest.main()
