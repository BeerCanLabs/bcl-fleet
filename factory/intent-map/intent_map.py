"""Factory entry for the intent-map skill (BeerCanLabs/intent-map, vendored unchanged beside this file).

The factory loads a skill's tools from `tools()`. These tools give the agent the skill's instructions (SKILL.md and
references/) and run the skill's own validate, derive, convert and render code on a map passed as JSON, so the agent
needs no shell and no files. Nothing here calls an outside service.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from core.convert import normalize_epic_map  # noqa: E402
from core.derive import derive_epic_schedule, derive_initiative_layers  # noqa: E402
from core.titles import title_findings  # noqa: E402
from core.validate import check_map  # noqa: E402
from render.html import render_html  # noqa: E402
from render.svg import render_svg  # noqa: E402

REFERENCES = sorted(p.stem for p in (HERE / "references").glob("*.md"))
# The factory cuts a tool's answer at 20,000 characters without saying so.
MAX_RESULT = 19_500
# What an agent reads before it writes a map. visual-spec is for the renderer, and a cold read needs another reader.
TO_READ = ["SKILL.md", "data-contract", "breakdown-rules", "classification", "lanes-phases-initiatives"]
START = """# Start here

Your steps are few. Read all parts in one step, write the whole map, validate it once, correct every error together, then answer.
Most maps that fail do so for these:
- `"approval": {"required": true, "state": "proposed"}` is in every new epic map.
- `phases` has one entry, with `phase` and `working`, for every phase number that a demo has.
- `edges` has an entry for every demo that needs another one. A demo is at least one phase after each demo it needs.
- Every demo has all the fields of the demos below.
- The epic's title starts with a verb, is in sentence case, has at most 7 words and 50 characters, and lists nothing.

A complete map that is valid. Take its form, not its content, and leave out what your map does not need:

"""


def _pieces(text: str, most: int) -> list[str]:
    """The text in pieces of at most `most` characters, cut before a heading where one is near enough, else at a line's end."""
    out = []
    while len(text) > most:
        at = max(text.rfind("\n## ", 1, most), text.rfind("\n### ", 1, most))
        if at < most // 2:
            at = text.rfind("\n", 1, most)
        if at <= 0:
            at = most
        out.append(text[:at])
        text = text[at:]
    return [*out, text]


def _example() -> dict:
    """The skill's own complete example, as it is before anyone approved it."""
    data = json.loads((HERE / "examples" / "complete-handoff.json").read_text(encoding="utf-8"))
    data.pop("cold_read", None)
    return {**data, "version": 1, "approval": {"required": True, "state": "proposed"}}


def _parts() -> list[str]:
    """The start and everything in TO_READ, in as few answers as fit. A short file goes where there is room."""
    parts: list[str] = [START + json.dumps(_example(), ensure_ascii=False, separators=(",", ":"))]
    room = MAX_RESULT - 500  # for the line that heads each part
    for name in TO_READ:
        path = HERE / "SKILL.md" if name == "SKILL.md" else HERE / "references" / f"{name}.md"
        if not path.is_file():
            continue
        for piece in _pieces(f"# File: {name}\n\n" + path.read_text(encoding="utf-8"), room):
            at = next((n for n, part in enumerate(parts) if len(part) + len(piece) + 2 <= room), None)
            if at is None:
                parts.append(piece)
            else:
                parts[at] += "\n\n" + piece
    return parts


PARTS = _parts()


def _map_of(arguments: dict) -> dict:
    raw = arguments.get("map")
    if isinstance(raw, str):
        raw = json.loads(raw)
    if not isinstance(raw, dict):
        raise ValueError("'map' must be the map as a JSON object (or a JSON string)")
    return raw


def _out(value) -> str:
    text = value if isinstance(value, str) else json.dumps(value, indent=2)
    if len(text) > MAX_RESULT and not isinstance(value, str):
        text = json.dumps(value, separators=(",", ":"))
    if len(text) > MAX_RESULT:
        return f"The result has {len(text)} characters, and a tool's answer holds {MAX_RESULT}, so it is left out."
    return text


def _findings(found: list, room: int = MAX_RESULT // 3) -> list[str]:
    """The findings that fit, each at a readable length, and how many more there are."""
    out: list[str] = []
    for item in found:
        text = str(item)
        text = text if len(text) <= 600 else text[:600] + " ..."
        room -= len(json.dumps(text)) + 8
        if room < 0:
            return [*out, f"and {len(found) - len(out)} more"]
        out.append(text)
    return out


def _check(data: dict) -> dict:
    """check_map, except that the title of a map the team already approved is only warned of: it may be older than the rule for
    titles, and a shorter one would make it another map. The portal holds a map to the rule unless it says what was approved."""
    res = check_map(data)
    approval = data.get("approval")
    if not (isinstance(approval, dict) and approval.get("state") == "approved"):
        return res
    titles = {message for message, _ in title_findings(data)}
    errors = [error for error in res["errors"] if error not in titles]
    kept = [f"{error} (approved already: leave the title as it is)" for error in res["errors"] if error in titles]
    return {**res, "ok": not errors, "errors": errors, "warnings": [*res.get("warnings", []), *kept]}


def instructions(arguments: dict, context: dict) -> str:
    ref = arguments.get("reference")
    if ref:
        if ref not in REFERENCES:
            return f"Unknown reference {ref!r}. Choose one of: {', '.join(REFERENCES)}."
        return _out((HERE / "references" / f"{ref}.md").read_text(encoding="utf-8"))
    try:
        part = int(arguments.get("part") or 1)
    except (TypeError, ValueError, OverflowError):
        part = 0
    if not 1 <= part <= len(PARTS):
        return f"There is no such part. The instructions have parts 1 to {len(PARTS)}."
    others = [str(n) for n in range(1, len(PARTS) + 1) if n != part]
    head = f"Part {part} of {len(PARTS)} of the instructions."
    if others:
        head += f" Read parts {', '.join(others)} too, all in one step: one call for each, side by side."
    return f"{head}\n\n{PARTS[part - 1]}"


def validate(arguments: dict, context: dict) -> str:
    try:
        res = _check(_map_of(arguments))
    except (ValueError, json.JSONDecodeError) as exc:
        return json.dumps({"ok": False, "errors": _findings([exc]), "warnings": []})
    return json.dumps({"ok": res["ok"], "errors": _findings(res["errors"]), "warnings": _findings(res.get("warnings", []))}, indent=2)


def derive(arguments: dict, context: dict) -> str:
    try:
        raw = _map_of(arguments)
        if raw.get("kind") == "initiative-map":
            return _out(derive_initiative_layers(raw))
        norm, _ = normalize_epic_map(raw)
        return _out(derive_epic_schedule(norm))
    except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        return json.dumps({"ok": False, "errors": _findings([exc])})


def convert(arguments: dict, context: dict) -> str:
    try:
        raw = _map_of(arguments)
        if raw.get("kind") == "initiative-map":
            return json.dumps({"ok": False, "errors": ["conversion applies to epic-map v1/v2, not an initiative map"]})
        out, _ = normalize_epic_map(raw)
        return _out(out)
    except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        return json.dumps({"ok": False, "errors": _findings([exc])})


def render(arguments: dict, context: dict) -> str:
    try:
        raw = _map_of(arguments)
    except (ValueError, json.JSONDecodeError) as exc:
        return f"Refusing to render: {exc}"
    res = _check(raw)
    if not res["ok"]:
        return "Refusing to render an invalid map:\n" + "\n".join(f"  - {e}" for e in _findings(res["errors"]))
    if "view" not in res:
        return "Not rendered: the approved map has a title that is over the limit for a new one."
    theme = str(arguments.get("theme") or "default")
    try:
        if arguments.get("format") == "svg":
            return _out(render_svg(res["view"], theme=theme))
        return _out(render_html(res["view"], theme=theme))
    except (ValueError, FileNotFoundError) as exc:
        return f"Error: {exc}"


MAP_PARAM = {
    "type": "object",
    "properties": {"map": {"type": "string", "description": "The epic map or initiative map, as JSON text."}},
    "required": ["map"],
}


def tools() -> list[dict]:
    return [
        {
            "name": "intent_map_instructions",
            "description": (
                "Returns the intent map skill instructions: how to turn a PRD into an intent map, either an epic map for one "
                f"epic or an initiative map with its epic maps. They have {len(PARTS)} parts, with the data format and the "
                f"references in them. Before you write an intent map, read all of them in ONE step: {len(PARTS)} calls side by "
                f"side, part=1 to part={len(PARTS)}. Your steps are few. reference=<name> gives one reference file alone."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "part": {"type": "integer", "description": f"1 to {len(PARTS)}"},
                    "reference": {"type": "string", "enum": REFERENCES},
                },
            },
            "handler": instructions,
        },
        {
            "name": "intent_map_validate",
            "description": (
                "Validates an epic map or initiative map with the intent map skill's checker. Returns ok, errors and warnings. "
                "It names the errors together: correct all of them before you call it again."
            ),
            "parameters": MAP_PARAM,
            "handler": validate,
        },
        {
            "name": "intent_map_derive",
            "description": "Derives the front-loaded phases and phase-ordered demo numbers of an epic map, or the layers of an initiative map.",
            "parameters": MAP_PARAM,
            "handler": derive,
        },
        {
            "name": "intent_map_convert",
            "description": "Converts an epic-map v1 or v2 to epic-map-v3 JSON.",
            "parameters": MAP_PARAM,
            "handler": convert,
        },
        {
            "name": "intent_map_render",
            "description": (
                "Tries to render a map to self-contained HTML (default) or SVG. Most are too large for a tool's answer and are left "
                "out. The Product Portal draws every map itself, so a map for the portal needs no call to this."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    **MAP_PARAM["properties"],
                    "format": {"type": "string", "enum": ["html", "svg"]},
                    "theme": {"type": "string", "description": "default, paper or dark"},
                },
                "required": ["map"],
            },
            "handler": render,
        },
    ]
