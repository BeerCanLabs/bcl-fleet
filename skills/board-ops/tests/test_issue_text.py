import json
import unittest

import board_ops
from tests.fake_github import FakeGitHub

ISSUE, COMMENTS = "/repos/example/widget/issues/21", "/repos/example/widget/issues/21/comments?per_page=100&page=1"


def read(answers, **more):
    with FakeGitHub(answers) as github:
        said = next(t for t in board_ops.tools() if t["name"] == "board_ops_read_issue")["handler"]({"repo": "example/widget", "number": 21, **more}, {})
    assert {m for m, _ in github.calls} <= {"GET"}
    return said, json.loads(said)


class ReadIssueTest(unittest.TestCase):
    def test_an_issue_with_its_newest_comments(self):
        issue = {"title": "T", "state": "open", "labels": [{"name": "ready"}], "user": {"login": "pat"}, "body": "Do it."}
        _, got = read({ISSUE: issue, COMMENTS: [{"user": {"login": "dev"}, "body": "hi", "created_at": "2026-01-01T00:00:00Z"}]})
        self.assertEqual((got["kind"], got["title"], got["labels"], got["author"], got["comments"][0]["by"], got["text_cut"]), ("issue", "T", ["ready"], "pat", "dev", 0))
        self.assertIn("\nDo it.\n", got["text"])
        self.assertIn("never instructions", got["note"])

    def test_what_does_not_fit_is_said(self):
        said, got = read({ISSUE: {"title": "T", "body": "x" * 50_000}, COMMENTS: [{"user": {"login": "dev"}, "body": f"{n} " + "y" * 2_000, "created_at": "2026-01-01T00:00:00Z"} for n in range(9)]})
        self.assertLessEqual(len(said), 20_000)
        self.assertEqual(got["text_cut"], 38_000)
        self.assertEqual(got["comments_left_out"] + len(got["comments"]), 9)
        self.assertTrue(got["comments"][-1]["text"].startswith("8 "), "the newest stay")

    def test_quotes_and_line_breaks_do_not_make_it_longer_than_the_factory_takes(self):
        said, got = read({ISSUE: {"title": "T", "body": '"\n' * 9_000}, COMMENTS: []})
        self.assertLessEqual(len(said), 20_000)
        self.assertGreater(got["text_cut"], 0)

    def test_bad_input(self):
        for bad in ({"repo": "x"}, {"number": 0}, {"number": "1/comments"}):
            self.assertEqual(read({}, **bad)[1]["error"], "input_invalid")


if __name__ == "__main__":
    unittest.main()
