"""thanos_start and thanos_result against the stand-in for the factory."""
import json
import unittest
from unittest import mock

import fleet_jobs
import thanos_jobs
from tests.fake_jobs import REPO, FakeJobs

ENV = {"product": "notes", "cloud": "aws", "account": "123456789012", "region": "us-east-1", "environment": "test", "credentialRef": "keymaster:acme-thanos/aws-role"}
INFRA = {"product": "notes", "environment": "test", "cloud": "aws", "status": "ready", "resources": [], "appliedAt": "2026-12-28T12:00:00.000Z"}
BASE = "/api/agent/products/notes"
START, RESULT = (t["handler"] for t in thanos_jobs.tools())


class ThanosJobsTest(unittest.TestCase):
    def setUp(self):
        self.kept = {"infrastructure": {"test": INFRA, "pr-7": {"no": 1}}, "deployments": {}, "released": {}}
        self.fake = FakeJobs("fleet-thanos.yml", "fleet-thanos")
        self.fake.portal.update({
            ("GET", f"{BASE}/environment"): (200, {"product": "notes", "environment": ENV, "thanos": "on", "deploy": True, "repository": REPO}),
            ("GET", f"{BASE}/results"): (200, self.kept),
            ("PUT", f"{BASE}/infrastructure/test"): (200, {"recorded": True}), ("DELETE", f"{BASE}/infrastructure/test"): (200, {"cleared": True}),
            ("PUT", f"{BASE}/deployments/test"): (200, {"recorded": True}),
        })
        self.fake.__enter__()
        self.addCleanup(self.fake.__exit__)

    def ask(self, tool, **arguments):
        return json.loads(tool({"product_id": "notes", **arguments}, {}))

    def finished(self, left, **run):
        run_id = self.fake.add(**run)
        self.fake.left[run_id] = {"ok": True, "product": "notes", "environment": "test", "action": "apply", "output": {"x": 1}, "before": {"infrastructure": INFRA, "deployment": None, "cicdJob": None}, **left}
        return run_id

    def test_starts_the_approved_workflow_with_the_portals_records_unchanged(self):
        out = self.ask(START, action="apply", allow_delete=False)
        self.assertEqual((out["ok"], out["run_id"]), (True, 100))
        body, = self.fake.sent("POST", "/dispatches")
        self.assertEqual((body["ref"], list(body["inputs"])), ("main", ["request"]))
        self.assertEqual(json.loads(body["inputs"]["request"]), {"action": "apply", "product": "notes", "records": {"environment": ENV, "switch": {"thanos": "on", "deploy": True}, "infrastructure": INFRA}})

    def test_no_job_starts_without_approval_or_beside_one_that_runs_or_from_a_wrong_request(self):
        self.fake.jobs[0]["ref"] = "develop"
        self.assertEqual(self.ask(START, action="plan")["error"], "ci_job_not_approved")
        self.fake.jobs[0]["ref"] = "main"
        self.fake.add(status="in_progress")
        self.assertEqual(self.ask(START, action="plan")["error"], "job_running")
        self.assertEqual(self.ask(START, action="env set")["error"], "input_invalid")
        self.assertEqual(self.ask(START, action="plan", product_id="../x")["error"], "input_invalid")
        self.assertEqual(self.fake.runs[-1]["status"], "in_progress", "nothing more was started")

    def test_a_result_goes_to_the_portal_as_it_is_also_after_a_failure(self):
        for ok in (True, False):
            infra = {**INFRA, "status": "updated" if ok else "failed"}
            run = self.finished({"ok": ok, "records": {"infrastructure": infra, "deployment": None, "cicdJob": None}}, conclusion="success" if ok else "failure")
            out = self.ask(RESULT, run_id=run)
            self.assertEqual((out["finished"], out["succeeded"], out["recorded"]), (True, ok, ["infrastructure"]))
            self.assertEqual(self.fake.sent("PUT", "/infrastructure/")[-1], infra)
            # Read a second time: it is there already, and is not written again.
            self.kept["infrastructure"]["test"] = infra
            self.assertEqual(self.ask(RESULT, run_id=run)["recorded"], ["infrastructure already"])
            self.kept["infrastructure"]["test"] = INFRA
        self.assertEqual(len(self.fake.sent("PUT", "/infrastructure/")), 2)

    def test_a_removed_environment_is_cleared_only_when_the_removal_worked(self):
        self.ask(RESULT, run_id=self.finished({"ok": False, "action": "destroy", "records": {}}))
        self.assertEqual(self.fake.sent("DELETE", "/infrastructure/"), [])
        self.assertEqual(self.ask(RESULT, run_id=self.finished({"action": "destroy", "records": {"infrastructure": None}}))["recorded"], ["infrastructure is gone"])
        self.assertEqual(len(self.fake.sent("DELETE", "/infrastructure/")), 1)

    def test_nothing_is_written_over_a_record_the_job_did_not_start_from(self):
        """An older result, or a person's run of the job with records they made up."""
        run = self.finished({"before": {"infrastructure": {**INFRA, "made": "up"}}, "records": {"infrastructure": {**INFRA, "x": 1}, "deployment": {"sha": "b"}}})
        out = self.ask(RESULT, run_id=run)
        self.assertEqual(out["recorded"], ["deployment"], "the portal had none and the job started from none")
        self.assertIn("changed since the job started: infrastructure", out["note"])
        self.assertEqual(self.fake.sent("PUT", "/infrastructure/"), [])
        self.assertEqual(self.ask(RESULT, run_id=self.finished({"before": None, "records": {"infrastructure": {"x": 1}}}))["recorded"], [])

    def test_a_start_first_writes_what_a_job_left_that_nobody_read(self):
        ready = {**INFRA, "status": "changed"}
        mine = self.finished({"records": {"infrastructure": ready}})
        self.fake.portal[("PUT", f"{BASE}/infrastructure/test")] = (503, {"error": "x", "errors": ["busy"]})
        self.assertEqual(self.ask(START, action="plan")["error"], "portal_failed", "not started from old records")
        self.fake.portal[("PUT", f"{BASE}/infrastructure/test")] = (200, {})
        self.fake.add(actor={"id": 7, "type": "User"}, status="in_progress")  # a person's own run is not in the way
        self.fake.add(actor={"id": 8, "type": "Bot", "login": "github-actions[bot]"}, status="in_progress")  # nor one of the product's workflows
        self.assertEqual(self.ask(START, action="plan")["earlier_job"], {"run_id": mine, "succeeded": True, "recorded": ["infrastructure"]})
        self.assertEqual(self.fake.sent("PUT", "/infrastructure/")[-1], ready)

    def test_a_changed_workflow_file_starts_nothing_and_its_result_is_not_believed(self):
        run = self.finished({"records": {"infrastructure": {"x": 1}}})
        self.fake.files["fleet-thanos.yml"] += "      - run: echo mine\n"
        self.assertEqual(self.ask(RESULT, run_id=run)["error"], "workflow_changed")
        self.assertEqual(self.ask(START, action="plan")["error"], "workflow_changed")
        self.fake.files.clear()
        self.assertEqual(self.ask(START, action="plan")["error"], "workflow_missing")
        self.assertEqual((self.fake.sent("POST", "/dispatches"), self.fake.sent("PUT", "/")), ([], []))

    def test_a_deploy_knows_that_tessa_is_done_and_a_new_cicd_job_which_branch(self):
        self.kept["released"]["test"] = {"pr": 7, "sha": "b" * 40, "at": "2026-12-28T12:00:00.000Z"}
        self.fake.github[f"/repos/{REPO}"] = {"default_branch": "trunk"}
        self.fake.jobs[0]["ref"] = "trunk"
        self.assertTrue(self.ask(START, action="cicd-create")["ok"])
        sent = json.loads(self.fake.sent("POST", "/dispatches")[0]["inputs"]["request"])
        self.assertEqual((sent["branch"], sent["records"]["released"]["pr"]), ("trunk", 7))

    def test_only_a_run_of_the_fleets_workflow_on_the_default_branch_is_believed(self):
        for over in ({"path": ".github/workflows/test.yml"}, {"head_branch": "feature"}, {"event": "push"}):
            out = self.ask(RESULT, run_id=self.finished({"records": {"infrastructure": {"x": 1}}}, **over))
            self.assertEqual(out["error"], "other_run", over)
        self.assertEqual(self.ask(RESULT, run_id=self.finished({"product": "shop"}))["error"], "other_run")
        self.assertEqual(self.fake.sent("PUT", "/"), [])

    def test_a_job_that_runs_or_left_nothing_is_no_success(self):
        run = self.fake.add(status="in_progress")
        with mock.patch.object(fleet_jobs.time, "sleep", side_effect=lambda _s: self.fake.runs[-1].update(status="completed", conclusion="skipped")):
            self.assertIs(self.ask(RESULT, run_id=run)["finished"], False)
            out = self.ask(RESULT, run_id=run, wait_seconds=60)
        self.assertEqual(out["error"], "no_result")
        self.assertIn("started again", out["reason"])

    def test_a_portal_that_refuses_a_record_is_an_error(self):
        self.fake.portal[("PUT", f"{BASE}/infrastructure/test")] = (400, {"error": "record_invalid", "errors": ["not a record"]})
        out = self.ask(RESULT, run_id=self.finished({"records": {"infrastructure": {"x": 1}, "deployment": {"sha": "b"}}}))
        self.assertEqual((out["ok"], out["error"]), (False, "record_refused"))
        self.assertIn("Written: deployment", out["reason"])
        self.assertEqual(self.fake.sent("PUT", "/deployments/"), [{"sha": "b"}])
        # It must not keep every later job from starting.
        out = self.ask(START, action="plan")
        self.assertIn("not a record", out["earlier_job"]["note"])


    def test_a_dry_run_asks_nobody(self):
        self.assertTrue(json.loads(START({}, {"dryRun": True}))["dryRun"])
        self.assertEqual(self.fake.seen, [])


if __name__ == "__main__":
    unittest.main()
