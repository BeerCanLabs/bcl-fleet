"""review_record_epic against a local stand-in for the Product Portal."""
import contextlib
import hashlib
import io
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import review

TOKEN = "rev-entry-for-tests-" + "x" * 24
OTHER = "cody-entry-for-tests-" + "y" * 24
TEXT = "# Epic\r\n\r\nOutcome: orders ship \u2014 on time.\r\n"
SHA = hashlib.sha256(TEXT.replace("\r\n", "\n").encode()).hexdigest()


class Portal:
    """Answers as the portal does: only `rev` may record, and it echoes the token back to prove it is never repeated."""

    def __init__(self, answer=None):
        self.calls = []
        portal = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_PUT(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                portal.calls.append((self.path, dict(self.headers), body))
                agent = {TOKEN: "rev", OTHER: "cody"}.get(self.headers.get("X-Portal-Agent-Token"))
                status, out = answer or (
                    (401, {"error": f"sign_in_required {self.headers.get('X-Portal-Agent-Token')}"}) if agent is None
                    else (403, {"error": "agent_not_allowed"}) if agent != "rev"
                    else (200, {**body, "author": "rev", "recordedAt": "2026-01-02T00:00:00.000Z"}))
                raw = json.dumps(out).encode()
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", "/elsewhere")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/fleet/"

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def record(url, token=TOKEN, context=None, **over):
    arguments = {"product_id": "acme widgets", "epic": 40, "epic_text": TEXT, "outcome": "pass_to_approval", **over}
    handler = next(t for t in review.tools() if t["name"] == "review_record_epic")["handler"]
    env = {"FLEET_PORTAL_URL": url, "FLEET_PORTAL_AGENT_TOKEN": token, "NO_PROXY": "127.0.0.1", "FACTORY_RUN_TOKEN": "run-token-for-tests"}
    said = io.StringIO()
    with mock.patch.dict(os.environ, env), contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
        out = handler(arguments, context or {})
    for secret in filter(None, (token, "run-token-for-tests")):
        assert secret not in out + said.getvalue(), "the credential is repeated"
    return json.loads(out)


class RecordEpicTest(unittest.TestCase):
    def test_the_review_is_recorded_with_revs_credential(self):
        with Portal() as portal:
            got = record(portal.url)
        self.assertEqual(got, {"ok": True, "recorded": True, "product_id": "acme widgets", "epic": 40, "outcome": "pass_to_approval", "text_sha256": SHA, "recorded_at": "2026-01-02T00:00:00.000Z"})
        (path, headers, body), = portal.calls
        self.assertEqual(path, "/fleet/api/products/acme%20widgets/epic-reviews/40")
        self.assertEqual(body, {"outcome": "pass_to_approval", "text_sha256": SHA})
        self.assertNotIn("authorization", {k.lower() for k in headers}, "the factory's run token stays in the factory")

    def test_a_missing_setting_is_named_and_nothing_is_sent(self):
        with Portal() as portal:
            for url, token, named in (("", TOKEN, "FLEET_PORTAL_URL"), (portal.url, "", "FLEET_PORTAL_AGENT_TOKEN"), (portal.url, "short", "FLEET_PORTAL_AGENT_TOKEN"), (portal.url, TOKEN + "\nX: y", "FLEET_PORTAL_AGENT_TOKEN")):
                got = record(url, token)
                self.assertEqual((got["ok"], got["error"]), (False, "portal_not_configured"))
                self.assertIn(named, got["reason"])
                self.assertIn("not recorded", got["reason"])
            self.assertEqual(portal.calls, [])

    def test_the_token_is_not_sent_in_the_clear_to_a_public_host(self):
        for url in ("http://portal.example.com", "ftp://portal.example.com", "portal.example.com", "https://user@portal.example.com", "https://portal.example.com/?a=b", "http://[bad"):
            self.assertEqual(record(url)["error"], "portal_not_configured", url)

    def test_each_refusal_is_plain(self):
        with Portal() as portal:
            self.assertEqual(record(portal.url, "unknown-" + "z" * 30)["error"], "portal_refused_credential")
            self.assertEqual(record(portal.url, OTHER)["error"], "portal_agent_not_rev")
        for answer, error in (((404, {"error": "product_not_found"}), "portal_product_not_found"), ((500, {}), "portal_failed"), ((302, {}), "portal_failed"),
                              ((200, {}), "portal_failed"), ((200, {"outcome": "send_back", "text_sha256": SHA, "author": "rev"}), "portal_failed")):
            with self.subTest(answer), Portal(answer) as portal:
                got = record(portal.url)
                self.assertEqual((got["ok"], got["error"]), (False, error))
                self.assertEqual(len(portal.calls), 1, "a redirect is not followed")
        self.assertEqual(record("http://127.0.0.1:1")["error"], "portal_unreachable")

    def test_bad_input_and_a_dry_run_send_nothing(self):
        with Portal() as portal:
            for bad in ({"product_id": ""}, {"product_id": ".."}, {"epic": 0}, {"epic": True}, {"epic_text": " "}, {"epic_text": "\ud800"}, {"outcome": "approve"}, {"outcome": ["send_back"]}):
                self.assertEqual(record(portal.url, **bad)["error"], "input_invalid", bad)
            self.assertTrue(record(portal.url, context={"dryRun": True})["dryRun"])
            self.assertEqual(portal.calls, [])


if __name__ == "__main__":
    unittest.main()
