import re
import unittest
from pathlib import Path

import epic_map

HERE = Path(epic_map.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class EpicMapSkillTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "epic-map")
        self.assertEqual(field(spec, "id"), "epic-map")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "epic_map")

    def test_one_instructions_tool_named_for_the_skill(self):
        names = [t["name"] for t in epic_map.tools()]
        self.assertEqual(names, ["epic_map_instructions"])
        self.assertIn("epic_map_instructions", (HERE / "skill.yaml").read_text(encoding="utf-8"))

    def test_instructions_carry_the_fleet_spec(self):
        text = epic_map.tools()[0]["handler"]({}, {})
        self.assertIn("epic-map", text)
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
