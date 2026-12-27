"""The gate tools as an agent calls them, against a local stand-in for GitHub."""
import json
import unittest
from pathlib import Path

import fleet_markers
import review
from tests.fake_github import RUN_TOKEN, FakeGitHub

HERE = Path(__file__).resolve().parent


def call(module, name, arguments, context=None):
    return next(t for t in module.tools() if t["name"] == name)["handler"](arguments, context or {})


class GateToolTest(unittest.TestCase):
    def test_shared_cases(self):
        shared = json.loads((HERE / "fixtures" / "pin_check.json").read_text(encoding="utf-8"))
        self.assertGreater(len(shared["cases"]), 10)
        for case in shared["cases"]:
            env = {"FLEET_REVIEWER_LOGIN": case["reviewer"]} if "reviewer" in case else {}
            with self.subTest(case["name"]), FakeGitHub({**shared["github"], **case["github"]}, env) as github:
                got = json.loads(call(review, "review_pin_check", {"repo": case["repo"], "pr": case["pr"]}))
                self.assertEqual(got["ok"], "error" not in case["expect"], got)
                self.assertEqual(got, {**got, **case["expect"]})
                self.assertEqual({method for method, _ in github.calls}, {"GET"}, "a gate only reads")
                self.assertEqual(github.auth, {f"Bearer {RUN_TOKEN}"})

    def test_the_comment_to_post_ends_with_the_record(self):
        shared = json.loads((HERE / "fixtures" / "pin_check.json").read_text(encoding="utf-8"))
        with FakeGitHub(shared["github"]):
            got = json.loads(call(review, "review_pin_check", {"repo": "example/widget-deploy", "pr": 7}))
        self.assertEqual(fleet_markers.parse_pin_check(got["comment"]), got["record"])

    def test_check_findings(self):
        def check(reply, round_no=1, **more):
            return json.loads(call(review, "review_check_findings", {"juror": "juror-1", "round": round_no, "reply": reply, "changed_files": ["a.ts"], **more}))
        question = {"severity": "owner-decision", "file": "a.ts", "line": 3, "finding": "is it public?", "rule": "auth", "change": "require-auth", "safe_placeholder": "require-auth"}
        self.assertEqual(check([question])["findings"], [{"id": "juror-1-1", **question}])
        self.assertEqual(check({"findings": []})["findings"], [])
        for bad in ("fine", [{**question, "severity": "major"}], [{**question, "file": "b.ts"}], [{**question, "line": 0}], [{**question, "finding": " "}]):
            self.assertEqual(check(bad)["error"], "model_reply_invalid", bad)
        self.assertEqual(check([], 2)["error"], "model_reply_invalid", "round 2 needs the changed lines")
        late = {**question, "severity": "blocker", "line": 90}
        got = check([question, late], 2, changed_lines=[{"file": "a.ts", "line": 3}])
        self.assertEqual(([f["line"] for f in got["findings"]], [f["line"] for f in got["late_blockers"]]), ([3], [90]))
        self.assertEqual(check([{**late, "severity": "bug"}], 2, changed_lines=[])["error"], "finding_out_of_scope")
        self.assertTrue(check([{**late, "severity": "bug"}], 2, changed_lines=[], previous_kept=[{"file": "a.ts", "line": 88}])["ok"])


if __name__ == "__main__":
    unittest.main()
