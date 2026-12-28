"""The machine-readable record at the end of a fleet comment (docs/rev-flip.md section 4).

One contract for every kind of record: the text holds exactly one, alone on its last line, and whoever reads it checks
the pull request and the head it names. Python twin of skills/review/src/marker.ts, gate.ts and secrets.ts.
"""
from __future__ import annotations

import json
import re

HEAD_SHA = re.compile(r"[0-9a-f]{40}")
_BLANK = " \t\n\r\f\v"
_OPENER = re.compile(r"<!--[ \t\n\r\f\v]*fleet-", re.IGNORECASE)
_SPACES = re.compile("[ \t\n\r\f\v\u00a0\u2028\u2029]+")
_SECRETS = [re.compile(p, re.ASCII) for p in (
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
    r"\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b",
    r"\b(AKIA|ASIA)[A-Z0-9]{16}\b",
    r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b",
    r"\bsk-[A-Za-z0-9_-]{20,}\b",
    r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b",
)]


def is_int(value) -> bool:
    """A JSON whole number. True and false are not numbers."""
    return (isinstance(value, int) and not isinstance(value, bool)) or (isinstance(value, float) and value.is_integer())


def is_sha(value) -> bool:
    return isinstance(value, str) and HEAD_SHA.fullmatch(value) is not None


def escape_comments(text: str) -> str:
    return text.replace("<!", "&lt;!")


def one_line(text: str) -> str:
    return _SPACES.sub(" ", text).strip(" ")


def redact(text: str, where: str) -> str:
    return f"[redacted secret-shaped text at {where}]" if any(p.search(text) for p in _SECRETS) else text


def format_marker(name: str, body: dict) -> str:
    text = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
    return f"<!-- {name} " + text.replace("<", "\\u003c").replace(">", "\\u003e") + " -->"


def with_marker(report: str, marker: str) -> str:
    return f"{escape_comments(report)}\n\n{marker}"


def _no_constant(name: str):
    raise ValueError(name)


def read_marker(text: str, name: str) -> dict | None:
    if len(_OPENER.findall(text)) != 1:
        return None
    last = re.split(r"\r?\n", text.rstrip(_BLANK))[-1]
    start = f"<!-- {name} {{"
    if not last.startswith(start) or not last.endswith("} -->"):
        return None
    try:
        value = json.loads(last[len(start) - 1:-len(" -->")], parse_constant=_no_constant)
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) and is_int(value.get("v")) and value["v"] == 1 else None


def parse_verdict(text: str) -> dict | None:
    """The fleet-verdict record of a round report, or None."""
    raw = read_marker(text, "fleet-verdict")
    if raw is None or not is_int(raw.get("pr")) or raw["pr"] < 1:
        return None
    return raw if is_sha(raw.get("head_sha")) and isinstance(raw.get("outcome"), str) else None


def parse_epic_verdict(text: str) -> dict | None:
    """The fleet-epic-verdict record of an epic round report, or None."""
    raw = read_marker(text, "fleet-epic-verdict")
    if raw is None or not is_int(raw.get("epic")) or raw["epic"] < 1 or not isinstance(raw.get("outcome"), str):
        return None
    return raw if isinstance(raw.get("text_sha256"), str) and re.fullmatch(r"[0-9a-f]{64}", raw["text_sha256"]) else None


def parse_pin_check(text: str) -> dict | None:
    """The fleet-pin-check record of a comment, or None."""
    raw = read_marker(text, "fleet-pin-check")
    if raw is None or raw.get("outcome") != "approve" or not is_sha(raw.get("head_sha")) or not is_sha(raw.get("pinned_sha")):
        return None
    if not is_int(raw.get("pr")) or raw["pr"] < 1:
        return None
    return raw if isinstance(raw.get("repo"), str) and isinstance(raw.get("pin_path"), str) else None


def parse_qa_result(text: str) -> dict | None:
    """The fleet-qa-result record of a comment, or None."""
    raw = read_marker(text, "fleet-qa-result")
    if raw is None or not is_int(raw.get("pr")) or raw["pr"] < 1 or not is_sha(raw.get("head_sha")):
        return None
    return raw if raw.get("overall") in ("pass", "fail") else None
