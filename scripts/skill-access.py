#!/usr/bin/env python3
"""Lists what each fleet skill's tools ask of GitHub, the Product Portal and the factory, and compares it with what the
skill declares. The list is read from the code, so a new call cannot go unseen.

    python3 scripts/skill-access.py            writes skills/ACCESS.md
    python3 scripts/skill-access.py --check    fails when it is out of date, or when a skill declares too little or too much

GitHub calls are compared with needs.access.github.permissions in fleet-skill.yaml, calls to the Product Portal with
actions in skill.yaml. GitHub calls are deliberately not in skill.yaml: see the text in ACCESS.md.
"""
from __future__ import annotations

import ast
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
SENDERS = {("fleet_github.py", "_request"), ("fleet_portal.py", "call"), ("onboard_product.py", "_request"), ("jurors.py", "_factory"), ("open_checked.py", "_write")}
#: Functions that pass a method and path on to those. Their callers are read instead of them.
PASS_ON = {("open_checked.py", "_send"), ("stories.py", "_ask"), ("triage.py", "_ask"), ("portal_record.py", "_portal"), ("onboard_product.py", "_graphql")}
#: Senders that reach the factory's own API for the agent's run, which needs no declaration.
FACTORY = ("_factory",)
#: The commands an agent runs besides its tools, and which skill holds the grant for their portal calls.
COMMANDS = {"aws-deploy": "thanos/src", "cloud-deploy": "thanos/src", "qa": "qa/src"}
COMMAND_CALL = re.compile(r"\b(?:send|callPortal(?:<[^(]*>)?)\('(GET|POST|PUT|PATCH|DELETE)', (?:portalPath\(\w+, |[\w.]+, )?([`'])(.*?)\2")

#: What an agent's work needs and the minimum of its GitHub App does not hold, with what that means. Only the owner may give an
#: app more, so these are shown in ACCESS.md and nothing is changed here. A new one fails.
KNOWN_GAPS = {
    ("rev", "issues: read"): "reads the story and the epic it reviews",
    ("rev", "issues: write"): "posts the round report on an epic",
    ("cody", "issues: write"): "writes the rethink note on the story",
    ("cody", "checks: read"): "only for the merge gate of board-ops, which is Flo's to call",
    ("cody", "statuses: read"): "only for the merge gate of board-ops, which is Flo's to call",
    ("archie", "pull_requests: read"): "only when rules_check_change is given a pull request; Archie opens none",
}

LEVEL = {"read": 1, "write": 2}
#: The GitHub App permission each call needs, first match first. A path no line knows is an error.
NEEDS = [
    (r"(POST) /orgs/\{\}/repos|POST /repos/\{\}/generate|POST /repos/\{\}/rulesets|PUT /repos/\{\}/topics", {"administration": "write"}),
    (r"PUT /repos/\{\}/contents/\.github/workflows/.*", {"contents": "write", "workflows": "write"}),
    (r"PUT /repos/\{\}/contents/.*", {"contents": "write"}),
    (r"GET /repos/\{\}/(contents/.*|compare/.*|commits|branches/\{\})", {"contents": "read"}),
    (r"GET /repos/\{\}/commits/\{\}/check-runs", {"checks": "read"}),
    (r"GET /repos/\{\}/commits/\{\}/status", {"statuses": "read"}),
    (r"GET /repos/\{\}/pulls(/.*)?", {"pull_requests": "read"}),
    (r"(POST|PATCH) /repos/\{\}/pulls(/\{\})?", {"pull_requests": "write"}),
    (r"GET /repos/\{\}/issues/.*", {"issues": "read"}),
    (r"GET /repos/\{\}(/rules/branches/\{\}|/collaborators/\{\}/permission)?", {"metadata": "read"}),
]
#: The same for the named GraphQL operations.
GRAPHQL = {
    "repository.issues": {"issues": "read"}, "repository.projectsV2": {"organization_projects": "read"},
    "organization.id": {"metadata": "read"}, "organization.projectV2": {"organization_projects": "read"},
    "organization.projectsV2": {"organization_projects": "read"}, "node.ProjectV2": {"organization_projects": "read"},
    "createProjectV2": {"organization_projects": "write"}, "copyProjectV2": {"organization_projects": "write"},
    "linkProjectV2ToRepository": {"organization_projects": "write"}, "updateProjectV2Field": {"organization_projects": "write"},
    "markPullRequestReadyForReview": {"pull_requests": "write", "contents": "write"},
    "convertPullRequestToDraft": {"pull_requests": "write", "contents": "write"},
}


class AccessError(Exception):
    pass


class Skill:
    """The Python modules of one skill, and what the functions its tools can reach ask for."""

    def __init__(self, folder: Path, entry: str):
        self.folder, self.modules, self.functions, self.constants = folder, {}, {}, {}
        for file in sorted(folder.glob("*.py")):
            tree = ast.parse(file.read_text(encoding="utf-8"), str(file))
            self.modules[file.name] = tree
            for node in tree.body:
                if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
                    self.functions.setdefault(node.name, []).append((file.name, node))
                elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                    self.constants.setdefault(node.targets[0].id, []).append((file.name, node.value))
        self.entry = f"{entry}.py"
        self.calls: set[tuple[str, str, str]] = set()  # where, method, path
        self.operations: set[tuple[str, str]] = set()  # kind, name
        self._walk()

    def _walk(self) -> None:
        # The entry module's own statements name its tools; from there, every function or constant a reached one mentions.
        waiting = [(self.entry, n) for n in self.modules[self.entry].body if not isinstance(n, (ast.FunctionDef, ast.ClassDef, ast.Import, ast.ImportFrom))]
        waiting += [found for name in ("list_tools", "tools", "get_tools", "run") for found in self.functions.get(name, []) if found[0] == self.entry]
        seen: set[int] = set()
        while waiting:
            file, node = waiting.pop()
            if id(node) in seen:
                continue
            seen.add(id(node))
            self._read(file, node)
            for part in ast.walk(node):
                name = part.id if isinstance(part, ast.Name) else part.attr if isinstance(part, ast.Attribute) else None
                if name in self.functions or name in self.constants:
                    waiting += self.functions.get(name, []) + self.constants.get(name, [])

    def _read(self, file: str, node: ast.AST) -> None:
        name = getattr(node, "name", None)
        if (file, name) in SENDERS or (file == "fleet_github.py" and name in READS) or (file, name) in PASS_ON:
            return
        for part in ast.walk(node):
            if isinstance(part, ast.Attribute) and part.attr in ("Request", "urlopen", "build_opener"):
                raise AccessError(f"{self.folder.name}/{file}:{part.lineno}: sends a request of its own; send it through one of the functions in SENDERS (scripts/skill-access.py)")
            if not isinstance(part, ast.Call):
                continue
            called = part.func.id if isinstance(part.func, ast.Name) else part.func.attr if isinstance(part.func, ast.Attribute) else ""
            at = next((i for i, a in enumerate(part.args) if self._verb(a)), None)
            sender = (called in {n for _, n in SENDERS}) or (file, called) in PASS_ON
            if isinstance(part.func, ast.Name) and called in READS and part.args:
                self._add(file, part, node, called, "GET", part.args[0])
            elif called == "_graphql":
                self._graphql(file, part, node, part.args[1])
            elif sender and at is not None:
                self._add(file, part, node, called, part.args[at].value, part.args[at + 1], part)
            elif sender and (called != "_portal" or any(getattr(a, "attr", getattr(a, "id", "")) == "call" for a in part.args)):
                raise AccessError(f"{self.folder.name}/{file}:{part.lineno}: the method of this request is not written out")

    @staticmethod
    def _verb(node: ast.AST) -> bool:
        return isinstance(node, ast.Constant) and node.value in VERBS

    def _add(self, file, part, scope, called, method, path, whole=None) -> None:
        for text in self._texts(path, scope):
            text = re.sub(r"\{[^{}]*\}", "{}", text.split("?")[0])
            text = re.sub(r"(\{\})+", "{}", text)
            if text == "/graphql":
                query = next((v for a in whole.args if isinstance(a, ast.Dict) for k, v in zip(a.keys, a.values) if getattr(k, "value", None) == "query"), None)
                self._graphql(file, part, scope, query)
                continue
            # A variable can hold owner and name in one ("acme/web"), or the two in turn.
            text = re.sub(r"^/repos/\{\}/\{\}$", "/repos/{}", text)
            if not text.startswith("/"):
                raise AccessError(f"{self.folder.name}/{file}:{part.lineno}: the path of this request cannot be read from the code: {text}")
            where = "factory" if called in FACTORY else "portal" if text.startswith("/api/") else "github"
            self.calls.add((where, method, text))

    def _graphql(self, file, part, scope, query) -> None:
        for text in self._texts(query, scope) if query is not None else []:
            kind = "mutation" if text.startswith("mutation") else "query"
            body = text[text.index("{") + 1:].lstrip()
            root = re.match(r"\w+", body)
            if not text.startswith(("mutation", "query")) or not root:
                raise AccessError(f"{self.folder.name}/{file}:{part.lineno}: the GraphQL operation cannot be read from the code: {text[:80]}")
            names = [root[0]] if kind == "mutation" else [f"{root[0]}.{field}" for field in _asked(body[root.end():])]
            for name in names:
                if name not in GRAPHQL:
                    raise AccessError(f"{self.folder.name}/{file}:{part.lineno}: GraphQL operation {name} has no permission in scripts/skill-access.py")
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
            parts = [again(v.value) if isinstance(v, ast.FormattedValue) else [str(v.value)] for v in node.values]
            return ["".join(p) for p in itertools.product(*parts)]
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            return [a + b for a in again(node.left) for b in again(node.right)]
        if isinstance(node, ast.IfExp):
            return again(node.body) + again(node.orelse)
        if isinstance(node, ast.Lambda):
            return again(node.body)
        if isinstance(node, ast.Name):
            given = [n.value for n in ast.walk(scope) if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == node.id for t in n.targets)]
            for n in ast.walk(scope):
                for t in n.targets if isinstance(n, ast.Assign) and isinstance(n.value, ast.Tuple) else []:
                    given += [v for one, v in zip(t.elts, n.value.elts) if isinstance(one, ast.Name) and one.id == node.id] if isinstance(t, ast.Tuple) else []
            args = getattr(scope, "args", None)
            known = given or ([] if args and any(a.arg == node.id for a in args.args) else [v for _, v in self.constants.get(node.id, [])])
            found = [t for v in known for t in again(v)]
            return list(dict.fromkeys(found)) or ["{}"]
        return ["{}"]


def _asked(text: str) -> list[str]:
    """The fields right under a query's first object: "(owner:$o){id projectsV2(first:50){nodes{id}}}" asks for projectsV2.
    A plain field such as id counts only when nothing else is asked."""
    depth, brackets, found, plain = 0, 0, [], []
    for m in re.finditer(r"\.\.\. on (\w+)|(\w+)(?=\s*(?:\([^)]*\))?\s*(\{)?)|[{}()]", text):
        mark = m[0]
        brackets += (mark == "(") - (mark == ")")
        if brackets:
            continue
        depth += (mark == "{") - (mark == "}")
        if depth == 1 and (m[1] or m[2]):
            (found if m[1] or m[3] else plain).append(m[1] or m[2])
        if depth == 0 and mark == "}":
            break
    return found or plain


def needed(skill: Skill) -> dict[str, str]:
    found: dict[str, str] = {}
    for where, method, path in skill.calls:
        if where != "github":
            continue
        rule = next((need for pattern, need in NEEDS if re.fullmatch(pattern, f"{method} {path}")), None)
        if rule is None:
            raise AccessError(f"{skill.folder.name}: {method} {path} has no permission in scripts/skill-access.py")
        _join(found, rule)
    for _, name in skill.operations:
        _join(found, GRAPHQL[name])
    return found


def _join(found: dict[str, str], more: dict[str, str]) -> None:
    for name, level in more.items():
        if LEVEL[level] > LEVEL.get(found.get(name, ""), 0):
            found[name] = level


def permissions(text: str) -> dict[str, str]:
    m = re.search(r"^    github: \{ permissions: \{ (.*?) \} \}", text, re.M)
    return dict(p.split(": ") for p in m[1].split(", ")) if m else {}


def actions(text: str) -> set[tuple[str, str]]:
    """Method and path of each action skill.yaml declares, with {} for each value in a path."""
    found = re.findall(r"^  - id: \S+\n    route: (\S+)\n    method: (\S+)\n    path: (\S+)$", text, re.M)
    if len(found) != len(re.findall(r"^  - id:", text, re.M)):
        raise AccessError("an action in skill.yaml is not written as id, route, method, path")
    return {(method, re.sub(r"\{[^{}]*\}", "{}", path)) for route, method, path in found if route == "addon:fleet"}


def by_command(root: Path, skill: str) -> set[tuple[str, str]]:
    found = set()
    for file in sorted((root / COMMANDS[skill]).glob("**/*.ts")) if skill in COMMANDS else []:
        for method, _, path in COMMAND_CALL.findall(file.read_text(encoding="utf-8")):
            path = re.sub(r"\$\{[^{}]*\}", "{}", path)
            found.add((method, path if path.startswith("/") else f"/api/agent/products/{{}}/{path}"))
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


def agent_writes(root: Path) -> list[list[str]]:
    lines = [n for n in (root / "skills/agent-writes.txt").read_text(encoding="utf-8").splitlines() if n.strip() and not n.startswith("#")]
    rows = [[part.strip() for part in line.split(" | ")] for line in lines]
    for row in rows:
        if len(row) != 5 or not re.fullmatch(r"\w+: write", row[2]) or not (root / row[4]).is_file():
            raise AccessError(f"skills/agent-writes.txt: {' | '.join(row)}: wants agent | call | permission: write | what for | an existing file")
    return rows


def by_agent(root: Path, needs: dict[str, dict[str, str]]) -> tuple[str, list[str]]:
    minimum, adopted, rows, out, wrong = apps(root), roles(root), agent_writes(root), [AGENTS_INTRO], []
    if len(adopted) != 6 or not all(adopted.values()):
        raise AccessError("the agents and their skills cannot be read from installer/src/definition.ts")
    gaps = set()
    for agent, skills in adopted.items():
        own = [r for r in rows if r[0] == agent]
        wants = {(n, level) for skill in skills for n, level in needs.get(skill, {}).items()} | {tuple(r[2].split(": ")) for r in own}
        if agent == "flow":
            wants.discard(("administration", "write"))  # held only while a repo is set up
        lacks = sorted(f"{n}: {level}" for n, level in wants if LEVEL.get(minimum[agent].get(n, ""), 0) < LEVEL[level])
        gaps |= {(agent, g) for g in lacks}
        out.append(f"### {agent}\n\n" + "\n".join(f"- `{call}` ({permission}): {what} ([{source.split('/')[-1]}](../{source}))" for _, call, permission, what, source in own)
                   + (f"\n- **The minimum of its GitHub App lacks:** {'; '.join(f'`{g}` ({KNOWN_GAPS.get((agent, g), "new")})' for g in lacks)}" if lacks else "") + "\n")
    wrong += [f"{a}: its work needs {g}, which the minimum of its GitHub App (portal/src/github/identities.ts) does not hold" for a, g in sorted(gaps - KNOWN_GAPS.keys())]
    wrong += [f"{a}: {g} is no longer missing; take it out of KNOWN_GAPS (scripts/skill-access.py)" for a, g in sorted(KNOWN_GAPS.keys() - gaps)]
    wrong += [f"skills/agent-writes.txt: no agent {r[0]}" for r in rows if r[0] not in adopted]
    return "\n".join(out), wrong


AGENTS_INTRO = """## What agents write without a tool

From `skills/agent-writes.txt`, kept by hand from the agents' instructions. With the tools' writes above, this is what would
have to be declared before a factory may refuse undeclared GitHub writes. "Lacks" compares all of an agent's work, tools
included, with the least its GitHub App is created with. An app can hold more.
"""

INTRO = """# What the fleet's skills ask for

Written by `python3 scripts/skill-access.py` from the code of each skill's tools. Do not edit by hand. CI fails when it is
out of date, when a tool needs a GitHub permission its `fleet-skill.yaml` does not declare, and when the portal actions in
its `skill.yaml` are not exactly the calls its tools and commands make.

`{}` stands for a value. Every GraphQL call is `POST /graphql`; its operations are listed by name.

**GitHub calls are listed here and not as actions in `skill.yaml`, on purpose.** On a factory that enforces declared
actions, the first GitHub action any skill of an agent declares makes the factory refuse all other GitHub writes of that
agent. Agents also write to GitHub without a tool (comments, labels, card moves, merges), so a list of only the tools'
writes would stop them. "Declared beyond the tools" names the permissions for that work.
"""


def report(root: Path) -> tuple[str, list[str]]:
    out, wrong, all_needs = [INTRO], [], {}
    for file in sorted((root / "skills").glob("*/skill.yaml")):
        text = file.read_text(encoding="utf-8")
        entry = re.search(r"^entry: (\w+)$", text, re.M)
        if not entry:
            continue  # described in the fleet's own format only: not a package, so it has no tools
        name = file.parent.name
        try:
            skill = Skill(file.parent, entry[1])
            needs, declared, portal = needed(skill), actions(text), {(m, p) for where, m, p in skill.calls if where == "portal"}
        except AccessError as err:
            wrong.append(str(err))
            continue
        all_needs[name] = needs
        allowed = permissions((file.parent / "fleet-skill.yaml").read_text(encoding="utf-8"))
        # Every GitHub App can read metadata, so no skill has to say so.
        short = [f"{k}: {v}" for k, v in sorted(needs.items()) if k != "metadata" and LEVEL.get(allowed.get(k, ""), 0) < LEVEL[v]]
        wrong += [f"{name}: its tools need {p}, which needs.access.github.permissions in fleet-skill.yaml does not declare" for p in short]
        commands = by_command(root, name)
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
    try:
        text, more = by_agent(root, all_needs)
        return "\n".join([*out, text]), wrong + more
    except AccessError as err:
        return "\n".join(out), [*wrong, str(err)]


def main(argv: list[str]) -> int:
    root = Path(next((a for a in argv if not a.startswith("--")), ROOT)).resolve()
    text, wrong = report(root)
    file = root / "skills" / OUT
    if "--check" not in argv:
        file.write_text(text, encoding="utf-8")
    elif not wrong and (not file.exists() or file.read_text(encoding="utf-8") != text):
        wrong.append(f"skills/{OUT} is out of date; run python3 scripts/skill-access.py")
    for line in wrong:
        print(line, file=sys.stderr)
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
