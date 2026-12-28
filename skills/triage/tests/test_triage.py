import json
import re
import unittest
from pathlib import Path
from unittest import mock

import fleet_portal
import triage

HERE = Path(triage.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class TriageSkillTest(unittest.TestCase):
    def ask(self, tool: str, answer=None, context=None, **arguments):
        handler = next(t for t in triage.tools() if t["name"] == tool)["handler"]
        with mock.patch.object(fleet_portal, "call", side_effect=answer if isinstance(answer, Exception) else None, return_value=answer) as call:
            out = json.loads(handler(arguments, context or {}))
        return out, [c.args for c in call.call_args_list]

    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual((field(manifest, "id"), field(spec, "id"), field(manifest, "entry")), ("triage", "triage", "triage"))
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        names = [t["name"] for t in triage.tools()]
        self.assertEqual(names[1:], re.findall(r"^  - id: (\S+)\n    route: addon:fleet$", manifest, re.MULTILINE), "each portal action is a tool of the same name")
        self.assertIn(spec, triage.tools()[0]["handler"]({}, {}))

    def test_each_tool_makes_its_one_call(self):
        record = {"id": "r-1", "status": "triaged"}
        for tool, arguments, want in (
            ("triage_get", {"id": "r-1"}, ("GET", "/api/small-work/r-1", None)),
            ("triage_submit", {"repo": "acme/shop", "title": "Fix", "other": 1}, ("POST", "/api/small-work", {"repo": "acme/shop", "title": "Fix"})),
            ("triage_size_check", {"id": "r-1", "scope": "single-change", "effort": "hours", "risk": "low", "rationale": "small"},
             ("POST", "/api/small-work/r-1/size-check", {"scope": "single-change", "effort": "hours", "risk": "low", "rationale": "small"})),
            ("triage_start", {"id": "r-1"}, ("POST", "/api/small-work/r-1/start", {})),
        ):
            self.assertEqual(self.ask(tool, (200, record), **arguments), ({"ok": True, "request": record}, [want]), tool)

    def test_the_list_can_be_only_the_backlog(self):
        rows = [{"id": "a", "inBacklog": True}, {"id": "b", "inBacklog": False}]
        self.assertEqual(self.ask("triage_list", (200, rows))[0], {"ok": True, "requests": rows})
        self.assertEqual(self.ask("triage_list", (200, rows), backlog=True)[0], {"ok": True, "requests": rows[:1]})

    def test_a_refusal_is_not_ok_and_says_why(self):
        got, _ = self.ask("triage_start", fleet_portal.PortalError("addon_action_not_granted", "not granted"), id="r-1")
        self.assertEqual(got, {"ok": False, "error": "addon_action_not_granted", "reason": "not granted"})
        got, _ = self.ask("triage_size_check", (400, {"error": "size_invalid", "errors": ["scope is missing"]}), id="r-1")
        self.assertEqual(got, {"ok": False, "error": "size_invalid", "reason": "scope is missing"})
        self.assertEqual(self.ask("triage_get", (500, {}), id="r-1")[0]["error"], "portal_failed")

    def test_a_dry_run_and_a_bad_id_ask_nothing(self):
        for name in [t["name"] for t in triage.tools()][1:]:
            self.assertEqual(self.ask(name, context={"dryRun": True}), ({"ok": True, "dryRun": True}, []), name)
        for bad in (None, "", "../x", "a/b", "a?b", 7):
            self.assertEqual(self.ask("triage_get", id=bad)[0]["error"], "request_invalid")
            self.assertEqual(self.ask("triage_get", id=bad)[1], [])


if __name__ == "__main__":
    unittest.main()
