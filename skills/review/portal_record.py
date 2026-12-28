"""Rev records its review of an epic in the Product Portal (docs/rev-flip.md section 7).

The portal's Ready check reads the review only from its own records, so a clean review that is not recorded here never
makes a story Ready. The outcome is not an argument: it is read from the round's own record, in the report Rev posted
on the epic. The portal is reached through the factory (fleet_portal.py).
"""
from __future__ import annotations

import re
import urllib.parse

import fleet_portal
from fleet_epic import hash_epic_text
from fleet_github import REPO, GateReadError, read, read_all, read_settings, rec, reviewer_login, same_login, text
from fleet_markers import is_int, parse_epic_verdict

OUTCOMES = ("pass_to_approval", "send_back", "review_error", "needs_human", "not_ready")
_RECORD_LIKE = re.compile(r"<!--[ \t\n\r\f\v]*fleet-epic-verdict", re.IGNORECASE)


def the_verdict(records: list[dict]) -> dict:
    """The last of these records, oldest first. Two runs can end the same round within a second; then what one of them sent back stands,
    also when the other let it pass and came last. An empty dict when there is none."""
    last = records[-1] if records else {}
    if last.get("outcome") == "pass_to_approval":
        same = [r for r in records if (r["text_sha256"], r.get("round")) == (last["text_sha256"], last.get("round")) and r["outcome"] in ("send_back", "needs_human")]
        return same[-1] if same else last
    return last


def _posted_record(repo: str, epic: int) -> tuple[dict, bool]:
    """The record of Rev's latest round on the epic, and whether the epic still has the text that was reviewed."""
    issue = rec(read(f"/repos/{repo}/issues/{epic}"))
    settings = read_settings(repo, text(rec(read(f"/repos/{repo}")).get("default_branch")))
    reviewer = reviewer_login(settings)
    if not reviewer:
        raise GateReadError("reviewer_identity_not_configured", "The epic review was not recorded: nothing names Rev's GitHub login (FLEET_REVIEWER_LOGIN, or review.reviewer_login in sdlc.yaml).")
    posted = [text(c.get("body")) for c in read_all(f"/repos/{repo}/issues/{epic}/comments") if same_login(text(rec(c.get("user")).get("login")), reviewer)]
    latest = next((body for body in reversed(posted) if _RECORD_LIKE.search(body)), None)
    if latest is None:
        raise GateReadError("epic_record_not_found", f"The epic review was not recorded: {reviewer} has posted no round report on {repo}#{epic}. Post the report of tally_epic_votes first.")
    found = parse_epic_verdict(latest)
    if found is None or found["outcome"] not in OUTCOMES:
        raise GateReadError("epic_record_unreadable", "The epic review was not recorded: the latest report on the epic does not end with exactly one readable record. Post the report of tally_epic_votes unchanged.")
    if found["epic"] != epic:
        raise GateReadError("epic_record_mismatch", "The epic review was not recorded: the latest report on the epic is about another epic.")
    found = the_verdict([r for r in map(parse_epic_verdict, posted) if r and r["epic"] == epic]) or found
    try:
        current = hash_epic_text(text(issue.get("body"))) == found["text_sha256"]
    except UnicodeEncodeError:
        current = False
    return found, current


def _portal(work, *args):
    try:
        return work(*args)
    except fleet_portal.PortalError as err:
        raise GateReadError(err.error, f"The epic review was not recorded. {err.reason}") from None


def record(product_id, repo, epic) -> dict:
    if not isinstance(product_id, str) or not product_id.strip() or product_id in (".", ".."):
        raise GateReadError("input_invalid", "product_id is required: the product's id in the portal")
    if not isinstance(repo, str) or not REPO.fullmatch(repo):
        raise GateReadError("input_invalid", "repo must be owner/name")
    if not is_int(epic) or not 1 <= epic <= 999_999_999:
        raise GateReadError("input_invalid", "epic must be the epic's issue number")
    _portal(fleet_portal.check)
    found, current = _posted_record(repo, int(epic))
    outcome, sha = found["outcome"], found["text_sha256"]

    status, body = _portal(fleet_portal.call, "PUT", f"/api/products/{urllib.parse.quote(product_id, safe='')}/epic-reviews/{int(epic)}", {"outcome": outcome, "text_sha256": sha})
    body = rec(body)
    if status == 404:
        raise GateReadError("portal_product_not_found", "The epic review was not recorded: the portal has no such product, or it is too old to keep epic reviews.")
    if status != 200:
        code = re.sub(r"[^a-z0-9_]", "", text(body.get("error")).lower())[:60]
        raise GateReadError("portal_failed", f"The epic review was not recorded: the portal answered {status}{f' ({code})' if code else ''}.")
    if body.get("outcome") != outcome or body.get("text_sha256") != sha or body.get("author") != "rev":
        raise GateReadError("portal_failed", "The portal answered, but not with the review that was sent. Do not count it as recorded.")
    return {"recorded": True, "product_id": product_id, "epic": int(epic), "outcome": outcome, "text_sha256": sha, "recorded_at": text(body.get("recordedAt")),
            "epic_text_unchanged": current}
