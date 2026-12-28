"""The gate on a qa-result (process/qa-contract.md): pass moves the story to review, fail sends it back to Cody, or
stops the story when that was its last attempt (process/review-loop.md).

Python twin of portal/src/qa/result.ts and gate.ts, with the schema validator of portal/src/dor/jsonschema.ts and the
secret shapes of portal/src/secrets/detect.ts. Both run the cases in tests/fixtures/qa_gate.json.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import fleet_attempts
from fleet_github import read_pull
from fleet_markers import is_int

SCHEMA = json.loads((Path(__file__).resolve().parent / "qa-result.schema.json").read_text(encoding="utf-8"))
_SECRETS = [(name, re.compile(pattern, flags | re.ASCII)) for name, pattern, flags in (
    ("private-key", r"-----BEGIN [A-Z ]*PRIVATE KEY-----", 0),
    ("github-token", r"\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b", 0),
    ("aws-access-key-id", r"\b(AKIA|ASIA)[A-Z0-9]{16}\b", 0),
    ("slack-token", r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b", 0),
    ("openai-style-key", r"\bsk-[A-Za-z0-9_-]{20,}\b", 0),
    ("jwt", r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b", 0),
    ("credential-url", r"\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@", re.IGNORECASE),
    ("signed-url", r"[?&](X-Amz-Signature|sig|Signature)=[A-Za-z0-9%]{16,}", 0),
)]


def _type(value) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, list):
        return "array"
    if is_int(value):
        return "integer"
    return "number" if isinstance(value, float) else "string" if isinstance(value, str) else "object"


def _validate(schema: dict, value, path: str = "$") -> list[str]:
    errors: list[str] = []
    want = schema.get("type")
    if want and _type(value) != want and not (want == "number" and _type(value) == "integer"):
        return [f"{path}: expected {want}, got {_type(value)}"]
    if "const" in schema and value != schema["const"]:
        errors.append(f"{path}: must be {json.dumps(schema['const'])}")
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: must be one of {', '.join(schema['enum'])}")
    if isinstance(value, str):
        size = len(value.encode("utf-16-le", "surrogatepass")) // 2
        if size < schema.get("minLength", 0):
            errors.append(f"{path}: too short")
        if "maxLength" in schema and size > schema["maxLength"]:
            errors.append(f"{path}: too long")
        # In JavaScript `$` is the end of the text; in Python it also matches before a last newline.
        if "pattern" in schema and not re.search(re.sub(r"\$$", r"\\Z", schema["pattern"]), value):
            errors.append(f"{path}: does not match {schema['pattern']}")
    if _type(value) == "integer" and "minimum" in schema and value < schema["minimum"]:
        errors.append(f"{path}: below {schema['minimum']}")
    if isinstance(value, list):
        if len(value) < schema.get("minItems", 0):
            errors.append(f"{path}: needs at least {schema['minItems']} item(s)")
        if "items" in schema:
            for i, item in enumerate(value):
                errors += _validate(schema["items"], item, f"{path}[{i}]")
    if isinstance(value, dict):
        props = schema.get("properties", {})
        errors += [f"{path}.{key}: required" for key in schema.get("required", []) if value.get(key) is None]
        for key, sub in props.items():
            if value.get(key) is not None:
                errors += _validate(sub, value[key], f"{path}.{key}")
        if schema.get("additionalProperties") is False:
            errors += [f"{path}.{key}: unknown property" for key in value if key not in props]
    return errors


def _secrets(value, path: str = "$") -> list[str]:
    if isinstance(value, str):
        return [f"{name} at {path}" for name, pattern in _SECRETS if pattern.search(value)]
    if isinstance(value, list):
        return [hit for i, v in enumerate(value) for hit in _secrets(v, f"{path}[{i}]")]
    if isinstance(value, dict):
        return [hit for k, v in value.items() for hit in _secrets(v, f"{path}.{k}")]
    return []


def check(result) -> list[str]:
    """Why this qa-result is not valid. Empty when it is."""
    errors = _validate(SCHEMA, result)
    if errors:
        return errors
    seen: set[str] = set()
    for i, c in enumerate(result["criteria"]):
        if c["id"] in seen:
            errors.append(f"$.criteria[{i}].id: duplicate {c['id']}")
        seen.add(c["id"])
    expected = "pass" if all(c["result"] == "pass" for c in result["criteria"]) else "fail"
    if result["overall"] != expected:
        errors.append(f"$.overall: must be {expected} given the criterion results")
    hits = _secrets(result)
    if hits:
        errors.append(f"secret_rejected: {', '.join(hits)}")
    return errors


def decide(result, current_head: str | None, attempts: dict | None = None) -> dict:
    """What follows from a result. `attempts` is the story's count of failed attempts, a failure of this result included."""
    errors = check(result)
    if errors:
        return {"action": "hold", "reason": "qa_result_invalid", "errors": errors}
    if current_head and current_head != result["head_sha"]:
        return {"action": "hold", "reason": "qa_result_stale", "errors": [f"head_sha {result['head_sha']} is not the current head {current_head}"]}
    about = {k: result[k] for k in ("story", "repo", "pr", "head_sha")}
    stopped = bool(attempts and attempts["stopped"])
    if result["overall"] == "pass":
        return {"action": "hold", "reason": "story_stopped", "errors": [attempts["why"]]} if stopped else {"action": "move-to-review", **about}
    failing = [{k: c[k] for k in ("id", "criterion", "evidence")} for c in result["criteria"] if c["result"] == "fail"]
    counted = {k: attempts[k] for k in ("failed_attempts", "limit")} if attempts else {}
    if stopped:
        return {"action": "stop-story", **about, "failing_criteria": failing, **counted, "why": attempts["why"]}
    return {"action": "send-back-to-cody", **about, "failing_criteria": failing, **counted}


def run(result, limit=None) -> dict:
    """Gate a result against the pull request's current head and the story's failed attempts, read from GitHub."""
    errors = check(result)
    if errors:
        return {"action": "hold", "reason": "qa_result_invalid", "errors": errors}
    limit = fleet_attempts.check_limit(limit)
    pull = read_pull(result["repo"], result["pr"])
    if pull["state"] != "open":
        return {"action": "hold", "reason": "pull_request_not_open", "errors": [f"{result['repo']}#{result['pr']} is not open"]}
    waits = fleet_attempts.not_checked(pull)
    if waits:
        # Not looked at yet, so nothing on it is a failed attempt (process/self-check.md).
        return {"action": "hold", "reason": waits, "errors": [f"Cody's self-check has not passed for the current commit of {result['repo']}#{result['pr']}"]}
    if pull["head"] != result["head_sha"]:
        return decide(result, pull["head"])
    failed = result["overall"] == "fail"
    pending = {"kind": "qa", "id": fleet_attempts.qa_id(result["pr"], result["head_sha"])} if failed else None
    attempts = fleet_attempts.read_attempts(result["repo"], result["pr"], limit, pending, result["story"])
    decision = decide(result, pull["head"], attempts)
    if not failed:
        return decision
    comment = fleet_attempts.qa_comment(result, attempts["stopped"])
    return {**decision, "comment": f"{fleet_attempts.stop_text(attempts)}\n\n{comment}" if attempts["stopped"] else comment}
