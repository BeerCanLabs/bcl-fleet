import re
import unittest
from pathlib import Path

import tally

HERE = Path(tally.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class TallySkillTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "tally")
        self.assertEqual(field(spec, "id"), "tally")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "tally")

    def test_the_tools_and_the_smoke_action(self):
        names = [t["name"] for t in tally.tools()]
        self.assertEqual(names, ["tally_instructions", "tally_merge_reviews", "tally_votes", "tally_epic_votes"])
        self.assertIn("tally_instructions", (HERE / "skill.yaml").read_text(encoding="utf-8"))

    def test_instructions_carry_the_fleet_spec(self):
        text = tally.tools()[0]["handler"]({}, {})
        self.assertIn("tally", text)
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
