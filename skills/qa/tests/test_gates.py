"""The gate tools as an agent calls them, against a local stand-in for GitHub."""
import json
import unittest
from pathlib import Path

import qa
import qa_gate
from tests.fake_github import FakeGitHub

HERE = Path(__file__).resolve().parent


def call(module, name, arguments, context=None):
    return next(t for t in module.tools() if t["name"] == name)["handler"](arguments, context or {})


PAGE = "?per_page=100&page=1"


def story(case: dict, posts=(), body="Closes #21") -> dict:
    """GitHub's answers for the pull request of a case, with `posts` (user, text) as its comments."""
    base = "/repos/example-org/widget-shop"
    return {
        f"{base}/pulls/7": {"state": "open", "user": {"login": "acme-cody[bot]", "type": "Bot"}, "body": body, "head": {"sha": case["head"]}, "base": {"ref": "main", "repo": {"default_branch": "main"}}},
        f"{base}/pulls/7/reviews{PAGE}": [],
        f"{base}/issues/7/comments{PAGE}": [{"user": user, "body": text, "created_at": f"2026-01-01T00:{i:02}:00Z"} for i, (user, text) in enumerate(posts)],
        f"{base}/issues/21/timeline{PAGE}": [],
        f"{base}/issues/21/comments{PAGE}": [],
        f"{base}/collaborators/stranger/permission": {"permission": "read"},
        f"{base}/collaborators/dev/permission": {"permission": "write"},
    }


class GateToolTest(unittest.TestCase):
    def test_shared_cases(self):
        shared = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))
        for case in shared["cases"]:
            with self.subTest(case["name"]), FakeGitHub(story(case)) as github:
                got = json.loads(call(qa, "qa_result_gate", {"result": case["result"], "current_head_sha": "f" * 40}))
                more = {"failed_attempts": 1, "limit": 5, "comment": got.get("comment")} if case["expect"]["action"] == "send-back-to-cody" else {}
                self.assertEqual(got, {"ok": True, **case["expect"], **more})
                self.assertTrue(all(method == "GET" for method, _ in github.calls))

    def test_repeated_qa_failures_stop_the_story(self):
        case = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][1]
        flo, posts, seen = {"login": "acme-flo[bot]", "type": "Bot"}, [], []
        for n in range(1, 7):
            head = f"{n:040x}"
            with FakeGitHub(story({"head": head}, posts)):
                got = json.loads(call(qa, "qa_result_gate", {"result": {**case["result"], "head_sha": head}}))
            seen.append((got["action"], got["failed_attempts"]))
            posts.append((flo, got["comment"]))
        self.assertEqual(seen, [*(("send-back-to-cody", n) for n in range(1, 5)), ("stop-story", 5), ("stop-story", 6)])
        self.assertEqual([qa_gate.fleet_attempts.parse_qa_result(text).get("stopped") for _, text in posts], [None] * 4 + [True, True])
        self.assertIn("Stopped after 5 failed attempts (limit 5): 0 review send-backs, 5 QA failures, 0 juror errors.", posts[4][1])
        head = f"{7:040x}"
        passing = {**json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][0]["result"], "head_sha": head}
        for who, action in ((("stranger", "User"), "hold"), (("dev", "User"), "move-to-review")):
            with self.subTest(who[0]), FakeGitHub(story({"head": head}, [*posts, ({"login": who[0], "type": who[1]}, "go on")])):
                self.assertEqual(json.loads(call(qa, "qa_result_gate", {"result": passing}))["action"], action)

    def test_gating_the_same_failure_again_does_not_count_it_twice(self):
        case = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][1]
        with FakeGitHub(story(case)):
            first = json.loads(call(qa, "qa_result_gate", {"result": case["result"]}))
        with FakeGitHub(story(case, [({"login": "acme-flo[bot]", "type": "Bot"}, first["comment"])])):
            again = json.loads(call(qa, "qa_result_gate", {"result": case["result"]}))
        self.assertEqual(again, first)

    def test_a_result_for_another_story_is_not_counted(self):
        case = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][1]
        with FakeGitHub(story(case, body="Closes #4")):
            self.assertEqual(json.loads(call(qa, "qa_result_gate", {"result": case["result"]}))["error"], "story_mismatch")
        with FakeGitHub(story(case, body="Closes #4\nCloses #21")):
            self.assertEqual(json.loads(call(qa, "qa_result_gate", {"result": case["result"]}))["action"], "send-back-to-cody", "it closes this one too")

    def test_a_failure_on_a_draft_is_not_an_attempt(self):
        case = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][1]
        answers = story(case)
        answers["/repos/example-org/widget-shop/pulls/7"]["draft"] = True
        with FakeGitHub(answers):
            got = json.loads(call(qa, "qa_result_gate", {"result": case["result"]}))
        self.assertEqual((got["action"], got["reason"], "comment" in got), ("hold", "pull_request_is_draft", False))
        answers["/repos/example-org/widget-shop/pulls/7"].update(draft=False, body='Closes #21\n<!-- fleet-self-check {"v":1,"head_sha":"' + "0" * 40 + '","passed":true} -->')
        with FakeGitHub(answers):
            got = json.loads(call(qa, "qa_result_gate", {"result": case["result"]}))
        self.assertEqual((got["action"], got["reason"], "comment" in got), ("hold", "self_check_not_current", False), "pushed after the self-check")

    def test_the_head_comes_from_github_or_nothing_is_decided(self):
        result = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][0]["result"]
        with FakeGitHub({}):
            got = json.loads(call(qa, "qa_result_gate", {"result": result}))
        self.assertEqual((got["ok"], got["error"]), (False, "github_failed"))


if __name__ == "__main__":
    unittest.main()
