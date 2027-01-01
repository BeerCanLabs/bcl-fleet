import re
import unittest
from pathlib import Path

import cloud_deploy

HERE = Path(cloud_deploy.__file__).resolve().parent


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class CloudDeploySkillTest(unittest.TestCase):
    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "cloud-deploy")
        self.assertEqual(field(spec, "id"), "cloud-deploy")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "cloud_deploy")

    def test_the_tools_and_the_smoke_action(self):
        names = [t["name"] for t in cloud_deploy.tools()]
        self.assertEqual(names, ["cloud_deploy_instructions", "read_environment", "thanos_start", "thanos_fix_checks", "thanos_wait_deployed", "thanos_prepare_deploy", "thanos_previews", "thanos_result"])
        self.assertRegex((HERE / "skill.yaml").read_text(encoding="utf-8"), r"(?m)^  action: read_environment$")

    def test_instructions_carry_the_fleet_spec(self):
        text = cloud_deploy.tools()[0]["handler"]({}, {})
        self.assertIn("cloud-deploy", text)
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
