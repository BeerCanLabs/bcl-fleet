import re
import unittest
from pathlib import Path

import qa_browser

HERE = Path(qa_browser.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class QaBrowserSkillTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "qa-browser")
        self.assertEqual(field(spec, "id"), "qa-browser")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "qa_browser")

    def test_one_instructions_tool_named_for_the_skill(self):
        names = [t["name"] for t in qa_browser.tools()]
        self.assertEqual(names, ["qa_browser_instructions"])
        self.assertIn("qa_browser_instructions", (HERE / "skill.yaml").read_text(encoding="utf-8"))

    def test_instructions_carry_the_fleet_spec(self):
        text = qa_browser.tools()[0]["handler"]({}, {})
        self.assertIn("qa-browser", text)
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
