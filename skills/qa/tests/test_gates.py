"""The gate tools as an agent calls them, against a local stand-in for GitHub."""
import json
import unittest
from pathlib import Path

import qa
from tests.fake_github import FakeGitHub

HERE = Path(__file__).resolve().parent


def call(module, name, arguments, context=None):
    return next(t for t in module.tools() if t["name"] == name)["handler"](arguments, context or {})


class GateToolTest(unittest.TestCase):
    def test_shared_cases(self):
        shared = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))
        for case in shared["cases"]:
            pull = {"state": "open", "user": {"login": "a"}, "head": {"sha": case["head"]}, "base": {"ref": "main", "repo": {"default_branch": "main"}}}
            with self.subTest(case["name"]), FakeGitHub({"/repos/example-org/widget-shop/pulls/7": pull}) as github:
                got = json.loads(call(qa, "qa_result_gate", {"result": case["result"], "current_head_sha": "f" * 40}))
                self.assertEqual(got, {"ok": True, **case["expect"]})
                self.assertLessEqual(len(github.calls), 1)

    def test_the_head_comes_from_github_or_nothing_is_decided(self):
        result = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][0]["result"]
        with FakeGitHub({}):
            got = json.loads(call(qa, "qa_result_gate", {"result": result}))
        self.assertEqual((got["ok"], got["error"]), (False, "github_failed"))

    def test_the_products_setting_is_reported(self):
        case = json.loads((HERE / "fixtures" / "qa_gate.json").read_text(encoding="utf-8"))["cases"][1]
        self.assertIs(qa.qa_gate.decide(case["result"], case["head"], True)["counts_toward_send_back_limit"], True)


if __name__ == "__main__":
    unittest.main()
