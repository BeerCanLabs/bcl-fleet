"""Prints what a skill's tools ask of a model that not every model takes: tool-parameters.py <skill folder>.

A factory sends a skill's tool parameters to the model unchanged. Gemini refuses the whole request, so the whole run, for
one parameter with several types, none, or a word it does not know. Only what it documents is used.
"""
import importlib
import sys
from pathlib import Path

WORDS = {"type", "description", "properties", "required", "items", "enum", "minimum", "maximum", "minItems", "maxItems", "nullable"}
TYPES = {"object", "array", "string", "integer", "number", "boolean"}


def problems(schema: dict, at: str):
    kind = schema.get("type")
    if not isinstance(kind, str) or kind not in TYPES:
        yield f"{at}: type is {kind!r}"
    for word in sorted(set(schema) - WORDS):
        yield f"{at}: {word}"
    if "enum" in schema and (kind != "string" or not all(isinstance(v, str) and v for v in schema["enum"])):
        yield f"{at}: only a string has an enum, of texts that are not empty"
    if kind == "array" and "items" not in schema:
        yield f"{at}: array without items"
    for name in schema.get("required", []):
        if name not in schema.get("properties", {}):
            yield f"{at}: required {name} is not a property"
    for name, part in schema.get("properties", {}).items():
        yield from problems(part, f"{at}.{name}")
    if "items" in schema:
        yield from problems(schema["items"], f"{at}[]")


folder = Path(sys.argv[1])
sys.path.insert(0, str(folder))
entry = next(line.split(":", 1)[1].strip() for line in (folder / "skill.yaml").read_text(encoding="utf-8").splitlines() if line.startswith("entry:"))
tools = importlib.import_module(entry.removesuffix(".py")).tools()
assert tools
for tool in tools:
    print(*problems(tool["parameters"], tool["name"]), sep="\n")
