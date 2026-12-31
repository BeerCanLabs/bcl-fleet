import json
import re
import unittest
from pathlib import Path
from unittest import mock

import qa

HERE = Path(qa.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class QaSkillTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "qa")
        self.assertEqual(field(spec, "id"), "qa")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "qa")

    def test_the_tools_and_the_smoke_action(self):
        names = [t["name"] for t in qa.tools()]
        self.assertEqual(names, ["qa_instructions", "qa_result_gate", "read_environment", "demo_sign_off", "tessa_start", "tessa_result", "tessa_test_story"])
        self.assertRegex((HERE / "skill.yaml").read_text(encoding="utf-8"), r"(?m)^  action: read_environment$")

    def test_a_demo_is_signed_off_in_the_portal_and_a_refusal_is_reported(self):
        sign = next(t for t in qa.tools() if t["name"] == "demo_sign_off")["handler"]
        given = {"product_id": "shop", "map": "epic-3", "demo": "d2", "seen": "Two tries in the log.", "right": True, "checked": "2026-12-28T10:00:00Z"}
        with mock.patch.object(qa.fleet_portal, "call", return_value=(201, {"sign_off": {"id": "x"}})) as call:
            self.assertEqual(json.loads(sign({**given, "other": 1}, {})), {"ok": True, "sign_off": {"id": "x"}})
            call.assert_called_once_with("POST", "/api/demos/shop/epic-3/sign-offs", {k: given[k] for k in ("demo", "seen", "right", "checked")})
        with mock.patch.object(qa.fleet_portal, "call", return_value=(404, {"error": "demos_not_found", "errors": ["there is no such map for you"]})):
            self.assertEqual(json.loads(sign(given, {})), {"ok": False, "error": "demos_not_found", "reason": "there is no such map for you"})
        with mock.patch.object(qa.fleet_portal, "call") as call:
            self.assertTrue(json.loads(sign(given, {"dryRun": True}))["dryRun"])
            self.assertFalse(json.loads(sign({**given, "map": "../x"}, {}))["ok"])
            call.assert_not_called()

    def test_instructions_carry_the_fleet_spec(self):
        text = qa.tools()[0]["handler"]({}, {})
        self.assertIn("qa", text)
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
