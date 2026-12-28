import re
import unittest
from pathlib import Path

import board_ops

HERE = Path(board_ops.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class BoardOpsSkillTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "board-ops")
        self.assertEqual(field(spec, "id"), "board-ops")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "board_ops")

    def test_the_tools_and_the_smoke_action(self):
        names = [t["name"] for t in board_ops.tools()]
        self.assertEqual(names, ["board_ops_instructions", "board_ops_merge_gate", "board_ops_qa_gate", "board_ops_attempts", "board_ops_read_issue"])
        self.assertIn("board_ops_instructions", (HERE / "skill.yaml").read_text(encoding="utf-8"))

    def test_instructions_carry_the_fleet_spec(self):
        text = board_ops.tools()[0]["handler"]({}, {})
        self.assertIn("board-ops", text)
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
