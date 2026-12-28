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
    source = epic_text.replace("\r\n", "\n")
    end = source.find("\n---\n", 4) if source.startswith("---\n") else -1
    out = {"Header": source[:end + 5] if end >= 0 else ""}
    for label, _ in _LABELS:
        line = next((x for x in source.split("\n") if x.startswith(f"**{label}:**")), None)
        if line:
            out[label] = line
    found = list(_HEADING.finditer(source))
    for m, after in zip(found, [*found[1:], None]):
        out[m.group(1)] = source[m.end():after.start() if after else len(source)].strip(_STRIP)
    return out


def changed_sections(previous: str, current: str) -> list[str]:
    before, after = _bodies(previous), _bodies(current)
    return [name for name in dict.fromkeys([*before, *after]) if before.get(name, "") != after.get(name, "")]
