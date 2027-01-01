"""thanos_start and thanos_result against the stand-in for the factory."""
import json
import threading
import unittest
from unittest import mock

import fleet_jobs
import thanos_jobs
from tests.fake_jobs import REPO, FakeJobs

ENV = {"product": "notes", "cloud": "aws", "account": "123456789012", "region": "us-east-1", "environment": "test", "credentialRef": "keymaster:acme-thanos/aws-role"}
INFRA = {"product": "notes", "environment": "test", "cloud": "aws", "status": "ready", "resources": [], "appliedAt": "2026-12-28T12:00:00.000Z"}
BASE = "/api/agent/products/notes"
START, FIX, WAIT, PREPARE, PREVIEWS, RESULT = (t["handler"] for t in thanos_jobs.tools())
COMMIT = "d" * 40
FLOW = {"repo": REPO, "epic": 1, "map_id": "epic-1", "pr": 2}


class Case(unittest.TestCase):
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

    def woken(self, out):
        said = json.loads(out["wake_flow"].partition(". ")[2])
        if said["type"] == "deploy-ready":
            self.assertEqual({k: said[k] for k in ("repo", "epic", "product_id", "map_id", "outcome")}, {"repo": REPO, "epic": 1, "product_id": "notes", "map_id": "epic-1", "outcome": out["outcome"]})
            return said
        self.assertEqual({k: said[k] for k in ("type", "agent", "epic", "product_id", "map_id", "story", "pr", "outcome")},
                         {"type": "story-deploy", "agent": "thanos", "epic": 1, "product_id": "notes", "map_id": "epic-1", "story": 3, "pr": 8, "outcome": out["outcome"]})
        return said


class ThanosJobsTest(Case):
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
        self.kept.setdefault("cicdJob", {"product": "notes", "environment": "test"})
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
        return self.woken(out)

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


class FirstDeployTest(Case):
    """thanos_wait_deployed on a product that has nothing in the cloud yet, with a stand-in for the jobs that keeps a cloud of its own."""

    def setUp(self):
        super().setUp()
        self.kept.update(infrastructure={}, deployments={})
        self.fake.github[f"/repos/{REPO}/contents/Dockerfile"] = {"name": "Dockerfile"}
        self.fake.github[f"/repos/{REPO}/compare/{COMMIT}...main"] = {"status": "identical", "total_commits": 0, "commits": [], "base_commit": {"commit": {"committer": {"date": "2027-01-01T10:00:00Z"}}}}
        for path in ("cicd-job", "infrastructure/test"):
            self.fake.portal[("PUT", f"{BASE}/{path}")] = (200, {"recorded": True})
        #: What the next job of an action says instead of working; what each action has done to the cloud; how many runs a job lasts.
        self.says, self.plan, self.clock, self.slow = {}, [{"action": "create", "kind": "db", "name": "db"}], [0.0], {}
        self.lock, self.cloud, self.made, self.built = threading.RLock(), False, 0, []
        #: Jobs of these actions that GitHub drops, and what the portal had when each job was started.
        self.drops, self.at_start = [], []

    def run_job(self, request):
        """What the real job leaves: the command's answer and the records after it."""
        action, records = request["action"], request["records"]
        before = {k: records.get(k) for k in ("infrastructure", "deployment", "cicdJob")}
        after, left = dict(before), {"ok": True, "output": {}}
        if action == "plan":
            left["output"] = {"changes": self.plan, "notes": []}
        elif action == "apply":
            self.made += not self.cloud
            self.cloud = True
            after["infrastructure"] = INFRA
        elif action == "cicd-create":
            after["cicdJob"] = {"product": "notes", "environment": "test", "branch": request.get("branch") or records["cicdJob"]["branch"], "createdAt": "2027-01-01T10:20:00.000Z"}
        elif action == "cicd-build" and not self.says.get(action):
            self.built.append(request["sha"])
        elif action == "deployment" and self.built:
            after["deployment"] = {"sha": self.built[0], "status": "deployed"}
        if (said := self.says.get(action)) and said:
            change = said.pop(0)
            left.update({k: v for k, v in change.items() if k != "records"})
            after = {**before, **change.get("records", {})}
        return {"product": "notes", "environment": "test", "action": action, "account": ENV["account"], "before": before, "records": after, **left}

    def asked(self):
        return [json.loads(body["inputs"]["request"]) for body in self.fake.sent("POST", "/dispatches")]

    def actions(self):
        return [r["action"] for r in self.asked()]

    def go(self, times=1, **over):
        given = {"repo": REPO, "epic": 1, "map_id": "epic-1", "story": 3, "pr": 8, "commit": COMMIT, **over}
        usual = self.fake.answer

        def answer(method, path, body):
            with self.lock:
                if method == "PUT" and path.startswith(f"/addons/fleet{BASE}/"):
                    what = path.removeprefix(f"/addons/fleet{BASE}/")
                    if what == "cicd-job":
                        self.kept["cicdJob"] = body
                    elif what.split("/")[0] in self.kept:
                        self.kept[what.split("/")[0]]["test"] = body
                if method == "DELETE" and path.endswith("/infrastructure/test"):
                    self.kept["infrastructure"].pop("test", None)
                if method == "POST" and path.endswith("/dispatches"):
                    self.at_start.append(dict(self.kept["infrastructure"].get("test") or {}))
                said = usual(method, path, body)
                if method == "POST" and path.endswith("/dispatches") and said[0] == 200:
                    request = json.loads(body["inputs"]["request"])
                    run = self.fake.runs[-1]
                    if request["action"] in self.drops:
                        self.drops.remove(request["action"])
                        run["conclusion"] = "cancelled"
                    else:
                        self.fake.left[run["id"]] = self.run_job(request)
                    run.update(status="in_progress", until=self.clock[0] + self.slow.get(request["action"], 60))
                for run in self.fake.runs:
                    if self.clock[0] >= run.get("until", 0):
                        run["status"] = "completed"
                return said

        def sleep(seconds):
            with self.lock:
                self.clock[0] += max(seconds, 1)
        outs = []
        with mock.patch.object(self.fake, "answer", answer), mock.patch.object(thanos_jobs.time, "sleep", sleep), mock.patch.object(thanos_jobs.time, "monotonic", lambda: self.clock[0]):
            calls = [threading.Thread(target=lambda: outs.append(self.ask(WAIT, **given))) for _ in range(times)]
            [c.start() for c in calls]
            [c.join() for c in calls]
        said = [self.woken(out) for out in outs]
        return said[0] if times == 1 else said

    def test_the_first_merge_creates_everything_once_and_deploys_that_commit(self):
        said = self.go()
        self.assertEqual((said["outcome"], said.get("sha")), ("deployed", COMMIT), said)
        self.assertEqual(self.actions(), ["plan", "apply", "cicd-create", "cicd-build", "deployment"])
        create, build = self.asked()[2:4]
        self.assertEqual((create["branch"], create.get("wake"), build["sha"]), ("main", None, COMMIT), "no hook: a build of the product could read its secret")
        # The next story of the product waits for its push, and nothing is made again.
        later = "e" * 40
        self.kept["deployments"]["test"] = {"sha": later, "status": "deployed"}
        self.assertEqual(self.go(commit=later)["outcome"], "deployed")
        self.assertEqual(len(self.actions()), 5)

    def prepare(self):
        usual, self.ask = self.ask, lambda tool, **given: usual(PREPARE, **{k: given[k] for k in ("repo", "epic", "map_id")})
        try:
            return self.go()
        finally:
            del self.ask

    def test_all_of_it_can_be_made_before_the_first_merge(self):
        said = self.prepare()
        self.assertEqual((said["type"], said["agent"], said["outcome"]), ("deploy-ready", "thanos", "ready"), said)
        self.assertEqual(self.actions(), ["plan", "apply", "cicd-create"])
        self.assertEqual((self.prepare()["outcome"], len(self.actions())), ("ready", 3), "asked again it makes nothing")
        # The merge comes after the job, so its push starts the build.
        self.fake.github[f"/repos/{REPO}/compare/{COMMIT}...main"]["base_commit"]["commit"]["committer"]["date"] = "2027-01-01T11:00:00Z"
        self.says["deployment"] = [{"records": {"infrastructure": INFRA, "cicdJob": self.kept["cicdJob"], "deployment": {"sha": COMMIT, "status": "deployed"}}}]
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions()[3:], ["deployment"])

    def test_what_stops_it_before_the_first_merge_is_one_outcome(self):
        self.says["apply"] = [{"ok": False, "reason": "terraform apply failed: Error 403: Permission denied on project"}]
        said = self.prepare()
        self.assertEqual((said["outcome"], "Permission denied" in said["needs"]), ("person", True), said)
        at = ("GET", f"{BASE}/environment")
        self.fake.portal[at] = (200, {**self.fake.portal[at][1], "deploy": False})
        self.assertEqual((self.prepare()["outcome"], len(self.actions())), ("no-deploy", 2))

    def test_what_was_merged_meanwhile_is_built_as_one_version(self):
        newest = "f" * 40
        self.fake.github[f"/repos/{REPO}/compare/{COMMIT}...main"].update(status="ahead", total_commits=1, commits=[{"sha": newest}])
        self.fake.github[f"/repos/{REPO}/compare/{COMMIT}...{newest}"] = {"status": "ahead"}
        self.assertEqual(self.go()["sha"], newest)
        self.assertEqual(self.asked()[3]["sha"], newest)

    def test_a_commit_merged_after_the_job_was_made_is_left_to_its_push(self):
        self.kept.update(infrastructure={"test": INFRA}, cicdJob={"product": "notes", "environment": "test", "branch": "main", "createdAt": "2027-01-01T09:00:00.000Z"})
        self.says["deployment"] = [{"records": {"deployment": {"sha": COMMIT, "status": "deployed"}}}]
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions(), ["deployment"])

    def test_two_stories_at_once_create_it_once(self):
        for said in self.go(times=2):
            self.assertEqual(said["outcome"], "deployed", said)
        # Started in the same moment both can ask for a job. GitHub runs them one after the other, and the second finds it made.
        self.assertEqual(self.made, 1)
        self.assertLessEqual(self.actions().count("apply"), 2)
        # A second call that comes while the first one's job runs waits for it, and starts none of its own.
        self.kept.update(infrastructure={}, deployments={}, cicdJob=None)
        self.fake.seen.clear()
        number = self.fake.add(status="in_progress", until=self.clock[0] + 600)
        self.fake.left[number] = {"ok": True, "product": "notes", "environment": "test", "action": "apply", "output": {}, "account": ENV["account"], "before": {"infrastructure": None, "deployment": None, "cicdJob": None}, "records": {"infrastructure": INFRA, "deployment": None, "cicdJob": None}}
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions(), ["cicd-create", "cicd-build", "deployment"])

    def test_a_creation_that_ended_halfway_is_gone_on_with(self):
        half = {**INFRA, "status": "failed", "appliedAt": "", "reason": "x"}
        self.says["apply"] = [{"ok": False, "reason": "terraform apply reached its time limit and was asked to stop; run apply again to continue", "records": {"infrastructure": half}}]
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions()[:5], ["plan", "apply", "plan", "apply", "cicd-create"])

    def test_a_creation_longer_than_the_call_is_gone_on_with_by_the_next(self):
        self.slow["apply"] = 45 * 60
        said = self.go()
        self.assertEqual((said["outcome"], "Nothing is wrong" in said["needs"], "still_creating" in said["needs"]), ("failed", True, False), said)
        self.assertLess(self.clock[0], 36 * 60, "before Flo takes him for lost")
        self.clock[0] += 15 * 60
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions().count("apply"), 1, "the job went on, and its record was read")

    def test_a_failure_gives_flo_one_reason_for_a_person_and_ends(self):
        denied = {"ok": False, "reason": "terraform apply failed: Error 403: Permission denied on project"}
        self.says["apply"] = [denied]
        said = self.go()
        self.assertEqual((said["outcome"], "Permission denied" in said["needs"], self.actions()), ("person", True, ["plan", "apply"]), said)
        # A cause that passes is tried once more, and not for ever.
        self.says["apply"] = [{"ok": False, "reason": "the service is temporarily unavailable"}] * 5
        self.assertEqual(self.go()["outcome"], "person")
        self.assertEqual(self.actions().count("apply"), 3)
        self.says["apply"] = []
        self.says["cicd-create"] = [{"ok": False, "reason": "x", "output": {"cicdJob": {"job": {"notes": ["Cloud Build trigger bcl-notes-test-deploy not created: the repository is not connected"]}}},
                                     "records": {"infrastructure": INFRA, "cicdJob": {"product": "notes", "environment": "test", "branch": "main", "createdAt": "2027-01-01T10:20:00Z", "notes": ["Cloud Build trigger x not created: y"]}}}]
        said = self.go()
        self.assertEqual((said["outcome"], "the repository is not connected" in said["needs"]), ("person", True), said)
        self.assertEqual(self.go()["outcome"], "deployed", "a job that was made in part is made again")

    def test_an_account_that_is_not_known_everywhere_yet_is_tried_again_and_not_for_ever(self):
        # As the jobs of the version before say it: no reason, and the cause in the notes.
        notes = ["storage object admin on bcl-state not granted: HTTPError 400: Service account bcl-notes-build@example-products.iam.gserviceaccount.com does not exist.",
                 "log writer on the project not granted: ERROR: Policy modification failed. For a binding with condition, run"]
        job = {"product": "notes", "environment": "test", "branch": "main", "createdAt": "2027-01-01T10:20:00Z", "notes": notes}
        early = {"ok": False, "reason": "the command failed and gave no reason", "output": {"cicdJob": {"status": "failed", "job": job}}, "records": {"infrastructure": INFRA, "cicdJob": job}}
        self.says["cicd-create"] = [early] * 4
        said = self.go()
        self.assertEqual((said["outcome"], "does not exist" in said["needs"], self.actions()), ("person", True, ["plan", "apply"] + ["cicd-create"] * 4), said)
        # The next call goes on with it, and here it is known at the third try.
        self.fake.seen.clear()
        self.says["cicd-create"] = [early, early]
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions(), ["cicd-create", "cicd-create", "cicd-create", "cicd-build", "deployment"])

    def test_jobs_of_the_version_before_cannot_build_a_commit_so_the_next_merge_brings_it_along(self):
        self.says["cicd-build"] = [{"ok": False, "refused": True, "reason": "action must be one of check, plan, apply"}]
        said = self.go()
        self.assertEqual((said["outcome"], "Nothing is wrong with the code" in said["needs"]), ("cody", True), said)
        self.assertEqual(self.actions(), ["plan", "apply", "cicd-create", "cicd-build", "deployment"], "said only after a look at what is deployed")
        # Cody's small change is merged and its push starts the job. It holds the story's commit too.
        second = "e" * 40
        self.fake.github[f"/repos/{REPO}/compare/{second}...main"] = {"status": "identical", "total_commits": 0, "commits": [], "base_commit": {"commit": {"committer": {"date": "2027-01-01T11:00:00Z"}}}}
        self.built.append(second)
        said = self.go(commit=second)
        self.assertEqual((said["outcome"], said["sha"], self.actions()[5:]), ("deployed", second, ["deployment"]), said)

    def test_a_job_that_is_made_again_keeps_the_time_it_has_built_merges_from(self):
        job = {"product": "notes", "environment": "test", "branch": "main", "createdAt": "2027-01-01T09:00:00.000Z"}
        new = {**job, "createdAt": "2027-01-01T12:00:00.000Z", "toolSha256": "f" * 64}
        for name, had, want in (("renewed", job, {**new, "createdAt": job["createdAt"]}), ("made in part before", {**job, "notes": ["trigger x not created: y"]}, new), ("of another branch", {**job, "branch": "old"}, new)):
            self.kept["cicdJob"] = had
            self.fake.portal[("PUT", f"{BASE}/cicd-job")] = (200, {"recorded": True})
            run = self.finished({"action": "cicd-create", "before": {"cicdJob": had}, "records": {"cicdJob": new}})
            self.assertEqual(self.ask(RESULT, run_id=run)["recorded"], ["cicd job"], name)
            self.assertEqual(self.fake.sent("PUT", "/cicd-job")[-1], want, name)
            self.kept["cicdJob"] = want
            self.assertEqual(self.ask(RESULT, run_id=run)["recorded"], ["cicd job already"], name)

    def test_a_product_stays_where_it_is_from_the_start_of_its_first_creation(self):
        self.assertEqual(self.go()["outcome"], "deployed")
        plan, apply = self.at_start[:2]
        self.assertEqual((plan, apply["status"], apply["appliedAt"], apply["resources"], apply["cloud"]), ({}, "applying", "", [], "aws"))
        self.assertNotIn("infrastructure", self.asked()[1]["records"], "the job is told of no infrastructure, because there is none")
        self.assertEqual(self.kept["infrastructure"]["test"], INFRA, "what the job made takes its place")

    def test_a_creation_that_began_nothing_lets_the_product_go_again(self):
        for name, left, stays in (("refused by the job", {"ok": False, "refused": True, "reason": "no"}, False), ("nothing begun", {"ok": False, "exitCode": 1, "reason": "cannot apply: denied"}, False),
                                  ("stopped halfway", {"ok": False, "reason": "the job stopped before the command ended"}, True)):
            self.kept.update(infrastructure={})
            self.says["apply"] = [{**left, "records": {}}]
            self.assertEqual(self.go()["outcome"], "person", name)
            self.assertEqual(bool(self.kept["infrastructure"]), stays, name)
        # One that GitHub did not start at all, after an earlier one that made nothing.
        nothing = {**INFRA, "status": "failed", "appliedAt": "", "nothingMade": True, "reason": "x"}
        self.kept["infrastructure"]["test"] = nothing
        self.fake.runs.clear()
        self.fake.jobs.clear()
        self.assertEqual(self.ask(START, action="apply")["error"], "ci_job_not_approved")
        self.assertEqual(self.fake.sent("PUT", "/infrastructure/test")[-1], nothing)

    def test_a_result_from_another_region_is_not_used(self):
        for region, error in (("eu-west-1", "other_run"), (ENV["region"], None), (None, None)):
            self.assertEqual(self.ask(RESULT, run_id=self.finished({"region": region, "records": {}})).get("error"), error)

    def test_a_dropped_job_is_started_again_and_is_never_a_person(self):
        self.drops = ["cicd-build", "deployment"]
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions()[2:], ["cicd-create", "cicd-build", "cicd-build", "deployment", "deployment"])
        self.kept["deployments"], self.drops, self.built = {}, ["cicd-build"] * 9, []
        self.fake.runs.clear()
        self.assertEqual(self.go()["outcome"], "failed", "Flo has him look again")

    def test_a_build_whose_result_cannot_be_read_is_treated_as_one_that_left_none(self):
        real, broken = thanos_jobs._finished, [1]

        def finished(product, now, run_id, wait):
            got = real(product, now, run_id, wait)
            if self.actions()[-1] == "cicd-build" and broken:
                broken.pop()
                raise thanos_jobs.JobError("unreadable_result", "The job's result could not be read.")
            return got
        with mock.patch.object(thanos_jobs, "_finished", finished):
            self.assertEqual(self.go()["outcome"], "deployed")
            self.assertEqual(self.actions()[2:], ["cicd-create", "cicd-build", "cicd-build", "deployment"])
            self.kept["deployments"], self.built = {}, []
            broken.extend([1] * 99)
            before = self.actions().count("cicd-build")
            self.fake.runs.clear()
            self.assertEqual(self.go()["outcome"], "failed", "Flo has him look again")
            self.assertEqual(self.actions().count("cicd-build"), before + thanos_jobs.DROPPED_TRIES, "no more often than a dropped one")

    def test_a_stack_that_still_changes_is_waited_for(self):
        busy = {"ok": False, "exitCode": 1, "reason": "stack bcl-notes-test is still changing (CREATE_IN_PROGRESS); run apply again when it has finished", "records": {}}
        self.says["apply"] = [busy] * 5
        self.assertEqual(self.go()["outcome"], "deployed")
        self.assertEqual(self.actions().count("apply"), 6)
        self.assertTrue(all(at for asked, at in zip(self.asked(), self.at_start) if asked["action"] == "apply"), "something is there, so the product stays")
        self.kept.update(infrastructure={}, deployments={}, cicdJob=None)
        self.built.clear()
        self.fake.runs.clear()
        self.says["apply"] = [busy] * 99
        began = self.clock[0]
        said = self.go()
        self.assertEqual((said["outcome"], "Nothing is wrong" in said["needs"]), ("failed", True), said)
        self.assertTrue(30 * 60 < self.clock[0] - began < 37 * 60)

    def test_a_build_that_fails_before_the_deploy_is_told_from_its_check(self):
        job = {"product": "notes", "environment": "test", "branch": "main", "job": "bcl-notes-test-deploy", "createdAt": "2027-01-01T09:00:00.000Z"}
        check = lambda name, said: {"check_runs": [{"name": "lint", "conclusion": "failure"}, {"name": name, "conclusion": "failure", "output": {"summary": said}}]}
        for name, said, outcome in (("bcl-notes-test-deploy (example-products)", "step 0 exited with 1", "cody"), ("bcl-notes-test-deploy (example-products)", "Permission denied on the registry", "person"), ("other-bcl-notes-test-deploy", "x", "failed")):
            self.kept.update(infrastructure={"test": INFRA}, deployments={}, cicdJob=job)
            self.fake.github[f"/repos/{REPO}/commits/{COMMIT}/check-runs"] = check(name, said)
            self.fake.github[f"/repos/{REPO}/commits/{COMMIT}/status"] = {"statuses": []}
            got = self.go()
            self.assertEqual(got["outcome"], outcome, got)
        # The deploy's own record has the cause, so it comes first.
        self.fake.github[f"/repos/{REPO}/commits/{COMMIT}/check-runs"] = check("bcl-notes-test-deploy", "x")
        self.says["deployment"] = [{"records": {"deployment": {"sha": COMMIT, "status": "failed", "reason": "the health check failed"}}}]
        self.assertIn("the health check failed", self.go()["needs"])

    def test_a_story_in_a_repo_that_is_not_deployed_says_so_and_builds_nothing(self):
        said = self.go(repo="example-org/notes-api")
        self.assertEqual((said["outcome"], f"Only {REPO} of notes is deployed" in said["needs"], self.actions()), ("person", True, []), said)

    def test_a_plan_that_removes_something_is_never_carried_out(self):
        for action in ("delete", "replace"):
            self.plan = [{"action": "create", "kind": "a", "name": "a"}, {"action": action, "kind": "google_sql_database_instance", "name": "db"}]
            said = self.go()
            self.assertEqual((said["outcome"], "google_sql_database_instance db" in said["needs"]), ("person", True), said)
        self.plan = "cut"
        self.assertEqual(self.go()["outcome"], "person", "a plan nobody can read")
        self.assertEqual(set(self.actions()), {"plan"})

    def test_what_a_person_had_removed_or_did_not_allow_stays_away(self):
        self.kept["cicdJob"] = {"product": "notes", "environment": "test"}
        self.assertIn("was removed", self.go()["needs"])
        del self.kept["cicdJob"]
        self.kept["infrastructure"]["test"] = {**INFRA, "status": "destroying"}
        self.assertIn("being removed", self.go()["needs"])
        self.kept["infrastructure"] = {}
        at = ("GET", f"{BASE}/environment")
        usual = self.fake.portal[at][1]
        self.fake.portal[at] = (200, {**usual, "thanos": "off"})
        said = self.go()
        self.assertEqual((said["outcome"], said["needs"].startswith("Thanos may not create and deploy.")), ("person", True))
        self.fake.portal[at] = (200, {"product": "notes", "environment": None, "deploy": True, "why": "A fleet admin connects a cloud once."})
        said = self.go()
        self.assertEqual((said["outcome"], said["needs"]), ("person", "There is no place to deploy notes yet. A fleet admin connects a cloud once."))
        self.fake.portal[at] = (200, {**usual, "deploy": False})
        self.assertEqual(self.go()["outcome"], "no-deploy")
        self.assertEqual(self.actions(), [])


if __name__ == "__main__":
    unittest.main()
