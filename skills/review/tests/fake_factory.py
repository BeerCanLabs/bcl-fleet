"""A local stand-in for the factory's helper runs: starts a run at once and answers it after the juror's own time."""
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

RUN, HELPER = "run-1", "acme-juror"


class _Server(ThreadingHTTPServer):
    #: Every part of every juror starts at once. With the usual 5 a start can be refused, and the round then waits as for a lost answer.
    request_queue_size = 128


class FakeFactory:
    """`juror(prompt, model, n)` gives (seconds, reply) for the n-th run that is started. A reply of None is a failed run."""

    def __init__(self, juror, models=("model-a", "model-b", "model-c", "model-d")):
        self.juror, self.models = juror, list(models)
        self.started: list[dict] = []
        self.stopped: list[str] = []
        self.start_seconds = 0.0
        self.lose_starts: list = []
        self.lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, body):
                raw = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                path = self.path.removeprefix(f"/api/v1/runs/{RUN}/subagents")
                if path == "":
                    return self._send(200, {"subagents": [{"id": HELPER, "approvedModels": fake.models}]})
                run = fake.started[int(path.rsplit("-", 1)[1])]
                if time.monotonic() < run["ends"]:
                    return self._send(200, {"runId": path, "state": "WORKING"})
                if run["reply"] is None:
                    return self._send(200, {"runId": path, "state": "FAILED", "error": "model_unavailable"})
                self._send(200, {"runId": path, "state": "DONE", "result": {"reply": run["reply"]}})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                if self.path.endswith("/cancel"):
                    fake.stopped.append(self.path.split("/")[-2])
                    return self._send(200, {})
                if body.get("subagent") != HELPER or body.get("model") not in fake.models:
                    return self._send(400, {"error": "model_not_approved"})
                time.sleep(fake.start_seconds)
                with fake.lock:
                    n = len(fake.started)
                    seconds, reply = fake.juror(body["prompt"], body["model"], n)
                    fake.started.append({**body, "at": time.monotonic(), "ends": time.monotonic() + seconds, "reply": reply if reply is None or isinstance(reply, str) else json.dumps(reply)})
                # What a gateway does when it loses the answer to a start that did happen.
                lost = fake.lose_starts.pop() if fake.lose_starts else None
                if lost == "cut":
                    self.close_connection = True
                    return self.connection.close()
                if lost:
                    return self._send(lost, {})
                self._send(201, {"runId": f"helper-{n}", "state": "STARTING"})

        self.server = _Server(("127.0.0.1", 0), Handler)

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.saved = {k: os.environ.get(k) for k in ("FACTORY_URL", "FACTORY_RUN_ID", "SDLC_JUROR_ID")}
        os.environ.update({"FACTORY_URL": f"http://127.0.0.1:{self.server.server_address[1]}", "FACTORY_RUN_ID": RUN, "SDLC_JUROR_ID": HELPER})
        return self

    def __exit__(self, *exc):
        for key, value in self.saved.items():
            os.environ.pop(key, None) if value is None else os.environ.__setitem__(key, value)
        self.server.shutdown()
        self.server.server_close()
