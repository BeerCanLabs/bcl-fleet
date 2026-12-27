"""Rev records its review of an epic in the Product Portal (docs/portal-sign-in.md, "Agents").

The portal's Ready check reads the review only from its own records, so a clean review that is not recorded here never
makes a story Ready. The credential is Rev's own: the portal entry must be named `rev`. It is read from the environment,
sent in X-Portal-Agent-Token (the factory's front door removes Authorization) and never returned or printed.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from fleet_github import GateReadError, NoRedirect, rec, text
from fleet_markers import is_int

URL_VARIABLE = "FLEET_PORTAL_URL"
TOKEN_VARIABLE = "FLEET_PORTAL_AGENT_TOKEN"
OUTCOMES = ("pass_to_approval", "send_back", "review_error", "needs_human", "not_ready")
TIMEOUT_SECONDS = 20
MIN_TOKEN_LENGTH = 32
_PRIVATE_HOST = re.compile(r"localhost|127(\.\d+){3}|[a-z0-9-]+|.+\.(internal|local)", re.IGNORECASE)


def hash_epic_text(epic_text: str) -> str:
    """sha256 of the reviewed text. Twin of hashTicketText in skills/review/src/ticket.ts."""
    return hashlib.sha256(epic_text.replace("\r\n", "\n").encode("utf-8")).hexdigest()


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


def _put(path: str, body: dict) -> tuple[int, dict]:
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


def record(product_id, epic, epic_text, outcome) -> dict:
    if not isinstance(product_id, str) or not product_id.strip() or product_id in (".", ".."):
        raise GateReadError("input_invalid", "product_id is required: the product's id in the portal")
    if not is_int(epic) or not 1 <= epic <= 999_999_999:
        raise GateReadError("input_invalid", "epic must be the epic's issue number")
    if not isinstance(epic_text, str) or not epic_text.strip():
        raise GateReadError("input_invalid", "epic_text is required: the exact text the jurors reviewed")
    if outcome not in OUTCOMES:
        raise GateReadError("input_invalid", f"outcome must be one of {', '.join(OUTCOMES)}")
    try:
        sha = hash_epic_text(epic_text)
    except UnicodeEncodeError:
        raise GateReadError("input_invalid", "epic_text is not valid text") from None

    status, body = _put(f"/api/products/{urllib.parse.quote(product_id, safe='')}/epic-reviews/{int(epic)}", {"outcome": outcome, "text_sha256": sha})
    if status == 401:
        raise GateReadError("portal_refused_credential", f"The epic review was not recorded: the portal does not know the token in {TOKEN_VARIABLE}. It must match the rev entry in the portal's PORTAL_AGENT_TOKENS.")
    if status == 403:
        raise GateReadError("portal_agent_not_rev", "The epic review was not recorded: the portal lets only the agent named rev record one. The portal must list this token as rev.")
    if status == 404:
        raise GateReadError("portal_product_not_found", "The epic review was not recorded: the portal has no such product, or it is too old to keep epic reviews.")
    if status != 200:
        code = re.sub(r"[^a-z0-9_]", "", text(body.get("error")).lower())[:60]
        raise GateReadError("portal_failed", f"The epic review was not recorded: the portal answered {status}{f' ({code})' if code else ''}.")
    if body.get("outcome") != outcome or body.get("text_sha256") != sha or body.get("author") != "rev":
        raise GateReadError("portal_failed", "The portal answered, but not with the review that was sent. Do not count it as recorded.")
    return {"recorded": True, "product_id": product_id, "epic": int(epic), "outcome": outcome, "text_sha256": sha, "recorded_at": text(body.get("recordedAt"))}
