#!/usr/bin/env python3
"""Lists what each fleet skill's tools ask of GitHub, the Product Portal and the factory, and compares it with what the
skill declares. The list is read from the code. What cannot be read, such as a request function under another name or a path
put together elsewhere, is an error and not a pass.

    python3 scripts/skill-access.py            writes skills/ACCESS.md
    python3 scripts/skill-access.py --check    fails when it is out of date, or when a skill declares too little or too much

GitHub calls are compared with needs.access.github.permissions in fleet-skill.yaml, calls to the Product Portal with
actions in skill.yaml. GitHub calls are deliberately not in skill.yaml: see the text in ACCESS.md.
"""
from __future__ import annotations

import ast
import functools
import gc
import itertools
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = "ACCESS.md"
VERBS = ("GET", "POST", "PUT", "PATCH", "DELETE")
#: Functions that read from GitHub, with the path first (fleet_github.py).
READS = ("read", "read_all", "read_file")
#: The functions that send a request whose method and path they are given. Any other use of urllib is an error.
SENDERS = {("fleet_github.py", "_request"), ("fleet_portal.py", "call"), ("onboard_product.py", "_request"), ("jurors.py", "_factory"), ("open_checked.py", "_write"), ("fleet_write.py", "send"), ("fleet_jobs.py", "_ci")}
#: Functions that pass a method and path on to those. Their callers are read instead of them.
PASS_ON = {("open_checked.py", "_send"), ("stories.py", "_ask"), ("triage.py", "_ask"), ("portal_record.py", "_portal"), ("onboard_product.py", "_graphql"), ("flow_plan.py", "_graphql"), ("flow_checks.py", "_sent")}
#: Senders that reach the factory's own API for the agent's run, which needs no declaration.
FACTORY = ("_factory",)
#: The commands an agent runs besides its tools, and which skill holds the grant for their portal calls.
COMMANDS = {"aws-deploy": "thanos/src", "cloud-deploy": "thanos/src", "qa": "qa/src"}
COMMAND_CALL = re.compile(r"\b(?:send|callPortal(?:<[^(]*>)?)\(\s*(['\"])(GET|POST|PUT|PATCH|DELETE)\1,\s*(?:portalPath\([\w.]+,\s*|[\w.]+,\s*)?([`'\"])([^`'\"]*)\3\s*[,)]")
#: The one call that passes on what the others give it (openPortalState in thanos/src/portal-state.ts).
FORWARDS = "callPortal(method, portalPath(of, rest), body, opts)"
#: A function other commands use to make a call.
SHARED = {"portalEnvironment": ("GET", "/api/agent/products/{}/environment")}

#: What an agent's work needs and the minimum of its GitHub App does not hold, with what that means. Only the owner may give an
#: app more, so these are shown in ACCESS.md and nothing is changed here. A new one fails.
KNOWN_GAPS = {
    ("cody", "checks: read"): "only for the merge gate of board-ops, which is Flo's to call",
    ("cody", "statuses: read"): "only for the merge gate of board-ops, which is Flo's to call",
    ("archie", "pull_requests: read"): "only when rules_check_change is given a pull request; Archie opens none",
}

#: Stands for a text that is changed after it was made.
CHANGED = "<changed>"

#: The skill whose actions carry what an agent does on its own. Where others adopt it too, they must do the same writes.
CARRIES = {"all": ("rules",), "flow": ("stories",), "cody": ("self-check",), "rev": ("review",), "archie": ("triage",), "tessa": ("qa",), "thanos": ("aws-deploy", "cloud-deploy")}
#: The lines this script writes into skill.yaml.
BEGIN = "  # GitHub: written by scripts/skill-access.py from the code of the tools and skills/agent-calls.txt. Do not edit by hand."
END = "  # End of what scripts/skill-access.py writes."

LEVEL = {"read": 1, "write": 2}
#: The GitHub App permission each call needs, first match first. A path no line knows is an error.
NEEDS = [
    (r"(POST) /orgs/\{\}/repos|POST /repos/\{\}/generate|POST /repos/\{\}/rulesets|PUT /repos/\{\}/topics", {"administration": "write"}),
    (r"PUT /repos/\{\}/contents/\.github/workflows/.*", {"contents": "write", "workflows": "write"}),
    (r"PUT /repos/\{\}/contents/docs/epic-maps/epic-\{\}\.(json|yaml)", {"contents": "write"}),
    # A path only known when it runs can be a workflow file.
    (r"PUT /repos/\{\}/contents/.*\{\}.*", {"contents": "write", "workflows": "write"}),
    (r"PUT /repos/\{\}/contents/.*", {"contents": "write"}),
    (r"POST /repos/\{\}/git/(refs|trees|commits)|PATCH /repos/\{\}/git/refs/heads/fleet/epic-map-.*", {"contents": "write"}),
    (r"(POST|PATCH) /repos/\{\}/issues(/\{\})?", {"issues": "write"}),
    (r"GET /repos/\{\}/(contents/.*|compare/.*|commits(/\{\})?|branches/\{\}|git/ref/heads/\{\})", {"contents": "read"}),
    (r"POST /repos/\{\}/actions/workflows/\{\}/dispatches", {"actions": "write"}),
    (r"GET /repos/\{\}/actions/(runs/\{\}(/artifacts)?|artifacts/\{\}/zip|workflows/\{\}/runs)", {"actions": "read"}),
    (r"GET /repos/\{\}/commits/\{\}/check-runs", {"checks": "read"}),
    (r"GET /repos/\{\}/commits/\{\}/status(es)?", {"statuses": "read"}),
    # On a pull request GitHub takes pull_requests: write for a comment; on an issue it wants issues: write, which the skill that
    # comments there needs for its labels too.
    (r"POST /repos/\{\}/issues/\{\}/comments", {"pull_requests": "write"}),
    (r"POST /repos/\{\}/issues/\{\}/labels|DELETE /repos/\{\}/issues/\{\}/labels/.*", {"issues": "write"}),
    (r"PUT /repos/\{\}/pulls/\{\}/merge", {"contents": "write"}),
    (r"POST /repos/\{\}/pulls/\{\}/reviews", {"pull_requests": "write"}),
    (r"GET /repos/\{\}/pulls(/.*)?", {"pull_requests": "read"}),
    (r"(POST|PATCH) /repos/\{\}/pulls(/\{\})?", {"pull_requests": "write"}),
    # Also for the comments of a pull request, where GitHub takes pull_requests too: the path does not say which it is.
    (r"GET /repos/\{\}/issues(/.*)?", {"issues": "read"}),
    (r"GET /repos/\{\}(/rules/branches/\{\}|/collaborators/\{\}/permission)?", {"metadata": "read"}),
]
#: Skills that comment on issues only and refuse a pull request there, so issues: write is enough for them.
ISSUES_ONLY = ("plan-ops",)
#: Skills that comment on both, so they need both.
ISSUES_TOO = ("review",)
#: The same for the named GraphQL operations.
GRAPHQL = {
    "repository.issues": {"issues": "read"}, "repository.projectsV2": {"organization_projects": "read"},
    "organization.id": {"metadata": "read"}, "viewer.login": {"metadata": "read"}, "organization.projectV2": {"organization_projects": "read"},
    "organization.projectsV2": {"organization_projects": "read"}, "node.ProjectV2": {"organization_projects": "read"},
    "createProjectV2": {"organization_projects": "write"}, "copyProjectV2": {"organization_projects": "write"},
    "linkProjectV2ToRepository": {"organization_projects": "write"}, "updateProjectV2Field": {"organization_projects": "write"},
    "addProjectV2ItemById": {"organization_projects": "write"}, "updateProjectV2ItemFieldValue": {"organization_projects": "write"}, "repository.issue": {"issues": "read"},
    "markPullRequestReadyForReview": {"pull_requests": "write", "contents": "write"},
    "convertPullRequestToDraft": {"pull_requests": "write", "contents": "write"},
}
#: Fields with fields of their own that ask for nothing more than the operation they are in. Any other is an error.
WITHIN = ("nodes", "projectV2", "projectsV2", "repository", "field", "options", "owner", "repositories", "author", "pullRequest", "projectV2Field",
          "ProjectV2", "ProjectV2SingleSelectField", "pageInfo", "items",
          "projectItems", "project", "fieldValueByName", "ProjectV2ItemFieldSingleSelectValue", "item", "projectV2Item", "issue")
#: Ways to reach the network that are not ours.
CLIENTS = ("requests", "httpx", "aiohttp", "urllib3", "socket", "websocket", "websockets", "ftplib", "smtplib", "github", "pycurl")
OPENS = ("Request", "urlopen", "urlretrieve", "build_opener", "HTTPConnection", "HTTPSConnection", "create_connection")
PROGRAMS = ("gh", "curl", "wget")


class AccessError(Exception):
    pass


@functools.lru_cache(maxsize=None)
def _parts(node: ast.AST) -> tuple[ast.AST, ...]:
    """ast.walk, remembered: the same function or module is walked many times, and no tree is changed once parsed."""
    return tuple(ast.walk(node))


class Skill:
    """The Python modules of one skill, and what the functions its tools can reach ask for."""

    def __init__(self, folder: Path, entry: str):
        self.folder, self.modules, self.functions, self.constants = folder, {}, {}, {}
        below = [f for f in sorted(folder.glob("*/**/*.py")) if "tests" not in f.relative_to(folder).parts]
        if below:
            raise AccessError(f"{folder.name}/{below[0].relative_to(folder)}: Python in a folder of a skill is not read; put it beside skill.yaml")
        for file in sorted(folder.glob("*.py")):
            tree = ast.parse(file.read_text(encoding="utf-8"), str(file))
            self.modules[file.name] = tree
            for node in tree.body:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    self.functions.setdefault(node.name, []).append((file.name, node))
                elif isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
                    for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                        for name in _parts(target):
                            if isinstance(name, ast.Name):
                                self.constants.setdefault(name.id, []).append((file.name, node.value))
        self.entry = f"{entry}.py"
        self.calls: set[tuple[str, str, str]] = set()  # where, method, path
        self.operations: set[tuple[str, str]] = set()  # kind, name
        # Who calls each function by its name, from which top-level statement, and which functions are named without a call.
        self.callers: dict[str, list[tuple[ast.AST, ast.Call]]] = {}
        self.handed_on: set[str] = set()
        for file, tree in self.modules.items():
            self._plain(file, tree)
            for caller in tree.body:
                parts = list(_parts(caller))
                direct = {id(p.func) for p in parts if isinstance(p, ast.Call)}
                for part in parts:
                    if isinstance(part, ast.Call):
                        self.callers.setdefault(self._called(part.func), []).append((caller, part))
                    elif isinstance(part, (ast.Name, ast.Attribute)) and id(part) not in direct:
                        self.handed_on.add(self._called(part))
        self._walk()

    def _wrong(self, file: str, node: ast.AST, why: str) -> AccessError:
        return AccessError(f"{self.folder.name}/{file}:{node.lineno}: {why}")

    def _called(self, func: ast.AST) -> str:
        """The name of the function a call names, given as name or as module.name. The method of an object is none of ours."""
        if isinstance(func, ast.Name):
            return func.id
        own = isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and f"{func.value.id}.py" in self.modules
        return func.attr if own else ""

    def _plain(self, file: str, tree: ast.Module) -> None:
        """Refuses what would hide a request from the reading below, anywhere in a module."""
        ours = {n for _, n in SENDERS | PASS_ON} | set(READS)
        senders = {id(part) for node in tree.body if (file, getattr(node, "name", None)) in SENDERS for part in _parts(node)}
        direct = {id(part.func) for part in _parts(tree) if isinstance(part, ast.Call)}
        # portal_record.py hands fleet_portal.call to its _portal, with the method and path beside it.
        direct |= {id(part.args[0]) for part in _parts(tree) if isinstance(part, ast.Call) and (file, self._called(part.func)) in PASS_ON and part.args}
        # The words under a call are only gathered where they can matter: gathering them for every call walks each tree again and again.
        pushes = any(isinstance(part, ast.Constant) and part.value == "push" for part in _parts(tree))
        for part in _parts(tree):
            if isinstance(part, (ast.Import, ast.ImportFrom)):
                module = getattr(part, "module", None) or ""
                for name in part.names:
                    top = (module or name.name).split(".")[0]
                    if top in CLIENTS or (module in ("urllib.request", "http.client", "urllib", "http") and name.name in (*OPENS, "request", "client", "*")):
                        raise self._wrong(file, part, f"imports {name.name}, which can send a request of its own; use the functions in SENDERS (scripts/skill-access.py)")
                    if f"{top}.py" in self.modules and (name.asname or name.name == "*"):
                        raise self._wrong(file, part, f"imports {name.name} under another name, so its calls cannot be followed")
            elif isinstance(part, (ast.Name, ast.Attribute)) and id(part) not in senders:
                name = part.id if isinstance(part, ast.Name) else part.attr
                if name in OPENS:
                    raise self._wrong(file, part, "sends a request of its own; send it through one of the functions in SENDERS (scripts/skill-access.py)")
                if self._called(part) in ours and id(part) not in direct and isinstance(part.ctx, ast.Load) and self.functions.get(name):
                    raise self._wrong(file, part, f"{name} is handed on and not called, so its request cannot be read")
            elif isinstance(part, ast.Constant) and isinstance(part.value, str) and part.value.rsplit("/", 1)[-1] in PROGRAMS and part.value.count(" ") == 0:
                raise self._wrong(file, part, f"names the program {part.value}, which can send a request of its own")
            if isinstance(part, ast.Call):
                to = getattr(getattr(part.func, "value", None), "id", "")
                words = [n.value for n in _parts(part) if isinstance(n, ast.Constant) and isinstance(n.value, str)] if pushes or to in ("subprocess", "os") else []
                if to in ("subprocess", "os") and any(re.search(rf"(^|[\s;&|/])({'|'.join(PROGRAMS)}|git push)\s", w + " ") for w in words):
                    raise self._wrong(file, part, "starts a program that can send a request of its own")
                name = part.func.id if isinstance(part.func, ast.Name) else getattr(part.func, "attr", "")
                if "push" in words and ("git" in name or "git" in words):
                    raise self._wrong(file, part, "pushes with git, a write to GitHub this check does not list")

    def _walk(self) -> None:
        # The entry module's own statements name its tools; from there, every function or constant a reached one mentions.
        waiting = [(self.entry, n) for n in self.modules[self.entry].body if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Import, ast.ImportFrom))]
        waiting += [found for name in ("list_tools", "tools", "get_tools", "run") for found in self.functions.get(name, []) if found[0] == self.entry]
        seen: set[int] = set()
        while waiting:
            file, node = waiting.pop()
            if id(node) in seen:
                continue
            seen.add(id(node))
            self._read(file, node)
            for part in _parts(node):
                name = part.id if isinstance(part, ast.Name) else part.attr if isinstance(part, ast.Attribute) else None
                if name in self.functions or name in self.constants:
                    waiting += self.functions.get(name, []) + self.constants.get(name, [])

    def _read(self, file: str, node: ast.AST) -> None:
        name = getattr(node, "name", None)
        if (file, name) in SENDERS:
            return
        # These pass on what they are given; a call of their own is read like any other.
        passes = (file, name) in PASS_ON or (file == "fleet_github.py" and name in READS)
        for part in _parts(node):
            called = self._called(part.func) if isinstance(part, ast.Call) else ""
            if not self.functions.get(called):
                continue
            at = next((i for i, a in enumerate(part.args) if self._verb(a)), None)
            sender = called in {n for _, n in SENDERS} or (file, called) in PASS_ON
            if called in READS:
                if not part.args or isinstance(part.args[0], ast.Starred):
                    raise self._wrong(file, part, "the path of this request is not its first argument")
                if passes and all(t.startswith("{}") for t in self._texts(part.args[0], node)):
                    continue  # the path it was given, with a page number
                self._add(file, part, node, called, "GET", part.args[0])
            elif called == "_graphql":
                if len(part.args) < 2:
                    raise self._wrong(file, part, "the GraphQL operation is not the second argument")
                self._graphql(file, part, node, part.args[1])
            elif sender and at is not None and len(part.args) > at + 1:
                if name != "_graphql":  # its callers' operations are read instead
                    self._add(file, part, node, called, part.args[at].value, part.args[at + 1], part)
            elif sender and not passes and not (called == "_portal" and getattr(part.args[0], "attr", "") == "check"):
                raise self._wrong(file, part, "the method and path of this request are not written out")

    def _given(self, name: str, scope: ast.AST, depth: int) -> list[str]:
        """What the callers of a function of this skill give it for one parameter; {} where that cannot be read."""
        function = getattr(scope, "name", "")
        # A repo's full name is one value. The functions that pass a path on are read at their callers.
        if name == "repo" or function in READS or function in {n for _, n in PASS_ON}:
            return ["{}"]
        if len(self.functions.get(function, [])) != 1 or self.functions[function][0][1] is not scope or scope.args.vararg or scope.args.kwarg:
            return ["{}"]
        parameters = _parameters(scope.args)
        at, found = list(parameters).index(name), []
        for caller, part in self.callers.get(function, []):
            if any(isinstance(a, ast.Starred) for a in part.args) or any(k.arg is None for k in part.keywords):
                return ["{}"]
            value = part.args[at] if at < len(part.args) else next((k.value for k in part.keywords if k.arg == name), parameters[name])
            if value is not None and not (isinstance(value, ast.Constant) and value.value is None):
                found += self._texts(value, caller, depth + 1)
        # Handed on, for example as the handler of a tool: then anyone may call it.
        if function in self.handed_on:
            return ["{}"]
        return found or ["{}"]

    @staticmethod
    def _verb(node: ast.AST) -> bool:
        return isinstance(node, ast.Constant) and node.value in VERBS

    def _add(self, file, part, scope, called, method, path, whole=None) -> None:
        for text in self._texts(path, scope):
            text = re.sub(r"\{[^{}]*\}", "{}", text.split("?")[0])
            if "{}{}" in text:  # where one value ends and the next begins cannot be told
                raise self._wrong(file, part, f"the path of this request cannot be read from the code: {text}")
            if text == "/graphql":
                query = next((v for a in whole.args if isinstance(a, ast.Dict) for k, v in zip(a.keys, a.values) if getattr(k, "value", None) == "query"), None)
                self._graphql(file, part, scope, query)
                continue
            if not text.startswith("/") or CHANGED in text:
                raise AccessError(f"{self.folder.name}/{file}:{part.lineno}: the path of this request cannot be read from the code: {text}")
            where = "factory" if called in FACTORY else "portal" if text.startswith("/api/") else "github"
            self.calls.add((where, method, text))

    def _graphql(self, file, part, scope, query) -> None:
        for text in self._texts(query, scope) if query is not None else []:
            text = text.strip()
            kind = "mutation" if text.startswith("mutation") else "query"
            if not text.startswith(("mutation", "query")) or "{" not in text or CHANGED in text:
                raise self._wrong(file, part, f"the GraphQL operation cannot be read from the code: {text[:80]}")
            if re.search(r"\.\.\. *(?!on\b)\w", text) or not _one_block(text):
                raise self._wrong(file, part, "a GraphQL text with a fragment or more than one operation cannot be read")
            for root, under in _fields(text[text.index("{"):]):
                asked = [f for f, _ in under]
                names = [root] if kind == "mutation" else [f"{root}.{f}" for f, more in under if more] or [f"{root}.{f}" for f in asked]
                inner = {f for f, more in _all(under) if more} - ({n.partition(".")[2] for n in names} if kind == "query" else set())
                for name in [*names, *(f"{root}…{f}" for f in sorted(inner - set(WITHIN)))]:
                    if name not in GRAPHQL:
                        raise self._wrong(file, part, f"GraphQL operation {name} has no permission in scripts/skill-access.py")
                    self.operations.add((kind, name))
        if query is None:
            raise AccessError(f"{self.folder.name}/{file}:{part.lineno}: a GraphQL call without a query")

    def _texts(self, node: ast.AST, scope: ast.AST, depth: int = 0) -> list[str]:
        """Every text an expression can be, with {} for what is only known when it runs."""
        again = lambda n: self._texts(n, scope, depth + 1)  # noqa: E731
        if depth > 12:
            return ["{}"]
        if isinstance(node, ast.Constant):
            return [node.value if isinstance(node.value, str) else "{}"]
        if isinstance(node, ast.JoinedStr):
            names = [getattr(v.value, "id", "") if isinstance(v, ast.FormattedValue) else v.value for v in node.values]
            if len(names) == 3 and names[0] in ("org", "owner") and names[1] == "/" and names[2] == "name":
                return ["{}"]  # a repo's full name is one value
            parts = [again(v.value) if isinstance(v, ast.FormattedValue) else [str(v.value)] for v in node.values]
            return ["".join(p) for p in itertools.product(*parts)]
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            return [a + b for a in again(node.left) for b in again(node.right)]
        if isinstance(node, ast.IfExp):
            return again(node.body) + again(node.orelse)
        if isinstance(node, ast.Lambda):
            return again(node.body)
        if isinstance(node, ast.Name):
            if any(isinstance(n, ast.AugAssign) and getattr(n.target, "id", None) == node.id for n in _parts(scope)):
                return [CHANGED]
            given = [n.value for n in _parts(scope) if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == node.id for t in n.targets)]
            for n in _parts(scope):
                for t in n.targets if isinstance(n, ast.Assign) and isinstance(n.value, ast.Tuple) else []:
                    given += [v for one, v in zip(t.elts, n.value.elts) if isinstance(one, ast.Name) and one.id == node.id] if isinstance(t, ast.Tuple) else []
            args = getattr(scope, "args", None)
            is_given = bool(args) and any(a.arg == node.id for a in (*args.posonlyargs, *args.args, *args.kwonlyargs))
            known = given or ([] if is_given else [v for _, v in self.constants.get(node.id, [])])
            found = [t for v in known for t in again(v)] + (self._given(node.id, scope, depth) if is_given else [])
            return list(dict.fromkeys(found)) or ["{}"]
        return ["{}"]


def _parameters(args: ast.arguments) -> dict[str, ast.AST | None]:
    """The names of a function's parameters in order, each with its default."""
    names = [a.arg for a in (*args.posonlyargs, *args.args)]
    defaults = [None] * (len(names) - len(args.defaults)) + list(args.defaults)
    return dict(zip(names, defaults)) | {a.arg: d for a, d in zip(args.kwonlyargs, args.kw_defaults)}


def _fields(text: str) -> list[tuple[str, list]]:
    """The fields of a GraphQL selection, each with the fields under it. Arguments are left out."""
    while re.search(r"\([^()]*\)", text):
        text = re.sub(r"\([^()]*\)", "", text)
    stack: list[list] = [[]]
    for m in re.finditer(r"\.\.\. *on (\w+)|(?:\w+ *: *)?(\w+)|([{}])", text):
        if m[3] == "{":
            stack.append(stack[-1][-1][1] if stack[-1] else [])
            if len(stack) == 2:
                stack[0].append(("", stack[1]))
        elif m[3] == "}":
            stack.pop()
        else:
            stack[-1].append((m[1] or m[2], []))
    return stack[0][0][1]


def _one_block(text: str) -> bool:
    """Whether nothing follows the first selection."""
    depth = 0
    for i, c in enumerate(re.sub(r"\([^()]*\)", lambda m: " " * len(m[0]), text)):
        depth += (c == "{") - (c == "}")
        if c == "}" and depth == 0:
            return not text[i + 1:].strip()
    return False


def _all(fields: list) -> list[tuple[str, list]]:
    return [one for f in fields for one in (f, *_all(f[1]))]


def needed(skill: Skill) -> dict[str, str]:
    found: dict[str, str] = {}
    for where, method, path in skill.calls:
        if where != "github":
            continue
        rule = next((need for pattern, need in NEEDS if re.fullmatch(pattern, f"{method} {path}")), None)
        if rule is None:
            raise AccessError(f"{skill.folder.name}: {method} {path} has no permission in scripts/skill-access.py. Add it to NEEDS there; give a repo as one value (owner/name), and write out what follows it")
        if skill.folder.name in ISSUES_ONLY and path.endswith("/issues/{}/comments") and method == "POST":
            rule = {"issues": "write"}
        if skill.folder.name in ISSUES_TOO and path.endswith("/issues/{}/comments") and method == "POST":
            rule = {**rule, "issues": "write"}
        _join(found, rule)
    for _, name in skill.operations:
        _join(found, GRAPHQL[name])
    return found


def _join(found: dict[str, str], more: dict[str, str]) -> None:
    for name, level in more.items():
        if LEVEL[level] > LEVEL.get(found.get(name, ""), 0):
            found[name] = level


def permissions(text: str) -> dict[str, str]:
    m = re.search(r"^    github: *\{ *permissions: *\{ *(.*?) *\} *\}", text, re.M)
    return dict(re.split(r": *", p) for p in re.split(r", *", m[1])) if m else {}


def actions(text: str) -> set[tuple[str, str]]:
    """Method and path of each action skill.yaml declares, with {} for each value in a path."""
    found = re.findall(r"^  - id: \S+.*\n    route: (\S+).*\n    method: (\S+).*\n    path: (\S+)", text, re.M)
    if len(found) != len(re.findall(r"^  - id:", text, re.M)):
        raise AccessError("an action in skill.yaml is not written as id, route, method, path")
    return {(method, re.sub(r"\{[^{}]*\}", "{}", path)) for route, method, path in found if route == "addon:fleet"}


def by_command(root: Path, skill: str) -> set[tuple[str, str]]:
    found = set()
    for file in sorted((root / COMMANDS[skill]).glob("**/*.ts")) if skill in COMMANDS else []:
        text = file.read_text(encoding="utf-8")
        found |= {call for name, call in SHARED.items() if re.search(rf"\b{name}\(", text)}
        if re.search(r"\bcallPortal\s+as\b", text):
            raise AccessError(f"{file.relative_to(root)}: callPortal is imported under another name, so its calls cannot be followed")
        # Comments and imports go, with the lines kept.
        text = re.sub(r"/\*.*?\*/|(?:^|(?<=\s))//[^\n]*|^import\b[^;]*?from\b[^\n]*", lambda m: "\n" * m[0].count("\n"), text, flags=re.S | re.M)
        # Every mention is a call that can be read, the import, or an error. "send" is a portal call in one file only.
        for m in re.finditer(r"\bcallPortal\b" + (r"|\bsend\(" if file.name == "portal-state.ts" else ""), text):
            if text.startswith(FORWARDS, m.start()):
                continue
            call = COMMAND_CALL.match(text, m.start())
            if not call:
                raise AccessError(f"{file.relative_to(root)}:{text.count(chr(10), 0, m.start()) + 1}: this portal call cannot be read; write method and path out in the call")
            path = re.sub(r"\$\{[^{}]*\}", "{}", call[4]).split("?")[0]
            found.add((call[2], path if path.startswith("/") else f"/api/agent/products/{{}}/{path}"))
    return found


def apps(root: Path) -> dict[str, dict[str, str]]:
    """The minimum permissions of each agent's GitHub App."""
    text = (root / "portal/src/github/identities.ts").read_text(encoding="utf-8")
    table = text[text.index("REQUIRED_PERMISSIONS"):]
    return {name: dict(re.findall(r"(\w+): '(\w+)'", given)) for name, given in re.findall(r"^  (\w+): \{ (.*?) \},$", table[:table.index("\n};")], re.M)}


def roles(root: Path) -> dict[str, list[str]]:
    """The skills each agent adopts."""
    text = (root / "installer/src/definition.ts").read_text(encoding="utf-8")
    return {role: re.findall(r"skill\('([\w-]+)'\)", skills) for role, skills in re.findall(r"role: '(\w+)', identity:.*?\n\s+skills: \[(.*?)\],\n", text, re.S)}


def agent_calls(root: Path) -> list[list[str]]:
    lines = [n for n in (root / "skills/agent-calls.txt").read_text(encoding="utf-8").splitlines() if n.strip() and not n.startswith("#")]
    rows = [[part.strip() for part in line.split(" | ")] for line in lines]
    for row in rows:
        if len(row) != 5 or not re.fullmatch(r"\w+: (read|write)", row[2]) or not (root / row[4]).is_file():
            raise AccessError(f"skills/agent-calls.txt: {' | '.join(row)}: wants agent | call | permission | what for | an existing file")
    return rows


def _too_much(rows: list[list[str]], adopted: dict[str, list[str]]) -> list[str]:
    """A write of one agent that another would get too, through a skill both adopt, without being told to make it."""
    wrong = []
    for agent, skills in CARRIES.items():
        for other, has in adopted.items():
            if agent in ("all", other) or not set(skills) & set(has):
                continue
            mine = {r[1] for r in rows if r[0] == other}
            wrong += [f"skills/agent-calls.txt: {r[1]} of {agent} is in the skill {skills[0]}, so {other} gets it too" for r in rows if r[0] == agent and not r[1].startswith("GET ") and r[1] not in mine]
    return wrong


def github_actions(skill: Skill, rows: list[list[str]]) -> list[tuple[str, str]]:
    """Method and path of every GitHub action a skill has to declare: what its tools call and what its agent does on its own."""
    calls = {f"{m} {p}" for w, m, p in skill.calls if w == "github"} | ({"POST /graphql"} if skill.operations else set())
    for agent, skills in CARRIES.items():
        if skill.folder.name in skills:
            calls |= {"POST /graphql" if r[1].startswith("GraphQL ") else r[1] for r in rows if r[0] == agent and r[1] != "git push"}
    found = set()
    for call in calls:
        method, path = call.split(" ", 1)
        # A file path, a branch or a range of commits can hold slashes, written out or encoded.
        path = re.sub(r"/(contents|branches|compare|labels|git|actions/runs|actions/jobs)/(refs/)?\{\}(\.\.\.\{\})?$|/contents/$", lambda m: f"/{m[1] or 'contents'}/{m[2] or ''}**", path)
        # A factory knows whole segments only, so a file name with a value in it is its folder.
        path = re.sub(r"/(?=[^/]*\{\})(?!\{\}$)[^/]+$", "/**", path)
        path = re.sub(r"^/repos/\{\}", "/repos/{owner}/{repo}", path)
        path = re.sub(r"^/orgs/\{\}", "/orgs/{org}", path)
        # Everything about one issue or pull request, for the agents' own reads.
        if skill.folder.name == "rules" and re.search(r"/(issues|pulls|commits)/\{\}$", path) and method == "GET":
            path = path.removesuffix("{}") + "**"
        found.add((method, path.replace("{}", "{id}")))
    return sorted(a for a in found if not any(b != a and b[0] == a[0] == "GET" and b[1].endswith("/**") and (a[1] + "/").startswith(b[1][:-2]) for b in found))


def with_actions(text: str, found: list[tuple[str, str]]) -> str:
    """skill.yaml with these GitHub actions in place of the ones written before."""
    text = re.sub(re.escape(BEGIN) + r"\n.*?" + re.escape(END) + r"\n", "", text, flags=re.S)
    text = re.sub(r"^actions:\n(?=\S)", "", text, flags=re.M)
    if not found:
        return text
    smoke = re.search(r"^smoke:\n  action: (\S+)$", text, re.M)[1]
    lines, taken = [BEGIN], set(re.findall(r"^  - id: (\S+)", text, re.M))
    # A person who approves the actions sees their names, so the smoke test's harmless one goes to a read.
    first = next((i for i, (method, _) in enumerate(found) if method == "GET"), 0)
    for i, (method, path) in enumerate(found):
        name = "-".join(["github", method.lower(), *(re.sub(r"[^a-z0-9]+", "-", p.lower()).strip("-") for p in path.removeprefix("/repos/{owner}/{repo}").split("/") if p and not p.startswith(("{", "*")))])
        name = name if path.count("{id}") == 0 else f"{name}-one"
        name = "github-get-repo" if name == "github-get" else name
        if i == first and smoke not in taken:
            name = smoke  # the factory wants the smoke test to be one of the actions
        while name in taken:
            name += "-x"
        taken.add(name)
        lines += [f"  - id: {name}", "    route: github", f"    method: {method}", f"    path: {path}", "    hold: false"]
    block = "\n".join([*lines, END]) + "\n"
    if not re.search(r"^actions:$", text, re.M):
        block = "actions:\n" + block
    text = re.sub(r"^smoke:$", lambda _: block + "smoke:", text, count=1, flags=re.M)
    routes = re.search(r"^  routes: \[(.*)\]$", text, re.M)
    return text if "github" in routes[1].split(", ") else text.replace(routes[0], f"  routes: [github, {routes[1]}]", 1)


def by_agent(root: Path, needs: dict[str, dict[str, str]]) -> tuple[str, list[str]]:
    minimum, adopted, rows, out, wrong = apps(root), roles(root), agent_calls(root), [AGENTS_INTRO], []
    if len(adopted) != 6 or not all(adopted.values()):
        raise AccessError("the agents and their skills cannot be read from installer/src/definition.ts")
    gaps = set()
    for agent, skills in adopted.items():
        own = [r for r in rows if r[0] == agent]
        # What every agent may look at is no need of each: GitHub refuses what its app does not hold.
        wants = {(n, level) for skill in skills for n, level in needs.get(skill, {}).items()} | {tuple(r[2].split(": ")) for r in own}
        lacks = sorted(f"{n}: {level}" for n, level in wants if LEVEL.get(minimum[agent].get(n, ""), 0) < LEVEL[level])
        gaps |= {(agent, g) for g in lacks}
        lines = [f"- `{call}` ({permission}): {what} ([{source.split('/')[-1]}](../{source}))" for _, call, permission, what, source in own]
        if lacks:
            said = [f"`{g}` ({KNOWN_GAPS.get((agent, g), 'new')})" for g in lacks]
            lines.append(f"- **The minimum of its GitHub App lacks:** {'; '.join(said)}")
        out.append("\n".join([f"### {agent}", "", f"In the actions of {' and '.join(f'`{c}`' for c in CARRIES[agent])}, with what every agent reads in `rules`.", "", *lines, ""]))
    wrong += [f"{a}: its work needs {g}, which the minimum of its GitHub App (portal/src/github/identities.ts) does not hold" for a, g in sorted(gaps - KNOWN_GAPS.keys())]
    wrong += [f"{a}: {g} is no longer missing; take it out of KNOWN_GAPS (scripts/skill-access.py)" for a, g in sorted(KNOWN_GAPS.keys() - gaps)]
    wrong += [f"skills/agent-calls.txt: no agent {r[0]}" for r in rows if r[0] not in (*adopted, "all")]
    return "\n".join(out), wrong


AGENTS_INTRO = """## What agents are told to do without a tool

From `skills/agent-calls.txt`, kept by hand from the agents' instructions. "Lacks" compares all of an agent's writes and its
tools' calls with the least its GitHub App is created with. An app can hold more.

`git push` is no action here. The factory's shared runtime has no git, so no agent can make it there yet
(docs/it/install-path.md, "What agents cannot do on a factory yet").
"""

INTRO = """# What the fleet's skills ask for

Written by `python3 scripts/skill-access.py` from the code of each skill's tools. Do not edit by hand. CI fails when it is
out of date, when a tool needs a GitHub permission its `fleet-skill.yaml` does not declare, and when the portal actions in
its `skill.yaml` are not exactly the calls its tools and commands make.

`{}` stands for a value. Every GraphQL call is `POST /graphql`; its operations are listed by name.

**Every call is also an action in the `skill.yaml` of a skill the agent adopts**, for a factory that refuses what is not declared.
What an agent is told to do without a tool (a rethink note, a deploy record) is in the skill named for it under "What agents are
told to do without a tool"; in the factory's shared runtime it needs a tool first. A factory looks at all actions of an agent's skills together, so a call left out here is refused there. `**` in an
action stands for the rest of a path.

**`POST /graphql` is one action for everything GitHub offers there.** A factory looks at the address and not at the
operation, so an agent that has it could also send a merge or an approval that way, as far as its GitHub App's permissions
allow. Branch protection is what stops that. Flo and Cody have it.
"""


def report(root: Path, write: bool = False) -> tuple[str, list[str]]:
    out, wrong, stale, all_needs, to_write = [INTRO], [], [], {}, {}
    try:
        rows = agent_calls(root)
        adopted = roles(root)
        wrong = _too_much(rows, adopted)
    except AccessError as err:
        wrong = [str(err)]
    if wrong:
        return "", wrong
    for file in sorted((root / "skills").glob("*/skill.yaml")):
        text = file.read_text(encoding="utf-8")
        entry = re.search(r"^entry: (\w+)$", text, re.M)
        if not entry:
            continue  # described in the fleet's own format only: not a package, so it has no tools
        name = file.parent.name
        try:
            commands = by_command(root, name)
            skill = Skill(file.parent, entry[1])
            needs, declared, portal = needed(skill), actions(text), {(m, p) for where, m, p in skill.calls if where == "portal"}
        except AccessError as err:
            wrong.append(str(err))
            continue
        all_needs[name] = needs
        shared = [agent for agent, has in adopted.items() if name in has]
        made = sorted({f"{m} {p}" for w, m, p in skill.calls if w == "github" and m != "GET"} | {n for k, n in skill.operations if k == "mutation"})
        if made and len(shared) > 1:
            wrong.append(f"{name}: its tools write to GitHub ({', '.join(made)}) and {' and '.join(shared)} adopt it, so each of them may do that; put such a tool in a skill of one agent")
        wanted = with_actions(text, github_actions(skill, rows))
        if write:
            to_write[file] = wanted
        elif wanted != text:
            stale.append(f"{name}: the GitHub actions in skill.yaml are not what its tools call and its agent does; raise its version and run python3 scripts/skill-access.py")
        allowed = permissions((file.parent / "fleet-skill.yaml").read_text(encoding="utf-8"))
        # Every GitHub App can read metadata, so no skill has to say so.
        short = [f"{k}: {v}" for k, v in sorted(needs.items()) if k != "metadata" and LEVEL.get(allowed.get(k, ""), 0) < LEVEL[v]]
        wrong += [f"{name}: its tools need {p}, which needs.access.github.permissions in fleet-skill.yaml does not declare" for p in short]
        wrong += [f"{name}: a tool calls {m} {p} in the portal, which skill.yaml does not declare" for m, p in sorted(portal - declared)]
        wrong += [f"{name}: a command calls {m} {p} in the portal, which skill.yaml does not declare" for m, p in sorted(commands - declared)]
        wrong += [f"{name}: skill.yaml declares {m} {p} in the portal, which nothing calls" for m, p in sorted(declared - portal - commands)]
        lines = [f"## {name}", ""]
        for title, found in (
            ("GitHub reads", [f"{m} {p}" for w, m, p in skill.calls if w == "github" and m == "GET"]),
            ("GitHub writes", [f"{m} {p}" for w, m, p in skill.calls if w == "github" and m != "GET"]),
            ("GraphQL queries", [n for k, n in skill.operations if k == "query"]),
            ("GraphQL mutations", [n for k, n in skill.operations if k == "mutation"]),
            ("Product Portal, tools", [f"{m} {p}" for m, p in portal]),
            ("Product Portal, commands", [f"{m} {p}" for m, p in commands]),
            ("Factory, for its own run", [f"{m} {p}" for w, m, p in skill.calls if w == "factory"]),
            ("GitHub permissions the tools need", [f"{k}: {v}" for k, v in needs.items()]),
            ("Declared beyond the tools", [f"{k}: {v}" for k, v in allowed.items() if LEVEL[v] > LEVEL.get(needs.get(k, ""), 0)]),
        ):
            if found:
                lines.append(f"- {title}: " + ", ".join(f"`{f}`" for f in sorted(found)))
        if len(lines) == 2:
            lines.append("Its tools ask nothing of GitHub, the portal or the factory.")
        out.append("\n".join(lines) + "\n")
    if wrong:
        return "", [*wrong, *stale]
    try:
        text, more = by_agent(root, all_needs)
        for file, wanted in to_write.items() if not more else ():
            file.write_text(wanted, encoding="utf-8")
        return "\n".join([*out, text]), stale + more
    except AccessError as err:
        return "", [*stale, str(err)]


def main(argv: list[str]) -> int:
    root = Path(next((a for a in argv if not a.startswith("--")), ROOT)).resolve()
    text, wrong = report(root, write="--check" not in argv)
    file = root / "skills" / OUT
    if "--check" not in argv and text:
        file.write_text(text, encoding="utf-8")
    elif not wrong and (not file.exists() or file.read_text(encoding="utf-8") != text):
        wrong.append(f"skills/{OUT} is out of date; run python3 scripts/skill-access.py")
    for line in wrong:
        print(line, file=sys.stderr)
    return 1 if wrong else 0


if __name__ == "__main__":
    gc.disable()  # one short run: collecting while the trees are built takes a fifth of its time and frees nothing
    sys.exit(main(sys.argv[1:]))
