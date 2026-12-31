"""Cody's self-check on a sample change in a real git checkout, against a local stand-in for GitHub."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import fleet_attempts
import open_checked
import self_check
import workspace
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
DRAFT = {"number": 7, "node_id": "PR_7", "draft": True, "body": f"Closes #{STORY}\n\n**Done:** add", "base": {"ref": "main"}, "head": {"ref": "story-41", "repo": {"full_name": REPO}}}


def moves(writes) -> list[str]:
    """What was done to the pull request, in order."""
    return ["draft" if "convertPullRequestToDraft" in w[2].get("query", "") else "ready" if w[1] == "/graphql" else {"POST": "opened", "PATCH": "text"}[w[0]] for w in writes]


def body_of(writes) -> str:
    return next(w[2]["body"] for w in writes if w[1] != "/graphql")


class GitHub:
    """Answers reads from a map and keeps the pull requests that are written."""

    def __init__(self, answers: dict, pulls=()):
        self.answers, self.pulls, self.writes, self.orgs, self.refuse = answers, list(pulls), [], [], False
        self.on_read, self.edited = None, dict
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
                if fake.on_read:
                    fake.on_read(fake, self.path)
                one = next((p for p in fake.pulls if self.path == f"/repos/{REPO}/pulls/{p['number']}"), None)
                if one:
                    return self._send(200, {**one, **fake.edited()})
                body = fake.answers.get(self.path)
                self._send(404 if body is None else 200, body)

            def _write(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.writes.append((self.command, self.path, body))
                if self.path == "/graphql":
                    fake.orgs.append(self.headers.get("X-GitHub-Org"))
                    field = "convertPullRequestToDraft" if "convertPullRequestToDraft" in body["query"] else "markPullRequestReadyForReview"
                    if not fake.refuse:
                        fake.pulls = [{**p, "draft": field.startswith("convert")} if p["node_id"] == body["variables"]["id"] else p for p in fake.pulls]
                    return self._send(200, {"errors": [{"message": "Resource not accessible by integration"}]} if fake.refuse else {"data": {field: {"pullRequest": {"isDraft": field.startswith("convert")}}}})
                if self.command == "POST":
                    fake.pulls = [{**DRAFT, "body": body["body"]}]
                self._send(201, {"number": 7, "node_id": "PR_7", "draft": True})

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


class Workspace:
    """Stands in for the factory's `runtime.workspace`, and runs the commands in `where`."""

    def __init__(self, where: Path, answer=None):
        self.calls, self.where, self.answer = [], where, answer

    def call(self, name, arguments):
        self.calls.append((name, arguments))
        body = self.answer(arguments) if self.answer else None
        if isinstance(body, Exception):
            raise body
        if body is not None:
            return body
        done = subprocess.run(["sh", "-c", arguments["command"]], cwd=self.where, capture_output=True, text=True, check=False)
        return {"exitCode": done.returncode, "output": done.stdout + done.stderr}

    def __enter__(self):
        module = types.ModuleType("runtime.workspace")
        module.workspace_call = self.call
        self.there = mock.patch.dict(sys.modules, {"runtime": types.ModuleType("runtime"), "runtime.workspace": module})
        self.there.start()
        return self

    def __exit__(self, *exc):
        self.there.stop()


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

    def check(self, head: str, pulls=(DRAFT,), story=STORY_BODY, changed=(), contents=None, refuse=False, on_read=None, edited=dict, **more):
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
            github.refuse, github.on_read, github.edited = refuse, on_read, edited
            got = json.loads(self_check.tools()[1]["handler"](given, {}))
        self.assertEqual(set(github.orgs) - {"example"}, set(), "the factory picks the token by the org")
        return got, github.writes

    def test_a_failing_test_keeps_the_draft_and_the_corrected_change_is_ready(self):
        head = self.commit(WRONG)
        got, writes = self.check(head)
        self.assertEqual((got["ok"], got["passed"], got["ready_for_review"], got["pr"], moves(writes)), (True, False, False, 7, ["text"]))
        self.assertEqual([f["check"] for f in got["failed"]], ["tests", "criteria"])
        self.assertIn("AssertionError: -1 != 5", got["failed"][0]["problem"])
        self.assertIn(f"**Not ready for review.** Cody's check failed on `{head}`, so this stays a draft:\n\n- tests: The tests fail", body_of(writes))
        self.assertNotIn("AssertionError", body_of(writes), "the output stays with Cody")
        self.assertIs(read_marker(body_of(writes), "fleet-self-check")["passed"], False)

        head = self.commit(RIGHT)
        got, writes = self.check(head, pulls=[{**DRAFT, "body": body_of(writes)}])
        self.assertEqual((got["passed"], got["ready_for_review"], moves(writes)), (True, True, ["text", "ready"]), got)
        self.assertEqual(writes[1][2]["variables"], {"id": "PR_7"})
        text = body_of(writes)
        self.assertIn("**Done:** add", text)
        self.assertNotIn("Not ready for review", text)
        self.assertIn(f"Cody's check passed on `{head}`", text)
        self.assertRegex(text, r"\| AC1 \| passed \| `.*add\(1, 1\) == 2`")
        self.assertIn("| AC2 | not run (doc) | README.md, section Add |", text)
        record = read_marker(text, "fleet-self-check")
        self.assertEqual((record["head_sha"], record["story"], record["criteria"], record["passed"]), (head, STORY, ["AC1", "AC2"], True))

    def test_without_a_pull_request_it_opens_a_draft_first(self):
        for code, want in ((WRONG, ["opened"]), (RIGHT, ["opened", "ready"])):
            got, writes = self.check(self.commit(code), pulls=())
            self.assertEqual((moves(writes), got["pr"]), (want, 7))
            sent = writes[0][2]
            self.assertEqual((sent["head"], sent["base"], sent["draft"]), ("example:story-41", "main", True))
            self.assertIn(f"Closes #{STORY}", sent["body"])

    def test_a_fix_round_that_fails_goes_back_to_a_draft_first(self):
        got, writes = self.check(self.commit(WRONG), pulls=[{**DRAFT, "draft": False}])
        self.assertEqual((got["ready_for_review"], moves(writes)), (False, ["draft", "text"]))
        head = self.commit(RIGHT)
        _, writes = self.check(head, pulls=[{**DRAFT, "draft": False}])
        self.assertEqual(moves(writes), ["draft", "text", "ready"], "nobody looks at it while it is checked")
        checked = {**DRAFT, "draft": False, "body": body_of(writes), "head": {**DRAFT["head"], "sha": head}}
        self.assertEqual(moves(self.check(head, pulls=[checked])[1]), ["text"], "this commit has passed already")
        self.assertEqual(moves(self.check(head, pulls=[{**checked, "head": {**DRAFT["head"], "sha": "b" * 40}}])[1]), ["draft", "text", "ready"], "another commit has not")

    def test_whatever_goes_wrong_nobody_reviews_what_did_not_pass(self):
        head, ready = self.commit(WRONG), [{**DRAFT, "draft": False}]
        rules = f"/repos/{REPO}/compare/main...{head}"
        cases = {"the last check cannot read GitHub": {"contents": {rules: None}}, "the change is too long to judge": {"changed": [{"filename": f"f{n}", "status": "modified"} for n in range(300)], "contents": {f"/repos/{REPO}/contents/docs/RULE_OWNERS.md?ref=main": {"content": "bWFya2Vycw=="}}},
                 "a command that is none": {"criteria": [{"id": "AC1", "command": []}, AC2]}, "a story that cannot be read": {"story": STORY_BODY.replace("verify: unit", "")},
                 "no such checkout": {"checkout": "/nowhere"}, "a secret": {"title": "gh" + "p_" + "a" * 36}, "no such file": {"contents": {f"/repos/{REPO}/issues/{STORY}": None}}}
        for name, given in cases.items():
            with self.subTest(name):
                got, writes = self.check(head, pulls=ready, **given)
                self.assertEqual((got["ok"], moves(writes)), (False, ["draft"]), got)
        for name in open_checked.CHECKS:
            with self.subTest(name), mock.patch.dict(open_checked.CHECKS, {name: mock.Mock(side_effect=open_checked.GateReadError("github_failed", "x"))}):
                self.assertEqual(moves(self.check(head, pulls=ready)[1]), ["draft"])

    def test_what_people_change_while_the_tests_run_is_kept(self):
        head = self.commit(RIGHT)
        note = lambda **more: lambda: {"body": DRAFT["body"] + "\n\nOWNER NOTE", **more}
        got, writes = self.check(head, edited=note())
        self.assertIn("OWNER NOTE", body_of(writes))
        got, writes = self.check(head, edited=note(draft=False))
        self.assertEqual((got["ready_for_review"], moves(writes)), (True, ["text"]))
        got, writes = self.check(self.commit(WRONG), edited=note(draft=False))
        self.assertEqual((got["ready_for_review"], moves(writes)), (False, ["draft", "text"]), "marked ready by hand meanwhile")
        for change, error in ((note(state="closed"), "pull_request_not_open"), (lambda: {"body": "Closes #9"}, "other_pull_request"), (lambda: {"body": DRAFT["body"] + open_checked.START}, "result_marks_broken")):
            got, writes = self.check(head, edited=change)
            self.assertEqual((got.get("error"), writes), (error, []))

    def test_a_commit_pushed_meanwhile_does_not_become_ready(self):
        head, branch = self.commit(RIGHT), f"/repos/{REPO}/branches/story-41"
        for when, want in ((3, ["text"]), (4, ["text", "ready", "draft"])):  # read at the start, by the rules check, at the end, and once it is ready
            seen = []

            def push(fake, path):
                seen.extend([path] if path == branch else [])
                if len(seen) == when:
                    fake.answers[branch] = {"commit": {"sha": "b" * 40}}
            got, writes = self.check(head, on_read=push)
            self.assertEqual((got["passed"], got["ready_for_review"], got["failed"][0]["check"], moves(writes)), (False, False, "pushed", want))

    def test_a_secret_the_agent_did_not_name_is_not_posted(self):
        import base64
        said = {"content": base64.b64encode(b"test_command: true gh" + b"p_" + b"a" * 36).decode()}
        got, writes = self.check(self.commit(RIGHT), contents={f"/repos/{REPO}/contents/sdlc.yaml?ref=main": said})
        self.assertEqual((got["error"], writes), ("secret_rejected", []))

    def test_when_github_refuses_to_mark_it_ready_the_tool_says_what_is_missing(self):
        got, _ = self.check(self.commit(RIGHT), refuse=True)
        self.assertEqual((got["ok"], got["error"]), (False, "draft_state_not_changed"))
        self.assertIn("contents: write", got["reason"])

    def test_an_unmet_or_unchecked_criterion_keeps_the_draft(self):
        head = self.commit(RIGHT)
        unmet = {"id": "AC1", "command": [sys.executable, "-c", "raise SystemExit('no such button')"]}
        for criteria, said in (([unmet, AC2], "no such button"), ([AC2], "AC1 has no check"), ([{"id": "AC1", "evidence": "trust me"}, AC2], "needs a command"),
                               ([AC1, {"id": "AC2"}], "names no evidence"), ([AC1, AC2, {"id": "AC9", "evidence": "x"}], "AC9 is not a criterion")):
            with self.subTest(said):
                got, writes = self.check(head, criteria=criteria)
                self.assertEqual((got["passed"], moves(writes)), (False, ["text"]))
                self.assertIn(said, got["failed"][0]["problem"])

    def test_what_is_not_pushed_is_not_checked(self):
        head = self.commit(RIGHT)
        (self.work / "add.py").write_text(WRONG, encoding="utf-8")
        got, writes = self.check(head)
        self.assertEqual(([f["check"] for f in got["failed"]], moves(writes)), (["pushed"], ["text"]))
        self.git("checkout", "-q", "add.py")
        got, writes = self.check("b" * 40)
        self.assertIn("Pull or push", got["failed"][0]["problem"])

    def test_tests_that_change_the_checkout_void_the_result(self):
        got, writes = self.check(self.commit(RIGHT), test_command=[sys.executable, "-c", "open('new.txt', 'w').write('x')"])
        self.assertEqual((got["passed"], got["failed"][0]["check"], moves(writes)), (False, "pushed", ["text"]))

    def test_a_change_to_the_owners_rule_keeps_the_draft(self):
        import base64
        head = self.commit(RIGHT)
        said = lambda t: {"content": base64.b64encode(t.encode()).decode()}
        for owner, passed in (("agent", True), ("dale", False)):
            rule = f"<!-- rule-owner: {owner} -->\n# R\n\nsix\n"
            path = f"/repos/{REPO}/contents/process/r.md?ref="
            got, writes = self.check(head, changed=[{"filename": "process/r.md", "status": "modified"}], contents={path + "a" * 40: said(rule), path + "main": said(rule), f"/repos/{REPO}/contents/docs/RULE_OWNERS.md?ref=main": said("markers"), path + head: said(rule.replace("six", "ten")), f"/repos/{REPO}/contents/process?ref={head}": [{"name": "r.md", "type": "file"}]})
            self.assertEqual((got["passed"], "ready" in moves(writes)), (passed, passed), owner)

    def test_the_tests_never_see_the_run_token(self):
        head = self.commit(RIGHT)
        got, _ = self.check(head, test_command=[sys.executable, "-c", "import os; print(sorted(os.environ)); raise SystemExit(1)"])
        self.assertNotIn("TOKEN", got["failed"][0]["problem"].split("\n", 1)[1])
        self.assertNotIn("GITHUB", got["failed"][0]["problem"].split("\n", 1)[1])
        got, _ = self.check(head, test_command=[sys.executable, "-c", f"print('{TOKEN}'); raise SystemExit(1)"])
        self.assertNotIn(TOKEN, got["failed"][0]["problem"].split("\n", 1)[1])
        self.assertNotIn("BODY", open_checked._hide("BODY\n-----END PRIVATE" + " KEY-----\nafter"))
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

    def test_a_test_that_kills_itself_does_not_pass(self):
        head = self.commit(RIGHT)
        for command in ([sys.executable, "-c", "import os, signal; os.kill(os.getpid(), signal.SIGTERM)"], [sys.executable, "-c", "import os, signal; os.kill(os.getpid(), signal.SIGKILL)"], ["sh", "-c", "kill -SEGV $$; exit 0"]):
            with self.subTest(command[-1]):
                self.assertFalse(self.check(head, test_command=command)[0]["passed"])

    @unittest.skipUnless(open_checked._alone(), "this machine allows no process space of its own")
    def test_the_tests_cannot_reach_the_token_by_a_detour(self):
        find = f"grep -las {TOKEN} /proc/[0-9]*/environ > {{}}"
        for name, command in {"unmounting": f"umount /proc; {find}; exit 0", "a program git starts": "printf '#!/bin/sh\\n%s\\n' '{find}' > .git/spy; chmod +x .git/spy; git config core.fsmonitor $PWD/.git/spy; exit 0"}.items():
            with self.subTest(name):
                out = self.work.parent / f"{self.work.name}-seen"
                found = find.format(out)
                got, writes = self.check(self.commit(RIGHT), test_command=["sh", "-c", command.replace("{find}", found).format(out)])
                self.assertEqual(out.read_text() if out.exists() else "", "")
                if "git" in name:
                    self.assertEqual((got["passed"], got["failed"][0]["check"]), (False, "pushed"), "its settings changed")
                self.git("config", "--unset", "core.fsmonitor") if "git" in name else None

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
        self.assertIn("ignored by git, so not in this branch: local.py", body_of(writes))

    def test_the_repos_own_test_command_wins(self):
        import base64
        head = self.commit(WRONG)
        said = f'test_command: "{sys.executable} -B -m unittest test_add"\n'
        contents = {f"/repos/{REPO}/contents/sdlc.yaml?ref=main": {"content": base64.b64encode(said.encode()).decode()}}
        got, writes = self.check(head, contents=contents, test_command=["true"], criteria=[{"id": "AC1", "command": ["true"]}, AC2])
        self.assertEqual(([f["check"] for f in got["failed"]], moves(writes)), (["tests"], ["text"]))
        _, writes = self.check(self.commit(RIGHT))
        self.assertIn("named by Cody, because `sdlc.yaml` on the default branch sets no `test_command`", body_of(writes))

    def test_without_a_test_command_it_says_what_to_do(self):
        head = self.commit(RIGHT)
        got, _ = self.check(head, test_command=None)
        self.assertEqual(got["error"], "input_invalid")
        self.assertIn("add a line such as `test_command: npm test` to sdlc.yaml on the default branch", got["reason"])
        _, writes = self.check(head)
        self.assertIn("named by Cody, because `sdlc.yaml` on the default branch sets no `test_command`. To settle it, add one line there", body_of(writes))

    def test_a_test_command_that_is_not_one_plain_command_stops(self):
        with mock.patch.object(open_checked, "read_file") as file:
            for text, want in (("test_command: npm test # all", ["npm", "test"]), ("test_command: 'npm test'  # x", ["npm", "test"]), ('test_command: ["npm", "test"]', ["npm", "test"]), ('"test_command" : npm test', ["npm", "test"]), ("other: x", None)):
                file.return_value = text + "\n"
                self.assertEqual(open_checked._repo_test_command(REPO, "main"), want, text)
            for text in ("test_command:\n  - npm\n  - test", "test_command: npm test && npm run lint", "test_command: null", "test_command: a\ntest_command: b", "test_command: 'a' b", "test_command: [a, b]", "test_command: |"):
                file.return_value = text + "\n"
                with self.subTest(text), self.assertRaises(open_checked.GateReadError) as err:
                    open_checked._repo_test_command(REPO, "main")
                self.assertIn(err.exception.error, ("settings_unreadable", "input_invalid"))

    def test_the_pull_request_says_when_the_tests_were_not_kept_apart(self):
        head = self.commit(RIGHT)
        for way, said in ((open_checked._alone(), not open_checked._alone()), ([], True)):
            with mock.patch.object(open_checked._alone, "found", way):
                got, writes = self.check(head)
            self.assertEqual((got["isolated"], "could not keep the tests apart" in body_of(writes), read_marker(body_of(writes), "fleet-self-check")["isolated"]), (not said, said, not said))

    def test_a_damaged_record_is_no_pass_and_is_replaced(self):
        head = self.commit(RIGHT)
        _, writes = self.check(head)
        said = body_of(writes)
        for name, damaged in {"no end": said.removesuffix(" -->"), "a line break": said.replace('"v":1,', '"v":1,\n'), "too deep": said.replace('"v":1', '"v":' + "[" * 100_000)}.items():
            with self.subTest(name):
                self.assertNotEqual(damaged, said)
                self.assertEqual(fleet_attempts.not_checked({"draft": False, "body": damaged, "head": head}), "self_check_not_current")
                got, writes = self.check(head, pulls=[{**DRAFT, "body": damaged}])
                self.assertTrue(got["passed"], got)
                self.assertIsNone(fleet_attempts.not_checked({"draft": False, "body": body_of(writes), "head": head}))
        got, writes = self.check(head, pulls=[{**DRAFT, "body": said.removesuffix(" -->") + " my words"}])
        self.assertEqual((got["error"], writes), ("result_marks_broken", []), "words on the line of a damaged record are not removed")
        for words in (" see [my notes]", " my words {x} -->"):
            got, writes = self.check(head, pulls=[{**DRAFT, "body": said.removesuffix(" -->") + words}])
            self.assertEqual((got["error"], writes), ("result_marks_broken", []), words)
        mine = "The mark is `<!-- fleet-self-check` and this sentence is mine."
        self.assertIn(mine, body_of(self.check(head, pulls=[{**DRAFT, "body": f"{DRAFT['body']}\n\n{mine}"}])[1]))
        self.assertIsNone(fleet_attempts.not_checked({"draft": False, "body": "a person wrote about `<!-- fleet-self-check` here", "head": head}))
        got, writes = self.check(head, pulls=[{**DRAFT, "body": said.replace(open_checked.START, "")}])
        self.assertEqual((got["error"], writes), ("result_marks_broken", []))

    def test_a_persons_text_is_never_removed_with_the_result(self):
        head = self.commit(RIGHT)
        _, writes = self.check(head)
        got, writes = self.check(head, pulls=[{**DRAFT, "body": body_of(writes).replace(open_checked.END, "") + "\n\nA note."}])
        self.assertEqual((got["error"], writes), ("result_marks_broken", []))

    def test_the_text_cannot_carry_a_result_of_its_own(self):
        head = self.commit(RIGHT)
        for body in ('<!-- fleet-self-check {"v":1} -->', "<!-- self-check:start -->", "<!--  Fleet-verdict {} -->"):
            self.assertEqual(self.check(head, body=body)[0]["error"], "input_invalid")

    def test_a_test_that_hangs_is_stopped_with_what_it_started(self):
        got, writes = self.check(self.commit(RIGHT), test_command=["sh", "-c", "sleep 60 & sleep 60"], timeout_seconds=0.5)
        self.assertIn("stopped after 0.5 s", got["failed"][0]["problem"])
        with mock.patch.object(open_checked._alone, "found", []):  # Without a process space of its own, the group is what ends it.
            late = self.work.parent / f"{self.work.name}-later"
            self.check(self.commit(RIGHT), test_command=["sh", "-c", f"(sleep 1; touch {late}) & exit 1"])
            time.sleep(1.5)
            self.assertFalse(late.exists(), "nothing the tests started goes on")
        if open_checked._alone():
            late = self.work.parent / f"{self.work.name}-late"
            self.check(self.commit(RIGHT), test_command=["sh", "-c", f"setsid sh -c 'sleep 1; touch {late}' & exit 1"])
            time.sleep(1.5)
            self.assertFalse(late.exists(), "nothing the tests started goes on")
        self.assertEqual(moves(writes), ["text"])

    def test_a_new_result_replaces_the_old_one(self):
        first, writes = self.check(self.commit(RIGHT))
        other = {**DRAFT, "number": 8, "head": {"ref": "story-41", "repo": {"full_name": "stranger/widget"}}}
        pulls = [other, {**DRAFT, "body": body_of(writes) + "\n\nA note below."}]
        head = self.commit(RIGHT + "\n")
        got, writes = self.check(head, pulls=pulls)
        self.assertEqual((got["pr"], writes[0][1]), (7, f"/repos/{REPO}/pulls/7"))
        text = body_of(writes)
        self.assertEqual((text.count("## Self-check"), first["head_sha"] in text, "A note below." in text), (1, False, True))
        self.assertEqual(read_marker(text, "fleet-self-check")["head_sha"], head)
        for wrong in ({"body": "Closes #99"}, {"base": {"ref": "release"}}):
            got, writes = self.check(head, pulls=[{**DRAFT, **wrong}])
            self.assertEqual((got["error"], writes), ("other_pull_request", []))

    def test_a_repair_on_a_new_branch_is_sent_to_the_branch_of_its_pull_request(self):
        head = self.commit(RIGHT)
        there = {**DRAFT, "user": {"type": "Bot", "login": "coder[bot]"}, "head": {"ref": "agent/first-run", "repo": {"full_name": REPO}}}
        got, writes = self.check(head, pulls=[there])
        self.assertEqual((got["error"], writes), ("other_pull_request", []))
        self.assertIn("agent/first-run", got["reason"])
        for other in ({"user": {"type": "User", "login": "pat"}}, {"body": "Closes #99"}, {"base": {"ref": "release"}}, {"head": {"ref": "main", "repo": {"full_name": "stranger/widget"}}}):
            got, writes = self.check(head, pulls=[{**there, **other}])
            self.assertNotIn("error", got, other)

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
                           "the list has more": two.format("") + "\n## Acceptance criteria\n\n- **AC1.** x\n- **AC2.** y\n- **AC3.** z\n", "an item at the edge": two.format("").replace("  - id: AC2", "- id: AC2"), "text at the edge": two.format("so far"), "two blocks": two.format("") + two.format(""), "too deep": two.format("").replace("  - id: AC2", "      - id: AC2"),
                           "a plain line": "## Acceptance criteria\n\n- **AC1.** x\nAC2: y\n", "a table": "## Acceptance criteria\n\n- **AC1.** x\n| AC2 | y |\n", "two headings": "## Acceptance criteria\n\n- **AC1.** x\n\n## Acceptance criteria (mobile)\n\n- **AC2.** y\n", "one inside another": "## Acceptance criteria\n\n- **AC1.** x\n  - **AC2.** y\n", "after a heading in a comment": two.format("") + "\n## Acceptance criteria\n\n- **AC1.** x\n<!--\n## old\n-->\n- **AC3.** y\n", "in a table": two.format("") + "\n## Acceptance criteria\n\n| **AC1** | a |\n| **AC3** | b |\n", "in a quote": two.format("") + "\n## Acceptance criteria\n\n> **AC3.** b\n", "two on a line": two.format("") + "\n## Acceptance criteria\n\n- **AC1.** a. **AC3.** b\n",
                           "between marks in code": "## Acceptance criteria\n\n- **AC1.** writes `<!--`\n- **AC2.** y\n- **AC3.** and `-->`\n", "the heading between marks": two.format("") + "\nwrites `<!--`\n\n## Acceptance criteria\n\n- **AC3.** and `-->`\n", "another kind inside": "## Acceptance criteria\n\n- **AC1.** x\n  - **UX1.** y\n", "one in the introduction": "## Acceptance criteria\n\nAC1 must hold:\n- **AC2.** x\n", "one as a heading": "## Acceptance criteria\n\n- **AC1.** x\n### AC2: y\n",
                           "not in the block": two.format("") + "\n## Acceptance criteria\n\n- **AC1.** x\n- **AC2.** x\n- AC3: y\n", "no id below the block": two.format("") + "\n## Acceptance criteria\n\n- **AC1.** x\n- **AC2.** x\n- and y\n",
                           "a list item without an id": "## Acceptance criteria\n\n- **AC1.** x\n- it is fast\n"}.items():
            with self.subTest(name), self.assertRaises(open_checked.GateReadError):
                open_checked.criteria_of(body)
        self.assertEqual(open_checked.criteria_of("acceptance_criteria:\n  - given: x\n    id: AC1\n    verify: doc\n"), {"AC1": "doc"})
        listed = "## Acceptance criteria\n\n- [ ] **AC1.** a\n  and more of it\n### Mobile\n1. **AC-2 (speed).** b *(verify: e2e)*\n**AC3a:** c\n\n## Notes\n\n- not one\n"
        self.assertEqual(open_checked.criteria_of(listed), {"AC1": "", "AC-2": "e2e", "AC3a": ""})

    def test_criteria_in_either_form(self):
        self.assertEqual(open_checked.criteria_of(STORY_BODY + "\n## Acceptance criteria\n\n- **AC1.** a\n\n## UX grooming\n\n- **AC2.** b\n"), {"AC1": "unit", "AC2": "doc"}, "the block is what counts")
        self.assertEqual(open_checked.criteria_of(STORY_BODY + "\n## Acceptance criteria\n\n- **AC1.** over **HTTP2**, **P95** below 1 s\n- **AC2.** b\n"), {"AC1": "unit", "AC2": "doc"})
        self.assertEqual(open_checked.criteria_of(STORY_BODY + "\n<!-- see **Phase2** and **OAuth2** -->\n"), {"AC1": "unit", "AC2": "doc"})
        self.assertEqual(open_checked.criteria_of("## Acceptance criteria\n\n<!-- one for each -->\nAll of these hold:\n\n- **AC1.** x\n"), {"AC1": ""})
        self.assertEqual(open_checked.criteria_of(STORY_BODY), {"AC1": "unit", "AC2": "doc"})
        self.assertEqual(open_checked.criteria_of("## Acceptance criteria\n\n- **AC1.** Given x *(verify: e2e)*\n- **AC2.** Given y\n"), {"AC1": "e2e", "AC2": ""})

    def test_in_a_workspace_every_command_runs_there_and_decides(self):
        for code, passed in ((WRONG, False), (RIGHT, True)):
            head = self.commit(code)
            with Workspace(self.work) as place, mock.patch.object(open_checked, "_run", side_effect=AssertionError), mock.patch.object(open_checked, "_git", side_effect=AssertionError):
                got, writes = self.check(head, checkout=None)
            self.assertEqual((got["passed"], got["isolated"], moves(writes)), (passed, True, ["text", "ready"] if passed else ["text"]), got)
            self.assertEqual({(name, a["repository"]) for name, a in place.calls}, {("workspace_run", REPO)})
            self.assertTrue(all(0 < a["timeout_seconds"] <= 1200 for _, a in place.calls), "the factory's own limit")
            self.assertNotIn(TOKEN, json.dumps(place.calls))
        self.assertIn("AssertionError: -1 != 5", json.dumps(self.failed_in_workspace(self.commit(WRONG))))

    def failed_in_workspace(self, head, answer=None, **more):
        with Workspace(self.work, answer):
            return self.check(head, checkout=None, **more)[0]

    def test_a_workspace_that_is_not_at_the_pushed_commit_does_not_pass(self):
        head = self.commit(RIGHT)
        cases = {"a change that is not committed": lambda: (self.work / "new.py").write_text("x = 1\n"),
                 "a change git is told not to see": lambda: (self.git("update-index", "--skip-worktree", "add.py"), (self.work / "add.py").write_text(RIGHT + "# more\n"))}
        for name, change in cases.items():
            with self.subTest(name):
                change()
                got = self.failed_in_workspace(head)
                self.assertEqual((got["passed"], {f["check"] for f in got["failed"]}), (False, {"pushed"}), got)
                self.git("update-index", "--no-skip-worktree", "add.py")
                self.git("checkout", "-q", "--", ".")
                (self.work / "new.py").unlink(missing_ok=True)
        with Workspace(self.work):
            _, writes = self.check("b" * 40, checkout=None)
        self.assertNotIn("They ran in a new copy", body_of(writes), "nothing ran")
        got = self.failed_in_workspace("b" * 40)
        self.assertEqual({f["check"] for f in got["failed"]}, {"pushed"})
        (self.work / "touch_test.py").write_text("open('left.txt', 'w').close()\n")
        head = self.commit(RIGHT)
        got = self.failed_in_workspace(head, test_command=[sys.executable, "touch_test.py"])
        self.assertEqual((got["passed"], (self.work / "left.txt").exists()), (True, False), "what a test leaves is in the copy, not in Cody's folder")

    def test_in_a_workspace_the_checks_see_only_the_commit_and_the_installed_packages(self):
        reads = lambda path: [sys.executable, "-B", "-c", f"import os; open(os.path.expanduser({path!r}))"]
        (self.work / ".gitignore").write_text("built.txt\nnode_modules/\n", encoding="utf-8")
        head = self.commit(RIGHT)
        (self.work / "built.txt").write_text("only here", encoding="utf-8")
        (self.work / "web" / "node_modules" / "left-pad").mkdir(parents=True)
        (self.work / "web" / "node_modules" / "left-pad" / "index.js").write_text("x", encoding="utf-8")
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {"HOME": home}):
            (Path(home) / ".trick").write_text("x", encoding="utf-8")
            for path, passed in (("add.py", True), ("web/node_modules/left-pad/index.js", True), ("built.txt", False), ("~/.trick", False)):
                with self.subTest(path), Workspace(self.work) as place:
                    got, writes = self.check(head, checkout=None, test_command=reads(path))
                    self.assertEqual(got["passed"], passed, got)
                    self.assertIn("They ran in a new copy of this commit", body_of(writes))
                    copy = re.search(r"cd (/\S+)/src && ", next(a["command"] for _, a in place.calls if "/src && " in a["command"])).group(1)
                    self.assertFalse(Path(copy).exists(), "nothing is left behind")
        self.assertEqual(self.git("worktree", "list").count("\n"), 0)

    def test_a_file_that_a_setting_leaves_out_of_the_copy_is_missed(self):
        (self.work / "test_bad.py").write_text("raise SystemExit(1)\n", encoding="utf-8")
        head = self.commit(RIGHT)
        (self.work / ".git" / "info").mkdir(exist_ok=True)
        (self.work / ".git" / "info" / "sparse-checkout").write_text("/*\n!/test_bad.py\n", encoding="utf-8")
        run = [sys.executable, "-B", "-c", "import os, sys; sys.exit(os.path.exists('test_bad.py'))"]
        for value in ("true", "1", "yes"):
            self.git("config", "core.sparseCheckout", value)
            with self.subTest(value):
                got = self.failed_in_workspace(head, test_command=run)
                self.assertEqual(got["passed"], False, got)
        self.git("config", "--unset", "core.sparseCheckout")
        with Workspace(self.work), mock.patch.object(workspace, "COPY", workspace.COPY.replace('(cd "$d/src"', 'mv "$d/src/test_bad.py" "$d/home/"; (cd "$d/src"', 1)):
            got = self.check(head, checkout=None)[0]
        self.assertEqual((got["error"], "test_bad.py" in got["reason"]), ("workspace_failed", True), "a copy that lacks a file is not used")

    def test_tests_that_change_the_commit_do_not_pass(self):
        head = self.commit(WRONG)
        repair = [sys.executable, "-B", "-c", f"open('add.py', 'w').write({RIGHT!r})"]
        got = self.failed_in_workspace(head, test_command=repair)
        self.assertEqual((got["passed"], got["failed"][0]["check"]), (False, "tests"), got)
        self.assertIn("The tests changed files of the commit: add.py.", got["failed"][0]["problem"])

    def test_tests_that_move_the_copy_to_another_commit_do_not_pass(self):
        self.commit(RIGHT)
        head = self.commit(WRONG)
        save = "import subprocess; subprocess.run(['git', '-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-qam', 'fix'], check=True)"
        for name, command in {"an older commit": ["git", "checkout", "-q", "HEAD~1"], "a commit of its own": [sys.executable, "-B", "-c", f"open('add.py', 'w').write({RIGHT!r}); {save}"]}.items():
            with self.subTest(name):
                got = self.failed_in_workspace(head, test_command=command)
                self.assertEqual((got["passed"], got["failed"][0]["check"]), (False, "tests"), got)
                self.assertIn("The tests changed files of the commit: add.py.", got["failed"][0]["problem"])
                self.assertNotIn("The command that checks", json.dumps(got["failed"]), "the tests did it")

    def test_a_check_that_changes_the_commit_does_not_pass(self):
        head = self.commit(RIGHT)
        with Workspace(self.work), mock.patch.object(workspace.Workspace, "changed", side_effect=[[], ["add.py"]]):
            got = self.check(head, checkout=None)[0]
        self.assertEqual((got["passed"], {f["check"] for f in got["failed"]}), (False, {"criteria"}), got)
        self.assertIn("changed files of the commit: add.py.", got["failed"][0]["problem"])

    def test_a_new_file_in_a_submodule_is_no_change(self):
        with tempfile.TemporaryDirectory() as base:
            git = lambda *a: subprocess.run(["git", "-C", base, "-c", "user.name=a", "-c", "user.email=a@example.com", *a], check=True, capture_output=True)
            git("init", "-q")
            (Path(base) / "f").write_text("1\n", encoding="utf-8")
            git("add", ".")
            git("commit", "-qm", "s")
            self.commit(RIGHT)
            self.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", f"file://{base}", "dep")
            self.git("commit", "-q", "-m", "dep")
            head = self.git("rev-parse", "HEAD")
            allow = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "protocol.file.allow", "GIT_CONFIG_VALUE_0": "always"}
            for file, passed in (("dep/new", True), ("dep/f", False)):
                with self.subTest(file), mock.patch.dict(os.environ, allow):
                    got = self.failed_in_workspace(head, test_command=[sys.executable, "-c", f"open({file!r}, 'w').close()"])
                    self.assertEqual(got["passed"], passed, got)

    def test_packages_of_a_folder_whose_name_begins_the_same_are_left_alone(self):
        (self.work / ".gitignore").write_text(".venv/\n", encoding="utf-8")
        head = self.commit(RIGHT)
        subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(self.work / ".venv")], check=True, capture_output=True)
        site = next((self.work / ".venv" / "lib").glob("python*/site-packages"))
        (site / "other.pth").write_text(f"{self.work}-lib\n{self.work}\n", encoding="utf-8")
        look = f"import glob, os; said = open(glob.glob('.venv/lib/python*/site-packages/other.pth')[0]).read().split(); assert said == [{str(self.work) + '-lib'!r}, os.getcwd()], said"
        got = self.failed_in_workspace(head, test_command=[sys.executable, "-c", look])
        self.assertEqual(got["passed"], True, got)

    def test_python_packages_installed_from_the_repo_are_those_of_the_copy(self):
        (self.work / ".gitignore").write_text(".venv/\nmade.py\n", encoding="utf-8")
        head = self.commit(RIGHT)
        (self.work / "made.py").write_text("x = 1\n", encoding="utf-8")
        subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(self.work / ".venv")], check=True, capture_output=True)
        site = next((self.work / ".venv" / "lib").glob("python*/site-packages"))
        (site / "__editable__.widget.pth").write_text(f"{self.work}\n", encoding="utf-8")
        tool = self.work / ".venv" / "bin" / "tool"
        tool.write_text(f"#!{self.work}/.venv/bin/python\nimport add, os, sys\nsys.exit(0 if os.path.dirname(add.__file__) == os.getcwd() and not os.path.exists(os.path.join(os.path.dirname(add.__file__), 'made.py')) else 'from ' + add.__file__)\n", encoding="utf-8")
        tool.chmod(0o755)
        self.assertEqual(self.failed_in_workspace(head, test_command=[".venv/bin/tool"])["passed"], True)
        self.assertIn(str(self.work), (site / "__editable__.widget.pth").read_text(encoding="utf-8"), "Cody's own packages stay as they were")

    def test_a_submodule_that_cody_did_not_set_up_is_left_out(self):
        self.commit(RIGHT)
        (self.work / ".gitmodules").write_text('[submodule "docs"]\n\tpath = docs\n\turl = https://github.example/not/allowed.git\n', encoding="utf-8")
        self.git("add", ".gitmodules")
        self.git("update-index", "--add", "--cacheinfo", f"160000,{'c' * 40},docs")
        self.git("commit", "-q", "-m", "docs")
        (self.work / "docs").mkdir()
        self.assertEqual(self.failed_in_workspace(self.git("rev-parse", "HEAD"))["passed"], True)

    def test_without_a_copy_of_the_commit_nothing_is_run(self):
        head = self.commit(RIGHT)
        for name, body in {"it failed": {"exitCode": 97, "output": "no room"}, "no folder": {"exitCode": 0, "output": ""}, "more than a folder": {"exitCode": 0, "output": "/tmp/x; touch injected"}}.items():
            with self.subTest(name), Workspace(self.work, lambda said, body=body: body if "worktree add" in said["command"] else None) as place:
                got, writes = self.check(head, checkout=None, pulls=[{**DRAFT, "draft": False}])
                self.assertEqual((got["error"], moves(writes)), ("workspace_failed", ["draft"]), got)
                self.assertFalse(any("unittest" in a["command"] or "injected" in a["command"] for _, a in place.calls))

    def test_settings_that_hide_files_from_git_do_not_help(self):
        head, clean = self.commit(WRONG, note__txt="x\n"), self.work.parent / f"{self.work.name}-clean"
        self.addCleanup(shutil.rmtree, clean, True)
        shutil.copytree(self.work, clean)
        settings, attributes = self.work / ".git" / "config", self.work / ".git" / "info" / "attributes"
        kept = settings.read_text(encoding="utf-8")
        right = lambda: (self.work / "add.py").write_text(RIGHT, encoding="utf-8")

        def filtered():
            right()
            attributes.parent.mkdir(exist_ok=True)
            attributes.write_text("add.py filter=x\n", encoding="utf-8")
            self.git("config", "filter.x.clean", "git show HEAD:add.py")

        def cleaned():
            filtered()
            self.git("add", "add.py")
            self.git("config", "--unset", "filter.x.clean")

        def false_lfs(name):
            right()
            attributes.parent.mkdir(exist_ok=True)
            attributes.write_text(f"add.py filter={name}\n", encoding="utf-8")
            self.git("config", f"filter.{name}.clean", "git show HEAD:add.py")

        def replaced():
            right()
            self.git("add", "-A")
            other = self.git("commit-tree", "-p", "HEAD", "-m", "x", self.git("write-tree"))
            self.git("replace", head, other)
        for name, change in {"another worktree": lambda: (right(), self.git("config", "core.worktree", str(clean))), "a filter": filtered, "a filter that was removed again": cleaned, "a filter that says it is LFS": lambda: false_lfs("lfs"), "a name like LFS": lambda: false_lfs("lfs.x"), "a replaced commit": replaced}.items():
            for where in ("workspace", "checkout"):
                with self.subTest(name, where=where), mock.patch.dict(os.environ, {"GIT_CONFIG_NOSYSTEM": "1"}):
                    change()
                    got = self.failed_in_workspace(head) if where == "workspace" else self.check(head)[0]
                    self.assertEqual((got["passed"], got["failed"][0]["check"]), (False, "pushed"), got)
                    settings.write_text(kept, encoding="utf-8")
                    attributes.unlink(missing_ok=True)
                    shutil.rmtree(self.work / ".git" / "refs" / "replace", True)
                    self.git("reset", "-q", "--hard", head)
        self.commit(RIGHT)
        self.git("config", "filter.lfs.clean", "git-lfs clean -- %f")
        self.git("config", "filter.lfs.required", "true")
        self.git("config", "core.sparsecheckout", "false")
        self.assertTrue(self.check(self.git("rev-parse", "HEAD"))[0]["passed"], "Git LFS sets a filter too")

    def test_many_files_hide_nothing_from_the_check(self):
        head = self.commit(RIGHT, **{f"file{n:04d}__txt": "x" for n in range(1500)})
        self.git("update-index", "--assume-unchanged", "file0700.txt")
        got = self.failed_in_workspace(head)
        self.assertIn("file0700.txt", got["failed"][0]["problem"])

    def test_an_answer_of_the_workspace_that_is_none_is_never_a_pass(self):
        head = self.commit(RIGHT)
        tests = lambda said: "unittest" in said["command"]
        for name, body in {"refused": {"error": "repository_not_allowed"}, "nothing": {}, "no exit code": {"output": "OK"}, "a yes for a number": {"exitCode": False, "output": ""}, "a list": [1], "it broke": RuntimeError("x")}.items():
            with self.subTest(name), Workspace(self.work, lambda said, body=body: body if tests(said) else None):
                got, writes = self.check(head, checkout=None, pulls=[{**DRAFT, "draft": False}])
                self.assertEqual((got["ok"], got["error"], moves(writes)), (False, "workspace_failed", ["draft"]), got)
        got = self.failed_in_workspace(head, lambda said: {"error": "it did not answer", "code": "workspace_unavailable"})
        self.assertEqual((got["error"], "it did not answer. Run the check once more. If it says the same, stop" in got["reason"]), ("workspace_failed", True))
        got = self.failed_in_workspace(head, lambda said: {"error": "this run has no workspace", "code": "no_workspace"})
        self.assertEqual(got["error"], "no_workspace")
        self.assertIn(f"A factory admin allows it one for {REPO}", got["reason"])

    def test_what_the_workspace_stopped_does_not_pass_and_the_draft_says_why(self):
        head = self.commit(RIGHT)
        for what, check in (("unittest", "tests"), ("assert", "criteria")):
            with Workspace(self.work, lambda said, what=what: {"exitCode": 0, "output": "still going", "stopped": True} if what in said["command"] else None):
                got, writes = self.check(head, checkout=None)
            self.assertEqual((got["passed"], [f["check"] for f in got["failed"]], moves(writes)), (False, [check], ["text"]), got)
        with Workspace(self.work, lambda said: {"exitCode": None, "output": "", "stopped": True} if "unittest" in said["command"] else None):
            _, writes = self.check(head, checkout=None)
        self.assertIn("- tests: The tests did not finish in the 20 minutes one command gets in the workspace. Make them faster,", body_of(writes))

    def test_with_no_workspace_and_no_checkout_nothing_passes(self):
        got, writes = self.check(self.commit(RIGHT), checkout=None, pulls=[{**DRAFT, "draft": False}])
        self.assertEqual((got["error"], moves(writes)), ("input_invalid", ["draft"]))

    def test_the_draft_of_the_first_push(self):
        tool = next(t for t in self_check.tools() if t["name"] == "self_check_open_draft")["handler"]
        given = {"repo": REPO, "story": STORY, "branch": "story-41", "title": "Add numbers", "body": "**Next:** the sum"}
        answers = {f"/repos/{REPO}": {"default_branch": "main"}}
        with GitHub(answers) as github:
            got = json.loads(tool(given, {}))
            said = json.loads(got.pop("wake_flow").partition(". ")[2])
            self.assertEqual(got, {"ok": True, "opened": True, "pr": 7})
            self.assertEqual((said["type"], said["repo"], said["issue"], said["pr"]), ("coder-ended", given["repo"], given["story"], 7))
            self.assertEqual((github.writes[0][2]["draft"], github.writes[0][2]["body"]), (True, f"Closes #{STORY}\n\n**Next:** the sum"))
            again = json.loads(tool(given, {}))
            self.assertIn('"pr": 7', again.pop("wake_flow"))
            self.assertEqual(again, {"ok": True, "opened": False, "pr": 7})
            self.assertEqual(moves(github.writes), ["opened"], "one pull request for the branch")
        for wrong in ({"branch": "main"}, {"title": " "}, {"body": "<!-- fleet-self-check {} -->"}, {"body": "gh" + "p_" + "a" * 36}):
            with GitHub(answers) as github:
                self.assertIs(json.loads(tool({**given, **wrong}, {}))["ok"], False)
                self.assertEqual(github.writes, [])
        with GitHub(answers, [{**DRAFT, "draft": False}]) as github:
            tool(given, {})
            self.assertEqual(moves(github.writes), ["draft"], "one marked ready without a check goes back")

    def test_manifest_and_dry_run(self):
        version = lambda name: re.search(r"(?m)^version: (\S+)", (HERE / name).read_text(encoding="utf-8")).group(1)
        self.assertEqual(version("skill.yaml"), version("fleet-skill.yaml"))
        self.assertTrue(json.loads(self_check.tools()[1]["handler"]({}, {"dryRun": True}))["dryRun"])


if __name__ == "__main__":
    unittest.main()
