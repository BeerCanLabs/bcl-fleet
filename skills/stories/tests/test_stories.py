import json
import re
import unittest
from pathlib import Path
from unittest import mock

import stories

HERE = Path(stories.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class StoriesSkillTest(unittest.TestCase):
    def ask(self, tool: str, answer=None, context=None, **arguments):
        handler = next(t for t in stories.tools() if t["name"] == tool)["handler"]
        with mock.patch.object(stories.fleet_portal, "call", side_effect=answer if isinstance(answer, Exception) else None, return_value=answer) as call:
            out = json.loads(handler(arguments, context or {}))
        return out, [c.args for c in call.call_args_list]

    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual((field(manifest, "id"), field(spec, "id"), field(manifest, "entry")), ("stories", "stories", "stories"))
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual([t["name"] for t in stories.tools()][1:], re.findall(r"^  - id: (\S+)\n    route: addon:fleet$", manifest, re.MULTILINE), "each portal action is a tool of the same name")
        self.assertIn(spec, stories.tools()[0]["handler"]({}, {}))

    def test_each_tool_makes_its_one_call(self):
        listed = [{"story": 11}, {"story": 12, "depends_on": [11]}]
        for tool, arguments, want in (
            ("stories_list", {}, ("GET", "/api/products/shop/stories", None)),
            ("stories_next", {"phase": 7, "stories": listed, "ended": {"story": 11, "run": "r1"}, "other": 1}, ("POST", "/api/products/shop/stories/next", {"phase": 7, "stories": listed, "ended": {"story": 11, "run": "r1"}})),
            ("stories_next_round", {"story": 11, "head_sha": "a" * 40, "other": 1}, ("POST", "/api/products/shop/stories/next-round", {"story": 11, "head_sha": "a" * 40})),
            ("stories_next_round", {"story": 11, "head_sha": "a" * 40, "no_live_run": True}, ("POST", "/api/products/shop/stories/next-round", {"story": 11, "head_sha": "a" * 40, "no_live_run": True})),
            ("stories_record_cost", {"run": "run-1", "cost_usd": 1.5, "agent": "rev", "story": 11}, ("POST", "/api/runs/finish", {"productId": "shop", "runId": "run-1", "costUsd": 1.5, "agent": "rev", "story": 11})),
            ("stories_record_cost", {"run": "run-1", "agent": "rev"}, ("POST", "/api/runs/finish", {"productId": "shop", "runId": "run-1", "agent": "rev"})),
            ("stories_close_phase", {"phase": 7, "other": 1}, ("POST", "/api/products/shop/stories/close-phase", {"phase": 7})),
            ("stories_waiting", {"story": 11, "on": "the product owner", "reason": "Which regions?"}, ("POST", "/api/products/shop/stories/waiting", {"story": 11, "on": "the product owner", "reason": "Which regions?"})),
            ("stories_waiting", {"story": 11}, ("POST", "/api/products/shop/stories/waiting", {"story": 11, "on": None})),
            ("stories_demo_check", {"map": "epic-3", "demo": "d1", "passed": True, "commit": "a" * 40, "evidence": "e", "other": 1}, ("POST", "/api/products/shop/stories/demo-check", {"map": "epic-3", "demo": "d1", "passed": True, "commit": "a" * 40, "evidence": "e"})),
            ("stories_finish", {"story": 11, "outcome": "done"}, ("POST", "/api/products/shop/stories/finish", {"story": 11, "outcome": "done"})),
        ):
            out, calls = self.ask(tool, (200, {"start": ["11"]}), product_id="shop", **arguments)
            self.assertEqual(out, {"ok": True, "start": ["11"]}, tool)
            self.assertEqual(calls, [want], tool)

    def test_a_refusal_is_reported_and_never_reads_as_a_start(self):
        out, _ = self.ask("stories_next", (400, {"error": "stories_invalid", "errors": ["#11 is listed twice"]}), product_id="shop", phase=7, stories=[])
        self.assertEqual(out, {"ok": False, "error": "stories_invalid", "reason": "#11 is listed twice"})
        out, _ = self.ask("stories_next", (500, []), product_id="shop", phase=7, stories=[])
        self.assertEqual(out, {"ok": False, "error": "portal_failed", "reason": "The Product Portal answered 500."})
        out, _ = self.ask("stories_next", stories.fleet_portal.PortalError("paused", "It is paused."), product_id="shop", phase=7, stories=[])
        self.assertEqual(out, {"ok": False, "error": "paused", "reason": "It is paused."})

    def test_a_dry_run_or_a_bad_product_asks_nothing(self):
        for arguments, context in (({}, {"dryRun": True}), ({"dryRun": True}, {}), ({"product_id": "../x"}, {}), ({"product_id": 7}, {}), ({}, {})):
            _, calls = self.ask("stories_list", (200, {}), context, **arguments)
            self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
