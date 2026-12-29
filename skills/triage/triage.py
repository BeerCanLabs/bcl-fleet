"""Factory entry for the fleet's triage skill.

The factory loads a skill's tools from `tools()`. Each tool but `triage_instructions` makes one call to the Product
Portal, which finds the product, sizes the request and runs the start check with its own fixed rules (process/small-work.md).
Nothing is decided here. The calls go through the factory (fleet_portal.py); nothing here holds a secret.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import fleet_portal

HERE = Path(__file__).resolve().parent
SKILL_ID = "triage"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")
REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}")


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def _ask(arguments: dict, context: dict, method: str, path, body: dict | None = None, pick=lambda answer: {"request": answer}) -> str:
    """One call. `path` is text, or takes the request's id. A dry run asks nothing."""
    if (context or {}).get("dryRun") or arguments.get("dryRun"):
        return json.dumps({"ok": True, "dryRun": True})
    if callable(path):
        request = arguments.get("id")
        if not isinstance(request, str) or not REQUEST_ID.fullmatch(request):
            return json.dumps({"ok": False, "error": "request_invalid", "reason": "id is the request's id, as the portal gave it"})
        path = path(request)
    try:
        status, answer = fleet_portal.call(method, path, body)
    except fleet_portal.PortalError as err:
        return json.dumps({"ok": False, "error": err.error, "reason": err.reason})
    if status in (200, 201):
        return json.dumps({"ok": True, **pick(answer)}, ensure_ascii=False)
    answer = answer if isinstance(answer, dict) else {}
    said = [e for e in answer.get("errors") or [] if isinstance(e, str)] if isinstance(answer.get("errors"), list) else []
    code = answer.get("error")
    return json.dumps({"ok": False, "error": code if isinstance(code, str) else "portal_failed", "reason": " ".join(said)[:500] or f"The Product Portal answered {status}."})


def list_requests(arguments: dict, context: dict) -> str:
    def pick(answer):
        found = [r for r in answer if isinstance(r, dict)] if isinstance(answer, list) else []
        return {"requests": [r for r in found if r.get("inBacklog")] if arguments.get("backlog") is True else found}
    return _ask(arguments, context, "GET", "/api/small-work", pick=pick)


def get_request(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "GET", lambda request: f"/api/small-work/{request}")


def submit(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", "/api/small-work", {k: arguments[k] for k in ("repo", "title", "body") if k in arguments})


def size_check(arguments: dict, context: dict) -> str:
    body = {k: arguments[k] for k in ("scope", "effort", "risk", "rationale", "splitSuggested") if k in arguments}
    return _ask(arguments, context, "POST", lambda request: f"/api/small-work/{request}/size-check", body)


def start(arguments: dict, context: dict) -> str:
    return _ask(arguments, context, "POST", lambda request: f"/api/small-work/{request}/start", {})


def _tool(name: str, description: str, handler, properties: dict | None = None, required: list[str] | None = None) -> dict:
    return {"name": name, "description": description, "handler": handler,
            "parameters": {"type": "object", "properties": {**(properties or {}), "dryRun": {"type": "boolean"}}, "required": required or []}}


ID = {"id": {"type": "string", "description": "The request's id, as the portal gave it."}}


def tools() -> list[dict]:
    return [
        {
            "name": "triage_instructions",
            "description": "Returns the instructions of the fleet's triage skill: its needs, actions, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        _tool("triage_list", "Lists the small-work requests the Product Portal has. Flo's.", list_requests, {"backlog": {"type": "boolean", "description": "true: only those still in the backlog."}}),
        _tool("triage_get", "Reads one small-work request: its product, size check and start check.", get_request, ID, ["id"]),
        _tool("triage_submit", "Records a one-story request against one repo. The portal finds the product from the repo. Nothing starts. Flo's.", submit, {
            "repo": {"type": "string", "description": "owner/name"}, "title": {"type": "string"}, "body": {"type": "string"}}, ["repo", "title"]),
        _tool("triage_size_check", "Records Archie's assessment of a request. The portal sizes it with a fixed table and keeps it or sends it to grooming. Archie's.", size_check, {
            **ID, "scope": {"type": "string", "enum": ["single-change", "multi-change", "cross-repo"]}, "effort": {"type": "string", "enum": ["hours", "days", "weeks"]}, "risk": {"type": "string", "enum": ["low", "medium", "high"]},
            "rationale": {"type": "string"}, "splitSuggested": {"type": "boolean"}}, ["id", "scope", "effort", "risk", "rationale"]),
        _tool("triage_start", "Runs the start check on a sized request. It starts only when the answer's status is started; refused and waiting are recorded with the reason. Flo's.", start, ID, ["id"]),
    ]
