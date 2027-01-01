"""Flo's writes against a stand-in for GitHub that keeps what is written."""
import json
import re
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import fleet_attempts
import fleet_issues
import fleet_markers
import fleet_write
import flow_ops
from fleet_markers import format_marker, read_marker, with_marker
from tests.fake_github import FakeGitHub

HERE = Path(flow_ops.__file__).resolve().parent
FIXTURES = Path(__file__).resolve().parent / "fixtures"
PAGE = "?per_page=100&page=1"
BOT, DEV, STRANGER = {"login": "acme-flo[bot]", "type": "Bot"}, {"login": "dev", "type": "User"}, {"login": "stranger", "type": "User"}


class Live(FakeGitHub):
    """`lost` makes the next write happen without an answer, `dropped` makes it not happen at all."""

    def __init__(self, answers, env=None):
        super().__init__(answers, env)
        self.used = False
        self.writes, self.lost, self.dropped, self.status = [], False, False, None

    def __enter__(self):
        if self.used:  # a second call meets the same GitHub
            self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.server.RequestHandlerClass)
            self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.used = True
        return super().__enter__()

    def send(self, method, path, body):
        self.writes.append((method, path, body))
        if self.dropped:
            raise fleet_write.WriteLost("no answer")
        if self.status:
            return self.status, {}
        made = {"merged": True, "sha": "c" * 40}
        if path.endswith("/merge"):
            pull = path.removesuffix("/merge")
            self.answers[pull] = {**self.answers[pull], "merged": True, "state": "closed"}
        elif path.endswith("/comments"):
            n = len(self.writes)
            made = {"id": n, "user": BOT, "body": body["body"], "created_at": f"2026-02-01T00:{n:02}:00Z", "html_url": f"https://github.example/{n}"}
            self.answers[path + PAGE] = [*self.answers.get(path + PAGE, []), made]
        else:
            issue = path.split("/labels")[0]
            self.answers[issue] = {**self.answers[issue], "labels": [{"name": "blocked"}] if method == "POST" else []}
            if method == "POST":
                self.answers[issue + "/timeline" + PAGE].append({"event": "labeled", "actor": BOT, "label": {"name": "blocked"}})
        if self.lost:
            raise fleet_write.WriteLost("no answer")
        return 200, made


def call(live, name, **arguments):
    with live, mock.patch.object(flow_ops, "send", live.send), mock.patch.object(fleet_write, "send", live.send), mock.patch.object(fleet_issues, "send", live.send):
        return json.loads(next(t for t in flow_ops.tools() if t["name"] == name)["handler"](arguments, {}))


def shared(name):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def merge_case(**change):
    """(stand-in, repo) for the shared case that may merge."""
    cases = shared("merge_gate.json")
    case = next(c for c in cases["cases"] if c["expect"].get("merge") and c["pr"] == 7)
    answers = {**cases["github"], **case["github"], f"/repos/{case['repo']}": {"allow_merge_commit": True}, **change}
    return Live(answers, {"SDLC_REVIEWER_LOGIN": case["reviewer"]} if "reviewer" in case else {}), case["repo"], case["expect"]["head_sha"]


class MergeTest(unittest.TestCase):
    def test_it_merges_only_what_the_gate_allows_and_at_that_commit(self):
        cases = shared("merge_gate.json")
        self.assertGreater(len(cases["cases"]), 10)
        for case in cases["cases"]:
            live = Live({**cases["github"], **case["github"], f"/repos/{case['repo']}": {}}, {"SDLC_REVIEWER_LOGIN": case["reviewer"]} if "reviewer" in case else {})
            with self.subTest(case["name"]):
                got = call(live, "flow_ops_merge", repo=case["repo"], pr=case["pr"])
                if case["expect"].get("merge"):
                    self.assertTrue(got["merged"], got)
                    self.assertEqual(live.writes, [("PUT", f"/repos/{case['repo']}/pulls/{case['pr']}/merge", {"sha": case["expect"]["head_sha"], "merge_method": "merge"})])
                else:
                    self.assertFalse(got.get("merged", False), got)
                    self.assertEqual(live.writes, [])
                    self.assertIn(case["expect"].get("reason") or case["expect"].get("error"), (got.get("reason"), got.get("error")), got)

    def test_merging_again_and_a_lost_answer(self):
        live, repo, head = merge_case()
        live.lost = True
        self.assertTrue(call(live, "flow_ops_merge", repo=repo, pr=7)["merged"])
        again = call(live, "flow_ops_merge", repo=repo, pr=7)
        self.assertEqual((again["merged"], again["already"], len(live.writes)), (True, True, 1))
        live, repo, head = merge_case()
        live.dropped = True
        self.assertEqual(call(live, "flow_ops_merge", repo=repo, pr=7)["error"], "merge_not_done")

    def test_what_github_or_the_repo_does_not_allow(self):
        live, repo, head = merge_case()
        live.status = 409
        got = call(live, "flow_ops_merge", repo=repo, pr=7)
        self.assertEqual((got["merged"], got["reason"]), (False, "github_refused"))
        live, repo, head = merge_case()
        live.answers[f"/repos/{repo}"] = {"allow_merge_commit": False}
        call(live, "flow_ops_merge", repo=repo, pr=7)
        self.assertEqual(live.writes[0][2]["merge_method"], "squash")
        live, repo, head = merge_case()
        live.answers[f"/repos/{repo}"] = {"allow_merge_commit": False, "allow_squash_merge": False}
        got = call(live, "flow_ops_merge", repo=repo, pr=7)
        self.assertEqual((got["reason"], live.writes), ("merge_method_not_allowed", []), "never by rebase")
        live, repo, head = merge_case()
        live.status = 405
        got = call(live, "flow_ops_merge", repo=repo, pr=7)
        self.assertEqual(([w[2] for w in live.writes], got["merged"]), ([{"sha": head, "merge_method": m} for m in ("merge", "squash")], False), "a branch with a linear history takes only the second")

    def test_only_into_the_default_branch(self):
        live, repo, head = merge_case()
        pull = live.answers[f"/repos/{repo}/pulls/7"]
        live.answers[f"/repos/{repo}/pulls/7"] = {**pull, "base": {**pull["base"], "repo": {"default_branch": "trunk"}}}
        got = call(live, "flow_ops_merge", repo=repo, pr=7)
        self.assertEqual((got["merged"], live.writes), (False, []), got)


REPO, PR, STORY = "example/widget", 7, 21


def story(*posts, labels=()):
    """GitHub for one story whose pull request has these comments: (user, text)."""
    comments = [{"id": 100 + i, "user": u, "body": b, "created_at": f"2026-01-01T00:{i:02}:00Z"} for i, (u, b) in enumerate(posts)]
    source = {"number": PR, "pull_request": {}, "user": BOT, "body": f"Closes #{STORY}", "repository": {"full_name": REPO}}
    return Live({
        f"/repos/{REPO}/pulls/{PR}": {"state": "open", "body": f"Closes #{STORY}", "user": BOT, "head": {"sha": "9" * 40}, "base": {"ref": "main", "repo": {"default_branch": "main"}}},
        f"/repos/{REPO}/pulls/{PR}/reviews{PAGE}": [], f"/repos/{REPO}/issues/{PR}/comments{PAGE}": comments, f"/repos/{REPO}/issues/{STORY}/comments{PAGE}": [],
        f"/repos/{REPO}/issues/{STORY}/timeline{PAGE}": [{"event": "cross-referenced", "actor": BOT, "source": {"issue": source}}],
        f"/repos/{REPO}/issues/{STORY}": {"labels": [{"name": n} for n in labels]},
        f"/repos/{REPO}/collaborators/dev/permission": {"permission": "write"}, f"/repos/{REPO}/collaborators/stranger/permission": {"permission": "read"}})


def failed(n):
    return BOT, fleet_attempts.qa_comment({"pr": PR, "story": STORY, "head_sha": f"{n:040x}", "criteria": [{"id": "AC1", "criterion": "works", "result": "fail"}]})


def result(overall="fail", head="9" * 40):
    return {**next(c for c in shared("qa_gate.json")["cases"] if c["result"].get("overall") == overall)["result"], "repo": REPO, "pr": PR, "story": STORY, "head_sha": head}


class RecordTest(unittest.TestCase):
    def test_a_qa_failure_is_recorded_once_and_counts(self):
        live = story()
        got = call(live, "flow_ops_record_qa", result=result())
        self.assertEqual((got["action"], got["posted"], got["failed_attempts"], len(live.writes)), ("send-back-to-cody", True, 1, 1), got)
        self.assertIsNotNone(read_marker(live.writes[0][2]["body"], "fleet-qa-result"))
        got = call(live, "flow_ops_record_qa", result=result())
        self.assertEqual((got["posted"], got["already"], got["failed_attempts"], len(live.writes)), (False, True, 1, 1), got)
        got = call(story(), "flow_ops_record_qa", result=result("pass"))
        self.assertEqual((got["action"], got["posted"]), ("move-to-review", False))

    def test_a_stranger_cannot_keep_a_failure_from_being_recorded(self):
        live = story((STRANGER, fleet_attempts.qa_comment(result())))
        self.assertTrue(call(live, "flow_ops_record_qa", result=result())["posted"])

    def test_the_fifth_failure_stops_the_story_and_the_label_follows(self):
        live = story(*map(failed, range(4)))
        got = call(live, "flow_ops_record_qa", result=result())
        self.assertEqual(got["action"], "stop-story")
        got = call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)
        self.assertEqual((got["stopped"], got["label_changed"]), (True, True))
        writes = len(live.writes)
        got = call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)
        self.assertEqual((got["stopped"], got["posted"], got["label_changed"], len(live.writes)), (True, False, False, writes), "said once")
        comments = f"/repos/{REPO}/issues/{PR}/comments{PAGE}"
        live.answers[comments].append({"id": 900, "user": STRANGER, "body": "go on", "created_at": "2026-03-01T00:00:00Z"})
        self.assertTrue(call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)["stopped"])
        live.answers[comments].append({"id": 901, "user": DEV, "body": "go on", "created_at": "2026-03-02T00:00:00Z"})
        got = call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)
        self.assertEqual((got["stopped"], got["label_changed"], live.answers[f"/repos/{REPO}/issues/{STORY}"]["labels"]), (False, True, []), got)

    def test_a_restart_begins_a_new_count_and_a_stranger_starts_nothing(self):
        comments = f"/repos/{REPO}/issues/{PR}/comments{PAGE}"
        live = story(*map(failed, range(5)))
        call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)
        for n in range(3):
            live.answers[comments].append({"id": 900 + n, "user": STRANGER, "body": "hi", "created_at": f"2026-03-0{n + 1}T00:00:00Z"})
            self.assertFalse(call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)["posted"])
        live = story(*map(failed, range(4)), (BOT, fleet_attempts.qa_comment(result(), True)), (DEV, "go on"))
        got = call(live, "flow_ops_record_qa", result=result())
        self.assertEqual((got["posted"], got["failed_attempts"]), (True, 1), got)
        self.assertEqual(call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)["failed_attempts"], 1)

    def test_a_record_that_a_workflow_of_the_product_posts_is_none(self):
        for login, counts in (("acme-rev[bot]", True), ("github-actions[bot]", False), ("GitHub-Actions[bot]", False)):
            self.assertEqual(fleet_issues.trusted(REPO, {"user": {"login": login, "type": "Bot"}}), counts, login)

    def test_flos_record_of_a_go_after_the_stop_begins_a_new_count(self):
        go = lambda at: fleet_markers.format_marker("fleet-next-step", {"v": 1, "step": "story_goes_on", "key": "k", "epic": 1, "go": at})  # noqa: E731
        stop = (BOT, fleet_attempts.qa_comment(result(), True))
        flo, workflow = ({"login": n, "type": "Bot"} for n in ("other-flo[bot]", "github-actions[bot]"))
        after = "2026-01-01T00:04:30Z"
        # BOT opened the story's pull request, so it wrote the code.
        for who, at, posted, count in ((flo, "2025-12-31T00:00:00Z", False, 5), (flo, "9999-01-01T00:00:00Z", False, 5), (flo, "zzz", False, 5), (BOT, after, False, 5), (workflow, after, False, 5), (flo, after, True, 1)):
            live = story(*map(failed, range(4)), stop, (who, go(at)))
            got = call(live, "flow_ops_record_qa", result=result())
            self.assertEqual((got["posted"], got["failed_attempts"]), (posted, count), got)
            self.assertEqual(call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)["stopped"], not posted)

    def test_a_pull_request_of_flo_that_only_names_the_story_does_not_refuse_her_record_of_a_go(self):
        flo = {"login": "other-flo[bot]", "type": "Bot"}
        go = fleet_markers.format_marker("fleet-next-step", {"v": 1, "step": "story_goes_on", "key": "k", "epic": 1, "go": "2026-01-01T00:04:30Z"})
        for said, posted, count in ((f"The map of #{STORY}", True, 1), (f"Closes #{STORY}", False, 5)):
            live = story(*map(failed, range(4)), (BOT, fleet_attempts.qa_comment(result(), True)), (flo, go))
            live.answers[f"/repos/{REPO}/issues/{STORY}/timeline{PAGE}"].append({"event": "cross-referenced", "actor": flo, "source": {"issue": {"number": 6, "pull_request": {}, "user": flo, "body": said, "repository": {"full_name": REPO}}}})
            live.answers.update({f"/repos/{REPO}/pulls/6": {"state": "closed", "body": said, "user": flo}, f"/repos/{REPO}/pulls/6/reviews{PAGE}": [], f"/repos/{REPO}/issues/6/comments{PAGE}": []})
            got = call(live, "flow_ops_record_qa", result=result())
            self.assertEqual((got["posted"], got["failed_attempts"]), (posted, count), got)

    def test_whose_label_it_is_decides_and_not_which_pull_request(self):
        issue, timeline = f"/repos/{REPO}/issues/{STORY}", f"/repos/{REPO}/issues/{STORY}/timeline{PAGE}"
        for who, off in ((BOT, True), (DEV, False)):
            live = story(labels=["blocked"])
            self.assertNotIn("label_changed", call(live, "flow_ops_sync_stop", repo=REPO, pr=PR), "nobody stopped it")
            # The stop is not on this pull request.
            live.answers[f"/repos/{REPO}/issues/{STORY}/comments{PAGE}"] = [{"id": 1, "user": BOT, "body": with_marker("stopped", format_marker("fleet-story-stopped", {"v": 1, "pr": 3})), "created_at": "2026-01-01T00:00:00Z"},
                                                                          {"id": 2, "user": DEV, "body": "go on", "created_at": "2026-01-02T00:00:00Z"}]
            live.answers[timeline].append({"event": "labeled", "actor": who, "label": {"name": "blocked"}})
            got = call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)
            self.assertEqual((got["label_changed"], live.answers[issue]["labels"] == []), (off, off))

    def test_a_label_set_for_another_reason_stays(self):
        live = story(labels=["blocked"])
        got = call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)
        self.assertEqual((got["stopped"], live.writes), (False, []))

    def test_a_label_github_did_not_take_is_an_error(self):
        live = story(*map(failed, range(5)))
        call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)
        live.answers[f"/repos/{REPO}/issues/{STORY}"]["labels"] = []
        live.status = 404
        self.assertEqual(call(live, "flow_ops_sync_stop", repo=REPO, pr=PR)["error"], "label_not_changed")

    def test_a_comment_in_own_words_carries_no_record_and_no_secret(self):
        for said, error in ((with_marker("x", format_marker("fleet-verdict", {"v": 1})), "input_invalid"), ("<!--\nFLEET-qa-result {} -->", "input_invalid"), ("gh" + "p_" + "a" * 36, "secret_rejected"), ("", "input_invalid"), (None, "input_invalid"), ("x" * 70_000, "input_invalid")):
            live = story()
            got = call(live, "flow_ops_comment", repo=REPO, number=PR, text=said)
            self.assertEqual((got["error"], live.writes), (error, []))
        live = story()
        got = call(live, "flow_ops_comment", repo=REPO, number=PR, text="Done: x. <!-- hidden -->")
        self.assertEqual((got["ok"], live.writes[0][2]["body"]), (True, "Done: x. &lt;!-- hidden -->"))
        for bad in ({"repo": "../x", "number": 1}, {"repo": REPO, "number": 0}, {"repo": REPO, "number": "1/labels"}):
            self.assertEqual(call(story(), "flow_ops_comment", text="hi", **bad)["error"], "input_invalid")

    def test_a_lost_answer_is_looked_up(self):
        live = story()
        live.lost = True
        self.assertTrue(call(live, "flow_ops_comment", repo=REPO, number=PR, text="hi")["ok"])
        live.lost, live.dropped = False, True
        self.assertEqual(call(live, "flow_ops_comment", repo=REPO, number=PR, text="hi")["error"], "comment_not_posted", "the same text from before is not taken for it")


class PackageTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        field = lambda name, key: re.search(rf"(?m)^{key}:\s*(\S+)", (HERE / name).read_text(encoding="utf-8")).group(1)
        self.assertEqual((field("skill.yaml", "id"), field("skill.yaml", "version")), (field("fleet-skill.yaml", "id"), field("fleet-skill.yaml", "version")))
        self.assertIn("flow_ops_merge", flow_ops.tools()[0]["handler"]({}, {}))

    def test_a_dry_run_calls_nothing(self):
        for tool in flow_ops.tools()[1:]:
            self.assertTrue(json.loads(tool["handler"]({}, {"dryRun": True}))["dryRun"])


if __name__ == "__main__":
    unittest.main()
