"""tessa_test_story against the stand-in for the factory."""
import json
import re
import unittest
from pathlib import Path
from unittest import mock

import tessa_jobs
import tessa_story
from fleet_markers import parse_qa_result
from tests.fake_jobs import REPO, FakeJobs

COMMIT, VERSION, BRANCH = "d" * 40, "a" * 40, "b" * 40
DEPLOYED = {"product": "notes", "environment": "test", "url": "https://n.example", "sha": VERSION, "status": "deployed"}
BASE = "/api/agent/products/notes"
STORY = "---\nkind: story\n---\nText"
TEST = tessa_story.tool()["handler"]
SEEN = {"id": "AC1", "criterion": "The list shows a note", "result": "pass", "evidence": [{"kind": "screenshot", "summary": "one item"}]}
INNER = {"id": "AC2", "criterion": "An empty note is refused", "result": "fail", "evidence": [{"kind": "other", "summary": tessa_story.NO_CHECK}]}
LOAD = {"id": "AC3", "criterion": "p95 is below 200 ms", "result": "fail", "evidence": [{"kind": "log", "summary": tessa_story.NO_LOAD}]}
BASEDATA = {"id": "INT-DB", "criterion": "What a user stores is there", "result": "fail", "evidence": [{"kind": "log", "summary": f"{tessa_story.DATABASE}: ok"}, {"kind": "log", "summary": "no form was found"}]}


class TessaStoryTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeJobs("fleet-tessa.yml", "fleet-tessa")
        self.comments: list[dict] = []
        self.checks = [{"name": "test", "status": "completed", "conclusion": "success"}]
        self.criteria, self.by_load, self.tested = [SEEN], [], {"environment": "test", "status": "tested"}
        self.fake.github.update({
            f"/repos/{REPO}/issues/3": {"body": STORY}, f"/repos/{REPO}/issues/8/comments": self.comments,
            f"/repos/{REPO}/pulls/8": {"number": 8, "state": "closed", "draft": False, "body": "Closes #3", "head": {"sha": BRANCH, "ref": "story-3"}, "base": {"sha": "c" * 40, "ref": "main", "repo": {"default_branch": "main"}}, "user": {"login": "cody[bot]"}},
            f"/repos/{REPO}/branches/main": {"name": "main", "protected": False}, f"/repos/{REPO}/rules/branches/main": [], f"/repos/{REPO}/commits/{BRANCH}/check-runs": {"total_count": 1, "check_runs": self.checks}, f"/repos/{REPO}/commits/{BRANCH}/status": {"statuses": []},
        })
        self.fake.portal.update({
            ("GET", f"{BASE}/environment"): (200, {"product": "notes", "environment": {"product": "notes", "cloud": "aws", "environment": "test"}, "repository": REPO}),
            ("GET", f"{BASE}/deployments/test"): (200, {"deployment": DEPLOYED}), ("POST", f"{BASE}/turns/test/release"): (200, {"released": True, "detail": ""}),
        })
        usual, ends = self.fake.answer, self.fake.add

        def answer(method, path, body):
            if method == "POST" and path.endswith("/issues/8/comments"):
                self.comments.append({"id": len(self.comments) + 1, "html_url": f"https://github.example/c{len(self.comments) + 1}", "user": {"type": "Bot", "login": "tessa[bot]"}, "body": body["body"]})
                return 201, self.comments[-1]
            if method == "POST" and path.endswith("/dispatches"):
                asked = json.loads(body["inputs"]["request"])
                got = usual(method, path, body)
                self.fake.runs[-1]["status"] = "completed"
                criteria = self.by_load if asked["checks"] == "load" else self.criteria
                self.fake.left[self.fake.runs[-1]["id"]] = {"ok": True, "product": "notes", "pr": 8, "headSha": VERSION, "tested": self.tested, "comment": "x", "result": {"overall": "fail", "criteria": criteria},
                                                           "asked": {"checks": asked["checks"], "healthPath": None, "apiPath": None, "story": STORY, "storyNumber": 3, "deployment": DEPLOYED}}
                return got
            return usual(method, path, body)
        for patch in (mock.patch.object(self.fake, "answer", answer), mock.patch.object(tessa_story, "PAUSE_SECONDS", 0)):
            patch.start()
            self.addCleanup(patch.stop)
        self.fake.__enter__()
        self.addCleanup(self.fake.__exit__)

    def ask(self, **over):
        out = json.loads(TEST({"product_id": "notes", "repo": REPO, "epic": 1, "map_id": "epic-1", "story": 3, "pr": 8, "commit": COMMIT, "sha": VERSION, **over}, {}))
        said = json.loads(out["wake_flow"].partition(". ")[2])
        self.assertEqual({k: said[k] for k in ("type", "agent", "repo", "epic", "product_id", "map_id", "story", "pr")}, {"type": "story-tested", "agent": "tessa", "repo": REPO, "epic": 1, "product_id": "notes", "map_id": "epic-1", "story": 3, "pr": 8})
        return out, said

    def test_the_story_is_tested_once_and_its_result_stands_on_the_pull_request(self):
        out, said = self.ask()
        self.assertEqual((out.get("overall"), said["outcome"]), ("pass", "tested"), out)
        body = self.comments[0]["body"]
        self.assertTrue(body.startswith(f"<!-- tessa-qa-result: {VERSION} -->"), "it frees the test environment")
        self.assertEqual(parse_qa_result(body), {"v": 1, "pr": 8, "story": 3, "head_sha": COMMIT, "tested_sha": VERSION, "overall": "pass", "failing": 0})
        out, said = self.ask()
        self.assertEqual((out["already"], said["outcome"], len(self.comments), len(self.fake.runs)), (True, "tested", 1, 1))

    def test_a_result_for_another_story_or_from_a_workflow_is_not_hers(self):
        said = tessa_story.report({"criteria": [SEEN], "overall": "pass"}, 4, 8, COMMIT, VERSION, "u")
        self.comments.append({"id": 90, "user": {"type": "Bot", "login": "tessa[bot]"}, "body": said})
        self.comments.append({"id": 91, "user": {"type": "Bot", "login": "github-actions[bot]"}, "body": said.replace('"story": 4', '"story": 3').replace('"story":4', '"story":3')})
        self.assertEqual((self.ask()[0].get("already"), len(self.fake.runs)), (None, 1))

    def test_what_the_repo_proves_counts_by_its_green_checks_and_nothing_else_is_made_good(self):
        self.criteria = [SEEN, INNER, BASEDATA]
        self.assertEqual(self.ask()[0]["overall"], "pass")
        self.comments.clear()
        self.checks[0]["conclusion"] = "failure"
        self.assertEqual({c["id"]: c["result"] for c in self.ask()[0]["criteria"]}, {"AC1": "pass", "AC2": "fail", "INT-DB": "pass"})
        self.comments.clear()
        self.checks[0]["conclusion"] = "success"
        self.criteria = [{**SEEN, "result": "fail", "evidence": [{"kind": "other", "summary": tessa_story.NO_CHECK}, {"kind": "log", "summary": "the page wrote the line above"}]}, {**BASEDATA, "evidence": [{"kind": "log", "summary": "health does not answer"}]}]
        out, said = self.ask()
        self.assertEqual((out["overall"], said["outcome"], {c["result"] for c in out["criteria"]}), ("fail", "tested", {"fail"}))

    def test_a_page_that_was_only_opened_is_said_to_be(self):
        opened = {**SEEN, "evidence": [*SEEN["evidence"], {"kind": "other", "summary": f"{tessa_story.ONLY_OPENED}: more"}]}
        self.criteria = [opened]
        self.assertEqual(self.ask()[0]["overall"], "pass")
        self.assertIn("| pass (only opened) |", self.comments[0]["body"])
        self.assertIn("She did not do what the criterion describes", self.comments[0]["body"])
        self.comments.clear()
        self.criteria = [{**SEEN, "evidence": [{"kind": "browser", "summary": tessa_story.ONLY_OPENED}]}]
        self.ask()
        self.assertNotIn("only opened)", self.comments[0]["body"], "a page cannot write it")

    def test_a_load_criterion_gets_a_load_job(self):
        self.criteria, self.by_load = [SEEN, LOAD], [{**LOAD, "result": "pass", "evidence": [{"kind": "log", "summary": "p95 90 ms"}]}]
        self.assertEqual((self.ask()[0]["overall"], len(self.fake.runs)), ("pass", 2))
        self.assertIn("p95 90 ms", self.comments[0]["body"])

    def test_what_could_not_be_tested_still_wakes_flo_and_posts_no_result(self):
        self.tested = {"environment": "test", "status": "not-tested", "reason": "it does not answer"}
        self.assertEqual((self.ask()[1]["outcome"], self.ask()[1]["needs"]), ("not-tested", "it does not answer"))
        self.fake.portal[("GET", f"{BASE}/deployments/test")] = (200, {"deployment": {**DEPLOYED, "sha": "e" * 40}})
        self.assertEqual(self.ask()[1]["outcome"], "not-deployed")
        self.criteria, self.tested = [], {"environment": "test", "status": "tested"}
        self.fake.portal[("GET", f"{BASE}/deployments/test")] = (200, {"deployment": DEPLOYED})
        self.assertEqual(self.ask()[1]["outcome"], "not-tested", "no criterion is no pass")
        self.assertEqual(self.comments, [])

    def test_the_job_still_says_it_with_these_words(self):
        src = Path(__file__).resolve().parents[3] / "qa" / "src"
        if not src.is_dir():
            self.skipTest("only the skill is here")
        said = " ".join(p.read_text(encoding="utf-8") for p in src.glob("*.ts"))
        for words in (tessa_story.NO_CHECK, tessa_story.NO_LOAD, tessa_story.DATABASE, tessa_story.ONLY_OPENED):
            self.assertIn(words, said)


if __name__ == "__main__":
    unittest.main()
