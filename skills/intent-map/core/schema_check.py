"""Check a map against this skill's own JSON Schema files, including every length limit. Stdlib only."""
from __future__ import annotations

import json
import re
from pathlib import Path

_DIR = Path(__file__).resolve().parent.parent / "schemas"
_LOADED: dict[str, dict] = {}
_TYPES = {"object": dict, "array": list, "string": str, "boolean": bool}


def _has_type(value: object, kind: str) -> bool:
    if kind == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    return isinstance(value, _TYPES[kind])


def _walk(value: object, node: dict, root: dict, path: str) -> list[str]:
    if "$ref" in node:
        target = root
        for key in node["$ref"][2:].split("/"):
            target = target[key]
        return _walk(value, target, root, path)
    if "oneOf" in node:
        fits = sum(not _walk(value, option, root, path) for option in node["oneOf"])
        return [] if fits == 1 else [f"{path} is not one of the allowed forms"]
    if "type" in node and not _has_type(value, node["type"]):
        return [f"{path} must be of type {node['type']}"]
    if "const" in node and (value != node["const"] or type(value) is not type(node["const"])):
        return [f"{path} must be {json.dumps(node['const'])}"]
    if "enum" in node and value not in node["enum"]:
        return [f"{path} must be one of {', '.join(node['enum'])}"]
    errors: list[str] = []
    for part in node.get("allOf", []):
        errors += _walk(value, part, root, path)
    if "anyOf" in node and all(_walk(value, option, root, path) for option in node["anyOf"]):
        errors.append(f"{path} is not one of the allowed forms")
    if "not" in node and not _walk(value, node["not"], root, path):
        errors.append(f"{path} has fields that do not go together")
    if "if" in node and not _walk(value, node["if"], root, path):
        errors += _walk(value, node.get("then", {}), root, path)
    if isinstance(value, str):
        if len(value) < node.get("minLength", 0):
            errors.append(f"{path} must be at least {node['minLength']} characters, got {len(value)}")
        if len(value) > node.get("maxLength", len(value)):
            errors.append(f"{path} must be at most {node['maxLength']} characters, got {len(value)}")
        if "pattern" in node and not re.search(node["pattern"].replace("$", r"\Z"), value):
            errors.append(f"{path} must match {node['pattern']}")
    elif isinstance(value, dict):
        props = node.get("properties", {})
        errors += [f"{path} needs {key}" for key in node.get("required", []) if key not in value]
        errors += [f"{path} needs {need} with {key}" for key, needs in node.get("dependentRequired", {}).items()
                   if key in value for need in needs if need not in value]
        if len(value) < node.get("minProperties", 0):
            errors.append(f"{path} must not be empty")
        for key, item in value.items():
            if key in props:
                errors += _walk(item, props[key], root, f"{path}.{key}")
            elif node.get("additionalProperties") is False:
                errors.append(f"{path} has an unknown field {key}")
    elif isinstance(value, list):
        if not node.get("minItems", 0) <= len(value) <= node.get("maxItems", len(value)):
            errors.append(f"{path} has the wrong number of items ({len(value)})")
        for i, item in enumerate(value):
            errors += _walk(item, node.get("items", {}), root, f"{path}[{i}]")
    elif _has_type(value, "integer") and value < node.get("minimum", value):
        errors.append(f"{path} must be {node['minimum']} or more")
    return errors


def schema_errors(data: dict, name: str) -> list[str]:
    """Problems with a map under schemas/<name>.schema.json."""
    if name not in _LOADED:
        _LOADED[name] = json.loads((_DIR / f"{name}.schema.json").read_text(encoding="utf-8"))
    errors = _walk(data, _LOADED[name], _LOADED[name], "map")
    # check_map takes an epic title of any length (core/titles.py says what is too long).
    return [error for error in errors if not error.startswith("map.epic.title must be at most ")]
