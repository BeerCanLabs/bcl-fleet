"""tessa_start and tessa_result against the stand-in for the factory."""
import json
import unittest

import tessa_jobs
from tests.fake_jobs import REPO, FakeJobs

HEAD = "a" * 40
ENV = {"product": "notes", "cloud": "aws", "environment": "test"}
DEPLOYED = {"product": "notes", "environment": "test", "url": "https://n.example", "sha": HEAD, "status": "deployed"}
BASE = "/api/agent/products/notes"
STORY = "---\nkind: story\n---\nText with \"quotes\" and $(a command)"
START, RESULT = (t["handler"] for t in tessa_jobs.tools())


class TessaJobsTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeJobs("fleet-tessa.yml", "fleet-tessa")
        self.fake.github[f"/repos/{REPO}/issues/3"] = {"body": STORY}
        self.fake.portal.update({
            ("GET", f"{BASE}/environment"): (200, {"product": "notes", "environment": ENV, "repository": REPO}),
            ("GET", f"{BASE}/deployments/test"): (200, {"deployment": DEPLOYED}),
            ("POST", f"{BASE}/turns/test/release"): (200, {"released": True, "detail": ""}),
        })
        self.fake.__enter__()
        self.addCleanup(self.fake.__exit__)

    def ask(self, tool, **arguments):
        return json.loads(tool({"product_id": "notes", **arguments}, {}))

    def test_the_story_and_the_records_go_into_the_job_as_they_are(self):
        self.assertTrue(self.ask(START, story=3, pr=7, head_sha=HEAD)["ok"])
        body, = self.fake.sent("POST", "/dispatches")
        self.assertEqual(json.loads(body["inputs"]["request"]), {"checks": "environment", "product": "notes", "environment": ENV, "deployment": DEPLOYED, "story": STORY, "storyNumber": 3, "pr": 7, "headSha": HEAD})

    def test_nothing_starts_without_a_story_a_deployment_or_a_full_commit(self):
        self.assertEqual(self.ask(START, story=3, pr=7, head_sha="main")["error"], "input_invalid")
        self.assertEqual(self.ask(START, story=3, pr=7, head_sha=HEAD, environment="pr-7")["error"], "portal_failed")
        self.fake.github[f"/repos/{REPO}/issues/3"] = {"body": ""}
        self.assertEqual(self.ask(START, story=3, pr=7, head_sha=HEAD)["error"], "story_not_ready")
        self.assertEqual(self.fake.runs, [])

    def test_a_tested_version_frees_the_environment_and_one_that_was_not_does_not(self):
        for status, freed in (("tested", 1), ("not-tested", 1)):
            run = self.fake.add()
            self.fake.left[run] = {"ok": True, "product": "notes", "pr": 7, "headSha": HEAD, "tested": {"environment": "test", "status": status}, "result": {"overall": "fail"}, "comment": "<!-- x -->"}
            out = self.ask(RESULT, run_id=run)
            self.assertEqual((out["checked"], out["result"]["overall"], out["comment"]), (True, "fail", "<!-- x -->"))
            self.assertEqual(len(self.fake.sent("POST", "/release")), freed)
        self.assertEqual(self.fake.sent("POST", "/release")[0], {"pr": 7, "sha": HEAD})

    def test_checks_that_did_not_run_are_no_result(self):
        run = self.fake.add(conclusion="failure")
        self.fake.left[run] = {"ok": False, "reason": "the job stopped before the checks ended"}
        out = self.ask(RESULT, run_id=run)
        self.assertEqual((out["checked"], "result" in out), (False, False))


if __name__ == "__main__":
    unittest.main()
