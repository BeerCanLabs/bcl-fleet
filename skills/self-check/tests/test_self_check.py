"""Cody's self-check on a sample change in a real git checkout, against a local stand-in for GitHub."""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import open_checked
import self_check
from fleet_markers import read_marker

HERE = Path(self_check.__file__).resolve().parent
REPO, STORY, TOKEN = "example/widget", 41, "fake-run-token-for-tests"
STORY_BODY = """---
kind: story
acceptance_criteria:
  - id: AC1
    given: two numbers
    when: they are added
    then: the sum is right
    verify: unit
  - id: AC2
    given: the docs
    then: they explain add
    verify: doc
lenses:
  product: small
---

# Story
"""
RIGHT, WRONG = "def add(a, b):\n    return a + b\n", "def add(a, b):\n    return a - b\n"
TEST = "import unittest\nfrom add import add\n\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n"
RUN_TESTS = [sys.executable, "-B", "-m", "unittest", "test_add"]
AC1 = {"id": "AC1", "command": [sys.executable, "-B", "-c", "from add import add; assert add(1, 1) == 2"]}
AC2 = {"id": "AC2", "evidence": "README.md, section Add"}


class GitHub:
    """Answers reads from a map and keeps the pull requests that are written."""

    def __init__(self, answers: dict, pulls=()):
        self.answers, self.pulls, self.writes = answers, list(pulls), []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, body):
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path.startswith(f"/repos/{REPO}/pulls?"):
                    return self._send(200, fake.pulls)
                body = fake.answers.get(self.path)
                self._send(404 if body is None else 200, body)

            def _write(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.writes.append((self.command, self.path, body))
                self._send(201, {"number": 7})

            do_POST = do_PATCH = _write

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.env = mock.patch.dict(os.environ, {"GITHUB_BASE_URL": f"http://127.0.0.1:{self.server.server_address[1]}", "FACTORY_RUN_TOKEN": TOKEN, "NO_PROXY": "127.0.0.1"})
        self.env.start()
        return self

    def __exit__(self, *exc):
        self.env.stop()
        self.server.shutdown()
        self.server.server_close()


class SelfCheckTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.work = Path(folder.name)
        self.git("init", "-q", "-b", "story-41")

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.work), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", *args], check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, code: str, **files) -> str:
        for name, said in {"add.py": code, "test_add.py": TEST, **{k.replace("__", "."): v for k, v in files.items()}}.items():
            (self.work / name).write_text(said, encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", "work")
        return self.git("rev-parse", "HEAD")

    def check(self, head: str, pulls=(), story=STORY_BODY, changed=(), contents=None, **more):
        answers = {
            f"/repos/{REPO}": {"default_branch": "main"},
            f"/repos/{REPO}/branches/story-41": {"commit": {"sha": head}},
            f"/repos/{REPO}/issues/{STORY}": {"body": story},
            f"/repos/{REPO}/compare/main...{head}": {"merge_base_commit": {"sha": "a" * 40}, "files": list(changed)},
            **(contents or {}),
        }
        given = {"repo": REPO, "story": STORY, "branch": "story-41", "checkout": str(self.work), "title": "Add numbers", "body": "**Done:** add",
                 "test_command": RUN_TESTS, "criteria": [AC1, AC2], **more}
        with GitHub(answers, pulls) as github:
            got = json.loads(self_check.tools()[1]["handler"](given, {}))
        return got, github.writes

    def test_a_failing_test_opens_no_pull_request_and_the_corrected_change_does(self):
        got, writes = self.check(self.commit(WRONG))
        self.assertEqual((got["ok"], got["passed"], got["opened"], writes), (True, False, False, []))
        self.assertEqual([f["check"] for f in got["failed"]], ["tests", "criteria"])
        self.assertIn("AssertionError: -1 != 5", got["failed"][0]["problem"])

        head = self.commit(RIGHT)
        got, writes = self.check(head)
        self.assertEqual((got["passed"], got["opened"], got["pr"]), (True, True, 7), got)
        (method, path, sent), = writes
        self.assertEqual((method, path, sent["head"], sent["base"], sent["draft"]), ("POST", f"/repos/{REPO}/pulls", "example:story-41", "main", True))
        self.assertIn(f"Closes #{STORY}", sent["body"])
        self.assertIn("**Done:** add", sent["body"])
        self.assertIn(f"Cody's check passed on `{head}`", sent["body"])
        self.assertRegex(sent["body"], r"\| AC1 \| passed \| `.*add\(1, 1\) == 2`")
        self.assertIn("| AC2 | not run (doc) | README.md, section Add |", sent["body"])
        record = read_marker(sent["body"], "fleet-self-check")
        self.assertEqual((record["head_sha"], record["story"], record["criteria"]), (head, STORY, ["AC1", "AC2"]))

    def test_an_unmet_or_unchecked_criterion_opens_no_pull_request(self):
        head = self.commit(RIGHT)
        unmet = {"id": "AC1", "command": [sys.executable, "-c", "raise SystemExit('no such button')"]}
        for criteria, said in (([unmet, AC2], "no such button"), ([AC2], "AC1 has no check"), ([{"id": "AC1", "evidence": "trust me"}, AC2], "needs a command"),
                               ([AC1, {"id": "AC2"}], "names no evidence"), ([AC1, AC2, {"id": "AC9", "evidence": "x"}], "AC9 is not a criterion")):
            with self.subTest(said):
                got, writes = self.check(head, criteria=criteria)
                self.assertEqual((got["passed"], writes), (False, []))
                self.assertIn(said, got["failed"][0]["problem"])

    def test_what_is_not_pushed_is_not_checked(self):
        head = self.commit(RIGHT)
        (self.work / "add.py").write_text(WRONG, encoding="utf-8")
        got, writes = self.check(head)
        self.assertEqual(([f["check"] for f in got["failed"]], writes), (["pushed"], []))
        self.git("checkout", "-q", "add.py")
        got, writes = self.check("b" * 40)
        self.assertIn("Push first", got["failed"][0]["problem"])

    def test_tests_that_change_the_checkout_void_the_result(self):
        got, writes = self.check(self.commit(RIGHT), test_command=[sys.executable, "-c", "open('new.txt', 'w').write('x')"])
        self.assertEqual((got["passed"], got["failed"][0]["check"], writes), (False, "pushed", []))

    def test_a_change_to_the_owners_rule_opens_no_pull_request(self):
        import base64
        head = self.commit(RIGHT)
        said = lambda t: {"content": base64.b64encode(t.encode()).decode()}
        for owner, passed in (("agent", True), ("dale", False)):
            rule = f"<!-- rule-owner: {owner} -->\n# R\n\nsix\n"
            path = f"/repos/{REPO}/contents/process/r.md?ref="
            got, writes = self.check(head, changed=[{"filename": "process/r.md", "status": "modified"}], contents={path + "a" * 40: said(rule), path + "main": said(rule), f"/repos/{REPO}/contents/docs/RULE_OWNERS.md?ref=main": said("markers"), path + head: said(rule.replace("six", "ten")), f"/repos/{REPO}/contents/process?ref={head}": [{"name": "r.md", "type": "file"}]})
            self.assertEqual((got["passed"], len(writes)), (passed, int(passed)), owner)

    def test_the_tests_never_see_the_run_token(self):
        head = self.commit(RIGHT)
        got, _ = self.check(head, test_command=[sys.executable, "-c", "import os; print(sorted(os.environ)); raise SystemExit(1)"])
        self.assertNotIn("TOKEN", got["failed"][0]["problem"].split("\n", 1)[1])
        self.assertNotIn("GITHUB", got["failed"][0]["problem"].split("\n", 1)[1])
        leak = "gh" + "p_" + "a" * 36
        got, _ = self.check(head, test_command=[sys.executable, "-c", f"print('gh' + 'p_' + 'a' * 36); raise SystemExit(1)"])
        self.assertNotIn(leak, json.dumps(got))
        for where in ({"body": leak}, {"criteria": [AC1, {"id": "AC2", "evidence": f"see:\n{leak}"}]}, {"test_command": ["sh", "-c", f"x\t{leak}"]}):
            self.assertEqual(self.check(head, **where)[0]["error"], "secret_rejected")
        key = "import sys; print('-----BEGIN PRIVATE' + ' KEY-----'); [print('KEY' + 'BODY', n) for n in range(400)]; sys.exit(1)"
        self.assertNotIn("KEYBODY", json.dumps(self.check(head, test_command=[sys.executable, "-c", key])[0]))

    @unittest.skipUnless(open_checked._alone(), "this machine allows no process space of its own")
    def test_the_tests_cannot_read_the_token_from_another_process(self):
        look = "import glob; print([p for p in glob.glob('/proc/[0-9]*/environ') if b'" + TOKEN + "' in open(p, 'rb').read()]); raise SystemExit(1)"
        got, _ = self.check(self.commit(RIGHT), test_command=[sys.executable, "-c", look])
        self.assertTrue(got["isolated"])
        self.assertIn("\n[]", got["failed"][0]["problem"])

    def test_what_git_does_not_show_is_seen(self):
        self.git("config", "status.showUntrackedFiles", "no")
        head = self.commit(RIGHT)
        (self.work / "extra.py").write_text("x", encoding="utf-8")
        self.assertEqual(self.check(head)[0]["failed"][0]["check"], "pushed")
        (self.work / "extra.py").unlink()
        self.git("update-index", "--skip-worktree", "add.py")
        self.assertIn("skip-worktree", self.check(head)[0]["failed"][0]["problem"])
        self.git("update-index", "--no-skip-worktree", "add.py")
        (self.work / ".git" / "info" / "exclude").write_text("local.py\n", encoding="utf-8")
        (self.work / "local.py").write_text("x", encoding="utf-8")
        _, writes = self.check(head)
        self.assertIn("ignored by git, so not in this branch: local.py", writes[0][2]["body"])

    def test_the_repos_own_test_command_wins(self):
        import base64
        head = self.commit(WRONG)
        said = f'test_command: "{sys.executable} -B -m unittest test_add"\n'
        contents = {f"/repos/{REPO}/contents/sdlc.yaml?ref=main": {"content": base64.b64encode(said.encode()).decode()}}
        got, writes = self.check(head, contents=contents, test_command=["true"], criteria=[{"id": "AC1", "command": ["true"]}, AC2])
        self.assertEqual(([f["check"] for f in got["failed"]], writes), (["tests"], []))
        _, writes = self.check(self.commit(RIGHT))
        self.assertIn("named by Cody, because `sdlc.yaml` sets no `test_command`", writes[0][2]["body"])

    def test_the_text_cannot_carry_a_result_of_its_own(self):
        head = self.commit(RIGHT)
        for body in ('<!-- fleet-self-check {"v":1} -->', "<!-- self-check:start -->", "<!--  Fleet-verdict {} -->"):
            self.assertEqual(self.check(head, body=body)[0]["error"], "input_invalid")

    def test_a_test_that_hangs_is_stopped_with_what_it_started(self):
        got, writes = self.check(self.commit(RIGHT), test_command=["sh", "-c", "sleep 60 & sleep 60"], timeout_seconds=0.5)
        self.assertIn("stopped after 0.5 s", got["failed"][0]["problem"])
        if open_checked._alone():
            late = self.work.parent / f"{self.work.name}-late"
            self.check(self.commit(RIGHT), test_command=["sh", "-c", f"setsid sh -c 'sleep 1; touch {late}' & exit 1"])
            time.sleep(1.5)
            self.assertFalse(late.exists(), "nothing the tests started goes on")
        self.assertEqual(writes, [])

    def test_a_fix_round_replaces_the_result_on_the_open_pull_request(self):
        first, writes = self.check(self.commit(RIGHT))
        old = writes[0][2]["body"]
        pulls = [{"number": 7, "body": old + "\n\nA note below.", "base": {"ref": "main"}, "head": {"ref": "story-41", "repo": {"full_name": REPO}}}, {"number": 8, "body": "", "head": {"ref": "story-41", "repo": {"full_name": "stranger/widget"}}}]
        head = self.commit(RIGHT + "\n")
        got, writes = self.check(head, pulls=pulls)
        self.assertEqual((got["passed"], got["opened"], got["updated"], got["pr"]), (True, False, True, 7))
        (method, path, sent), = writes
        self.assertEqual((method, path), ("PATCH", f"/repos/{REPO}/pulls/7"))
        self.assertEqual((sent["body"].count("## Self-check"), first["head_sha"] in sent["body"], head in sent["body"]), (1, False, True))
        self.assertIn("A note below.", sent["body"])
        self.assertEqual(read_marker(sent["body"], "fleet-self-check")["head_sha"], head)
        for wrong in ({"body": "Closes #99"}, {"base": {"ref": "release"}}):
            got, writes = self.check(head, pulls=[{**pulls[0], **wrong}])
            self.assertEqual((got["error"], writes), ("other_pull_request", []))

    def test_the_checks_come_from_codys_rule_sheet(self):
        self.assertEqual(open_checked.checks_on_sheet(), ["pushed", "tests", "criteria", "rules"])
        sheet = open_checked.SHEET.read_text(encoding="utf-8")
        head = self.commit(WRONG)
        with tempfile.TemporaryDirectory() as folder:
            other = Path(folder) / "sheet.md"
            for said, want in ((sheet.replace("- `tests`: ", new), "rule_sheet_unusable") for new in ("- `lint`: ", "- `tests` : ", "- `lint_all`: ", "  also ")):
                other.write_text(said, encoding="utf-8")
                with mock.patch.object(open_checked, "SHEET", other):
                    self.assertEqual(self.check(head)[0]["error"], want)

    def test_a_story_without_criteria_stops(self):
        self.assertEqual(self.check(self.commit(RIGHT), story="just do it")[0]["error"], "story_without_criteria")

    def test_no_criterion_is_missed_without_a_word(self):
        two = "acceptance_criteria:\n  - id: AC1\n    verify: unit\n{}\n  - id: AC2\n    verify: e2e\nlenses:\n"
        both = {"AC1": "unit", "AC2": "e2e"}
        for name, body in {"Windows line ends": two.format("").replace("\n", "\r\n"), "a comment": two.format("# more"), "a note in it": two.format("    then: |\n      verify: manual by eye"),
                           "more keys": two.format("    evidence: x # y"), "wide": two.replace("  - id", "  -   id").replace("    verify", "      verify").format(""), "no indent": two.replace("  - id", "- id").replace("    verify", "  verify").format("")}.items():
            with self.subTest(name):
                self.assertEqual(open_checked.criteria_of(body), both)
        for name, body in {"id not first is fine only when read": "acceptance_criteria:\n  - id: AC1\n    verify: unit\n  - {id: AC2, verify: e2e}\n", "tab": two.format("").replace("  - id: AC2", "\t- id: AC2"), "same id": two.format("").replace("AC2", "AC1"),
                           "two ways": two.format("").replace("e2e", "manual, e2e"), "no way": two.format("").replace("    verify: e2e\n", ""), "template": two.format("").replace("e2e", '"<unit | manual>"'), "one line": "acceptance_criteria: [a, b]\n",
                           "the list has more": two.format("") + "\n## Acceptance criteria\n\n- **AC1.** x\n- **AC2.** y\n- **AC3.** z\n", "a list item without an id": "## Acceptance criteria\n\n- **AC1.** x\n- it is fast\n"}.items():
            with self.subTest(name), self.assertRaises(open_checked.GateReadError):
                open_checked.criteria_of(body)
        self.assertEqual(open_checked.criteria_of("acceptance_criteria:\n  - given: x\n    id: AC1\n    verify: doc\n"), {"AC1": "doc"})
        listed = "## Acceptance criteria\n\n- [ ] **AC1.** a\n1. **AC-2 (speed).** b *(verify: e2e)*\n**AC3a:** c\n\n## Notes\n\n- not one\n"
        self.assertEqual(open_checked.criteria_of(listed), {"AC1": "", "AC-2": "e2e", "AC3a": ""})

    def test_criteria_in_either_form(self):
        self.assertEqual(open_checked.criteria_of(STORY_BODY), {"AC1": "unit", "AC2": "doc"})
        self.assertEqual(open_checked.criteria_of("## Acceptance criteria\n\n- **AC1.** Given x *(verify: e2e)*\n- **AC2.** Given y\n"), {"AC1": "e2e", "AC2": ""})

    def test_manifest_and_dry_run(self):
        version = lambda name: re.search(r"(?m)^version: (\S+)", (HERE / name).read_text(encoding="utf-8")).group(1)
        self.assertEqual(version("skill.yaml"), version("fleet-skill.yaml"))
        self.assertTrue(json.loads(self_check.tools()[1]["handler"]({}, {"dryRun": True}))["dryRun"])


if __name__ == "__main__":
    unittest.main()
