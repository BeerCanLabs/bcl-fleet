"""A local stand-in for GitHub behind the factory's egress: answers GET from a map of path to answer."""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import fleet_retry

RUN_TOKEN = "fake-run-token-for-tests"
#: A stand-in that fails is asked again at once.
fleet_retry.WAITS = (0, 0)


class FakeGitHub:
    """`answers` maps a path with its query to a body, to {"$status": n}, or to {"$then": [first, second, ...]}."""

    def __init__(self, answers: dict, env: dict | None = None):
        self.answers = answers
        self.calls: list[tuple[str, str]] = []
        self.auth: set[str] = set()
        self.env = env or {}
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _any(self):
                fake.calls.append((self.command, self.path))
                fake.auth.add(self.headers.get("Authorization") or "")
                body = fake.answers.get(self.path, {"$status": 404})
                if isinstance(body, dict) and "$then" in body:
                    turn = sum(1 for _, path in fake.calls if path == self.path) - 1
                    body = body["$then"][min(turn, len(body["$then"]) - 1)]
                status = body["$status"] if isinstance(body, dict) and "$status" in body else 200
                raw = json.dumps(body).encode("utf-8")
                self.send_response(status)
                if 300 <= status < 400:
                    self.send_header("Location", fake.url + body["$location"])
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _any

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.saved = dict(os.environ)
        os.environ.pop("FLEET_REVIEWER_LOGIN", None)
        os.environ.update({"GITHUB_BASE_URL": self.url, "FACTORY_RUN_TOKEN": RUN_TOKEN, "NO_PROXY": "127.0.0.1", **self.env})
        return self

    def __exit__(self, *exc):
        os.environ.clear()
        os.environ.update(self.saved)
        self.server.shutdown()
        self.server.server_close()
