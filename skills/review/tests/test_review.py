import re
import unittest
from pathlib import Path

import review

HERE = Path(review.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class ReviewSkillTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "review")
        self.assertEqual(field(spec, "id"), "review")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "review")

    def test_the_tools_and_the_smoke_action(self):
        names = [t["name"] for t in review.tools()]
        self.assertEqual(names, ["review_instructions", "review_run_round", "review_run_jurors", "review_run_epic_round", "review_run_epic_jurors", "review_check_findings", "review_pin_check", "review_attempts", "review_record_epic"])
        self.assertRegex((HERE / "skill.yaml").read_text(encoding="utf-8"), r"(?m)^  action: review_record_epic$")

    def test_instructions_carry_the_fleet_spec(self):
        text = review.tools()[0]["handler"]({}, {})
        self.assertIn("review", text)
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
