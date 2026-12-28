"""How a fleet agent's skill tools call the Product Portal, through the factory (docs/portal-sign-in.md, "Agents on a
factory"). The one Python helper for this; skills that need it hold a copy (scripts/pack-skill.mjs --sync-shared).

It needs a factory that supports agent calls to add-ons. The run token goes to the factory's gateway and nowhere else;
the portal gets the factory's signed statement of which agent is calling. The token is never returned or printed.
"""
from __future__ import annotations

import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from fleet_retry import read_again

ADDRESS_VARIABLE = "FACTORY_ADDON_FLEET_URL"
TIMEOUT_SECONDS = 20
REASONS = {
    "invalid_run_token": "the factory did not accept this run",
    "run_not_live": "the factory says this run has ended",
    "isolated": "this agent is isolated on the factory, so it may call nothing",
    "addon_not_granted": "this agent is not granted the Product Portal; run the fleet install or upgrade again",
    "addon_action_not_granted": "this agent is not granted this Portal action; run the fleet install or upgrade again",
    "role_not_allowed": "the factory does not let this agent call the Product Portal",
    "request_too_large": "the request is larger than the factory passes on",
    "paused": "the Product Portal is paused on the factory",
    "unhealthy": "the Product Portal is not healthy on the factory",
    "addon_unavailable": "the Product Portal is not running on the factory",
    "assertion_unavailable": "the factory could not say who is calling",
    "upstream_unreachable": "the factory could not reach the Product Portal",
    "upstream_timeout": "the Product Portal did not answer the factory in time",
    "agent_assertion_invalid": "the Product Portal did not accept the factory's statement of who is calling",
    "agent_not_in_fleet": "the Product Portal does not know this agent as one of the fleet's",
    "agent_not_allowed": "the Product Portal does not let this agent do that",
}


class PortalError(Exception):
    """The call was not made, was refused on the way, or got no usable answer."""

    def __init__(self, error: str, reason: str):
        super().__init__(reason)
        self.error = error
        self.reason = reason


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the run token somewhere else."""

    def redirect_request(self, *args, **kwargs):
        return None


def on_factory() -> bool:
    return bool((os.environ.get("FACTORY_RUN_TOKEN") or "").strip())


def _connection() -> tuple[str, str]:
    base = (os.environ.get(ADDRESS_VARIABLE) or "").strip().rstrip("/")
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    if not base or not token:
        raise PortalError("addon_calls_not_supported", "This agent has no way to call the Product Portal. It needs a factory that supports agent calls to add-ons, "
                          "and a fleet install that granted this agent its Portal actions (factory fleet install or upgrade).")
    gateway = (os.environ.get("FACTORY_GATEKEEPER_EGRESS_URL") or "").strip().rstrip("/")
    if not re.fullmatch(r"https?://[^\s?#@]+", base) or (gateway and base != f"{gateway}/addons/fleet"):
        raise PortalError("addon_address_invalid", f"{ADDRESS_VARIABLE} is not the factory's address for the Product Portal, so the run token is not sent there.")
    return base, token


def check() -> None:
    """Raises when this agent has no usable way to the portal."""
    _connection()


def call(method: str, path: str, body: dict | None = None) -> tuple[int, dict | list]:
    """One call to the portal's own path. Returns the portal's status and answer; a refusal by the factory is raised."""
    base, token = _connection()
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json", "User-Agent": "fleet-agent"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode("utf-8"), method=method, headers=headers)

    def once(timeout: float) -> tuple[int, bytes]:
        try:
            with urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read()

    try:
        status, raw = read_again(once, TIMEOUT_SECONDS) if method == "GET" else once(TIMEOUT_SECONDS)
    except (urllib.error.URLError, http.client.HTTPException, OSError):
        raise PortalError("portal_unreachable", "The Product Portal could not be reached through the factory. Try again in a moment.") from None
    try:
        answer = json.loads(raw.decode("utf-8"))
    except ValueError:
        answer = {}
    if not isinstance(answer, (dict, list)):
        answer = {}
    code = answer.get("error") if isinstance(answer, dict) else None
    if status >= 300 and isinstance(code, str) and code in REASONS:
        reason = REASONS[code]
        raise PortalError(code, f"{reason[0].upper()}{reason[1:]}.")
    return status, answer


ENVIRONMENT_TOOL = {
    "name": "read_environment",
    "description": "Reads a product's environment record from the Product Portal, and whether Thanos may create and deploy for it. Holds references only, no secret. Works on a factory.",
    "parameters": {"type": "object", "properties": {"product_id": {"type": "string", "description": "The product's id in the portal."}, "dryRun": {"type": "boolean"}}},
}


def read_environment(arguments: dict, context: dict) -> str:
    """The handler of ENVIRONMENT_TOOL. With no product, or as a dry run, nothing is asked."""
    product = arguments.get("product_id")
    dry = arguments.get("dryRun") is True or (isinstance(context, dict) and (context.get("dryRun") is True or context.get("dry_run") is True))
    if dry or not product:
        return json.dumps({"ok": True, "asked": False, "detail": "Give product_id to read its environment."})
    if not isinstance(product, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,40}", product):
        return json.dumps({"ok": False, "error": "input_invalid", "reason": "product_id is the product's lowercase id in the portal"})
    try:
        status, answer = call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/environment")
    except PortalError as err:
        return json.dumps({"ok": False, "error": err.error, "reason": err.reason})
    if status != 200 or not isinstance(answer, dict):
        return json.dumps({"ok": False, "error": "portal_failed", "reason": f"The Product Portal answered {status}."})
    return json.dumps({"ok": True, "asked": True, **{k: answer.get(k) for k in ("product", "environment", "thanos", "deploy")}})
