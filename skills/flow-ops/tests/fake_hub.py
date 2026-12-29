"""A GitHub for tests that keeps what is written to it: issues, labels, comments, files, branches and pull requests of one repo, and a board."""
import base64
import json
import urllib.parse
from http.server import ThreadingHTTPServer
from unittest import mock

import fleet_issues
import fleet_write
from tests.fake_github import FakeGitHub

try:
    import flow_plan
except ImportError:  # Archie has no board
    flow_plan = None

REPO, EPIC = "example/widget", 40
ARCHIE, FLO = {"login": "acme-archie[bot]", "type": "Bot"}, {"login": "acme-flo[bot]", "type": "Bot"}
PO, STRANGER = {"login": "pat", "type": "User"}, {"login": "stranger", "type": "User"}


def a_map(version=1, **change):
    demo = lambda i, n, phase: {"id": i, "demo": n, "name": f"Slice {i}", "lane_id": "a", "phase": phase, "demo_line": f"you see {i} | \"it\"", "stories": [f"#{50 + n}"]}  # noqa: E731
    return {"kind": "epic-map", "template": "epic-map-v3", "version": version, "epic": {"id": "e", "number": EPIC, "title": "Guest checkout", "outcome": "guests can pay"},
            "phases": [{"phase": 1, "working": "the cart works"}, {"phase": 2, "working": "paying works"}],
            "demos": [demo("cart", 1, 1), demo("tax", 2, 1), demo("pay", 3, 2)], "edges": [{"from": "cart", "to": "pay"}], **change}


class Hub(FakeGitHub):
    """Issues, labels, comments, files, branches and pull requests of one repo, and one board. `lost` loses the answer to the next
    write after it happened, `dropped` before."""

    def __init__(self, user=FLO):
        super().__init__({})
        self.user, self.issues, self.comments, self.events, self.branches, self.pulls, self.writes = user, {}, {}, {}, {"main": {}}, [], []
        self.lost = self.dropped = self.used = False
        self.board, self.cards, self.columns = "acme/projects/3", {}, ["Backlog", "Ready", "In progress", "In review", "Done"]
        self.files["sdlc.yaml"] = "repo: example/widget\nbacklog:\n  provider: github\n  project: acme/projects/3\nproduct:\n  backlog:\n    board: other/projects/9\n"
        self.issue(EPIC, "epic text")
        fake = self
        real = self.server.RequestHandlerClass

        class Handler(real):
            def do_GET(self):
                fake.answers = {self.path: fake.get(self.path)}
                self._any()
        self.handler = Handler
        self.server.RequestHandlerClass = Handler

    @property
    def files(self):
        return self.branches["main"]

    def issue(self, number, body="", labels=(), user=PO, state="open"):
        self.issues[number] = {"number": number, "title": f"T{number}", "body": body, "state": state, "labels": [{"name": n} for n in labels], "user": user, "html_url": f"https://github.example/{number}"}
        self.comments.setdefault(number, [])
        self.events.setdefault(number, [])

    def label(self, number, name, who):
        self.issues[number]["labels"].append({"name": name})
        self.events[number].append({"event": "labeled", "actor": who, "label": {"name": name}, "created_at": self.now()})

    def now(self):
        self.clock = getattr(self, "clock", 0) + 1
        return f"2026-01-01T{self.clock // 3600:02}:{self.clock // 60 % 60:02}:{self.clock % 60:02}Z"

    def labels(self, number=EPIC):
        return [i["name"] for i in self.issues[number]["labels"]]

    def get(self, path):
        where, _, query = path.partition("?")
        ask, rest = dict(urllib.parse.parse_qsl(query)), where.removeprefix(f"/repos/{REPO}").strip("/").split("/")
        missing = {"$status": 404}
        if rest == [""]:
            return {"default_branch": "main"}
        if rest[0] == "collaborators":
            return {"permission": "write" if rest[1] == "pat" else "read"}
        if rest[0] == "contents":
            said = self.branches.get(ask.get("ref", "main"), {}).get("/".join(rest[1:]))
            return missing if said is None else {"content": base64.b64encode(said.encode()).decode(), "sha": f"blob{len(said)}"}
        if rest[0] == "commits":
            return [{"sha": "c" * 40, "html_url": f"https://github.example/{REPO}/commit/{'c' * 40}"}]
        if rest[0] == "git":
            name = urllib.parse.unquote("/".join(rest[3:]))
            return {"object": {"sha": "b" * 40}} if name in self.branches else missing
        if rest[0] == "pulls":
            return [p for p in self.pulls if (ask.get("state") == "all" or p["state"] == "open") and ask.get("head", p["head"]["ref"]).removeprefix("example:") == p["head"]["ref"]]
        if rest == ["issues"]:
            return [i for n, i in sorted(self.issues.items(), reverse=True) if ask.get("labels") is None or ask["labels"] in self.labels(n)]
        number = int(rest[1])
        if number not in self.issues:
            return missing
        return {"comments": self.comments[number], "timeline": self.events[number]}[rest[2]] if len(rest) > 2 else self.issues[number]

    def send(self, method, path, body, org=""):
        if self.dropped:
            self.dropped = False
            raise fleet_write.WriteLost("no answer")
        out = self.write(method, path, body, org)
        if self.lost:
            self.lost = False
            raise fleet_write.WriteLost("no answer")
        return out

    def write(self, method, path, body, org):
        if path == "/graphql":
            return self.graphql(body["query"], body["variables"], org)
        self.writes.append((method, path.removeprefix(f"/repos/{REPO}"), body))
        rest = path.removeprefix(f"/repos/{REPO}/").split("/")
        if rest == ["issues"]:
            number = max(self.issues) + 1
            self.issue(number, body["body"], body["labels"], self.user)
            self.issues[number]["title"] = body["title"]
            return 201, dict(self.issues[number])
        if rest[0] == "issues" and len(rest) == 2:
            self.issues[int(rest[1])].update(body)
            return 200, self.issues[int(rest[1])]
        if rest[0] == "issues" and rest[2] == "comments":
            self.comments[int(rest[1])].append({"id": len(self.writes), "user": self.user, "body": body["body"], "created_at": self.now(), "html_url": "https://github.example/c"})
            return 201, self.comments[int(rest[1])][-1]
        if rest[0] == "issues" and method == "POST":
            self.label(int(rest[1]), body["labels"][0], self.user)
            return 200, {}
        if rest[0] == "issues":
            self.issues[int(rest[1])]["labels"] = [i for i in self.issues[int(rest[1])]["labels"] if i["name"] != urllib.parse.unquote(rest[3])]
            return 200, {}
        if rest[0] == "git":
            self.branches[body["ref"].removeprefix("refs/heads/")] = dict(self.files)
            return 201, {}
        if rest[0] == "contents":
            self.branches[body["branch"]]["/".join(rest[1:])] = base64.b64decode(body["content"]).decode()
            return 201, {}
        if rest[0] == "pulls" and method == "PATCH":
            next(p for p in self.pulls if p["number"] == int(rest[1])).update(body)
            return 200, {}
        self.pulls.append({"number": 90 + len(self.pulls), "state": "open", "user": self.user, "head": {"ref": body["head"], "repo": {"full_name": REPO}}, **{k: body[k] for k in ("title", "body")}})
        return 201, self.pulls[-1]

    def graphql(self, query, given, org):
        field = {"id": "F", "options": [{"id": f"o{i}", "name": n} for i, n in enumerate(self.columns)]}
        if query == flow_plan.BOARD:
            assert (org, given) == ("acme", {"o": "acme", "n": 3})
            return 200, {"data": {"organization": {"projectV2": {"id": "P", "field": field}}}}
        if query == flow_plan.CARD:
            assert org == "example"
            card = self.cards.get(given["n"])
            return 200, {"data": {"repository": {"issue": {"id": f"I{given['n']}", "projectItems": {"nodes": [{"id": "x", "project": {"id": "OTHER"}, "fieldValueByName": {"name": "Done"}}, *([{"id": f"C{given['n']}", "project": {"id": "P"}, "fieldValueByName": {"name": card} if card else None}] if given["n"] in self.cards else [])]}}}}}
        self.writes.append(("graphql", query.split("{")[1], given))
        if query == flow_plan.ADD:
            self.cards[int(given["c"][1:])] = None
            return 200, {"data": {"addProjectV2ItemById": {"item": {"id": "C" + given["c"][1:]}}}}
        self.cards[int(given["i"][1:])] = self.columns[int(given["v"][1:])]
        return 200, {"data": {"updateProjectV2ItemFieldValue": {"projectV2Item": {"id": given["i"]}}}}

    def __enter__(self):
        if self.used:
            self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.handler)
            self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.used = True
        self.patches = [mock.patch.object(m, "send", self.send) for m in (fleet_write, fleet_issues, flow_plan) if m]
        for p in self.patches:
            p.start()
        return super().__enter__()

    def __exit__(self, *exc):
        for p in self.patches:
            p.stop()
        super().__exit__(*exc)


def call(hub, tools, name, **arguments):
    with hub:
        return json.loads(next(t for t in tools() if t["name"] == name)["handler"](arguments, {}))
