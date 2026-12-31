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
START, FIX, WAIT, PREVIEWS, RESULT = (t["handler"] for t in thanos_jobs.tools())
COMMIT = "d" * 40
FLOW = {"repo": REPO, "epic": 1, "map_id": "epic-1", "pr": 2}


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
        self.fake.left[run_id] = {"ok": True, "product": "notes", "environment": "test", "action": "apply", "output": {"x": 1}, "account": ENV["account"], "before": {"infrastructure": INFRA, "deployment": None, "cicdJob": None}, **left}
        return run_id

    def test_starts_the_approved_workflow_with_the_portals_records_unchanged(self):
        out = self.ask(START, action="apply", allow_delete=False)
        self.assertEqual((out["ok"], out["run_id"], out["url"]), (True, 100, self.fake.page(100)))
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
            self.assertEqual((out["finished"], out["succeeded"], out["recorded"], out["url"]), (True, ok, ["infrastructure"], self.fake.page(run)))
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

    def fix(self, given=None, **left):
        """The job ends while the tool waits for it, and the portal keeps what it left."""
        ends, record = self.fake.add, {"job": 1, "createdAt": "now"}

        def add(**over):
            run = ends(**{**over, "status": "completed"})
            self.fake.left[run] = {"ok": True, "product": "notes", "environment": "test", "action": "cicd-create", "output": {}, "account": ENV["account"], "before": {"cicdJob": self.kept.get("cicdJob")}, "records": {"cicdJob": record}, **left}
            return run

        def keeps(method, path, body):
            got = usual(method, path, body)
            if method == "PUT" and path.endswith("/cicd-job") and got[0] == 200:
                self.kept["cicdJob"] = record
            return got
        usual = self.fake.answer
        self.fake.portal.setdefault(("PUT", f"{BASE}/cicd-job"), (200, {"recorded": True}))
        with mock.patch.object(self.fake, "add", add), mock.patch.object(self.fake, "answer", keeps):
            return self.ask(FIX, **FLOW, **(given or {}))

    def test_one_call_repairs_the_build_job_and_says_what_to_wake_flo_with(self):
        out = self.fix()
        self.assertEqual((out["succeeded"], out["recorded"]), (True, ["cicd job"]))
        self.assertEqual(out["wake_flow"], {**FLOW, "product_id": "notes", "checks": "fixed"})
        sent, = self.fake.sent("POST", "/dispatches")
        self.assertEqual(json.loads(sent["inputs"]["request"])["action"], "cicd-create")
        self.assertEqual(self.fake.sent("PUT", "/cicd-job"), [{"job": 1, "createdAt": "now"}])

    def test_a_build_that_fails_in_a_job_that_was_right_already_is_codys(self):
        self.kept["cicdJob"] = {"job": 1, "createdAt": "before"}
        self.assertEqual(self.fix({"failed": True})["wake_flow"]["checks"], "cody")
        self.assertEqual(self.fix()["wake_flow"]["checks"], "fixed", "it never ran, so nothing says that the repo is wrong")
        self.kept["cicdJob"] = {"job": 0}
        self.assertEqual(self.fix({"failed": True})["wake_flow"]["checks"], "fixed", "the job was old")

    def test_whatever_goes_wrong_flo_is_told_that_a_person_has_to_act(self):
        out = self.fix(ok=False, reason="no permission", records={})
        self.assertEqual((out["succeeded"], out["wake_flow"]["checks"]), (False, "person"))
        self.assertIn("no permission", out["wake_flow"]["needs"])
        self.assertIn("no quota", self.fix(ok=False, records={}, reason="it gave no reason", output={"cicdJob": {"status": "failed", "detail": "no quota"}})["wake_flow"]["needs"])
        half = {"status": "failed", "detail": "set up", "job": {"notes": ["no wake is set", "Cloud Build trigger x not created: no access"]}}
        said = self.fix(ok=False, records={}, output={"cicdJob": half})["wake_flow"]["needs"]
        self.assertEqual(("no access" in said, "set up" in said, "no wake" in said), (True, False, False), said)
        self.fake.portal[("PUT", f"{BASE}/cicd-job")] = (403, {"error": "x", "errors": ["not allowed"]})
        self.assertIn("not allowed", self.fix()["wake_flow"]["needs"])
        self.fake.runs.clear()
        self.fake.jobs.clear()
        out = self.ask(FIX, **FLOW)
        self.assertEqual((out["error"], out["wake_flow"]["checks"]), ("ci_job_not_approved", "person"))
        self.assertEqual(self.ask(FIX, **{**FLOW, "pr": True})["error"], "input_invalid")

    def test_flo_goes_on_when_the_repair_still_runs_after_the_wait(self):
        with mock.patch.object(thanos_jobs, "FIX_SECONDS", 0):
            out = self.ask(FIX, **FLOW)
            self.assertEqual((out["finished"], out["wake_flow"]["checks"]), (False, "fixed"))
            out = self.ask(FIX, **FLOW)
        self.assertEqual((out["error"], out["wake_flow"]["checks"]), ("job_running", "fixed"), "a job that runs is nothing for a person")
        self.fake.portal[("GET", f"{BASE}/results")] = (502, {"error": "upstream_unreachable"})
        with mock.patch.object(thanos_jobs, "FIX_SECONDS", 0):
            self.assertEqual(self.ask(FIX, **FLOW)["wake_flow"]["checks"], "fixed", "nor is a portal that starts again")

    def test_a_job_that_runs_ends_first_and_an_outage_is_waited_out(self):
        self.assertTrue(self.ask(START, action="cicd-status")["ok"])
        running, usual, down = self.fake.runs[-1], self.fake.answer, [503, 503, 503]

        def pause(_):
            down.pop() if down else running.update(status="completed")
        self.fake.answer = lambda *asked: (down[-1], {}) if down else usual(*asked)
        with mock.patch.object(thanos_jobs.time, "sleep", pause):
            down.clear()
            out = self.fix()
        self.assertEqual((out["succeeded"], out["wake_flow"]["checks"], len(self.fake.sent("POST", "/dispatches"))), (True, "fixed", 2))

    def test_a_preview_job_takes_and_brings_back_the_records_of_the_previews(self):
        old, new = {**INFRA, "environment": "pr-3"}, {**INFRA, "environment": "pr-7"}
        self.kept.update({"infrastructure": {"test": INFRA, "pr-3": old}, "previewSettings": {"enabled": True, "max": 2, "maxAgeHours": 24}})
        self.assertTrue(self.ask(START, action="preview-up", pr=7, sha="a" * 40)["ok"])
        sent = json.loads(self.fake.sent("POST", "/dispatches")[0]["inputs"]["request"])
        self.assertEqual((sent["records"]["previews"], sent["records"]["previewSettings"]["enabled"]), ({"pr-3": {"infrastructure": old}}, True))
        self.fake.runs.clear()
        for method, name in (("PUT", "infrastructure/pr-7"), ("DELETE", "infrastructure/pr-3"), ("PUT", "deployments/pr-7")):
            self.fake.portal[(method, f"{BASE}/{name}")] = (200, {})
        gone = {"infrastructure": None, "deployment": None}
        left = {"action": "preview-up", "exitCode": 1, "ok": False, "before": {"infrastructure": INFRA, "previews": {"pr-3": {"infrastructure": old, "deployment": None}}},
                "records": {"infrastructure": INFRA, "previews": {"pr-3": gone, "pr-7": {"infrastructure": new, "deployment": {"sha": "a"}}, "../x": {"infrastructure": new}}}}
        out = self.ask(RESULT, run_id=self.finished(left))
        self.assertEqual(sorted(out["recorded"]), ["deployment of pr-7", "infrastructure already", "infrastructure of pr-7", "pr-3 is gone"])
        # A job that was stopped before its command ended proves nothing about what is gone.
        self.fake.seen.clear()
        left.pop("exitCode")
        self.ask(RESULT, run_id=self.finished({**left, "records": {"previews": {"pr-3": gone}}}))
        self.assertEqual(self.fake.sent("DELETE", "/"), [])

    def test_previews_are_turned_on_in_the_portal(self):
        self.fake.portal[("PUT", f"{BASE}/previews")] = (200, {"recorded": True})
        self.assertEqual(self.ask(PREVIEWS, enabled="yes")["error"], "input_invalid")
        self.assertTrue(self.ask(PREVIEWS, enabled=True, max=1)["ok"])
        self.assertEqual(self.fake.sent("PUT", "/previews"), [{"settings": {"enabled": True, "max": 1, "maxAgeHours": 24}}])

    def test_a_google_cloud_project_without_its_number_starts_nothing(self):
        env = {**ENV, "cloud": "gcp", "account": "my-project-1"}
        self.fake.portal[("GET", f"{BASE}/environment")][1]["environment"] = env
        self.assertEqual(self.ask(START, action="check")["error"], "project_number_missing")
        env["projectNumber"] = "123456789012"
        self.assertTrue(self.ask(START, action="check")["ok"])

    def test_only_a_run_of_the_fleets_workflow_on_the_default_branch_is_believed(self):
        for over in ({"path": ".github/workflows/test.yml"}, {"head_branch": "feature"}, {"event": "push"}, {"actor": {"id": 7, "type": "User"}}, {"actor": {"id": 8, "type": "Bot", "login": "github-actions[bot]"}}):
            out = self.ask(RESULT, run_id=self.finished({"records": {"infrastructure": {"x": 1}}}, **over))
            self.assertEqual(out["error"], "other_run", over)
        self.assertEqual(self.ask(RESULT, run_id=self.finished({"product": "shop"}))["error"], "other_run")
        # A job that worked in an account of whoever started it.
        self.assertEqual(self.ask(RESULT, run_id=self.finished({"account": "999999999999", "action": "destroy", "records": {"infrastructure": None}}))["error"], "other_run")
        self.assertEqual(self.fake.sent("PUT", "/"), [])

    def test_a_job_that_runs_or_left_nothing_is_no_success(self):
        run = self.fake.add(status="in_progress")
        with mock.patch.object(fleet_jobs.time, "sleep", side_effect=lambda _s: self.fake.runs[-1].update(status="completed", conclusion="skipped")):
            self.assertIs(self.ask(RESULT, run_id=run)["finished"], False)
            out = self.ask(RESULT, run_id=run, wait_seconds=60)
        self.assertEqual(out["error"], "no_result")
        self.assertIn("started again", out["reason"])

    def test_four_reads_of_a_job_wait_long_enough_for_a_new_database(self):
        run, now = self.fake.add(status="in_progress"), [0.0]
        with mock.patch.object(fleet_jobs.time, "monotonic", side_effect=lambda: now[0]), mock.patch.object(fleet_jobs.time, "sleep", side_effect=lambda s: now.__setitem__(0, now[0] + s)):
            for _ in range(4):
                self.assertIs(self.ask(RESULT, run_id=run, wait_seconds=300)["finished"], False)
            self.assertEqual(now[0], 1200)
            self.ask(RESULT, run_id=run, wait_seconds=9999)
        self.assertEqual(now[0], 1500)

    def test_a_portal_that_refuses_a_record_is_an_error(self):
        self.fake.portal[("PUT", f"{BASE}/infrastructure/test")] = (400, {"error": "record_invalid", "errors": ["not a record"]})
        out = self.ask(RESULT, run_id=self.finished({"records": {"infrastructure": {"x": 1}, "deployment": {"sha": "b"}}}))
        self.assertEqual((out["ok"], out["error"]), (False, "record_refused"))
        self.assertIn("Written: deployment", out["reason"])
        self.assertEqual(self.fake.sent("PUT", "/deployments/"), [{"sha": "b"}])
        # It must not keep every later job from starting.
        out = self.ask(START, action="plan")
        self.assertIn("not a record", out["earlier_job"]["note"])


    def test_a_read_from_github_is_tried_again_after_a_temporary_error_and_a_start_is_not(self):
        usual, failed = self.fake.answer, []
        self.fake.answer = lambda *asked: (failed.pop(0), {}) if failed else usual(*asked)
        failed[:] = [502, 503]
        self.assertEqual(json.loads(fleet_jobs._ci("GET", f"/repos/{REPO}")), {"default_branch": "main"})
        for method, status, sent in (("GET", 502, 3), ("GET", 403, 1), ("POST", 502, 1)):
            self.fake.seen.clear()
            failed[:] = [status] * sent
            with self.assertRaises(fleet_jobs.JobError) as said:
                fleet_jobs._ci(method, f"/repos/{REPO}", None if method == "GET" else {})
            self.assertEqual((said.exception.error, len(self.fake.seen)), (f"http_{status}", sent))

    def test_a_dry_run_asks_nobody(self):
        self.assertTrue(json.loads(START({}, {"dryRun": True}))["dryRun"])
        self.assertEqual(self.fake.seen, [])

    def wait(self, *left, **over):
        """thanos_wait_deployed for a merged story; each job it starts leaves the next of these deploy records."""
        given = {"repo": REPO, "epic": 1, "map_id": "epic-1", "story": 3, "pr": 8, "commit": COMMIT, **over}
        ends, usual, rest, clock = self.fake.add, self.fake.answer, list(left), [0.0]

        def add(**run):
            number = ends(**{**run, "status": "completed"})
            record = rest.pop(0) if len(rest) > 1 else rest[0] if rest else None
            self.fake.left[number] = {"ok": True, "product": "notes", "environment": "test", "action": "deployment", "output": {}, "account": ENV["account"],
                                      "before": {"infrastructure": INFRA, "deployment": self.kept["deployments"].get("test"), "cicdJob": None}, "records": {"infrastructure": INFRA, "deployment": record, "cicdJob": None}}
            return number

        def keeps(method, path, body):
            if method == "PUT" and path.endswith("/deployments/test"):
                self.kept["deployments"]["test"] = body
            return usual(method, path, body)
        sleep = lambda s: clock.__setitem__(0, clock[0] + max(s, 1))  # noqa: E731
        with mock.patch.object(self.fake, "add", add), mock.patch.object(self.fake, "answer", keeps), mock.patch.object(thanos_jobs.time, "sleep", sleep), mock.patch.object(thanos_jobs.time, "monotonic", lambda: clock[0]):
            out = self.ask(WAIT, **given)
        said = json.loads(out["wake_flow"].partition(". ")[2])
        self.assertEqual({k: said[k] for k in ("type", "agent", "repo", "epic", "product_id", "map_id", "story", "pr", "outcome")},
                         {"type": "story-deploy", "agent": "thanos", "repo": REPO, "epic": 1, "product_id": "notes", "map_id": "epic-1", "story": 3, "pr": 8, "outcome": out["outcome"]})
        return said

    def test_a_merged_story_is_waited_for_until_it_is_deployed(self):
        self.fake.github[f"/repos/{REPO}/contents/Dockerfile"] = {"name": "Dockerfile"}
        old, new = {"sha": "a" * 40, "status": "deployed"}, {"sha": COMMIT, "status": "deployed"}
        self.fake.github[f"/repos/{REPO}/compare/{COMMIT}...{'a' * 40}"] = {"status": "behind"}
        self.kept["deployments"]["test"] = old
        self.assertEqual(self.wait(old, old, new)["sha"], COMMIT)
        self.assertEqual(self.kept["deployments"]["test"], new, "the portal has it, for Tessa")
        started = len(self.fake.runs)
        self.assertEqual(self.wait()["sha"], COMMIT)
        self.assertEqual(len(self.fake.runs), started, "what the portal knows starts no job")
        # A later merge was deployed instead: it holds the commit.
        self.kept["deployments"]["test"] = {"sha": "f" * 40, "status": "deployed"}
        self.fake.github[f"/repos/{REPO}/compare/{COMMIT}...{'f' * 40}"] = {"status": "ahead"}
        self.assertEqual(self.wait()["sha"], "f" * 40)

    def test_a_deploy_that_does_not_come_says_who_can_repair_it(self):
        self.assertEqual(self.wait()["outcome"], "cody", "there is no Dockerfile")
        self.fake.github[f"/repos/{REPO}/contents/Dockerfile"] = {"name": "Dockerfile"}
        for why, who in (("The container did not listen on port 8080.", "cody"), ("Permission denied on the registry", "person")):
            self.kept["deployments"].clear()
            said = self.wait({"sha": COMMIT, "status": "failed", "reason": why})
            self.assertEqual((said["outcome"], why in said["needs"]), (who, True))
        # The failure of a later commit belongs to that story.
        later = {"sha": "f" * 40, "status": "failed", "reason": "x"}
        self.fake.github[f"/repos/{REPO}/compare/{COMMIT}...{'f' * 40}"] = {"status": "ahead"}
        self.kept["deployments"].clear()
        said = self.wait(later)
        self.assertEqual((said["outcome"], "a later version that holds it, failed" in said["needs"]), ("failed", True), said)
        self.kept["deployments"].clear()
        said = self.wait()
        self.assertEqual((said["outcome"], "After 25 minutes" in said["needs"]), ("failed", True))
        self.fake.jobs[0]["ref"] = "develop"
        self.assertEqual(self.wait()["outcome"], "person", "a job nobody approved")

    def test_a_product_that_is_not_deployed_says_so(self):
        at = ("GET", f"{BASE}/environment")
        self.fake.portal[at] = (200, {**self.fake.portal[at][1], "deploy": False})
        self.assertEqual(self.wait()["outcome"], "no-deploy")
        self.fake.portal[at] = (200, {"product": "notes", "environment": None})
        self.assertEqual(self.wait()["outcome"], "person", "it should be deployed, and nobody said where")
        self.fake.portal[at] = (200, {"product": "notes", "environment": None, "deploy": False})
        self.assertEqual(self.wait()["outcome"], "no-deploy")
        self.assertEqual(self.ask(WAIT, repo=REPO, epic=1, map_id="epic-1", story=3, pr=8, commit="main")["error"], "input_invalid")


if __name__ == "__main__":
    unittest.main()
