"""The text of an epic and of a story, made from what Archie says about it. The model writes only content; the header, its order and
every value the tool knows are filled in here, and the checks of the Product Portal's Ready check are made before anything is
saved (portal/src/dor/validate.ts, portal/src/dor/frontend.ts). The two schemas are copies of process/templates."""
from __future__ import annotations

import json
import re
from pathlib import Path

from fleet_github import rec, records
from fleet_markers import is_int, one_line

HERE = Path(__file__).resolve().parent
OWN = "{{number}}"
LENSES = ("product", "design", "architecture", "security", "testability")
EPIC_FIELDS = ("title", "outcome", "success_measure", "scope", "why", "draft_architecture_check", "details")
STORY_FIELDS = ("key", "demo", "title", "goal", "layer", "api_contract", "size_hours", "scope", "after", "acceptance_criteria", "lenses", "ui", "ux", "notes", "replaces_sha256")
VAGUE = re.compile(r"\b(works?|properly|correctly|fast|quickly|user[- ]friendly|intuitive|robust|seamless(ly)?|etc\.?|as expected|appropriate(ly)?)\b", re.I | re.A)
MEASURE = re.compile(r"\d|\"[^\"]+\"|'[^']+'|\b(shows?|lists?|returns?|redirect(s|ed)?|displays?|rejects?|logs?|status|error|disabled|enabled|visible|hidden|created|deleted|sent)\b", re.I | re.A)
PLACEHOLDER = re.compile(r"<[^<>\"]+>")
AFTER = re.compile(r"(#\d+|[a-z0-9][a-z0-9-]*)( \(stubbed\))?")

#: What a new product that deploys needs from its first story on (process/definition-of-done.md). The tool adds these; Archie does not write them.
DEPLOY_CRITERIA = tuple({"given": given, "when": when, "then": then, "verify": "integration"} for given, when, then in (
    ("the default branch of the repo", "the Dockerfile at the root of the repo is built", "it builds the whole product, and its base image is pinned to an exact version"),
    ("the built image", "it is started", "the server listens on port 8080 on every address (0.0.0.0)"),
    ("the started server and its database", "GET /health is called",
     "it returns 200 with JSON where status is ok, sha is the value of BUILD_SHA and database is reachable; when the database does not answer it returns 503"),
    ("the variables DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD", "the product starts",
     "it connects to that database (port 5432 when DB_PORT is not set; DB_HOST can be a folder with a socket file) and the tables it needs are created"),
))

EPIC_EXAMPLE = {
    "outcome": "A guest can pay for a cart without making an account.", "success_measure": "Carts paid by guests are 20% of all paid carts a month after release.",
    "scope": {"in": ["Pay a cart as a guest"], "out": ["Returns"]}, "why": "Half of the carts are left at the account form.",
}
STORY_EXAMPLE = [
    {"key": "pay", "title": "Payments API for a guest's cart", "goal": "As a guest, I can have my cart charged so that I need no account.", "layer": "backend",
     "api_contract": {"role": "defines", "name": "POST /payments"}, "size_hours": 4, "scope": {"in": ["POST /payments"], "out": ["Refunds"]}, "after": [],
     "acceptance_criteria": [{"given": "a cart of 20 EUR", "when": "a guest posts it with a valid test payment", "then": "the API returns 201 and the order has status paid", "verify": "integration"}],
     "lenses": {"product": "The first demo needs it.", "design": "no user-facing change", "architecture": "New payments module and table; rolled back by a flag.", "security": "personal data: only the e-mail address is stored", "testability": "Integration test for each criterion."}},
    {"key": "pay-2", "title": "Pay form for guests", "goal": "As a guest, I can enter my payment so that I can finish my order.", "layer": "frontend",
     "api_contract": {"role": "consumes", "name": "POST /payments", "defined_by": "pay"}, "size_hours": 3, "scope": {"in": ["The pay form"], "out": []}, "after": ["pay"],
     "acceptance_criteria": [{"given": "a guest without an account", "when": "they open /pay", "then": "the page shows \"Pay now\"", "verify": "e2e"}, {"given": "a cart with one item", "when": "a guest sends the form", "then": "the page shows \"Order paid\" and the order number", "verify": "integration"}],
     "lenses": {"product": "It makes the demo visible.", "design": "One form; accessibility: labels and keyboard use.", "architecture": "Uses POST /payments.", "security": "none", "testability": "A test runs the page with data; Tessa does the browser check where it is deployed."}},
]


def guide() -> str:
    say = lambda v: json.dumps(v, ensure_ascii=False, indent=1)  # noqa: E731
    return (
        "# What you write for an epic and a story of a map from the Product Portal\n\n"
        "You give content only. The tools write the header, the sections, the numbers, the product, the repo, the map, the demo, the slice and the ids of the acceptance criteria, "
        "so do not write them. Nothing is saved when anything is missing or wrong, and the answer then names every problem at once. "
        "Do not use angle brackets in a value: the Ready check takes them for an empty place in the template.\n\n"
        f"`content` of plan_ops_save_epic (title and outcome come from the map when you leave them out; give draft_architecture_check when the fleet uses DRAFT; details is free text for whatever else Rev or the team asks for):\n\n```json\n{say(EPIC_EXAMPLE)}\n```\n\n"
        "`stories` of plan_ops_save_stories. The key is the id of the demo the story is for; a further story of the same demo is that id with -2, -3 and so on. "
        "after names the stories it needs, by key, or #number for one of another epic; add \" (stubbed)\" when a stub is enough. "
        "defined_by is the key of the story that defines the API. Every `then` names something a person or a test can see. A frontend story has one criterion with verify e2e or visual for what the page shows right after it is opened, without a click, a sign-in or special data: `when` has its path and `then` has in double quotes the words a person sees, because Tessa opens that path and looks for exactly those. What appears after an action or needs data has verify integration: the page's test proves it. The story also "
        "says accessibility in its design lens, and says in its testability lens that Tessa checks the page in a browser where it is deployed:\n\n"
        f"```json\n{say(STORY_EXAMPLE)}\n```\n")


# --- the checks -----------------------------------------------------------------------------------------------------

def _schema(kind: str) -> dict:
    return json.loads((HERE / f"{kind}.schema.json").read_text(encoding="utf-8"))


def _type(v) -> str:
    return "null" if v is None else "array" if isinstance(v, list) else "boolean" if isinstance(v, bool) else "integer" if is_int(v) else "number" if isinstance(v, float) else "string" if isinstance(v, str) else "object"


def against(schema: dict, v, at: str) -> list[str]:
    """The part of JSON Schema that the portal checks (portal/src/dor/jsonschema.ts)."""
    out, want = [], schema.get("type")
    if want and _type(v) != want and not (want == "number" and _type(v) == "integer"):
        return [f"{at}: must be of type {want}"]
    if "const" in schema and v != schema["const"]:
        out.append(f"{at}: must be {schema['const']}")
    if isinstance(schema.get("enum"), list) and v not in schema["enum"]:
        out.append(f"{at}: must be one of {', '.join(schema['enum'])}")
    if isinstance(v, str):
        if len(v) < schema.get("minLength", 0):
            out.append(f"{at}: is missing or shorter than {schema['minLength']} characters")
        if len(v) > schema.get("maxLength", len(v)):
            out.append(f"{at}: is longer than {schema['maxLength']} characters")
        if "pattern" in schema and not re.search(schema["pattern"], v):
            out.append(f"{at}: does not match {schema['pattern']}")
    if _type(v) in ("integer", "number"):
        if v < schema.get("minimum", v):
            out.append(f"{at}: is below {schema['minimum']}")
        if "exclusiveMinimum" in schema and v <= schema["exclusiveMinimum"]:
            out.append(f"{at}: must be more than {schema['exclusiveMinimum']}")
    if isinstance(v, list):
        if len(v) < schema.get("minItems", 0):
            out.append(f"{at}: needs at least {schema['minItems']}")
        for n, one in enumerate(v if schema.get("items") else ()):
            out += against(schema["items"], one, f"{at}[{n + 1}]")
    if isinstance(v, dict):
        out += [f"{at}.{k}: is missing" for k in schema.get("required", ()) if v.get(k) is None]
        for k, s in rec(schema.get("properties")).items():
            if v.get(k) is not None:
                out += against(s, v[k], f"{at}.{k}")
    return out


def _strings(v, at: str):
    if isinstance(v, str):
        yield at, v
    for k, one in v.items() if isinstance(v, dict) else enumerate(v, 1) if isinstance(v, list) else ():
        yield from _strings(one, f"{at}.{k}" if isinstance(v, dict) else f"{at}[{k}]")


def _common(header: dict, body: str, at: str) -> list[str]:
    out = [f"{where}: write \"{PLACEHOLDER.search(said).group(0)[:60]}\" without angle brackets" for where, said in _strings(header, at) if PLACEHOLDER.search(said)]
    if re.search(r"(?m)^#{1,2} ", body):
        out.append(f"{at}: the free text may not have a heading with # or ##; use ###")
    return out


def _layer(h: dict, at: str) -> list[str]:
    out, api, lens = [], rec(h.get("api_contract")), rec(h.get("lenses"))
    role, front = api.get("role"), h.get("layer") == "frontend"
    says = lambda name, what: re.search(what, str(lens.get(name) or ""), re.I | re.A)  # noqa: E731
    if role in ("defines", "consumes") and len(str(api.get("name") or "")) < 3:
        out.append(f"{at}.api_contract.name: is needed when role is {role}")
    if role == "consumes" and not api.get("defined_by"):
        out.append(f"{at}.api_contract.defined_by: is needed when role is consumes: the key of the story that defines it")
    if role == "defines" and front:
        out.append(f"{at}: a story that defines an API contract is backend; make the UI a story of its own")
    if front and not any(a.get("verify") in ("visual", "e2e", "manual") for a in records(h.get("acceptance_criteria"))):
        out.append(f"{at}.acceptance_criteria: a frontend story needs one with verify visual, e2e or manual")
    if front and not says("design", r"\b(accessib\w*|a11y|wcag|keyboard|screen reader)\b"):
        out.append(f"{at}.lenses.design: a frontend story names accessibility here")
    if front and not (says("testability", r"\b(preview|demo|deploy\w*)\b") and says("testability", r"\b(visual|browser|playwright|e2e|screenshot)\b")):
        out.append(f"{at}.lenses.testability: a frontend story names the visual or browser check here, and where it runs: where the product is deployed, or in the demo")
    return out


def story_problems(header: dict, body: str, at: str) -> list[str]:
    out = against(_schema("story"), header, at) + _common(header, body, at) + _layer(header, at)
    for n, ac in enumerate(records(header.get("acceptance_criteria")), 1):
        then = str(ac.get("then") or "")
        if VAGUE.search(then) and not MEASURE.search(VAGUE.sub("", then, count=1)):
            out.append(f"{at}.acceptance_criteria[{n}].then: is vague; name what a person or a test sees")
    return out


def epic_problems(header: dict, body: str) -> list[str]:
    scope = {"type": "object", "properties": {"scope": rec(rec(_schema("story")["properties"])["scope"])}}
    return against(_schema("epic"), header, "content") + against(scope, header, "content") + _common(header, body, "content")


def unknown(given: dict, fields, at: str) -> list[str]:
    return [f"{at}.{k}: is no field here; it has {', '.join(fields)}" for k in given if k not in fields]


# --- the text -------------------------------------------------------------------------------------------------------

def flat(v):
    """Every value on one line, so that it is one line of the header."""
    return one_line(v) if isinstance(v, str) else [flat(i) for i in v] if isinstance(v, list) else {k: flat(i) for k, i in v.items() if i is not None} if isinstance(v, dict) else v


def _yaml(v: dict, pad: str = "") -> list[str]:
    """Every value is JSON, which YAML reads the same way. {{number}} alone stands for a number."""
    say, out = lambda i: OWN if i == OWN else json.dumps(i, ensure_ascii=False), []  # noqa: E731
    for k, one in v.items():
        if isinstance(one, dict) and one:
            out += [f"{pad}{k}:", *_yaml(one, pad + "  ")]
        elif isinstance(one, list) and one and all(isinstance(i, dict) and i for i in one):
            out.append(f"{pad}{k}:")
            for i in one:
                first, *rest = _yaml(i, pad + "    ")
                out += [f"{pad}  - {first.lstrip()}", *rest]
        else:
            out.append(f"{pad}{k}: {say(one)}")
    return out


def _page(header: dict, body: list[str]) -> str:
    return "\n".join(["---", *_yaml(header), "---", "", *body]).rstrip() + "\n"


def _items(v) -> list[str]:
    return [f"- {i}" for i in v] if isinstance(v, list) and v else ["- none"]


def epic_header(said: dict, epic_map: dict, product: str, stories: list[str], version: int, number=OWN) -> dict:
    said, on_map = flat(said), flat(rec(epic_map.get("epic")))
    check = said.get("draft_architecture_check")
    return {"kind": "epic", "template": "epic-v1", "version": version, "number": number, "product": product, "title": said.get("title") or on_map.get("title") or "",
            "outcome": said.get("outcome") or on_map.get("outcome") or "", "success_measure": said.get("success_measure") or "", "scope": said.get("scope"), "stories": stories,
            "epic_map": f"docs/epic-maps/epic-{number}.json", **({"draft_architecture_check": check} if check is not None else {}), "lenses": {"product": said.get("why") or ""}, "signatures": []}


def epic_text(h: dict, titles: dict[str, str], details: str) -> str:
    return _page(h, [
        f"# Epic: {h['title']}", "", f"**Outcome:** {h['outcome']}", f"**Success measure:** {h['success_measure']}", *(["", details.strip()] if details.strip() else []),
        "", "## Epic map", "", "The team approved the map in the Product Portal. Flo saves it as the file named in `epic_map`.",
        "", "## Stories", story_lines(h["stories"], titles),
        "", "## Status", "", "**Done:** the map is approved.", "**Next:** its stories are written, Rev reviews this text, and the stories start.", "**Branch:** none",
        "", "## Out of scope", *_items(rec(h["scope"]).get("out")), "", f"## Signatures (epic version {h['version']})", "", "None are needed: the team approved the map."])


def story_lines(refs: list[str], titles: dict[str, str]) -> str:
    return "\n".join(f"- {r} {titles.get(r, '')}".rstrip() for r in refs) or "None yet."


def story_header(said: dict, place: dict, numbers: dict[str, int], version: int) -> dict:
    """`place`: repo, epic, product, map, demo and slice. `numbers`: the issue of each key."""
    said = flat(said)
    ref = lambda one: one if one.startswith("#") else f"#{numbers[one]}"  # noqa: E731
    needs = []
    for one in said.get("after") or []:
        name, stubbed = AFTER.fullmatch(one).groups()
        needs.append(ref(name) + (stubbed or ""))
    api = said.get("api_contract")
    if isinstance(api, dict) and api.get("defined_by"):
        api = {**api, "defined_by": ref(api["defined_by"])}
        if not any(n.split(" ")[0] == api["defined_by"] for n in needs):
            needs.append(api["defined_by"])
    criteria = said.get("acceptance_criteria")
    if isinstance(criteria, list):
        criteria = [{"id": f"AC{n}", **{k: v for k, v in one.items() if k != "id"}} if isinstance(one, dict) else one for n, one in enumerate(criteria, 1)]
    return {"kind": "story", "template": "story-v1", "version": version, "ref": f"#{OWN}", "epic": f"#{place['epic']}", "slice": place["slice"], "map": place["map"], "demo": place["demo"],
            "layer": said.get("layer"), "api_contract": api, "product": place["product"], "repos": [place["repo"]], "title": said.get("title") or "", "goal": said.get("goal") or "",
            "size_hours": said.get("size_hours"), "scope": said.get("scope"), "dependencies": list(dict.fromkeys(needs)), "acceptance_criteria": criteria,
            "lenses": said.get("lenses"), **{k: said[k] for k in ("ui", "ux") if k in said}, "signatures": []}


def story_text(h: dict, notes: str) -> str:
    return _page(h, [
        f"# Story: {h['title']}", "", f"**Goal:** {h['goal']}", "", "## Acceptance criteria", "",
        *(f"- **{a['id']}.** Given {a['given']}, when {a['when']}, then {a['then']}. *(verify: {a['verify']})*" for a in h["acceptance_criteria"]),
        "", "## Notes", "", notes.strip() or "None.", "", "## Status", "", "**Done:** nothing yet.", "**Next:** Cody builds it once it is Ready.", "**Branch:** none",
        "", f"## Signatures (story version {h['version']})", "", "None are needed: the team approved the map."])


# --- a text that is there -------------------------------------------------------------------------------------------

def version_of(said: str) -> int:
    found = re.search(r"(?m)^version: (\d+)\s*$", said)
    return int(found.group(1)) if found else 0


def demo_of(said: str) -> str:
    found = re.search(r"(?m)^demo: [\"']?([a-z][a-z0-9-]*)[\"']?\s*$", said)
    return found.group(1) if found else ""


def listed(said: str) -> list[str] | None:
    """The stories in the header of an epic these tools wrote. None for another text."""
    top = said.replace("\r\n", "\n")
    head = top[4:].partition("\n---\n")[0] if top.startswith("---\n") else ""
    names = set(re.findall(r"(?m)^([a-z_]+):", head))
    found = re.search(r"(?m)^stories: (\[.*\])\s*$", head)
    if not found or not set(_schema("epic")["required"]) <= names:
        return None
    try:
        refs = json.loads(found.group(1))
    except ValueError:
        return None
    return [r for r in refs if isinstance(r, str)]


def with_stories(said: str, refs: list[str], titles: dict[str, str]) -> str:
    """The epic's text with these stories in its header and its list, and the rest as it was."""
    said = said.replace("\r\n", "\n")
    said = re.sub(r"(?m)^stories: \[.*\]\s*?$", lambda _: f"stories: {json.dumps(refs)}", said, count=1)
    return re.sub(r"(?ms)^## Stories\n.*?(?=^## |^<!-- |\Z)", lambda _: f"## Stories\n{story_lines(refs, titles)}\n\n", said, count=1)
