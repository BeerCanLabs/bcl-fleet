"""Factory entry for the intent-map skill (BeerCanLabs/intent-map, vendored unchanged under vendor/intent-map).

The factory loads a skill's tools from `tools()`. These tools give the agent the skill's instructions (SKILL.md and
references/) and run the skill's own validate, derive, convert and render code on a map passed as JSON, so the agent
needs no shell and no files. Nothing here calls an outside service.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# The skill is vendored unchanged under vendor/intent-map, the folder the factory check treats as vendored code.
VENDORED = HERE / "vendor" / "intent-map"
if VENDORED.is_dir():
    HERE = VENDORED
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from core.convert import normalize_epic_map  # noqa: E402
from core.derive import derive_epic_schedule, derive_initiative_layers  # noqa: E402
from core.validate import check_map  # noqa: E402
from render.html import render_html  # noqa: E402
from render.svg import render_svg  # noqa: E402

REFERENCES = ["breakdown-rules", "classification", "data-contract", "lanes-phases-initiatives", "visual-spec"]
MAX_RESULT = 200_000


def _map_of(arguments: dict) -> dict:
    raw = arguments.get("map")
    if isinstance(raw, str):
        raw = json.loads(raw)
    if not isinstance(raw, dict):
        raise ValueError("'map' must be the map as a JSON object (or a JSON string)")
    return raw


def _out(value) -> str:
    text = value if isinstance(value, str) else json.dumps(value, indent=2)
    if len(text) > MAX_RESULT:
        return text[:MAX_RESULT] + "\n[truncated]"
    return text


def instructions(arguments: dict, context: dict) -> str:
    ref = arguments.get("reference")
    if ref:
        if ref not in REFERENCES:
            return f"Unknown reference {ref!r}. Choose one of: {', '.join(REFERENCES)}."
        return (HERE / "references" / f"{ref}.md").read_text(encoding="utf-8")
    text = (HERE / "SKILL.md").read_text(encoding="utf-8")
    return text + "\n\nReferences (pass reference=<name>): " + ", ".join(REFERENCES) + "\n"


def validate(arguments: dict, context: dict) -> str:
    try:
        res = check_map(_map_of(arguments))
    except (ValueError, json.JSONDecodeError) as exc:
        return json.dumps({"ok": False, "errors": [str(exc)], "warnings": []})
    return json.dumps({"ok": res["ok"], "errors": res["errors"], "warnings": res.get("warnings", [])}, indent=2)


def derive(arguments: dict, context: dict) -> str:
    try:
        raw = _map_of(arguments)
        if raw.get("kind") == "initiative-map":
            return _out(derive_initiative_layers(raw))
        norm, _ = normalize_epic_map(raw)
        return _out(derive_epic_schedule(norm))
    except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        return json.dumps({"ok": False, "errors": [str(exc)]})


def convert(arguments: dict, context: dict) -> str:
    try:
        raw = _map_of(arguments)
        if raw.get("kind") == "initiative-map":
            return json.dumps({"ok": False, "errors": ["conversion applies to epic-map v1/v2, not an initiative map"]})
        out, _ = normalize_epic_map(raw)
        return _out(out)
    except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        return json.dumps({"ok": False, "errors": [str(exc)]})


def render(arguments: dict, context: dict) -> str:
    try:
        raw = _map_of(arguments)
    except (ValueError, json.JSONDecodeError) as exc:
        return f"Refusing to render: {exc}"
    res = check_map(raw)
    if not res["ok"]:
        return "Refusing to render an invalid map:\n" + "\n".join(f"  - {e}" for e in res["errors"])
    theme = str(arguments.get("theme") or "default")
    try:
        if arguments.get("format") == "svg":
            return _out(render_svg(res["view"], theme=theme))
        return _out(render_html(res["view"], theme=theme))
    except (ValueError, FileNotFoundError) as exc:
        return f"Error: {exc}"


MAP_PARAM = {
    "type": "object",
    "properties": {"map": {"description": "The epic map or initiative map as a JSON object (a JSON string is also accepted)."}},
    "required": ["map"],
}


def tools() -> list[dict]:
    return [
        {
            "name": "intent_map_instructions",
            "description": (
                "Returns the intent map skill instructions (SKILL.md): how to turn a PRD into an intent map, either an "
                "epic map for one epic or an initiative map with its epic maps. Pass reference=<name> to read one of the "
                "skill's reference files instead. Call this before writing an intent map."
            ),
            "parameters": {"type": "object", "properties": {"reference": {"type": "string", "enum": REFERENCES}}},
            "handler": instructions,
        },
        {
            "name": "intent_map_validate",
            "description": "Validates an epic map or initiative map with the intent map skill's checker. Returns ok, errors and warnings.",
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
            "description": "Renders a valid epic map or initiative map to self-contained HTML (default) or SVG. Refuses an invalid map.",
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
