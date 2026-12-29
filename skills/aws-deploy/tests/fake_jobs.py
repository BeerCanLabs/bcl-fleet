"""A local stand-in for the factory's gatekeeper-egress with GitHub Actions and the Product Portal behind it. What it lets
through and refuses is taken from the factory's own rules (agent-factory packages/gatekeeper/src/egress/ci-jobs.ts and
packages/contract/src/ci-jobs.ts, pull request 1456): a job starts only when its repository, workflow file and ref are
approved exactly, every other way to start one is refused, and an output file is given only for a repository with an approval.
"""
import base64
import io
import json
import os
import re
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import fleet_retry
from fleet_workflows import JOB_FILES

TOKEN = "run-token-for-this-test"
#: A stand-in that fails is asked again at once.
fleet_retry.WAITS = (0, 0)
REPO = "example-org/notes"


class FakeJobs:
    def __init__(self, workflow: str, output: str):
        self.jobs = [{"repository": REPO, "workflow": workflow, "ref": "main"}]
        self.workflow, self.output = workflow, output
        self.runs: list[dict] = []
        self.left: dict[int, object] = {}
        self.portal: dict[tuple[str, str], tuple[int, object]] = {}
        self.github: dict[str, object] = {f"/repos/{REPO}": {"default_branch": "main"}}
        self.files = dict(JOB_FILES)
        self.seen: list[tuple[str, str, object]] = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _any(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                body = json.loads(raw) if raw else None
                fake.seen.append((self.command, self.path, body))
                status, answer = (401, {"error": "invalid_run_token"}) if self.headers.get("Authorization") != f"Bearer {TOKEN}" else fake.answer(self.command, self.path, body)
                data = answer if isinstance(answer, bytes) else json.dumps(answer).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PUT = do_DELETE = _any

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def answer(self, method, path, body):
        if path.startswith("/addons/fleet"):
            return self.portal.get((method, path.removeprefix("/addons/fleet")), (404, {"error": "not_found", "errors": ["no such record"]}))
        path = path.split("?")[0]
        if re.search(r"/(dispatches|rerun|rerun-failed-jobs)$", path):
            m = re.fullmatch(r"/repos/([^/]+/[^/]+)/actions/workflows/([A-Za-z0-9._-]+)/dispatches", path)
            if method != "POST" or not m or set(body) - {"ref", "inputs"}:
                return 403, {"error": "ci_job_start_not_supported"}
            if not any(j["repository"].lower() == m[1].lower() and j["workflow"] == m[2] and j["ref"] == body["ref"] for j in self.jobs):
                return 403, {"error": "ci_job_not_approved"}
            run = self.add(status="queued")
            return 200, {"workflow_run_id": run, "html_url": self.page(run)}
        if file := re.fullmatch(rf"/repos/{REPO}/contents/\.github/workflows/([a-z.-]+)", path):
            text = self.files.get(file[1])
            return (200, {"content": base64.encodebytes(text.encode()).decode()}) if text else (404, {"message": "Not Found"})
        m = re.fullmatch(rf"/repos/{REPO}/actions/(.+)", path)
        if m and method == "GET":
            rest = m[1]
            if rest == f"workflows/{self.workflow}/runs":
                return 200, {"workflow_runs": self.runs[::-1]}
            if run := re.fullmatch(r"runs/(\d+)", rest):
                found = next((r for r in self.runs if r["id"] == int(run[1])), None)
                return (200, found) if found else (404, {})
            if run := re.fullmatch(r"runs/(\d+)/artifacts", rest):
                return 200, {"artifacts": [{"id": int(run[1]), "name": self.output, "expired": False}] if int(run[1]) in self.left else []}
            if out := re.fullmatch(r"artifacts/(\d+)/zip", rest):
                if not any(j["repository"] == REPO for j in self.jobs):
                    return 403, {"error": "ci_job_not_approved"}
                buffer = io.BytesIO()
                with zipfile.ZipFile(buffer, "w") as z:
                    z.writestr("result.json", json.dumps(self.left[int(out[1])]))
                return 200, buffer.getvalue()
        return (200, self.github[path]) if method == "GET" and path in self.github else (404, {"message": "Not Found"})

    def page(self, run: int) -> str:
        return f"https://github.example/{REPO}/actions/runs/{run}"

    def add(self, **over) -> int:
        number = 100 + len(self.runs)
        run = {"id": number, "html_url": self.page(number), "path": f".github/workflows/{self.workflow}", "event": "workflow_dispatch", "head_branch": "main", "status": "completed", "conclusion": "success", "head_sha": "c" * 40, "actor": {"id": 41, "type": "Bot"}, **over}
        self.runs.append(run)
        return run["id"]

    def sent(self, method: str, part: str) -> list:
        return [body for m, path, body in self.seen if m == method and part in path]

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.env = mock.patch.dict(os.environ, {"FACTORY_RUN_TOKEN": TOKEN, "GITHUB_BASE_URL": self.url, "FACTORY_GATEKEEPER_EGRESS_URL": self.url, "FACTORY_ADDON_FLEET_URL": f"{self.url}/addons/fleet", "NO_PROXY": "127.0.0.1"})
        self.env.start()
        return self

    def __exit__(self, *exc):
        self.env.stop()
        self.server.shutdown()
        self.server.server_close()
