"""A read is tried again after a temporary error, a write never is, against a stand-in that really drops connections."""
import importlib.util
import json
import os
import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import fleet_github
import fleet_portal
import fleet_retry
import fleet_write
import jurors

OUT = {"GITHUB_BASE_URL": "", "FACTORY_URL": "", "FACTORY_RUN_ID": "r", "FACTORY_RUN_TOKEN": "t", "FACTORY_GATEKEEPER_EGRESS_URL": "", "NO_PROXY": "127.0.0.1"}


class Flaky(BaseHTTPRequestHandler):
    """Answers with the next of `says`, the last one again and again: a status, `drop` (no answer) or `cut` (half of one)."""
    says, seen = [200], []

    def log_message(self, *args):
        pass

    def _any(self):
        said = Flaky.says[min(len(Flaky.seen), len(Flaky.says) - 1)]
        Flaky.seen.append(self.command)
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        raw = json.dumps({"id": 1}).encode()
        if said != "drop":
            self.send_response(200 if said == "cut" else said)
            self.send_header("Content-Length", str(len(raw) + (5 if said == "cut" else 0)))
            self.end_headers()
            self.wfile.write(raw)
        if said in ("drop", "cut"):
            self.wfile.flush()
            self.close_connection = True
            self.connection.shutdown(socket.SHUT_RDWR)

    do_GET = do_POST = do_PUT = do_PATCH = _any


class RetryTest(unittest.TestCase):
    def setUp(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Flaky)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}"
        for patch in (mock.patch.dict(os.environ, {**OUT, "GITHUB_BASE_URL": url, "FACTORY_URL": url, "FACTORY_ADDON_FLEET_URL": f"{url}/addons/fleet"}), mock.patch.object(fleet_retry, "WAITS", (0, 0))):
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def tries(self, says, ask):
        Flaky.says, Flaky.seen = says, []
        try:
            got = ask()
        except (fleet_github.GateReadError, fleet_portal.PortalError) as err:
            got = err.error
        except fleet_write.WriteLost:
            got = "lost"
        return got, len(Flaky.seen)

    def test_a_read_is_sent_again_after_a_temporary_error(self):
        for failed in (500, 502, 503, 504, "drop", "cut"):
            self.assertEqual(self.tries([failed, 200], lambda: fleet_github.read("/x")), ({"id": 1}, 2), failed)
            self.assertEqual(self.tries([failed, failed, 200], lambda: fleet_portal.call("GET", "/x")), ((200, {"id": 1}), 3), failed)
            self.assertEqual(self.tries([failed, 200], lambda: jurors._factory("GET", "/x")), ((200, {"id": 1}), 2), failed)

    def test_after_three_tries_the_error_is_the_one_of_the_last(self):
        self.assertEqual(self.tries([502], lambda: fleet_github.read("/x")), ("github_failed", 3))
        self.assertEqual(self.tries([502], lambda: fleet_portal.call("GET", "/x")), ((502, {"id": 1}), 3))
        self.assertEqual(self.tries([500, 503], lambda: jurors._factory("GET", "/x")), ((503, {"id": 1}), 3))
        for gone in ("drop", "cut"):
            self.assertEqual(self.tries([gone], lambda: fleet_github.read("/x")), ("github_unreachable", 3))
            self.assertEqual(self.tries([gone], lambda: fleet_portal.call("GET", "/x")), ("portal_unreachable", 3))
            self.assertEqual(self.tries([gone], lambda: jurors._factory("GET", "/x")), ((0, {}), 3))

    def test_a_refusal_is_not_repeated(self):
        for status in (400, 401, 403, 404, 409, 422, 429, 501):
            self.assertEqual(self.tries([status, 200], lambda: fleet_github._request("/x")), ((status, None), 1))
            self.assertEqual(self.tries([status, 200], lambda: fleet_portal.call("GET", "/x")), ((status, {"id": 1}), 1))

    def test_a_write_is_sent_once(self):
        for failed in (500, 502, 503, 504, "drop", "cut"):
            for method in ("POST", "PUT", "PATCH"):
                self.assertEqual(self.tries([failed, 200], lambda: fleet_write.send(method, "/x", {}))[1], 1, (failed, method))
                self.assertEqual(self.tries([failed, 200], lambda: fleet_portal.call(method, "/x", {}))[1], 1, (failed, method))
            self.assertEqual(self.tries([failed, 200], lambda: jurors._factory("POST", "/x", {}))[1], 1, failed)

    def test_all_tries_stay_inside_the_time_limit(self):
        asked = []

        def slow(timeout):
            asked.append(timeout)
            time.sleep(0.06)
            return 503, None

        with mock.patch.object(fleet_retry, "WAITS", (0.01, 10)):
            started = time.monotonic()
            self.assertEqual(fleet_retry.read_again(slow, 1), (503, None))
            self.assertLess(time.monotonic() - started, 1, "a wait that does not fit is not begun")
        self.assertEqual(len(asked), 2)
        self.assertLess(asked[1], asked[0] - 0.05, "the second try gets what is left")

    def test_the_waits(self):
        # As the file says them: the stand-ins of the other tests have set them to nothing.
        spec = importlib.util.spec_from_file_location("as_it_is", fleet_retry.__file__)
        as_it_is = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(as_it_is)
        with mock.patch.object(time, "sleep") as sleep:
            as_it_is.read_again(lambda _: (503, None), 20)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [0.25, 1.0])


if __name__ == "__main__":
    unittest.main()
