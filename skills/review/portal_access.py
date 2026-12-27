"""How Rev reaches the Product Portal: where it is, which credential goes with a call, and one call.

Everything about delivering the credential is in this file. If the factory hands it over another way, only
`_connection` changes. Today both values come from the environment (docs/portal-sign-in.md, "Agents"). The credential is
sent in X-Portal-Agent-Token, because the factory's front door removes Authorization, and is never returned or printed.
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from fleet_github import GateReadError, NoRedirect, rec

URL_VARIABLE = "FLEET_PORTAL_URL"
TOKEN_VARIABLE = "FLEET_PORTAL_AGENT_TOKEN"
TIMEOUT_SECONDS = 20
MIN_TOKEN_LENGTH = 32
_PRIVATE_HOST = re.compile(r"localhost|127(\.\d+){3}|[a-z0-9-]+|.+\.(internal|local)", re.IGNORECASE)


def _connection() -> tuple[str, str]:
    base = (os.environ.get(URL_VARIABLE) or "").strip().rstrip("/")
    token = (os.environ.get(TOKEN_VARIABLE) or "").strip()
    missing = [name for name, value in ((URL_VARIABLE, base), (TOKEN_VARIABLE, token)) if not value]
    if missing:
        raise GateReadError("portal_not_configured", f"The epic review was not recorded: {' and '.join(missing)} not set for this agent. "
                            "The deploying team sets both; the token is the one the portal lists as rev in PORTAL_AGENT_TOKENS.")
    if len(token) < MIN_TOKEN_LENGTH or not re.fullmatch(r"[!-~]+", token):
        raise GateReadError("portal_not_configured", f"The epic review was not recorded: {TOKEN_VARIABLE} is not a portal agent token (at least {MIN_TOKEN_LENGTH} characters, no spaces).")
    try:
        url = urllib.parse.urlsplit(base)
        safe = bool(url.hostname) and not url.query and not url.fragment and "@" not in url.netloc and (
            url.scheme == "https" or (url.scheme == "http" and _PRIVATE_HOST.fullmatch(url.hostname) is not None))
    except ValueError:
        safe = False
    if not safe:
        raise GateReadError("portal_not_configured", f"The epic review was not recorded: {URL_VARIABLE} must be the portal's https address, so the token is not sent in the clear.")
    return base, token


def check() -> None:
    """Raises when this agent has no usable way to the portal."""
    _connection()


def put(path: str, body: dict) -> tuple[int, dict]:
    base, token = _connection()
    req = urllib.request.Request(base + path, data=json.dumps(body).encode("utf-8"), method="PUT", headers={
        "X-Portal-Agent-Token": token, "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "fleet-review"})
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=TIMEOUT_SECONDS) as resp:
            status, raw = resp.status, resp.read()
    except urllib.error.HTTPError as err:
        with err:
            status, raw = err.code, err.read()
    except (urllib.error.URLError, OSError):
        raise GateReadError("portal_unreachable", "The epic review was not recorded: the portal could not be reached. Try again in a moment.") from None
    try:
        return status, rec(json.loads(raw.decode("utf-8")))
    except ValueError:
        return status, {}
