"""review_record_epic against local stand-ins for the factory's way to the Product Portal, and for GitHub."""
import base64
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
from tests.fake_github import RUN_TOKEN, FakeGitHub

TEXT = "# Epic\r\n\r\nOutcome: orders ship \u2014 on time.\r\n"
SHA = hashlib.sha256(TEXT.replace("\r\n", "\n").encode()).hexdigest()


class Portal:
    """Answers as the factory and the portal do for one agent's run: only `rev` may record. A refused run's token is echoed
    back, to prove it is never repeated."""

    def __init__(self, answer=None, agent="rev"):
        self.calls = []
        portal = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_PUT(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                portal.calls.append((self.path, dict(self.headers), body))
                known = self.headers.get("Authorization") == f"Bearer {RUN_TOKEN}"
                status, out = answer or (
                    (401, {"error": f"sign_in_required {self.headers.get('Authorization')}"}) if not known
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
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/addons/fleet"

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


REPO = "example/widget"
COMMENTS = f"/repos/{REPO}/issues/40/comments?per_page=100&page=1"
REV = {"login": "example-rev[bot]"}


def report(user=None, **over):
    body = {"v": 1, "epic": 40, "text_sha256": SHA, "round": 1, "config_version": 0, "outcome": "pass_to_approval", "kind": "tally", **over}
    return {"user": user or REV, "body": "## Round 1 report\n\n<!-- fleet-epic-verdict " + json.dumps(body) + " -->"}


def github(*comments, **over):
    settings = base64.b64encode(b"review:\n  reviewer_login: example-rev[bot]\n").decode()
    return {f"/repos/{REPO}": {"default_branch": "main"}, f"/repos/{REPO}/contents/sdlc.yaml?ref=main": {"content": settings},
            f"/repos/{REPO}/issues/40": {"body": TEXT}, COMMENTS: list(comments), **over}


def record(url, answers=None, context=None, **over):
    arguments = {"product_id": "acme widgets", "repo": REPO, "epic": 40, **over}
    handler = next(t for t in review.tools() if t["name"] == "review_record_epic")["handler"]
    said = io.StringIO()
    with FakeGitHub(github(report()) if answers is None else answers, {"FACTORY_ADDON_FLEET_URL": url, "FACTORY_GATEKEEPER_EGRESS_URL": url.removesuffix("/addons/fleet")}) as fake, \
            contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
        out = handler(arguments, context or {})
    assert {method for method, _ in fake.calls} <= {"GET"}, "GitHub is only read"
    assert RUN_TOKEN not in out + said.getvalue(), "a credential is repeated"
    return json.loads(out)


class RecordEpicTest(unittest.TestCase):
    def test_the_posted_record_is_sent_through_the_factory(self):
        with Portal() as portal:
            got = record(portal.url)
        self.assertEqual(got, {"ok": True, "recorded": True, "product_id": "acme widgets", "epic": 40, "outcome": "pass_to_approval", "text_sha256": SHA,
                               "recorded_at": "2026-01-02T00:00:00.000Z", "epic_text_unchanged": True})
        (path, headers, body), = portal.calls
        self.assertEqual(path, "/addons/fleet/api/products/acme%20widgets/epic-reviews/40")
        self.assertEqual(body, {"outcome": "pass_to_approval", "text_sha256": SHA})
        self.assertEqual(headers["Authorization"], f"Bearer {RUN_TOKEN}")
        self.assertFalse([k for k in headers if k.lower() == "x-portal-agent-token"], "no shared token")

    def test_the_outcome_comes_from_the_record_and_not_from_the_caller(self):
        with Portal() as portal:
            got = record(portal.url, answers=github(report(outcome="send_back")), outcome="pass_to_approval", text_sha256="0" * 64, epic_text="other")
        self.assertEqual((got["outcome"], got["text_sha256"], portal.calls[0][2]["outcome"]), ("send_back", SHA, "send_back"))

    def test_revs_latest_record_counts(self):
        somebody = {"login": "example-cody[bot]"}
        with Portal() as portal:
            got = record(portal.url, answers=github(report(), report(outcome="send_back"), {"user": REV, "body": "thanks"}, report(user=somebody)))
            self.assertEqual(got["outcome"], "send_back")
            edited = github(report(), **{f"/repos/{REPO}/issues/40": {"body": TEXT + "more"}})
            self.assertIs(record(portal.url, answers=edited)["epic_text_unchanged"], False)

    def test_no_usable_record_means_nothing_is_sent(self):
        two = {"user": REV, "body": report()["body"] + "\n" + report()["body"]}
        with Portal() as portal:
            for answers, error in (
                (github(), "epic_record_not_found"),
                (github(report(user={"login": "example-cody[bot]"})), "epic_record_not_found"),
                (github(report(), two), "epic_record_unreadable"),
                (github({"user": REV, "body": report()["body"] + "\nthanks"}), "epic_record_unreadable"),
                (github(report(outcome="approve")), "epic_record_unreadable"),
                (github(report(text_sha256="abc")), "epic_record_unreadable"),
                (github(report(epic=41)), "epic_record_mismatch"),
                (github(report(), **{f"/repos/{REPO}/contents/sdlc.yaml?ref=main": {"$status": 404}}), "reviewer_identity_not_configured"),
                (github(report(), **{COMMENTS: {"$status": 500}}), "github_failed"),
            ):
                got = record(portal.url, answers=answers)
                self.assertEqual((got["ok"], got["error"]), (False, error))
            self.assertEqual(portal.calls, [])

    def test_without_the_factory_feature_it_says_so_and_uses_no_shared_token(self):
        with Portal() as portal, mock.patch.dict(os.environ, {"FLEET_PORTAL_URL": portal.url, "FLEET_PORTAL_AGENT_TOKEN": "t" * 40}):
            got = record("")
            self.assertEqual((got["ok"], got["error"]), (False, "addon_calls_not_supported"))
            self.assertIn("not recorded", got["reason"])
            self.assertIn("needs a factory that supports agent calls to add-ons", got["reason"])
            self.assertEqual(portal.calls, [])

    def test_the_run_token_goes_to_the_factorys_address_only(self):
        with Portal() as portal:
            for url in (portal.url.replace("/addons/fleet", "/elsewhere"), "ftp://factory.example/addons/fleet", "factory.example/addons/fleet", "https://user@factory.example/addons/fleet", "https://factory.example/addons/fleet?a=b", "http://[bad"):
                self.assertEqual(record(url)["error"], "addon_address_invalid", url)
            self.assertEqual(portal.calls, [])

    def test_each_refusal_is_plain(self):
        with Portal(agent="cody") as portal:
            self.assertEqual(record(portal.url)["error"], "agent_not_allowed")
        for code in ("addon_action_not_granted", "agent_assertion_invalid", "paused"):
            with Portal((403, {"error": code})) as portal:
                got = record(portal.url)
                self.assertEqual((got["ok"], got["error"]), (False, code))
                self.assertIn("not recorded", got["reason"])
        with Portal((401, {"error": f"sign_in_required {RUN_TOKEN}"})) as portal:
            self.assertEqual(record(portal.url)["error"], "portal_failed")
        for answer, error in (((404, {"error": "product_not_found"}), "portal_product_not_found"), ((500, {}), "portal_failed"), ((302, {}), "portal_failed"),
                              ((200, {}), "portal_failed"), ((200, {"outcome": "send_back", "text_sha256": SHA, "author": "rev"}), "portal_failed")):
            with self.subTest(answer), Portal(answer) as portal:
                got = record(portal.url)
                self.assertEqual((got["ok"], got["error"]), (False, error))
                self.assertEqual(len(portal.calls), 1, "a redirect is not followed")
        self.assertEqual(record("http://127.0.0.1:1/addons/fleet")["error"], "portal_unreachable")

    def test_bad_input_and_a_dry_run_send_nothing(self):
        with Portal() as portal:
            for bad in ({"product_id": ""}, {"product_id": ".."}, {"repo": "example/.."}, {"repo": None}, {"epic": 0}, {"epic": True}):
                self.assertEqual(record(portal.url, **bad)["error"], "input_invalid", bad)
            self.assertTrue(record(portal.url, context={"dryRun": True})["dryRun"])
            self.assertEqual(portal.calls, [])


if __name__ == "__main__":
    unittest.main()
