"""onboard-product against a fake GitHub (the factory's egress stands in front of GitHub; here the fake is both)."""
import base64
import hashlib
import json
import os
import re
import threading
import unittest
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import fleet_retry
import onboard_product

HERE = Path(onboard_product.__file__).resolve().parent
RUN_TOKEN = "fake-run-token-for-tests"
#: A stand-in that fails is asked again at once.
fleet_retry.WAITS = (0, 0)
#: What the portal sends for one product. A repo without its topic is someone else's.
MARK = "0123456789abcdef01234567"
CODE = "fleet-owner-acme-widgets-" + "ab" * 16


def added(text):
    """A new file as GitHub shows it in a pull request."""
    lines = text.removesuffix("\n").split("\n")
    return f"@@ -0,0 +1{f',{len(lines)}' if len(lines) > 1 else ''} @@\n" + "\n".join("+" + l for l in lines) + ("" if text.endswith("\n") else "\n\\ No newline at end of file")


def ownership(code=CODE, issued="2026-12-27T10:00:00.000Z", expires="2026-12-28T10:00:00.000Z"):
    return {"code_sha256": hashlib.sha256(code.encode()).hexdigest(), "issued_at": issued, "expires_at": expires}


def field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*(\S+)", text, re.MULTILINE)
    return match.group(1) if match else ""


class FakeGitHub:
    """Just enough of GitHub's REST and GraphQL APIs for the three tools."""

    def __init__(self):
        self.calls = []
        self.repos = {}  # full name -> repo dict
        self.projects = {}  # id -> {id, number, title, url, org, options, linked:set}
        self.files = {}  # (repo, branch) -> (content, blob sha)
        self.commits = {}  # (repo, path) -> commit sha
        self.refuse_repo_create = None  # status to answer POST /orgs/{org}/repos with
        self.refuse_graphql = None
        self.not_ready = {}  # full name -> how many more branch reads answer 404 (a repo GitHub is still generating)
        self.next_number = 1
        self.generate_delay = 0
        self.seq = 0
        self.rulesets = {}  # full name -> list of ruleset bodies
        self.refuse_ruleset = None  # (status, message) to answer POST /repos/{repo}/rulesets with
        self.ignore_rulesets = False  # accept a ruleset and never apply it
        self.tree = {}  # full name -> {file name: text} at the root of the repo
        self.workflows = {}  # full name -> {file name: text}
        self.refuse_workflow = None  # status to answer a workflow PUT with
        self.job_files = {}  # (full name, branch) -> {file name: text}: what Tessa and Thanos start
        self.pulls = {}  # full name -> pull requests, oldest first
        self.refuse_pull = None
        self.issues = {}  # full name -> issues, newest first
        self.permissions = {}  # (full name, login) -> permission
        self.pull = {}  # what GitHub says about an open pull request, where it is not the usual
        self.me = "acme-flow[bot]"  # who the app is, as GraphQL says
        self.checks, self.statuses = [], []  # on every commit
        self.refuse_merge = []  # statuses the next merges are answered with
        self.refuse_topics = None  # status to answer a topics PUT with
        self.fail_next = []  # statuses the next calls are answered with
        self.fail_links = 0  # how many linkProjectV2ToRepository calls fail
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, body):
                raw = json.dumps(body, default=sorted).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _handle(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else None
                fake.calls.append({"method": self.command, "path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
                if fake.fail_next:
                    return self._send(fake.fail_next.pop(0), {"message": "Server Error"})
                status, out = fake.route(self.command, self.path, body, self.headers)
                self._send(status, out)

            do_GET = do_POST = do_PUT = _handle

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def sha(self):
        self.seq += 1
        return f"{self.seq:040x}"

    def add_repo(self, full, size=0, default_branch="main", made=False):
        org, name = full.split("/")
        self.repos[full] = {
            "full_name": full, "html_url": f"https://github.com/{full}", "default_branch": default_branch,
            "node_id": f"R_{name}", "private": True, "visibility": "private", "size": size, "branches": {default_branch}, **({"topics": [f"fleet-made-{MARK}"]} if made else {}),
        }
        return self.repos[full]

    def add_project(self, org, title, options=None):
        n = self.next_number
        self.next_number += 1
        pid = f"PVT_{n}"
        self.projects[pid] = {"id": pid, "number": n, "title": title, "url": f"https://github.com/orgs/{org}/projects/{n}",
                              "org": org, "options": [{"id": f"o{i}", "name": x, "color": "GRAY", "description": ""} for i, x in enumerate(options or ["Todo", "In Progress", "Done"])], "linked": set()}
        return self.projects[pid]

    def route(self, method, raw_path, body, headers):
        u = urlparse(raw_path)
        path, query = u.path, parse_qs(u.query)
        m = re.match(r"^/orgs/([^/]+)/repos$", path)
        if method == "POST" and m:
            if self.refuse_repo_create:
                return self.refuse_repo_create, {"message": "Resource not accessible by integration"}
            full = f"{m.group(1)}/{body['name']}"
            if full in self.repos:
                return 422, {"message": "Repository creation failed.", "errors": [{"message": "name already exists on this account"}]}
            repo = self.add_repo(full)
            repo["visibility"] = body.get("visibility", "private")
            repo["auto_init"] = body.get("auto_init")
            return 201, repo
        m = re.match(r"^/repos/([^/]+/[^/]+)/generate$", path)
        if method == "POST" and m:
            if m.group(1) not in self.repos:
                return 404, {"message": "Not Found"}
            full = f"{body['owner']}/{body['name']}"
            if full in self.repos:
                return 422, {"message": "Name already exists on this account"}
            src = self.repos[m.group(1)]
            repo = self.add_repo(full, size=5, default_branch=src["default_branch"])
            self.not_ready[full] = self.generate_delay
            return 201, repo
        m = re.match(r"^/repos/([^/]+/[^/]+)/contents/([^/]*)$", path)
        if method == "GET" and m and m.group(1) in self.tree and m.group(2) in ("", *self.tree[m.group(1)]):
            files = self.tree[m.group(1)]
            return 200, {"content": base64.b64encode(files[m.group(2)].encode()).decode()} if m.group(2) else [{"name": n} for n in files]
        m = re.match(r"^/repos/([^/]+/[^/]+)/branches/([^/]+)$", path)
        if method == "GET" and m:
            repo = self.repos.get(m.group(1))
            if not repo:
                return 404, {"message": "Not Found"}
            if self.not_ready.get(m.group(1)):
                self.not_ready[m.group(1)] -= 1
                return 404, {"message": "Branch not found"}
            return (200, {"name": m.group(2), "commit": {"sha": "c" * 40}, "protected": bool(repo.get("older_protection") or self.rulesets.get(m.group(1))), "protection": {"enabled": bool(repo.get("older_protection"))}}) if unquote(m.group(2)) in repo["branches"] else (404, {"message": "Branch not found"})
        m = re.match(r"^/repos/([^/]+/[^/]+)/contents/sdlc\.yaml$", path)
        if m:
            repo = m.group(1)
            if repo not in self.repos:
                return 404, {"message": "Not Found"}
            if method == "GET":
                branch = (query.get("ref") or ["main"])[0]
                branch = onboard_product.SDLC_BRANCH if branch == "e" * 40 else branch
                if (repo, branch) not in self.files:
                    return 404, {"message": "This repository is empty." if not self.files else "Not Found"}
                content, blob = self.files[(repo, branch)]
                return 200, {"sha": blob, "content": base64.b64encode(content.encode()).decode()}
            if method == "PUT":
                branch = body.get("branch", "main")
                have = self.files.get((repo, branch))
                if have and not body.get("sha"):
                    return 422, {"message": "Invalid request. \"sha\" wasn't supplied."}
                if have and body.get("sha") != have[1]:
                    return 409, {"message": "sdlc.yaml does not match"}
                if not have and body.get("sha"):
                    return 422, {"message": "sha wasn't supplied"}
                content = base64.b64decode(body["content"]).decode()
                blob, commit = self.sha(), self.sha()
                self.files[(repo, branch)] = (content, blob)
                self.commits[(repo, "sdlc.yaml")] = commit
                return (200 if have else 201), {"content": {"sha": blob}, "commit": {"sha": commit}}
        m = re.match(r"^/repos/([^/]+/[^/]+)/topics$", path)
        if method == "PUT" and m:
            if self.refuse_topics:
                return self.refuse_topics, {"message": "Validation Failed"}
            if self.not_ready.get(m.group(1)):
                self.not_ready[m.group(1)] -= 1
                return 404, {"message": "Not Found"}
            self.repos[m.group(1)]["topics"] = body["names"]
            return 200, body
        m = re.match(r"^/repos/([^/]+/[^/]+)/contents/\.github/workflows(?:/([^/]+))?$", path)
        # What Tessa and Thanos start is kept per branch, apart from the workflows the other tests look at.
        if m and (m.group(2) or "").startswith("fleet-"):
            branch = body["branch"] if method == "PUT" else query["ref"][0]
            files = self.job_files.setdefault((m.group(1), branch), {})
            have = files.get(m.group(2))
            blob = lambda text: hashlib.sha1(text.encode()).hexdigest()
            if method == "GET":
                return (200, {"sha": blob(have), "content": base64.b64encode(have.encode()).decode()}) if have else (404, {"message": "Not Found"})
            if self.refuse_workflow:
                return self.refuse_workflow, {"message": "Resource not accessible by integration"}
            if self.rulesets.get(m.group(1)) and branch == self.repos[m.group(1)]["default_branch"]:
                return 409, {"message": "Repository rule violations found"}
            if (have and body.get("sha") != blob(have)) or (not have and body.get("sha")):
                return 409, {"message": "sha does not match"}
            files[m.group(2)] = base64.b64decode(body["content"]).decode()
            return 201, {"content": {}, "commit": {"sha": self.sha()}}
        if m:
            have = self.workflows.setdefault(m.group(1), {})
            if method == "GET":
                return (200, [{"name": n} for n in have]) if have else (404, {"message": "Not Found"})
            if self.refuse_workflow:
                return self.refuse_workflow, {"message": "Resource not accessible by integration"}
            if self.rulesets.get(m.group(1)):
                return 409, {"message": "Repository rule violations found"}
            have[m.group(2)] = base64.b64decode(body["content"]).decode()
            return 201, {"content": {"sha": self.sha()}, "commit": {"sha": self.sha()}}
        m = re.match(r"^/repos/([^/]+/[^/]+)/git/refs$", path)
        if method == "POST" and m:
            name = body["ref"].removeprefix("refs/heads/")
            self.repos[m.group(1)]["branches"].add(name)
            self.job_files[(m.group(1), name)] = dict(self.job_files.get((m.group(1), self.repos[m.group(1)]["default_branch"]), {}))
            return 201, {"ref": body["ref"]}
        m = re.match(r"^/repos/([^/]+/[^/]+)/pulls$", path)
        if method == "GET" and m:
            return 200, [p for p in reversed(self.pulls.get(m.group(1), [])) if p["base"] == query["base"][0] and p["head"] == query["head"][0].split(":")[1]][:1]
        if method == "POST" and m:
            if self.refuse_pull:
                return self.refuse_pull, {"message": "Resource not accessible by integration"}
            have = self.pulls.setdefault(m.group(1), [])
            have.append({**body, "state": "open", "user": {"type": "Bot", "login": "acme-flow[bot]"}, "html_url": f"https://github.com/{m.group(1)}/pull/{len(have) + 1}"})
            return 201, have[-1]
        m = re.match(r"^/repos/([^/]+/[^/]+)/pulls/(\d+)(/merge)?$", path)
        if m:
            repo, pull = m.group(1), self.pulls[m.group(1)][int(m.group(2)) - 1]
            sha = "e" * 40
            if m.group(3) == "/merge":
                if self.refuse_merge:
                    return self.refuse_merge.pop(0), {"message": "Not allowed"}
                assert body["sha"] == sha
                self.files[(repo, pull["base"])] = self.files[(repo, pull["head"])]
                pull["state"] = "closed"
                return 200, {"merged": True, "sha": "f" * 40}
            return 200, {"state": pull["state"], "mergeable_state": "clean", "commits": 1, "user": {"type": "Bot", "login": "acme-flow[bot]"}, "head": {"ref": pull["head"], "sha": sha, "repo": {"full_name": repo}},
                         "base": {"ref": pull["base"]}, "created_at": "2020-01-01T00:00:00Z", **self.pull}
        m = re.match(r"^/repos/([^/]+/[^/]+)/commits/([^/]+)/(check-runs|status)$", path)
        if method == "GET" and m:
            return 200, {"total_count": len(self.checks), "check_runs": self.checks} if m.group(3) == "check-runs" else {"statuses": self.statuses}
        m = re.match(r"^/repos/([^/]+/[^/]+)/commits/(e{40})$", path)
        if method == "GET" and m:
            repo = m.group(1)
            return 200, {"sha": m.group(2), "parents": self.pull.get("parents", [{"sha": "a" * 40}]),
                         "files": self.pull.get("files", [{"filename": "sdlc.yaml", "status": "added", "patch": added(self.files[(repo, self.pulls[repo][-1]["head"])][0])}])}
        m = re.match(r"^/repos/([^/]+/[^/]+)/commits$", path)
        if method == "GET" and m:
            sha = self.commits.get((m.group(1), (query.get("path") or [""])[0]))
            return 200, ([{"sha": sha}] if sha else [])
        m = re.match(r"^/repos/([^/]+/[^/]+)/rulesets$", path)
        if method == "POST" and m:
            if self.refuse_ruleset:
                return self.refuse_ruleset[0], {"message": self.refuse_ruleset[1]}
            have = self.rulesets.setdefault(m.group(1), [])
            if any(r["name"] == body["name"] for r in have):
                return 422, {"message": "Validation Failed", "errors": [{"message": "Name must be unique"}]}
            have.append(body)
            return 201, {"id": len(have), **body}
        m = re.match(r"^/repos/([^/]+/[^/]+)/rules/branches/([^/]+)$", path)
        if method == "GET" and m:
            active = [] if self.ignore_rulesets else self.rulesets.get(m.group(1), [])
            return 200, [rule for r in active if r["enforcement"] == "active" for rule in r["rules"]]
        m = re.match(r"^/repos/([^/]+/[^/]+)/collaborators/([^/]+)/permission$", path)
        if method == "GET" and m:
            return 200, {"permission": self.permissions.get((m.group(1), m.group(2)), "read"), "user": {"login": m.group(2)}}
        m = re.match(r"^/repos/([^/]+/[^/]+)$", path)
        if method == "GET" and m:
            repo = self.repos.get(m.group(1))
            return (200, repo) if repo else (404, {"message": "Not Found"})
        if method == "POST" and path == "/graphql":
            return self.graphql(body["query"], body.get("variables") or {})
        return 404, {"message": "Not Found"}

    def graphql(self, q, v):
        if self.refuse_graphql:
            return self.refuse_graphql, {"message": "Resource not accessible by integration"}
        if q.startswith("query($o:String!,$n:String!,$c:String){repository"):
            every, at = self.issues.get(f"{v['o']}/{v['n']}", []), int(v["c"] or 0)
            page = {"nodes": every[at:at + 50], "pageInfo": {"hasNextPage": len(every) > at + 50, "endCursor": str(at + 50)}}
            return 200, {"data": {"repository": {"issues": page}}}
        if q.startswith("query($o:String!,$n:String!){repository"):
            repo = self.repos.get(f"{v['o']}/{v['n']}")
            if not repo:
                return 200, {"data": {"repository": None}, "errors": [{"type": "NOT_FOUND", "message": "Could not resolve to a Repository"}]}
            nodes = [{**self.view(p), "items": {"totalCount": p.get("items", 0)}} for p in self.projects.values() if repo["node_id"] in p["linked"]]
            return 200, {"data": {"repository": {"id": repo["node_id"], "projectsV2": {"nodes": nodes}}}}
        if q == onboard_product.WHOAMI:
            return 200, {"data": {"viewer": {"login": self.me}}} if self.me else {"errors": [{"type": "FORBIDDEN", "message": "Resource not accessible by integration"}]}
        if q.startswith("query($l:String!){organization"):
            return 200, {"data": {"organization": {"id": f"O_{v['l']}"}}}
        if q.startswith("query($l:String!,$n:Int!)"):
            p = next((p for p in self.projects.values() if p["org"] == v["l"] and p["number"] == v["n"]), None)
            return 200, {"data": {"organization": {"projectV2": {"id": p["id"], "url": p["url"]} if p else None}}}
        if "createProjectV2" in q:
            p = self.add_project(v["o"][2:], v["t"])
            p["linked"].add(v["r"])
            return 200, {"data": {"createProjectV2": {"projectV2": self.view(p)}}}
        if "copyProjectV2" in q:
            src = self.projects[v["p"]]
            p = self.add_project(v["o"][2:], v["t"], [o["name"] for o in src["options"]])
            return 200, {"data": {"copyProjectV2": {"projectV2": self.view(p)}}}
        if q.startswith("query($l:String!,$q:String!){organization"):
            nodes = [{**self.view(p), "closed": False, "items": {"totalCount": p.get("items", 0)},
                      "repositories": {"totalCount": len(p["linked"]), "nodes": [{"id": x} for x in sorted(p["linked"])]}}
                     for p in self.projects.values() if p["org"] == v["l"] and v["q"].lower() in p["title"].lower()]
            return 200, {"data": {"organization": {"projectsV2": {"nodes": nodes}}}}
        if "linkProjectV2ToRepository" in q:
            if self.fail_links:
                self.fail_links -= 1
                return 502, {"message": "Server Error"}
            self.projects[v["p"]]["linked"].add(v["r"])
            return 200, {"data": {"linkProjectV2ToRepository": {"repository": {"id": v["r"]}}}}
        if q.startswith("query($p:ID!){node"):
            p = self.projects[v["p"]]
            return 200, {"data": {"node": {"field": {"id": f"F_{p['id']}", "options": p["options"]}}}}
        if "updateProjectV2Field" in q:
            pid = v["f"][2:]
            opts = v["o"]
            for o in opts:
                assert set(o) >= {"name", "color", "description"}, o
            self.projects[pid]["options"] = [{"id": o.get("id") or f"n{i}", "name": o["name"], "color": o["color"], "description": o["description"]} for i, o in enumerate(opts)]
            return 200, {"data": {"updateProjectV2Field": {"projectV2Field": {"id": v["f"], "options": [{"name": o["name"]} for o in opts]}}}}
        return 200, {"errors": [{"message": "unknown query"}]}

    def view(self, p):
        return {k: p[k] for k in ("id", "number", "title", "url")}


def tool(name):
    return next(t for t in onboard_product.tools() if t["name"] == name)["handler"]


def call(tool_name, **arguments):
    if tool_name in ("create_product_repo", "create_linked_board", "commit_sdlc_yaml"):
        arguments = {"mark": MARK, **arguments}
    return json.loads(tool(tool_name)(arguments, {}))


class OnboardProductSkillTest(unittest.TestCase):
    def setUp(self):
        self.delays = onboard_product.RETRY_DELAYS
        onboard_product.RETRY_DELAYS = (0.01, 0.01, 0.01, 0.01)
        self.gh = FakeGitHub()
        self.gh.thread.start()
        self.env = {k: os.environ.get(k) for k in ("GITHUB_BASE_URL", "FACTORY_RUN_TOKEN")}
        os.environ["GITHUB_BASE_URL"] = self.gh.url
        os.environ["FACTORY_RUN_TOKEN"] = RUN_TOKEN

    def tearDown(self):
        onboard_product.RETRY_DELAYS = self.delays
        self.gh.server.shutdown()
        self.gh.server.server_close()
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    # --- package ---

    def test_manifest_and_fleet_spec_agree(self):
        manifest = (HERE / "skill.yaml").read_text(encoding="utf-8")
        spec = (HERE / "fleet-skill.yaml").read_text(encoding="utf-8")
        self.assertEqual(field(manifest, "id"), "onboard-product")
        self.assertEqual(field(spec, "id"), "onboard-product")
        self.assertEqual(field(manifest, "version"), field(spec, "version"))
        self.assertEqual(field(manifest, "entry"), "onboard_product")
        self.assertIn("routes: [github]", manifest)
        self.assertIn("onboard_product_instructions", manifest)

    def test_tools_and_instructions(self):
        names = [t["name"] for t in onboard_product.tools()]
        self.assertEqual(names, ["onboard_product_instructions", "create_product_repo", "create_linked_board", "commit_sdlc_yaml", "check_default_branches", "add_fleet_workflows", "find_or_make_board", "add_test_workflow", "protect_default_branch", "check_repo_access"])
        text = tool("onboard_product_instructions")({}, {})
        self.assertIn((HERE / "fleet-skill.yaml").read_text(encoding="utf-8"), text)
        self.assertLess(len(text), 18_000, "the factory cuts a result at 20,000 characters without saying so")
        for t in names[1:]:
            self.assertIn(t, text)

    # --- create_product_repo ---

    def test_creates_the_repo_through_the_egress_with_the_run_token(self):
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="private", description="Widgets")
        self.assertTrue(out["ok"], out)
        self.assertFalse(out["existed"])
        self.assertEqual(out["repo"]["fullName"], "acme/acme-widgets")
        self.assertEqual(out["repo"]["defaultBranch"], "main")
        c = self.gh.calls[0]
        self.assertEqual((c["method"], c["path"]), ("POST", "/orgs/acme/repos"))
        self.assertEqual(c["headers"]["authorization"], f"Bearer {RUN_TOKEN}")
        self.assertEqual(c["body"], {"name": "acme-widgets", "description": "Widgets", "private": True, "visibility": "private", "auto_init": True})
        self.assertNotIn(RUN_TOKEN, json.dumps(out))

    def test_an_existing_repo_that_is_proven_is_returned_with_existed_true(self):
        self.gh.add_repo("acme/acme-widgets")
        self.post()
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="private", ownership=ownership())
        self.assertTrue(out["ok"], out)
        self.assertTrue(out["existed"])
        self.assertEqual(out["repo"]["fullName"], "acme/acme-widgets")
        self.assertIn("already existed, so Flo did not create it", out["note"])
        self.assertIn("never overwrites a different one", out["note"])

    def test_a_default_branch_other_than_the_base_branch_is_reported_plainly(self):
        self.gh.add_repo("acme/template-service", size=10, default_branch="master")
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="private", template="acme/template-service", base_branch="main")
        self.assertFalse(out["ok"])
        self.assertEqual(out["error"], "base_branch_mismatch")
        self.assertEqual(out["repo"]["fullName"], "acme/acme-widgets")
        self.assertEqual(out["reason"], "acme/acme-widgets's default branch is master, but fleet configuration says the base branch is main. sdlc.yaml was not committed. Set the base branch to master in fleet configuration, or create main in acme/acme-widgets, then start Flo again.")
        ok = call("create_product_repo", org="acme", name="other", visibility="private", base_branch="main")
        self.assertTrue(ok["ok"], ok)

    def test_from_a_template_repo(self):
        self.gh.add_repo("acme/template-service", size=10)
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="internal", template="acme/template-service")
        self.assertTrue(out["ok"], out)
        self.assertEqual(self.gh.calls[0]["path"], "/repos/acme/template-service/generate")
        self.assertEqual(self.gh.calls[0]["body"]["owner"], "acme")

    def test_without_administration_the_reason_is_plain(self):
        self.gh.refuse_repo_create = 403
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="private")
        self.assertEqual(out, {"ok": False, "error": "app_cannot_create_repos", "status": 403,
                               "reason": "Flo's GitHub App cannot create repos in acme: it needs Administration (write) there."})

    def test_bad_input_is_refused_before_any_call(self):
        self.assertEqual(call("create_product_repo", org="acme", name="bad name", visibility="private")["error"], "input_invalid")
        self.assertEqual(call("create_product_repo", org="acme", name="ok", visibility="secret")["error"], "input_invalid")
        self.assertEqual(self.gh.calls, [])

    def test_dry_run_calls_nothing(self):
        out = json.loads(tool("create_product_repo")({"org": "acme", "name": "acme-widgets", "visibility": "private", "mark": MARK}, {"dryRun": True}))
        self.assertTrue(out["dryRun"])
        self.assertEqual(out["request"]["path"], "/orgs/acme/repos")
        self.assertEqual(self.gh.calls, [])

    def test_a_read_is_tried_again_after_a_temporary_error_and_a_write_is_not(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        for failed, method, want in (([502, 503], "GET", (200, 3)), ([502, 503, 504, 500], "GET", (504, 3)), ([403], "GET", (403, 1)), ([502], "PUT", (502, 1)), ([502], "POST", (502, 1))):
            self.gh.calls.clear()
            self.gh.fail_next = list(failed)
            status, _ = onboard_product._request(method, "/repos/acme/acme-widgets", None if method == "GET" else {})
            self.assertEqual((status, len(self.gh.calls)), want, (failed, method))
        self.gh.fail_next = []

    def test_unconfigured_and_unreachable(self):
        os.environ.pop("GITHUB_BASE_URL")
        self.assertEqual(call("create_product_repo", org="acme", name="x", visibility="private")["error"], "github_not_configured")
        os.environ["GITHUB_BASE_URL"] = "http://127.0.0.1:9"
        out = call("create_product_repo", org="acme", name="x", visibility="private")
        self.assertEqual(out["error"], "github_unreachable")
        self.assertNotIn(RUN_TOKEN, json.dumps(out))

    # --- create_linked_board ---

    def test_creates_a_board_sets_its_columns_and_links_it(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        cols = ["Not Ready", "Ready", "In Progress", "In Review", "Done"]
        out = call("create_linked_board", org="acme", repo="acme/acme-widgets", title="Acme Widgets", columns=cols)
        self.assertTrue(out["ok"], out)
        self.assertFalse(out["existed"])
        board = out["board"]
        self.assertEqual(board["board"], f"acme/projects/{board['number']}")
        self.assertEqual(board["columns"], cols)
        project = self.gh.projects[board["id"]]
        self.assertEqual([o["name"] for o in project["options"]], cols)
        self.assertIn("R_acme-widgets", project["linked"])
        # Every GraphQL call names its org for the egress.
        self.assertEqual((self.gh.calls[0]["method"], self.gh.calls[0]["path"]), ("GET", "/repos/acme/acme-widgets"))
        for c in self.gh.calls[1:]:
            self.assertEqual(c["path"], "/graphql")
            self.assertEqual(c["headers"]["x-github-org"], "acme")

    def test_a_board_already_linked_with_that_title_is_returned(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        first = call("create_linked_board", org="acme", repo="acme-widgets", title="Acme Widgets", columns=["Todo", "Done"])
        again = call("create_linked_board", org="acme", repo="acme-widgets", title="Acme Widgets", columns=["Todo", "Done"])
        self.assertTrue(again["existed"])
        self.assertEqual(again["board"]["board"], first["board"]["board"])
        self.assertEqual(len(self.gh.projects), 1)
        # Columns already right: no second update.
        self.assertEqual(sum(1 for c in self.gh.calls if c["body"] and "updateProjectV2Field" in c["body"]["query"]), 1)

    def test_an_unlinked_org_board_with_that_title_is_never_touched(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        p = self.gh.add_project("acme", "Acme Widgets", ["Todo", "Done"])
        out = call("create_linked_board", org="acme", repo="acme/acme-widgets", title="Acme Widgets", columns=["Done", "Ready"])
        self.assertTrue(out["ok"], out)
        self.assertFalse(out["existed"])
        self.assertNotEqual(out["board"]["id"], p["id"])
        self.assertEqual(p["linked"], set())
        self.assertEqual([o["name"] for o in p["options"]], ["Todo", "Done"])

    def test_a_linked_board_keeps_its_option_ids_when_columns_change(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        p = self.gh.add_project("acme", "Acme Widgets", ["Todo", "Done"])
        p["linked"].add("R_acme-widgets")
        out = call("create_linked_board", org="acme", repo="acme/acme-widgets", title="Acme Widgets", columns=["Done", "Ready"])
        self.assertTrue(out["existed"])
        self.assertEqual(out["board"]["id"], p["id"])
        self.assertEqual([(o["id"], o["name"]) for o in p["options"]], [("o1", "Done"), ("n1", "Ready")])

    def test_copies_a_template_board(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        tmpl = self.gh.add_project("acme", "Template", ["Backlog", "Shipped"])
        out = call("create_linked_board", org="acme", repo="acme/acme-widgets", title="Acme Widgets", template_project=f"acme/projects/{tmpl['number']}")
        self.assertTrue(out["ok"], out)
        self.assertNotEqual(out["board"]["id"], tmpl["id"])
        self.assertEqual([o["name"] for o in self.gh.projects[out["board"]["id"]]["options"]], ["Backlog", "Shipped"])

    def test_board_refusals_are_plain(self):
        out = call("create_linked_board", org="acme", repo="acme/nope", title="X")
        self.assertEqual(out["error"], "repo_not_found")
        self.gh.add_repo("acme/acme-widgets", made=True)
        self.gh.refuse_graphql = 403
        out = call("create_linked_board", org="acme", repo="acme/acme-widgets", title="X")
        self.assertEqual(out["error"], "app_cannot_use_boards")
        self.assertIn("Organization projects (write)", out["reason"])

    # --- commit_sdlc_yaml ---

    def test_commits_sdlc_yaml_with_the_board_in_place(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        text = "repo: acme/acme-widgets\nbacklog:\n  project: __board__\n"
        out = call("commit_sdlc_yaml", repo="acme/acme-widgets", branch="main", content=text, message="Add sdlc.yaml", board="acme/projects/3")
        self.assertTrue(out["ok"], out)
        self.assertFalse(out["unchanged"])
        self.assertRegex(out["commit"], r"^[0-9a-f]{40}$")
        self.assertEqual(self.gh.files[("acme/acme-widgets", "main")][0], "repo: acme/acme-widgets\nbacklog:\n  project: acme/projects/3\n")
        put = next(c for c in self.gh.calls if c["method"] == "PUT")
        self.assertNotIn("sha", put["body"])
        self.assertEqual(put["body"]["branch"], "main")

    def test_the_test_command_comes_from_the_repo_or_is_asked_for(self):
        node = lambda script: {"package.json": json.dumps({"scripts": {"test": script}})}
        cases = (({}, None), (node("vitest run"), "npm test"), (node('echo "Error: no test specified" && exit 1'), None), ({"package.json": "{"}, None), ({"Makefile": "all:\n\ntest: all\n\tx\n"}, "make test"),
                 ({"Makefile": "test := x\n"}, None), ({"pyproject.toml": "[tool.pytest.ini_options]\n"}, "python3 -m pytest"), ({"pyproject.toml": "[tool.pytest.ini_options]\n", "uv.lock": ""}, None), ({"package.json": "[" * 100_000}, None), ({"go.mod": "module x"}, "go test ./..."), ({"Cargo.toml": ""}, "cargo test"),
                 ({**node("jest"), "go.mod": "module x"}, None))
        for n, (files, want) in enumerate(cases):
            with self.subTest(files):
                repo = f"acme/widgets-{n}"
                self.gh.add_repo(repo, made=True)
                self.gh.tree[repo] = files
                given = {"repo": repo, "branch": "main", "content": "# test_command: say it here\na: 1\n", "message": "m"}
                out = call("commit_sdlc_yaml", **given)
                self.assertEqual((out["ok"], out["test_command"], "test_command: npm test" in out.get("test_command_note", "")), (True, want, want is None))
                self.assertEqual(self.gh.files[(repo, "main")][0], given["content"] + (f"test_command: {want}\n" if want else ""))
                self.gh.files[(repo, "main")] = ("a: 1\ntest_command: ./check.sh\n", "b" * 40)
                again = call("commit_sdlc_yaml", **given)
                self.assertEqual((again["unchanged"], again["test_command"]), (True, "./check.sh"), "what a person set stays")

    def test_identical_content_is_a_no_op_and_a_different_sdlc_yaml_is_never_overwritten(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        first = call("commit_sdlc_yaml", repo="acme/acme-widgets", branch="main", content="a: 1\n", message="m")
        again = call("commit_sdlc_yaml", repo="acme/acme-widgets", branch="main", content="a: 1\n", message="m")
        self.assertTrue(again["unchanged"])
        self.assertEqual(again["commit"], first["commit"])
        self.assertEqual(sum(1 for c in self.gh.calls if c["method"] == "PUT" and c["path"].endswith("/sdlc.yaml")), 1)
        changed = call("commit_sdlc_yaml", repo="acme/acme-widgets", branch="main", content="a: 2\n", message="m")
        self.assertFalse(changed["ok"])
        self.assertEqual(changed["error"], "sdlc_yaml_exists")
        self.assertEqual(changed["reason"], "acme/acme-widgets already has a different sdlc.yaml on main, so Flo did not overwrite it. A person who owns acme/acme-widgets decides: remove it, or make it match the portal's, then start Flo again.")
        self.assertEqual(sum(1 for c in self.gh.calls if c["method"] == "PUT" and c["path"].endswith("/sdlc.yaml")), 1)
        self.assertEqual(self.gh.files[("acme/acme-widgets", "main")][0], "a: 1\n")

    def test_a_repo_still_being_generated_is_waited_for_briefly(self):
        self.gh.add_repo("acme/template-service", size=10)
        self.gh.generate_delay = 2
        call("create_product_repo", org="acme", name="acme-widgets", visibility="private", template="acme/template-service")
        out = call("commit_sdlc_yaml", repo="acme/acme-widgets", branch="main", content="a: 1\n", message="m")
        self.assertTrue(out["ok"], out)

    def test_a_branch_that_does_not_exist_is_not_committed_to(self):
        self.gh.add_repo("acme/acme-widgets", default_branch="master", made=True)
        out = call("commit_sdlc_yaml", repo="acme/acme-widgets", branch="main", content="a: 1\n", message="m")
        self.assertEqual(out["error"], "branch_not_found")
        self.assertEqual(out["reason"], "acme/acme-widgets has no branch main (its default branch is master), so sdlc.yaml was not committed. Set the base branch in fleet configuration, or create main, then start Flo again.")
        self.assertFalse(any(c["method"] == "PUT" for c in self.gh.calls))

    def test_board_placeholder_needs_a_board_and_secrets_are_refused(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        out = call("commit_sdlc_yaml", repo="acme/acme-widgets", content="project: __board__\n", message="m")
        self.assertEqual(out["error"], "input_invalid")
        out = call("commit_sdlc_yaml", repo="acme/acme-widgets", content="token: ghp_" + "a" * 36 + "\n", message="m")
        self.assertEqual(out["error"], "secret_rejected")
        self.assertNotIn("ghp_", json.dumps(out))
        self.assertEqual(self.gh.calls, [])

    def test_commit_refusal_on_a_repo_the_app_cannot_see(self):
        out = call("commit_sdlc_yaml", repo="acme/unknown", branch="main", content="a: 1\n", message="m")
        self.assertFalse(out["ok"])
        self.assertEqual(out["error"], "app_cannot_write")
        self.assertIn("install the app on the repo", out["reason"])

    # --- the three in order, as Flo runs them ---

    def test_full_onboarding_then_again_changes_nothing(self):
        def onboard():
            repo = call("create_product_repo", org="acme", name="acme-widgets", visibility="private")
            board = call("create_linked_board", org="acme", repo=repo["repo"]["fullName"], title="Acme Widgets", columns=["Ready", "Done"])
            commit = call("commit_sdlc_yaml", repo=repo["repo"]["fullName"], branch="main", content="project: __board__\n", message="Add sdlc.yaml", board=board["board"]["board"])
            return repo, board, commit
        r1, b1, c1 = onboard()
        r2, b2, c2 = onboard()
        self.assertEqual((r1["existed"], b1["existed"], c1["unchanged"]), (False, False, False))
        self.assertEqual((r2["existed"], b2["existed"], c2["unchanged"]), (False, True, True))
        self.assertIn("in an earlier try", r2["note"])
        self.assertEqual(c2["commit"], c1["commit"])
        self.assertEqual(len(self.gh.repos), 1)
        self.assertEqual(len(self.gh.projects), 1)

    # --- visibility of a repo that already exists ---

    def test_a_public_repo_is_refused_when_private_was_asked_for(self):
        for visibility in ("private", "internal"):
            self.gh.add_repo("acme/acme-widgets", made=True).update(private=False, visibility="public")
            out = call("create_product_repo", org="acme", name="acme-widgets", visibility=visibility)
            self.assertFalse(out["ok"], out)
            self.assertEqual(out["error"], "repo_visibility_mismatch")
            self.assertIn("is public", out["reason"])
        self.assertTrue(call("create_product_repo", org="acme", name="acme-widgets", visibility="public")["ok"])

    # --- a template board is copied once ---

    def test_a_copy_that_could_not_be_linked_is_linked_on_the_next_try(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        tmpl = self.gh.add_project("acme", "Template", ["Backlog", "Shipped"])
        args = dict(org="acme", repo="acme/acme-widgets", title="Acme Widgets", template_project=f"acme/projects/{tmpl['number']}")
        self.gh.fail_links = 2
        self.assertFalse(call("create_linked_board", **args)["ok"])
        self.assertFalse(call("create_linked_board", **args)["ok"])
        out = call("create_linked_board", **args)
        self.assertTrue(out["ok"], out)
        boards = [p for p in self.gh.projects.values() if p["title"] == "Acme Widgets"]
        self.assertEqual(len(boards), 1)
        self.assertEqual(boards[0]["linked"], {"R_acme-widgets"})

    def test_a_template_copy_never_takes_over_a_board_in_use(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        tmpl = self.gh.add_project("acme", "Acme Widgets", ["Backlog"])
        busy = self.gh.add_project("acme", "Acme Widgets", ["Todo"])
        busy["items"] = 3
        elsewhere = self.gh.add_project("acme", "Acme Widgets", ["Todo"])
        elsewhere["linked"].add("R_other")
        out = call("create_linked_board", org="acme", repo="acme/acme-widgets", title="Acme Widgets", template_project=f"acme/projects/{tmpl['number']}")
        self.assertTrue(out["ok"], out)
        self.assertNotIn(out["board"]["id"], (tmpl["id"], busy["id"], elsewhere["id"]))

    # --- default branch ruleset ---

    def commit(self, content="a: 1\n", **more):
        return call("commit_sdlc_yaml", repo="acme/acme-widgets", branch="main", content=content, message="m", **more)

    def create(self):
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="private")
        self.assertTrue(out["ok"], out)

    def test_the_default_branch_is_protected_after_the_first_commit(self):
        self.create()
        out = self.commit()
        self.assertTrue(out["ok"], out)
        self.assertTrue(out["protection"]["protected"], out)
        order = [(c["method"], c["path"]) for c in self.gh.calls]
        self.assertLess(order.index(("PUT", "/repos/acme/acme-widgets/contents/sdlc.yaml")), order.index(("POST", "/repos/acme/acme-widgets/rulesets")))
        ruleset = self.gh.rulesets["acme/acme-widgets"][0]
        self.assertEqual((ruleset["target"], ruleset["enforcement"], ruleset["bypass_actors"]),
                         ("branch", "active", [{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}]))
        self.assertEqual(ruleset["conditions"]["ref_name"]["include"], ["~DEFAULT_BRANCH"])
        rules = {r["type"]: r.get("parameters", {}) for r in ruleset["rules"]}
        self.assertEqual(set(rules), {"deletion", "non_fast_forward", "pull_request", "required_status_checks"})
        self.assertEqual(rules["pull_request"]["required_approving_review_count"], 1)
        self.assertTrue(rules["pull_request"]["dismiss_stale_reviews_on_push"])
        self.assertEqual([c["context"] for c in rules["required_status_checks"]["required_status_checks"]], ["test"])
        # Running it again adds nothing.
        again = self.commit()
        self.assertTrue(again["protection"]["protected"], again)
        self.assertEqual(len(self.gh.rulesets["acme/acme-widgets"]), 1)

    def test_a_plan_or_permission_without_rulesets_is_said_plainly(self):
        self.create()
        for refusal, expected in (((403, "Upgrade to GitHub Pro or make this repository public to enable this feature."), "plan"),
                                  ((403, "Resource not accessible by integration"), "Administration (write)")):
            self.gh.refuse_ruleset = refusal
            out = self.commit()
            self.assertTrue(out["ok"], out)
            self.assertFalse(out["protection"]["protected"], out)
            self.assertIn(expected, out["protection"]["reason"])
            self.assertIn("not protected", out["protection"]["reason"])

    def test_a_ruleset_that_does_not_take_effect_is_not_called_protection(self):
        self.create()
        self.gh.ignore_rulesets = True
        out = self.commit()
        self.assertFalse(out["protection"]["protected"], out)
        self.assertIn("not protected", out["protection"]["reason"])

    # --- the starter workflow, and repos Flo did not create ---

    def test_a_new_repo_gets_a_starter_workflow_that_reports_test_before_it_is_protected(self):
        self.create()
        out = self.commit()
        self.assertTrue(out["workflow"]["added"], out)
        self.assertTrue(out["protection"]["protected"], out)
        text = self.gh.workflows["acme/acme-widgets"]["test.yml"]
        self.assertRegex(text, r"(?m)^  test:\n    name: test$")
        self.assertIn("pull_request:", text)
        self.assertIn('branches: ["main"]', text)
        self.assertRegex(text, r"(?m)^permissions:\n  contents: read$")
        for used in re.findall(r"uses: (\S+)", text):
            self.assertRegex(used, r"@[0-9a-f]{40}$")
        # The tests have a database, started before them, for every kind of project.
        for name in ("DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"):
            self.assertRegex(text, rf"(?m)^      {name}: \S+$")
        self.assertLess(text.index("systemctl start postgresql"), text.index("npm test"))
        self.assertNotIn("${{", text)
        again = self.commit()
        self.assertFalse(again["workflow"]["added"], again)
        self.assertIn("already has it", again["workflow"]["reason"])

    def test_a_template_with_its_own_workflows_keeps_them(self):
        self.create()
        self.gh.workflows["acme/acme-widgets"] = {"ci.yml": "x"}
        out = self.commit()
        self.assertFalse(out["workflow"]["added"])
        self.assertIn("ci.yml", out["workflow"]["reason"])
        self.assertEqual(set(self.gh.workflows["acme/acme-widgets"]), {"ci.yml"})

    def test_without_the_workflows_permission_the_rest_is_done_and_the_reason_is_plain(self):
        self.create()
        self.gh.refuse_workflow = 403
        out = self.commit()
        self.assertTrue(out["ok"] and out["protection"]["protected"], out)
        self.assertFalse(out["workflow"]["added"])
        self.assertIn("Workflows (write)", out["workflow"]["reason"])
        self.assertIn("cannot merge", out["workflow"]["reason"])
        self.assertIn("an owner of the organization accepts it", out["workflow"]["reason"])

    def test_an_existing_repo_is_not_protected_and_gets_no_workflow_without_a_yes(self):
        self.gh.add_repo("acme/acme-widgets")
        self.post()
        own = {"ownership": ownership()}
        self.assertTrue(call("create_product_repo", org="acme", name="acme-widgets", visibility="private", **own)["existed"])
        for out in (self.commit(**own), self.commit(protect_existing=False, **own), self.commit(protect_existing="yes", **own)):
            self.assertTrue(out["ok"], out)
            self.assertFalse(out["protection"]["protected"], out)
            self.assertIn("nobody said yes", out["protection"]["reason"])
            self.assertFalse(out["workflow"]["added"], out)
        self.assertEqual((self.gh.rulesets, self.gh.workflows), ({}, {}))
        self.assertFalse(any("/rulesets" in c["path"] or "/topics" in c["path"] or "/workflows" in c["path"] for c in self.gh.calls))
        # A person said yes: the branch is protected, and still no workflow is added.
        yes = self.commit(protect_existing=True, **own)
        self.assertEqual(self.gh.rulesets[own.get("repo", "acme/acme-widgets")][0]["bypass_actors"], [], "nobody gets around the rules on a repo that was there before")
        self.assertTrue(yes["protection"]["protected"], yes)
        self.assertFalse(yes["workflow"]["added"])
        # Read back later without the yes: it is protected, and nothing is changed.
        self.assertTrue(self.commit(**own)["protection"]["protected"])
        self.assertEqual(len(self.gh.rulesets["acme/acme-widgets"]), 1)

    def test_a_repo_flo_makes_gets_the_files_tessa_and_thanos_start_before_it_is_protected(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        out = self.commit()
        self.assertEqual(out["jobs"], {"repo": "acme/acme-widgets", "branch": "main", "state": "ready"})
        want = onboard_product.JOB_FILES
        self.assertEqual(self.gh.job_files[("acme/acme-widgets", "main")], want)
        self.assertTrue(out["workflow"]["added"] and out["protection"]["protected"], out)
        # Again: nothing is written, and its own files do not count as the repo's workflows.
        writes = lambda: [c["path"] for c in self.gh.calls if c["method"] != "GET" and c["path"] != "/graphql"]
        before = len(writes())
        self.assertEqual(self.commit()["jobs"]["state"], "ready")
        self.assertEqual(writes()[before:], [])
        # A file changed since then, on a branch that is protected now: a pull request, no failure.
        self.gh.job_files[("acme/acme-widgets", "main")]["fleet-thanos.yml"] = "name: changed\n"
        self.assertEqual(self.commit()["jobs"]["state"], "pull-request")
        self.assertEqual(self.gh.job_files[("acme/acme-widgets", onboard_product.JOBS_BRANCH)], want)
        self.assertEqual(self.gh.job_files[("acme/acme-widgets", "main")]["fleet-thanos.yml"], "name: changed\n")

    def test_without_the_workflows_permission_onboarding_goes_on_and_says_so(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        self.gh.refuse_workflow = 403
        out = self.commit()
        self.assertTrue(out["ok"] and out["protection"]["protected"], out)
        self.assertEqual(out["jobs"]["state"], "failed")
        self.assertIn("Workflows (write)", out["jobs"]["reason"])

    def test_an_existing_repo_gets_one_pull_request_and_no_other_change(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo, default_branch="trunk")
        first = call("add_fleet_workflows", repo=repo, registered=True)["jobs"]
        self.assertEqual(first, {"repo": repo, "branch": "trunk", "state": "pull-request", "url": f"https://github.com/{repo}/pull/1"})
        self.assertEqual(self.gh.pulls[repo][0]["base"], "trunk")
        self.assertEqual(self.gh.job_files.get((repo, "trunk"), {}), {})
        self.assertEqual(call("add_fleet_workflows", repo=repo, registered=True)["jobs"], first)
        self.assertEqual(len(self.gh.pulls[repo]), 1)
        # A person closed it: it stays closed.
        self.gh.pulls[repo][0]["state"] = "closed"
        self.assertEqual(call("add_fleet_workflows", repo=repo, registered=True)["jobs"]["state"], "closed")
        self.assertEqual(len(self.gh.pulls[repo]), 1)
        # Merged.
        self.gh.job_files[(repo, "trunk")] = dict(self.gh.job_files[(repo, onboard_product.JOBS_BRANCH)])
        self.assertEqual(call("add_fleet_workflows", repo=repo, registered=True)["jobs"], {"repo": repo, "branch": "trunk", "state": "ready"})

    def test_a_pull_request_that_was_not_opened_is_opened_on_the_next_try(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo)
        self.gh.refuse_pull = 403
        out = call("add_fleet_workflows", repo=repo, registered=True)
        self.assertEqual((out["ok"], out["jobs"]["state"]), (True, "failed"))
        self.gh.refuse_pull = None
        self.assertEqual(call("add_fleet_workflows", repo=repo, registered=True)["jobs"]["state"], "pull-request")
        self.gh.add_repo("acme/unproven")
        self.assertEqual(call("add_fleet_workflows", repo="acme/unproven", ownership=ownership())["error"], "ownership_not_proven")
        self.assertNotIn("acme/unproven", self.gh.pulls)
        self.assertEqual(call("add_fleet_workflows", repo=repo)["error"], "ownership_not_proven")
        self.assertEqual(call("add_fleet_workflows", repo="acme/nowhere", registered=True)["error"], "repo_not_found")
        self.assertEqual(call("add_fleet_workflows", repo="nope")["error"], "input_invalid")
        self.assertTrue(call("add_fleet_workflows", repo=repo, dryRun=True)["dryRun"])

    def board_setup(self, **more):
        return call("find_or_make_board", **{"repo": "acme/acme-widgets", "registered": True, "admin_connected": True, "title": "Acme Widgets", "columns": ["Backlog", "Ready", "Done"],
                                            "product": {"scope_id": "acme-widgets", "name": "Acme: Widgets", "pm": "user:pat", "tech_lead": "user:lee"}, **more})

    def merges(self):
        return [c["body"] for c in self.gh.calls if c["method"] == "PUT" and c["path"].endswith("/merge")]

    def test_an_existing_repo_gets_a_board_and_sdlc_yaml_by_a_pull_request_flo_merges(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo, default_branch="trunk")
        self.gh.tree[repo] = {"go.mod": "module x"}
        out = self.board_setup()["boardSetup"]
        self.assertEqual(out, {"repo": repo, "branch": "trunk", "state": "ready", "board": "acme/projects/1", "boardUrl": "https://github.com/orgs/acme/projects/1", "commit": "f" * 40, "url": f"https://github.com/{repo}/pull/1"})
        text = self.gh.files[(repo, "trunk")][0]
        for line in ('repo: "acme/acme-widgets"\nbase_branch: "trunk"\nrequired_checks: []\n', "backlog:\n  provider: github\n  project: acme/projects/1\n", '  name: "Acme: Widgets"\n', "\ntest_command: go test ./...\n"):
            self.assertIn(line, text)
        board = next(iter(self.gh.projects.values()))
        self.assertEqual(([o["name"] for o in board["options"]], board["linked"]), (["Backlog", "Ready", "Done"], {"R_acme-widgets"}))
        self.assertEqual(self.merges(), [{"sha": "e" * 40, "merge_method": "merge"}])
        # Asked again: what is there is used.
        again = self.board_setup()["boardSetup"]
        self.assertEqual((again["state"], again["board"], len(self.gh.projects), len(self.gh.pulls[repo]), len(self.merges())), ("ready", "acme/projects/1", 1, 1, 1))

    def test_a_person_merges_where_the_repos_own_rules_ask_for_one_and_nothing_is_started_again(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo)
        self.gh.pull = {"mergeable_state": "blocked"}
        first = self.board_setup()["boardSetup"]
        self.assertEqual((first["state"], first["waits"], first["url"]), ("pull-request", "person", f"https://github.com/{repo}/pull/1"))
        self.assertIn("A person merges it, because the rules of the branch", first["reason"])
        self.assertNotIn("start", first["reason"].lower())
        next(iter(self.gh.projects.values()))["title"] = "Renamed by the team"
        self.assertEqual((self.board_setup()["boardSetup"], len(self.gh.projects), len(self.gh.pulls[repo]), self.merges()), (first, 1, 1, []))
        self.assertEqual([c for c in self.gh.calls if "protection" in c["path"] or "rulesets" in c["path"]], [])
        self.gh.files[(repo, "main")] = self.gh.files[(repo, onboard_product.SDLC_BRANCH)]
        self.assertEqual(self.board_setup()["boardSetup"]["state"], "ready")
        del self.gh.files[(repo, "main")]
        self.gh.pulls[repo][0]["state"] = "closed"
        self.assertEqual(self.board_setup()["boardSetup"]["state"], "closed")

    def test_flo_merges_only_her_own_untouched_pull_request_with_every_check_through(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo)
        run = lambda name, conclusion: {"name": name, "status": "completed" if conclusion else "in_progress", "conclusion": conclusion}
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        cases = [
            ({"files": [{"filename": "sdlc.yaml", "status": "added"}, {"filename": "x.sh", "status": "added"}]}, [], [], "person", "not as Flo opened it"),
            ({"files": [{"filename": "sdlc.yaml", "status": "modified"}]}, [], [], "person", "not as Flo opened it"),
            ({"user": {"type": "User", "login": "acme-flow"}}, [], [], "person", "not as Flo opened it"),
            ({"user": {"type": "Bot", "login": "else[bot]"}}, [], [], "person", "not as Flo opened it"),
            ({"commits": 2}, [], [], "person", "not as Flo opened it"),
            # A merge commit can show one file and take back what is on the branch.
            ({"parents": [{"sha": "a" * 40}, {"sha": "b" * 40}]}, [], [], "person", "not as Flo opened it"),
            ({"files": [{"filename": "sdlc.yaml", "status": "added"}]}, [], [], "person", "GitHub does not show the lines of sdlc.yaml"),
            ({"head": {"ref": "fleet/sdlc-yaml", "sha": "e" * 40, "repo": {"full_name": "else/acme-widgets"}}}, [], [], "person", "not as Flo opened it"),
            ({}, [run("test", "failure"), run("lint", None)], [], "person", "this failed: test"),
            ({}, [], [{"context": "ci/old", "state": "error"}], "person", "this failed: ci/old"),
            ({}, [run("test", "success"), run("lint", None)], [], "checks", "still run"),
            ({}, [], [{"context": "ci/old", "state": "pending"}], "checks", "still run"),
            ({"mergeable_state": "unstable"}, [], [], "person", "unstable"),
            ({"mergeable_state": "behind"}, [], [], "person", "up to date"),
            ({"mergeable_state": "unknown"}, [], [], "person", "unknown"),
        ]
        for pull, checks, statuses, waits, said in cases:
            with self.subTest(pull=pull, checks=checks, statuses=statuses):
                self.gh.pull, self.gh.checks, self.gh.statuses = pull, checks, statuses
                out = self.board_setup()["boardSetup"]
                self.assertEqual((out["state"], out["waits"]), ("pull-request", waits))
                self.assertIn(said, out["reason"])
        self.gh.pull, self.gh.checks, self.gh.statuses = {}, [], []
        # Checks that are to come need a moment to show up.
        self.gh.workflows[repo] = {"test.yml": "on: pull_request"}
        for young in ({"created_at": now}, {"updated_at": now}):
            self.gh.pull = young
            for checks in ([], [run("a quick app", "success")]):
                self.gh.checks = checks
                out = self.board_setup()["boardSetup"]
                self.assertEqual((out["waits"], "may still start" in out["reason"]), ("checks", True), "a quick check says nothing about the repo's own")
        self.gh.workflows[repo] = {}
        self.assertEqual(self.board_setup()["boardSetup"]["waits"], "checks", "checks without a workflow file, such as those of an app")
        self.gh.checks = []
        self.gh.pull = {}
        # No admin of the repo connected the product, as far as the portal knows.
        self.assertIn("admin of the repo", self.board_setup(admin_connected=None)["boardSetup"]["reason"])
        self.assertEqual(self.merges(), [])
        # Where GitHub does not tell her who she is, any app will do.
        self.gh.me = ""
        # GitHub refuses, and she asks for nothing else.
        self.gh.refuse_merge = [403]
        self.assertEqual(self.board_setup()["boardSetup"]["waits"], "person")
        self.assertEqual(len(self.merges()), 1)
        self.gh.refuse_merge = [405]
        self.assertEqual(self.board_setup()["boardSetup"]["state"], "ready")
        self.assertEqual([m["merge_method"] for m in self.merges()], ["merge", "merge", "squash"])

    def test_the_code_of_an_admin_is_a_yes_to_the_merge_and_that_of_someone_who_only_writes_is_not(self):
        for may, state in (("write", "pull-request"), ("admin", "ready")):
            repo = f"acme/{may}s"
            self.gh.add_repo(repo)
            self.post(repo=repo, permission=may)
            # The admin was not told about the file, such as with a code from before the portal said it.
            self.assertEqual(self.board_setup(repo=repo, registered=None, admin_connected=None, ownership=ownership())["boardSetup"]["waits"], "person")
            self.assertEqual(self.board_setup(repo=repo, registered=None, admin_connected=True, ownership=ownership())["boardSetup"]["state"], state)

    def test_only_the_file_the_tool_writes_is_merged(self):
        """Whoever may write to the repo can change her branch, and a pull request looks the same after a forced push."""
        repo, head = "acme/acme-widgets", onboard_product.SDLC_BRANCH
        self.gh.add_repo(repo)
        self.gh.pull = {"mergeable_state": "blocked"}
        self.board_setup()
        self.gh.pull = {}
        ours = self.gh.files[(repo, head)][0]
        for text, said in (
            (ours.replace("required_checks: []", "required_checks: [x]"), "required_checks."),
            (ours + "review:\n  reviewer_login: somebody\n", "review, review.reviewer_login."),
            (ours.replace("    board: acme", "    board: else"), "product.backlog.board."),
            (ours.replace("# test_command", "# Test_command"), "how it is written."),
            (ours + '"review":\n  "reviewer_login": somebody\n', "lines she cannot name."),
            (ours.replace("required_checks: []", "required_checks: [x]") + "{a: b}\n", "required_checks, and lines she cannot name."),
            (ours.replace("Acme: Widgets", "Old name"), "product.name."),
        ):
            with self.subTest(said=said):
                self.gh.files[(repo, head)] = (text, "b")
                out = self.board_setup()["boardSetup"]
                self.assertEqual((out["state"], out["waits"]), ("pull-request", "person"))
                self.assertIn(f"she merges only that. This differs: {said[:-1]}. Somebody changed the file, or the product's name, people or tests changed since she opened it. Read it first.", out["reason"])
        # A short file of somebody else: what it sets is named before what it leaves out.
        self.gh.files[(repo, head)] = ("required_checks: []\nreview:\n  reviewer_login: mallory\n", "b")
        self.assertRegex(self.board_setup()["boardSetup"]["reason"], r"This differs: [^.]*review\.reviewer_login.* and more\.")
        # A link to a file with the same text: what it points to can be changed later.
        self.gh.files[(repo, head)] = (ours, "b")
        self.gh.pull = {"files": [{"filename": "sdlc.yaml", "status": "added", "patch": "@@ -0,0 +1 @@\n+docs/other.yaml\n\\ No newline at end of file"}]}
        self.assertIn("is not a plain file", self.board_setup()["boardSetup"]["reason"])
        self.gh.pull = {"files": None}
        del self.gh.pull["files"]
        self.assertEqual(self.merges(), [])
        self.assertEqual(self.board_setup()["boardSetup"]["state"], "ready")

    def test_a_branch_somebody_prepared_before_is_not_merged_and_its_board_not_taken(self):
        repo, head = "acme/acme-widgets", onboard_product.SDLC_BRANCH
        self.gh.add_repo(repo)["branches"].add(head)
        self.gh.add_project("acme", "Somebody's own")
        product = {"scope_id": "acme-widgets", "name": "Acme: Widgets", "pm": "user:pat", "tech_lead": "user:lee"}
        self.gh.files[(repo, head)] = (onboard_product._sdlc_text(repo, "main", "acme/projects/1", product, ""), "b")
        out = self.board_setup()["boardSetup"]
        self.assertEqual((out["state"], out["waits"]), ("pull-request", "person"))
        self.assertIn("This differs: backlog.project, product.backlog.board. Somebody changed", out["reason"])
        self.assertEqual(self.merges(), [])

    def test_the_board_of_the_branch_counts_only_with_flos_own_open_pull_request(self):
        """Any board that is linked to the repo could be named there by whoever may write to it."""
        repo, head = "acme/acme-widgets", onboard_product.SDLC_BRANCH
        self.gh.add_repo(repo)
        self.gh.pull = {"mergeable_state": "blocked"}
        self.board_setup()
        self.gh.add_project("acme", "Another team's")["linked"].add("R_acme-widgets")
        ours = self.gh.files[(repo, head)][0]
        self.gh.files[(repo, head)] = (ours.replace("acme/projects/1", "acme/projects/2"), "b")
        self.gh.pulls[repo][0]["user"] = {"type": "User", "login": "mallory"}
        self.assertIn("This differs: backlog.project", self.board_setup()["boardSetup"]["reason"])

    def test_a_pull_request_that_is_over_makes_no_board_and_says_what_a_person_can_still_do(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo)
        self.gh.pull = {"mergeable_state": "blocked"}
        self.board_setup()
        next(iter(self.gh.projects.values()))["title"] = "Renamed by the team"
        pull = self.gh.pulls[repo][0]
        pull["state"] = "closed"
        out = self.board_setup()["boardSetup"]
        self.assertEqual((out["state"], out.get("merged"), len(self.gh.projects)), ("closed", None, 1))
        self.assertIn("A person reopens and merges it, or adds sdlc.yaml with backlog:", out["reason"])
        pull["merged_at"] = "2027-01-01T00:00:00Z"
        out = self.board_setup()["boardSetup"]
        self.assertEqual((out["state"], out["merged"], len(self.gh.projects)), ("closed", True, 1))
        self.assertNotIn("reopen", out["reason"])
        self.assertIn("A person adds sdlc.yaml with backlog:", out["reason"])

    def test_the_file_takes_nothing_from_outside_but_the_products_id_name_and_people(self):
        self.gh.add_repo("acme/acme-widgets", default_branch="1.0")
        product = {"scope_id": "acme-widgets", "name": 'A "b"\nrequired_checks: [x] # \u2028c', "pm": "user:pat", "tech_lead": "user:lee"}
        for bad in (None, "text", {}, {**product, "required_checks": []}, {**product, "name": " "}, {**product, "pm": "a b"}, {**product, "scope_id": "x\ny"}, {**product, "name": "ghp_" + "a" * 30}):
            self.assertIn(self.board_setup(product=bad)["error"], ("input_invalid", "secret_rejected"), bad)
        self.assertEqual(self.gh.pulls, {})
        self.assertEqual(self.board_setup(product=product, content="other: text")["boardSetup"]["state"], "ready")
        text = self.gh.files[("acme/acme-widgets", "1.0")][0]
        self.assertIn('\nbase_branch: "1.0"\nrequired_checks: []\n', text)
        self.assertIn('\n  name: "A \\"b\\" required_checks: [x] # c"\n', text)
        self.assertNotIn("other", text)

    def test_the_board_an_sdlc_yaml_names_is_used_and_the_file_is_never_changed(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo)
        self.gh.add_project("acme", "The team's own")
        self.gh.commits[(repo, "sdlc.yaml")] = "d" * 40
        for text, state, said in (("backlog:\n  project: acme/projects/1 # ours\n", "ready", None), ("backlog:\n  project: acme/projects/9\n", "failed", "cannot see"),
                                  ("repo: acme/acme-widgets\n", "failed", "names no board. Flo never changes a file that is there. Someone who may write to the repo changes it. Add three lines at its end: backlog:"),
                                  ("# backlog:\n#   project: acme/projects/1\n", "failed", "Add three lines at its end"),
                                  ("backlog:\n  provider: github\n", "failed", "Add the line project: <organization>/projects/<number> below backlog:, indented by two spaces."),
                                  ("backlog:\n  provider: jira\n  project: ACME\n", "failed", "says backlog.provider: jira, and the fleet keeps its stories on a GitHub Projects board"),
                                  ("backlog:\n  provider: 'jira' # ours\n", "failed", "Change the two lines below backlog: to provider: github and project: <organization>/projects/<number>."),
                                  ("backlog:\n  provider: github\n  project: https://github.com/orgs/acme/projects/1\n", "failed", "Change that line to project: <organization>/projects/<number>.")):
            with self.subTest(text=text):
                self.gh.files[(repo, "main")] = (text, "b")
                self.gh.calls.clear()
                out = self.board_setup()["boardSetup"]
                self.assertEqual(out["state"], state)
                if said:
                    self.assertIn(said, out["reason"])
                else:
                    self.assertEqual((out["board"], out["commit"]), ("acme/projects/1", "d" * 40))
                self.assertEqual([c for c in self.gh.calls if c["method"] != "GET" and c["path"] != "/graphql"], [])
                self.assertEqual((len(self.gh.projects), self.gh.files[(repo, "main")][0]), (1, text))

    def test_a_board_in_use_keeps_its_columns(self):
        self.gh.add_repo("acme/acme-widgets")
        board = self.gh.add_project("acme", "Acme Widgets", ["Ideas", "Doing", "Shipped"])
        board["linked"].add("R_acme-widgets")
        board["items"] = 3
        self.assertEqual(self.board_setup()["boardSetup"]["state"], "ready")
        self.assertEqual(([o["name"] for o in board["options"]], len(self.gh.projects)), (["Ideas", "Doing", "Shipped"], 1))

    def test_no_board_is_made_for_a_repo_nobody_vouches_for_or_where_it_cannot_be(self):
        self.assertEqual(self.board_setup()["error"], "repo_not_found")
        self.gh.add_repo("acme/acme-widgets")
        self.assertEqual(self.board_setup(registered=None)["error"], "ownership_not_proven")
        self.assertEqual(self.board_setup(registered=None, ownership=ownership())["error"], "ownership_not_proven")
        self.assertTrue(self.board_setup(dryRun=True)["dryRun"])
        # The backlog tool is another one: nothing is made, and the reason is plain.
        self.assertIn("is not GitHub Projects", self.board_setup(title="")["boardSetup"]["reason"])
        self.assertEqual((self.gh.projects, self.gh.pulls), ({}, {}))
        self.gh.refuse_graphql = 403
        out = self.board_setup()["boardSetup"]
        self.assertEqual((out["state"], self.gh.pulls), ("failed", {}))
        self.assertIn("is not set up", out["reason"])
        self.gh.refuse_graphql, self.gh.refuse_pull = None, 403
        self.assertEqual(self.board_setup()["boardSetup"]["state"], "failed")
        self.gh.refuse_pull = None
        self.assertEqual((self.board_setup()["boardSetup"]["state"], len(self.gh.projects)), ("ready", 1))

    def test_a_repo_without_any_check_gets_one_pull_request_with_the_test_workflow(self):
        repo = "acme/acme-widgets"
        self.gh.add_repo(repo, default_branch="trunk")
        first = call("add_test_workflow", repo=repo, registered=True)
        self.assertEqual(first, {"ok": True, "state": "pull-request", "url": f"https://github.com/{repo}/pull/1"})
        self.assertEqual((self.gh.pulls[repo][0]["base"], self.gh.pulls[repo][0]["head"]), ("trunk", onboard_product.TEST_BRANCH))
        self.assertIn('branches: ["trunk"]', self.gh.workflows[repo]["test.yml"])
        self.assertEqual(call("add_test_workflow", repo=repo, registered=True), first)
        self.assertEqual(len(self.gh.pulls[repo]), 1)
        self.gh.pulls[repo][0]["state"] = "closed"
        again = call("add_test_workflow", repo=repo, registered=True)
        self.assertEqual((again["state"], again["checks"], len(self.gh.pulls[repo])), ("closed", "person", 1))
        self.assertEqual(call("add_test_workflow", repo=repo)["error"], "ownership_not_proven")
        self.assertEqual(call("add_test_workflow", repo="acme/nowhere", registered=True)["error"], "repo_not_found")

    def test_looking_at_repos_says_whether_an_agent_could_merge_its_own_work_and_changes_nothing(self):
        rules = onboard_product._ruleset()
        without = lambda kind: [{**rules, "rules": [r for r in rules["rules"] if r["type"] != kind]}]
        pull = next(r for r in rules["rules"] if r["type"] == "pull_request")
        unapproved = {**pull, "parameters": {**pull["parameters"], "required_approving_review_count": 0}}
        stale = {**pull, "parameters": {**pull["parameters"], "dismiss_stale_reviews_on_push": False}}
        # name -> rulesets, expected answer, what the reason names
        cases = {
            "safe": ([rules], True, None),
            "other-check": (without("required_status_checks"), True, "also does not require the test status check"),
            "open": ([], False, "a pull request, one approval"),
            "checks-only": (without("pull_request"), False, "a pull request"),
            "no-approval": ([{**rules, "rules": [unapproved]}], False, "one approval"),
            "stale": ([{**rules, "rules": [stale]}], False, "dismissing approvals"),
            "older": ([], None, "older branch protection"),
            "older-and-ruleset": (without("pull_request"), None, "older branch protection"),
        }
        for name, (have, _, _) in cases.items():
            self.gh.add_repo(f"acme/{name}")
            self.gh.rulesets[f"acme/{name}"] = have
        for name in ("older", "older-and-ruleset"):
            self.gh.repos[f"acme/{name}"]["older_protection"] = True
        out = call("check_default_branches", repos=[f"acme/{n}" for n in cases] + ["acme/nowhere"])
        self.assertTrue(out["ok"], out)
        *seen, nowhere = out["branches"]
        for branch, (name, (_, protected, why)) in zip(seen, cases.items(), strict=True):
            self.assertEqual((branch["repo"], branch["protected"]), (f"acme/{name}", protected), branch)
            self.assertIn(why, branch["reason"]) if why else self.assertNotIn("reason", branch)
        self.assertEqual((nowhere["repo"], nowhere["protected"]), ("acme/nowhere", None))
        self.assertEqual({c["method"] for c in self.gh.calls}, {"GET"})
        for bad in (None, [], ["acme"], "acme/safe"):
            self.assertEqual(call("check_default_branches", repos=bad)["error"], "input_invalid")

    def test_protecting_an_existing_repo_needs_the_person_who_said_yes(self):
        self.gh.add_repo("acme/acme-widgets", made=True)
        for who in ({}, {"confirmed_by": " "}, {"confirmed_by": True}):
            self.assertEqual(call("protect_default_branch", repo="acme/acme-widgets", **who)["error"], "not_confirmed")
        self.assertEqual(self.gh.calls, [])
        # A yes is not proof that the repo is theirs.
        self.assertEqual(call("protect_default_branch", repo="acme/acme-widgets", confirmed_by="user:pat.po")["error"], "repo_exists")
        self.assertEqual(call("protect_default_branch", repo="acme/acme-widgets", confirmed_by="user:pat.po", ownership=ownership())["error"], "ownership_not_proven")
        self.assertEqual(self.gh.rulesets, {})
        self.gh.calls.clear()
        self.post()
        out = call("protect_default_branch", repo="acme/acme-widgets", confirmed_by="user:pat.po", ownership=ownership())
        self.assertTrue(out["protection"]["protected"], out)
        self.assertEqual(out["ownership"], {"proven": True, "login": "octo-admin", "issue": 7, "code": CODE})
        self.assertEqual([(c["method"], c["path"]) for c in self.gh.calls if c["method"] != "GET" and c["path"] != "/graphql"], [("POST", "/repos/acme/acme-widgets/rulesets")])

    def test_a_repo_flo_created_in_an_earlier_try_is_still_new(self):
        self.gh.add_repo("acme/template-service", size=10)
        self.gh.generate_delay = 2
        call("create_product_repo", org="acme", name="acme-widgets", visibility="private", template="acme/template-service")
        again = call("create_product_repo", org="acme", name="acme-widgets", visibility="private")
        self.assertTrue(again["ok"], again)
        self.assertFalse(again["existed"])
        out = self.commit()
        self.assertTrue(out["protection"]["protected"] and out["workflow"]["added"], out)

    # --- whose repo it is ---

    def post(self, repo="acme/acme-widgets", login="octo-admin", permission="admin", body=f"Yes, it may.\n\n{CODE}\n", at="2026-12-27T11:00:00Z", edited=None, kind="User", number=7):
        """Someone opens an issue in the repo."""
        self.gh.issues.setdefault(repo, []).insert(0, {"number": number, "body": body, "createdAt": at, "lastEditedAt": edited, "author": {"__typename": kind, "login": login}})
        self.gh.permissions[(repo, login)] = permission

    def changed(self):
        return [(c["method"], c["path"]) for c in self.gh.calls if c["method"] != "GET" and c["path"] not in ("/graphql", "/orgs/acme/repos")]

    def try_every_tool(self, repo="acme/acme-widgets", **more):
        return [
            call("create_product_repo", org="acme", name=repo.split("/")[1], visibility="private", **more),
            call("create_linked_board", org="acme", repo=repo, title="Acme Widgets", columns=["Ready"], **more),
            call("commit_sdlc_yaml", repo=repo, branch="main", content="a: 1\n", message="m", protect_existing=True, **more),
        ]

    def test_a_repo_flo_did_not_make_for_this_product_is_left_alone_by_every_tool(self):
        self.gh.add_repo("acme/acme-widgets").update(visibility="public", private=False)
        for topics in ([], ["fleet-created"], ["fleet-created", "fleet-made-ffffffffffffffffffffffff"]):
            self.gh.repos["acme/acme-widgets"]["topics"] = topics
            for out in self.try_every_tool():
                self.assertEqual(out["error"], "repo_exists", out)
                self.assertNotIn("public", json.dumps(out))
                self.assertNotIn("repo", out)
        self.assertEqual((self.changed(), self.gh.projects), ([], {}))

    def test_a_repo_the_app_cannot_see_is_reported_like_any_other_existing_repo(self):
        self.gh.add_repo("acme/acme-widgets")
        real = self.gh.route
        self.gh.route = lambda method, path, body, headers: (404, {"message": "Not Found"}) if method == "GET" else real(method, path, body, headers)
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="private")
        self.gh.route = real
        self.assertEqual(out, call("create_product_repo", org="acme", name="acme-widgets", visibility="private"))
        self.assertEqual(out["error"], "repo_exists")

    def test_a_mark_that_is_missing_or_not_the_portals_never_passes(self):
        self.gh.add_repo("acme/acme-widgets")["topics"] = ["fleet-made-", "fleet-made-x"]
        for mark in ("", "x", None, "FFFFFFFFFFFFFFFFFFFF"):
            errors = [out["error"] for out in self.try_every_tool(mark=mark)]
            self.assertEqual(errors, ["input_invalid", "repo_exists", "repo_exists"])
        self.assertEqual(self.changed(), [])

    def test_a_repo_that_cannot_be_marked_is_said_at_once(self):
        self.gh.refuse_topics = 422
        out = call("create_product_repo", org="acme", name="acme-widgets", visibility="private")
        self.assertEqual(out["error"], "repo_not_marked", out)

    def test_an_admins_new_issue_with_the_code_proves_the_repo(self):
        self.gh.add_repo("acme/acme-widgets")
        # Someone else copied the code first; that does not stop the admin's issue from counting.
        self.post()
        self.post(login="passer-by", permission="write", number=8, at="2026-12-27T11:05:00Z")
        repo, board, commit = self.try_every_tool(ownership=ownership())
        self.assertTrue(repo["ok"] and board["ok"] and commit["ok"], (repo, board, commit))
        self.assertEqual(repo["ownership"], {"proven": True, "login": "octo-admin", "issue": 7, "code": CODE})
        self.assertTrue(commit["protection"]["protected"], commit)
        self.assertFalse(commit["workflow"]["added"])

    def test_every_other_issue_proves_nothing(self):
        cases = {
            "no issue": None,
            "another code": {"body": CODE[:-1] + "0"},
            "a longer code that holds it": {"body": CODE + "ab"},
            "for another product": {"body": CODE.replace("acme-widgets", "other-shop")},
            "opened after the code expired": {"at": "2026-12-28T10:00:01Z"},
            "opened before the code was given out": {"at": "2026-12-27T09:00:00Z"},
            "edited, perhaps by someone else": {"edited": "2026-12-27T11:30:00Z"},
            "by a bot": {"kind": "Bot"},
            "by someone who may only maintain": {"permission": "maintain"},
            "by someone who may only write": {"permission": "write"},
            "by a reader": {"permission": "read"},
            "in another repo": {"repo": "acme/other"},
        }
        for name, issue in cases.items():
            with self.subTest(name):
                self.gh.issues.clear()
                self.gh.permissions.clear()
                self.gh.add_repo("acme/acme-widgets")
                if issue is not None:
                    self.post(**issue)
                for out in self.try_every_tool(ownership=ownership()):
                    self.assertEqual(out["error"], "ownership_not_proven", out)
                    self.assertNotIn(CODE, json.dumps(out))
                    self.assertNotIn("octo-admin", json.dumps(out))
        self.assertEqual((self.changed(), self.gh.projects), ([], {}))

    def test_access_to_an_existing_repo_is_shown_by_someone_who_may_write_and_nothing_is_changed(self):
        self.gh.add_repo("acme/acme-widgets")
        check = lambda **more: call("check_repo_access", repo="acme/acme-widgets", ownership=ownership(), **more)
        self.assertEqual(check()["error"], "ownership_not_proven")
        self.assertIn("no one with admin or write permission", check()["reason"])
        for permission, ok in (("admin", True), ("write", True), ("triage", False), ("read", False), ("none", False), (None, False)):
            with self.subTest(permission):
                self.gh.issues.clear()
                self.post(login="a-dev", permission=permission)
                out = check()
                self.assertEqual(out["ok"], ok, out)
                if ok:
                    self.assertEqual(out["ownership"], {"proven": True, "login": "a-dev", "issue": 7, "code": CODE, "permission": permission})
                else:
                    self.assertEqual(out["error"], "ownership_not_proven")
                    self.assertNotIn("a-dev", json.dumps(out))
        # Every other rule about the issue holds here too.
        for bad in ({"edited": "2026-12-27T11:30:00Z"}, {"kind": "Bot"}, {"at": "2026-12-28T10:00:01Z"}, {"body": CODE[:-1] + "0"}, {"repo": "acme/other"}):
            self.gh.issues.clear()
            self.post(**{"permission": "write", **bad})
            self.assertEqual(check()["error"], "ownership_not_proven", bad)
        # Write is enough to look, never to change.
        self.gh.issues.clear()
        self.post(permission="write")
        self.assertTrue(check()["ok"])
        self.assertEqual(call("protect_default_branch", repo="acme/acme-widgets", confirmed_by="user:pat.po", ownership=ownership())["error"], "ownership_not_proven")
        self.assertEqual((self.changed(), self.gh.projects, self.gh.rulesets), ([], {}, {}))
        self.gh.calls.clear()
        self.assertTrue(check(dryRun=True)["dryRun"])
        self.assertEqual(call("check_repo_access", repo="widgets", ownership=ownership())["error"], "input_invalid")
        self.assertEqual(self.gh.calls, [])

    def test_github_down_or_a_made_up_proof_is_not_proven(self):
        self.gh.add_repo("acme/acme-widgets")
        self.post()
        for bad in ({"proven": True}, "yes", {**ownership(), "code_sha256": CODE}, {**ownership(), "expires_at": "later"}, {**ownership(), "issued_at": "2026-12-27"}):
            for out in self.try_every_tool(ownership=bad):
                self.assertEqual(out["error"], "ownership_not_proven", out)
        self.gh.refuse_graphql = 502
        for out in self.try_every_tool(ownership=ownership()):
            self.assertEqual(out["error"], "ownership_not_proven", out)
            self.assertIn("could not be asked", out["reason"])
        self.assertEqual(self.changed(), [])

    def test_the_issue_is_found_behind_a_page_of_newer_ones(self):
        self.gh.add_repo("acme/acme-widgets")
        self.post()
        for n in range(60):
            self.post(login="passer-by", permission="read", body="hello", number=100 + n, at="2026-12-27T12:00:00Z")
        self.assertTrue(call("create_product_repo", org="acme", name="acme-widgets", visibility="private", ownership=ownership())["ok"])


if __name__ == "__main__":
    unittest.main()
