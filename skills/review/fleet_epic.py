"""The text of an epic: its hash, its sections and which of them changed. Python twin of skills/review/src/ticket.ts."""
from __future__ import annotations

import hashlib
import re

# JavaScript's whitespace, so both sides cut a heading alike.
_WS = " \t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_STRIP = "".join(chr(c) for c in (*range(9, 14), 32, 0xA0, 0x1680, *range(0x2000, 0x200B), 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF))
_HEADING = re.compile(rf"^##[{_WS}]+([^\n\r\u2028\u2029]+?)[{_WS}]*$", re.MULTILINE)
_LABELS = (("Outcome", "outcome"), ("Success measure", "success_measure"))


def hash_epic_text(epic_text: str) -> str:
    """sha256 of the reviewed text. An edit makes an earlier review stale. Raises UnicodeEncodeError on text that is not valid."""
    return hashlib.sha256(epic_text.replace("\r\n", "\n").encode("utf-8")).hexdigest()


def sections(epic_text: str) -> list[str]:
    source = epic_text.replace("\r\n", "\n")
    names = ["Header"]
    names += [label for label, key in _LABELS if f"**{label}:**" in source or re.search(rf"^{key}:", source, re.MULTILINE)]
    for line in source.split("\n"):
        m = _HEADING.fullmatch(line)
        if m and m.group(1) not in names:
            names.append(m.group(1))
    return names


def _bodies(epic_text: str) -> dict[str, str]:
    """{section: its lines}. Every line is in the section it stands in (Header before the first heading), and also under each
    label it belongs to, because a juror may name either. Two headings with one name share their lines."""
    out: dict[str, list[str]] = {"Header": []}
    section, labels, plain = "Header", [], False
    for line in epic_text.replace("\r\n", "\n").split("\n"):
        heading = _HEADING.fullmatch(line)
        named = [name for name, key in _LABELS if f"**{name}:**" in line or line.startswith(f"{key}:")]
        if heading:
            section, labels = heading.group(1), []
        elif named:
            labels, plain = named, not any(f"**{name}:**" in line for name in named)
        elif labels and (line[:1] not in ("", " ", "\t") if plain else line.startswith("**") and ":**" in line):
            labels = []
        for name in dict.fromkeys([*labels, section]):
            out.setdefault(name, []).append(line)
    return {name: "\n".join(lines).strip(_STRIP) for name, lines in out.items()}


def changed_sections(previous: str, current: str) -> list[str]:
    """The sections an edit touched: more when in doubt, never fewer."""
    before, after = _bodies(previous), _bodies(current)
    changed = [name for name in dict.fromkeys([*before, *after]) if before.get(name, "") != after.get(name, "")]
    if previous.replace("\r\n", "\n") == current.replace("\r\n", "\n"):
        return []
    # A section that is gone cannot be named in a finding, and what is missing now may matter anywhere.
    return changed if changed and set(changed) <= set(sections(current)) else sections(current)
