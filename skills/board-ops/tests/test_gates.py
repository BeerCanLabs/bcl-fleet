"""The gate tools as an agent calls them, against a local stand-in for GitHub."""
import json
import os
import unittest
from pathlib import Path
from unittest import mock

import board_ops
import fleet_attempts
from tests.fake_github import RUN_TOKEN, FakeGitHub

HERE = Path(__file__).resolve().parent


def call(module, name, arguments, context=None):
    return next(t for t in module.tools() if t["name"] == name)["handler"](arguments, context or {})


class GateToolTest(unittest.TestCase):
    def test_shared_cases(self):
        shared = json.loads((HERE / "fixtures" / "merge_gate.json").read_text(encoding="utf-8"))
        self.assertGreater(len(shared["cases"]), 10)
        for case in shared["cases"]:
            env = {"FLEET_REVIEWER_LOGIN": case["reviewer"]} if "reviewer" in case else {}
            with self.subTest(case["name"]), FakeGitHub({**shared["github"], **case["github"]}, env) as github:
                got = json.loads(call(board_ops, "board_ops_merge_gate", {"repo": case["repo"], "pr": case["pr"]}))
                self.assertEqual(got["ok"], "error" not in case["expect"], got)
                self.assertEqual(got, {**got, **case["expect"]})
                self.assertEqual({method for method, _ in github.calls}, {"GET"}, "a gate only reads")
                self.assertEqual(github.auth, {f"Bearer {RUN_TOKEN}"})

    def test_a_stopped_story_is_not_merged_whatever_was_approved(self):
        shared = json.loads((HERE / "fixtures" / "merge_gate.json").read_text(encoding="utf-8"))
        case = next(c for c in shared["cases"] if c["expect"].get("merge") and c["pr"] == 7)
        github = {**shared["github"], **case["github"]}
        path = f"/repos/{case['repo']}/issues/7/comments?per_page=100&page=1"
        failed = lambda n: {"user": {"login": "acme-flo[bot]", "type": "Bot"}, "created_at": f"2026-01-01T00:00:0{n}Z", "body": fleet_attempts.qa_comment(
            {"pr": 7, "story": 1, "head_sha": f"{n:040x}", "criteria": [{"id": "AC1", "criterion": "works", "result": "fail"}]})}
        env = {"FLEET_REVIEWER_LOGIN": case["reviewer"]} if "reviewer" in case else {}
        for failures, reason in ((4, case["expect"]["reason"]), (5, "story_stopped")):
            with FakeGitHub({**github, path: [*github[path], *map(failed, range(failures))]}, env):
                got = json.loads(call(board_ops, "board_ops_merge_gate", {"repo": case["repo"], "pr": 7}))
            self.assertEqual((got["merge"], got["reason"]), (failures < 5, reason), got)

    def test_an_apps_change_to_the_owners_rule_waits_for_a_person(self):
        import base64
        shared = json.loads((HERE / "fixtures" / "merge_gate.json").read_text(encoding="utf-8"))
        case = next(c for c in shared["cases"] if c["expect"].get("merge") and c["pr"] == 7)
        github, repo = {**shared["github"], **case["github"]}, f"/repos/{case['repo']}"
        env = {"FLEET_REVIEWER_LOGIN": case["reviewer"]} if "reviewer" in case else {}
        pull, reviews = github[f"{repo}/pulls/7"], f"{repo}/pulls/7/reviews?per_page=100&page=1"
        head, base = pull["head"]["sha"], pull["base"]["ref"]
        said = lambda t: {"content": base64.b64encode(t.encode()).decode()}

        def gate(owner: str, author: str = "Bot", approved_by: str | None = None, then: str | None = None) -> dict:
            rule = f"<!-- rule-owner: {owner} -->\n# R\n\nsix\n"
            person = [{"user": {"login": approved_by, "type": "User"}, "state": "APPROVED", "commit_id": head, "submitted_at": "2026-01-01T00:00:00Z", "body": ""}] if approved_by else []
            person += [{**person[0], "state": then}] if then else []
            answers = {**github, f"{repo}/pulls/7": {**pull, "changed_files": 1, "user": {**pull["user"], "type": author}}, reviews: [*person, *github[reviews]],
                       f"{repo}/pulls/7/files?per_page=100&page=1": [{"filename": "process/r.md", "status": "modified"}], f"{repo}/compare/{base}...{head}": {"merge_base_commit": {"sha": "c" * 40}},
                       **{f"{repo}/contents/docs/RULE_OWNERS.md?ref={ref}": said("markers") for ref in ("c" * 40, base)}, f"{repo}/contents/process?ref={head}": [{"name": "r.md", "type": "file"}], f"{repo}/contents/process/r.md?ref={'c' * 40}": said(rule), f"{repo}/contents/process/r.md?ref={base}": said(rule),
                       f"{repo}/contents/process/r.md?ref={head}": said(rule.replace("six", "ten")), f"{repo}/collaborators/dev/permission": {"permission": "write"}, f"{repo}/collaborators/stranger/permission": {"permission": "read"}}
            with FakeGitHub(answers, env):
                return json.loads(call(board_ops, "board_ops_merge_gate", {"repo": case["repo"], "pr": 7}))
        self.assertTrue(gate("agent")["merge"])
        got = gate("dale")
        self.assertEqual((got["merge"], got["reason"], got["refused"][0]["section"]), (False, "owners_rule_changed", "R"), got)
        self.assertFalse(gate("dale", approved_by="stranger")["merge"])
        self.assertTrue(gate("dale", approved_by="dev")["merge"])
        self.assertFalse(gate("dale", approved_by="dev", then="CHANGES_REQUESTED")["merge"], "a withdrawn approval")
        self.assertTrue(gate("dale", author="User")["merge"], "a person's own pull request")
        plain = {**github[reviews][-1]["user"], "type": "User"}
        github[reviews] = [{**r, "user": plain} for r in github[reviews]]
        self.assertFalse(gate("dale")["merge"], "the fleet's reviewer is an agent, also on a plain account")

    def test_no_story_it_closes_may_be_stopped(self):
        shared = json.loads((HERE / "fixtures" / "merge_gate.json").read_text(encoding="utf-8"))
        case = next(c for c in shared["cases"] if c["expect"].get("merge") and c["pr"] == 7)
        github, repo, page = {**shared["github"], **case["github"]}, f"/repos/{case['repo']}", "?per_page=100&page=1"
        env = {"FLEET_REVIEWER_LOGIN": case["reviewer"]} if "reviewer" in case else {}
        bot = {"login": "acme-flo[bot]", "type": "Bot"}
        failed = [{"user": bot, "created_at": f"2026-01-01T00:00:0{n}Z", "body": fleet_attempts.qa_comment({"pr": 5, "story": 22, "head_sha": f"{n:040x}", "criteria": []})} for n in range(5)]
        old = {"event": "cross-referenced", "actor": bot, "source": {"issue": {"number": 5, "pull_request": {}, "user": bot, "body": "Closes #22", "repository": {"full_name": case["repo"]}}}}
        for author in (bot, {"login": "stranger", "type": "User"}):
            for closes, merge in (("Closes #21\nCloses #22", False), ("Closes #21", True)):
                answers = {**github, f"{repo}/pulls/7": {**github[f"{repo}/pulls/7"], "user": author, "body": closes, "changed_files": 0}, f"{repo}/pulls/7/files{page}": [], f"{repo}/collaborators/stranger/permission": {"permission": "read"},
                           f"{repo}/issues/5/comments{page}": failed, f"{repo}/pulls/5/reviews{page}": [], **{f"{repo}/issues/{n}/comments{page}": [] for n in (21, 22)},
                           f"{repo}/issues/21/timeline{page}": [], f"{repo}/issues/22/timeline{page}": [old]}
                with FakeGitHub(answers, env):
                    got = json.loads(call(board_ops, "board_ops_merge_gate", {"repo": case["repo"], "pr": 7}))
                self.assertEqual((got["merge"], got["reason"] == "story_stopped"), (merge, not merge), got)

    def test_the_caller_cannot_state_the_facts(self):
        shared = json.loads((HERE / "fixtures" / "merge_gate.json").read_text(encoding="utf-8"))
        case = next(c for c in shared["cases"] if c["name"] == "a required check failed")
        claims = {"author": "somebody", "reviewer": "example-cody[bot]", "reviewer_login": "example-cody[bot]", "checks_green": True, "ci_green": True, "head_sha": "9" * 40, "merge": True}
        with FakeGitHub({**shared["github"], **case["github"]}):
            got = json.loads(call(board_ops, "board_ops_merge_gate", {"repo": case["repo"], "pr": 7, **claims}))
        self.assertEqual((got["merge"], got["reason"], got["head_sha"]), (False, "checks_not_green", "1" * 40))

    def test_no_route_a_bad_name_and_a_redirect_never_merge(self):
        with mock.patch.dict(os.environ, {"GITHUB_BASE_URL": "", "FACTORY_RUN_TOKEN": ""}):
            got = json.loads(call(board_ops, "board_ops_merge_gate", {"repo": "example/widget", "pr": 7}))
        self.assertEqual((got["ok"], got["error"]), (False, "github_not_configured"))
        with FakeGitHub({"/repos/example/widget/pulls/7": {"$status": 301, "$location": "/elsewhere"}}) as github:
            for repo, pr in (("example/..", 7), ("example", 7), (None, 7), ("example/widget", 0), ("example/widget", True), ("example/widget", "7")):
                got = json.loads(call(board_ops, "board_ops_merge_gate", {"repo": repo, "pr": pr}))
                self.assertEqual((got["ok"], got["error"]), (False, "input_invalid"), (repo, pr))
            self.assertEqual(github.calls, [])
            self.assertEqual(json.loads(call(board_ops, "board_ops_merge_gate", {"repo": "example/widget", "pr": 7}))["error"], "github_failed")
            self.assertEqual(len(github.calls), 1, "the redirect is not followed")

    def test_settings_in_an_unknown_form_hold(self):
        shared = json.loads((HERE / "fixtures" / "merge_gate.json").read_text(encoding="utf-8"))
        import base64
        path = "/repos/example/widget/contents/sdlc.yaml?ref=main"
        for text in ("review: {reviewer_login: x}\n", "review:\n  reviewer_login: &a x\n", "required_checks: [a, 'b\n", "review:\n  reviewer_login: x\nreview:\n  reviewer_login: y\n"):
            with self.subTest(text), FakeGitHub({**shared["github"], path: {"content": base64.b64encode(text.encode()).decode()}}):
                self.assertEqual(json.loads(call(board_ops, "board_ops_merge_gate", {"repo": "example/widget", "pr": 7}))["error"], "settings_unreadable")

    def test_dry_run_calls_nothing(self):
        with FakeGitHub({}) as github:
            for name, arguments in (("board_ops_merge_gate", {"repo": "example/widget", "pr": 7}), ("board_ops_qa_gate", {"result": {}})):
                self.assertTrue(json.loads(call(board_ops, name, arguments, {"dryRun": True}))["dryRun"])
            self.assertEqual(github.calls, [])


if __name__ == "__main__":
    unittest.main()
