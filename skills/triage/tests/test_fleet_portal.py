import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

import fleet_portal
import fleet_retry

TOKEN = "run-token-for-this-test"
fleet_retry.WAITS = (0, 0)


class Gateway(BaseHTTPRequestHandler):
    status, answer, seen, location = 200, {}, [], ""

    def _reply(self):
        length = int(self.headers.get("Content-Length") or 0)
        Gateway.seen.append((self.command, self.path, self.headers.get("Authorization"), self.rfile.read(length)))
        self.send_response(Gateway.status)
        if Gateway.location:
            self.send_header("Location", Gateway.location)
        self.end_headers()
        self.wfile.write(json.dumps(Gateway.answer).encode())

    do_GET = do_PUT = _reply

    def log_message(self, *args):
        pass


class FleetPortalTest(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(("127.0.0.1", 0), Gateway)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.gateway = f"http://127.0.0.1:{self.server.server_port}"
        Gateway.status, Gateway.answer, Gateway.seen, Gateway.location = 200, {}, [], ""
        env = {"FACTORY_RUN_TOKEN": TOKEN, "FACTORY_GATEKEEPER_EGRESS_URL": self.gateway, "FACTORY_ADDON_FLEET_URL": f"{self.gateway}/addons/fleet"}
        patch = mock.patch.dict(os.environ, env)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def ask(self, **arguments):
        return json.loads(fleet_portal.read_environment(arguments, {}))

    def test_a_call_goes_to_the_gateway_with_the_run_token(self):
        Gateway.answer = {"product": "notes", "environment": None, "thanos": "off", "deploy": True}
        self.assertEqual(self.ask(product_id="notes"), {"ok": True, "asked": True, **Gateway.answer})
        self.assertEqual(Gateway.seen, [("GET", "/addons/fleet/api/agent/products/notes/environment", f"Bearer {TOKEN}", b"")])

    def test_the_activation_check_asks_nothing(self):
        for arguments, context in (({}, {}), ({}, {"dryRun": True}), ({"product_id": "notes"}, {"dryRun": True}), ({"product_id": "notes", "dryRun": True}, {})):
            self.assertTrue(json.loads(fleet_portal.read_environment(arguments, context))["ok"])
        with mock.patch.dict(os.environ, {"FACTORY_ADDON_FLEET_URL": ""}):
            self.assertTrue(json.loads(fleet_portal.read_environment({}, {}))["ok"])
        self.assertEqual(Gateway.seen, [])

    def test_refusals_are_said_plainly_and_never_with_the_token(self):
        for status, code in ((401, "invalid_run_token"), (403, "addon_action_not_granted"), (503, "paused"), (504, "upstream_timeout"), (401, "agent_assertion_invalid")):
            Gateway.status, Gateway.answer = status, {"error": code}
            got = self.ask(product_id="notes")
            self.assertEqual((got["ok"], got["error"]), (False, code))
            self.assertNotIn(TOKEN, json.dumps(got))
            self.assertNotEqual(got["reason"], "")
        Gateway.status, Gateway.answer = 404, {"error": "product_not_found"}
        self.assertEqual(self.ask(product_id="notes")["error"], "portal_failed")

    def test_a_read_is_tried_again_after_a_temporary_error_and_a_write_is_not(self):
        Gateway.status = 503
        self.assertEqual(self.ask(product_id="notes")["error"], "portal_failed")
        self.assertEqual(len(Gateway.seen), 3)
        Gateway.seen.clear()
        self.assertEqual(fleet_portal.call("PUT", "/x", {}), (503, {}))
        self.assertEqual(len(Gateway.seen), 1)

    def test_a_redirect_is_not_followed(self):
        Gateway.status, Gateway.location = 302, f"{self.gateway}/elsewhere"
        self.assertFalse(self.ask(product_id="notes")["ok"])
        self.assertEqual(len(Gateway.seen), 1)

    def test_without_the_factory_feature_or_with_another_address_nothing_is_sent(self):
        for value, error in (("", "addon_calls_not_supported"), (f"{self.gateway}/elsewhere", "addon_address_invalid"), ("ftp://x/addons/fleet", "addon_address_invalid")):
            with mock.patch.dict(os.environ, {"FACTORY_ADDON_FLEET_URL": value}):
                self.assertEqual(self.ask(product_id="notes")["error"], error)
        self.server.shutdown()
        self.assertEqual(Gateway.seen, [])

    def test_a_product_id_cannot_change_the_address(self):
        for bad in ("../x", "a/b", "A", 7, "a?b"):
            self.assertEqual(self.ask(product_id=bad)["error"], "input_invalid")
        self.assertEqual(Gateway.seen, [])


if __name__ == "__main__":
    unittest.main()
