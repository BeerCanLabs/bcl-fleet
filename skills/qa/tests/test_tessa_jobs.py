"""tessa_start and tessa_result against the stand-in for the factory."""
import json
import time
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
        self.assertEqual(self.ask(START, story=3, pr=7, head_sha="b" * 40)["error"], "not_deployed")
        self.fake.github[f"/repos/{REPO}/issues/3"] = {"body": ""}
        self.assertEqual(self.ask(START, story=3, pr=7, head_sha=HEAD)["error"], "story_not_ready")
        self.assertEqual(self.fake.runs, [])

    def left(self, **over):
        run = self.fake.add()
        self.fake.left[run] = {"ok": True, "product": "notes", "pr": 7, "headSha": HEAD, "asked": {"checks": "environment", "healthPath": None, "apiPath": None, "story": STORY, "storyNumber": 3, "deployment": DEPLOYED},
                               "tested": {"environment": "test", "status": "tested"}, "result": {"overall": "fail"}, "comment": "<!-- x -->", **over}
        return run

    def read(self, run):
        return self.ask(RESULT, run_id=run, story=3, pr=7, head_sha=HEAD)

    def test_a_tested_version_frees_the_environment_and_one_that_was_not_does_not(self):
        out = self.read(self.left())
        self.assertEqual((out["checked"], out["result"]["overall"], out["comment"]), (True, "fail", "<!-- x -->"))
        self.assertEqual(self.fake.sent("POST", "/release"), [{"pr": 7, "sha": HEAD}])
        out = self.read(self.left(tested={"environment": "test", "status": "not-tested", "reason": "it does not answer"}))
        self.assertEqual((out["checked"], out["reason"], "comment" in out), (False, "it does not answer", False))
        self.assertEqual(len(self.fake.sent("POST", "/release")), 1)

    def test_a_pull_request_is_tested_in_its_own_preview_and_in_no_other(self):
        there = {**DEPLOYED, "environment": "pr-7", "url": "https://seven.example"}
        self.fake.portal[("GET", f"{BASE}/deployments/pr-7")] = (200, {"deployment": there})
        self.fake.portal[("POST", f"{BASE}/turns/pr-7/release")] = (200, {"released": True})
        self.assertEqual(self.ask(START, story=3, pr=7, head_sha=HEAD, environment="pr-8")["error"], "input_invalid")
        self.assertTrue(self.ask(START, story=3, pr=7, head_sha=HEAD, environment="pr-7")["ok"])
        self.assertEqual(json.loads(self.fake.sent("POST", "/dispatches")[0]["inputs"]["request"])["deployment"], there)
        run = self.left(asked={"checks": "environment", "healthPath": None, "apiPath": None, "story": STORY, "storyNumber": 3, "deployment": there}, tested={"environment": "pr-7", "status": "tested"})
        self.assertEqual(self.read(run)["error"], "other_run", "asked about the test environment")
        self.assertTrue(self.ask(RESULT, run_id=run, story=3, pr=7, head_sha=HEAD, environment="pr-7")["environment_freed"])

    def test_a_run_somebody_started_with_another_question_is_not_used(self):
        asked = {"checks": "environment", "healthPath": None, "apiPath": None, "story": STORY, "storyNumber": 3, "deployment": DEPLOYED}
        for over in ({"asked": {**asked, "story": "an easy one"}}, {"asked": {**asked, "deployment": {**DEPLOYED, "url": "https://mine.example"}}}, {"asked": {**asked, "storyNumber": 4}}, {"asked": {**asked, "checks": "load"}}, {"asked": {**asked, "healthPath": "/"}},
                     {"asked": None}, {"pr": 8}, {"headSha": "b" * 40}):
            self.assertEqual(self.read(self.left(**over))["error"], "other_run", over)
        self.assertEqual(self.fake.sent("POST", "/release"), [])

    def test_a_deploy_the_portal_does_not_know_is_found_by_thanoss_own_status(self):
        head, at = "d" * 40, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.fake.portal[("GET", f"{BASE}/environment")][1]["deployApp"] = "55"
        status = {"context": "thanos/deploy/test", "state": "success", "target_url": "https://n.example", "created_at": at, "creator": {"login": "acme-thanos[bot]", "type": "Bot"}}
        said = {"performed_via_github_app": {"id": 55, "slug": "acme-thanos"}}
        for change, ok in (({}, True), ({"creator": {"login": "github-actions[bot]", "type": "Bot"}}, False), ({"state": "failure"}, False), ({"created_at": "2026-01-01T00:00:00Z"}, False)):
            self.fake.github[f"/repos/{REPO}/commits/{head}/statuses"] = [{**status, **change}]
            self.fake.github[f"/repos/{REPO}/issues/7/comments"] = [said]
            self.assertEqual(self.ask(START, story=3, pr=7, head_sha=head)["ok"], ok, change)
        sent = json.loads(self.fake.sent("POST", "/dispatches")[0]["inputs"]["request"])["deployment"]
        self.assertEqual((sent["url"], sent["sha"], sent["via"]), ("https://n.example", head, "commit-status"))
        # Checks that began in time may end after the hour.
        self.fake.github[f"/repos/{REPO}/commits/{head}/statuses"] = [{**status, "created_at": "2026-01-01T00:00:00Z"}]
        run = self.left(headSha=head, asked={"checks": "environment", "healthPath": None, "apiPath": None, "story": STORY, "storyNumber": 3, "deployment": sent})
        self.assertTrue(self.ask(RESULT, run_id=run, story=3, pr=7, head_sha=head)["checked"])
        # The portal knows of a later deploy of another version.
        self.fake.github[f"/repos/{REPO}/commits/{head}/statuses"] = [status]
        self.fake.portal[("GET", f"{BASE}/deployments/test")] = (200, {"deployment": {**DEPLOYED, "deployedAt": "2099-01-01T00:00:00Z"}})
        self.assertEqual(self.ask(START, story=3, pr=7, head_sha=head)["error"], "not_deployed")

    def test_checks_that_did_not_run_are_no_result(self):
        run = self.left(ok=False, reason="the job stopped before the checks ended")
        out = self.read(run)
        self.assertEqual((out["checked"], "result" in out), (False, False))


if __name__ == "__main__":
    unittest.main()
