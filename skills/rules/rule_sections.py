"""Reads the rules in process/: which section each rule is in, who owns it, and which agents it is for.

The markers are HTML comments (docs/RULE_OWNERS.md). Before the first heading they cover the file; on the lines right
after a heading they cover that section and the ones under it; after the title they cover only the lines up to the next
heading. Without an owner marker, or with one that is misspelt or in another place, a rule is the owner's. Without a rule-for marker it is for every agent.
"""
from __future__ import annotations

import re
import unicodedata

AGENTS = {"flow": "Flo", "cody": "Cody", "rev": "Rev", "archie": "Archie", "tessa": "Tessa", "thanos": "Thanos", "ux-designer": "UX Designer"}
OWNER, AGENT = "dale", "agent"
_HEADING = re.compile(r"(#{1,6})\s+(.*?)\s*$")
_MARKER = re.compile(r"\s*(?:<!--|#)\s*(rule-owner|rule-for):\s*([A-Za-z, -]*?)\s*(?:-->)?\s*$")


#: Anything that looks meant as a marker, however it is spelt and also when its comment spans lines.
_LIKE_MARKER = re.compile(r"(?:<!--|^\s*#)[^>]*?\brule[^a-z0-9>]{0,3}(?:owner|for)|\brule[\s_-]?(?:owner|for)s?\s*[:=]", re.IGNORECASE)


class RuleError(ValueError):
    pass


def _markers(lines: list[str], where: str) -> dict:
    """The markers on the first lines. An owner marker that says anything but `agent` leaves the rule with the owner."""
    owners, agents = set(), None
    placed = True
    for line in lines:
        m = _MARKER.fullmatch(line) if placed else None
        if not m:
            placed = placed and not line.strip()
            if _LIKE_MARKER.search(line):
                owners.add("unclear")
            continue
        if m.group(1) == "rule-owner":
            owners.add(m.group(2).strip().lower())
        else:
            agents = [a.strip() for a in m.group(2).split(",") if a.strip()]
            unknown = [a for a in agents if a not in AGENTS and a != "none"]
            if unknown or not agents:
                raise RuleError(f"{where}: rule-for names {', '.join(unknown) or 'nobody'}")
    return {**({"owner": AGENT if owners == {AGENT} else OWNER} if owners else {}), **({"unclear": True} if owners - {AGENT, OWNER} else {}), **({"for": [] if agents == ["none"] else agents} if agents else {})}


def _plain_title(title: str) -> str:
    """A heading without what does not show: closing #s and characters of no width."""
    shown = "".join(c for c in title if unicodedata.category(c) != "Cf")
    return re.sub(r"\s+#+$", "", shown).strip()


def _key(path: tuple) -> tuple:
    return tuple(unicodedata.normalize("NFKC", p).casefold() for p in path)


def _fence_after(fence: str | None, line: str) -> str | None:
    """The code block that is open after this line, as its first line's indent and marks. As on GitHub, a closing line holds
    nothing but its marks and is indented at most 3 more than the first one."""
    tick = re.match(r"(\s*)(```+|~~~+)(.*)$", line.expandtabs(4))
    if not tick:
        return fence
    if fence is None:
        return tick.group(1) + tick.group(2)
    marks = fence.lstrip()
    closes = tick.group(2).startswith(marks) and not tick.group(3).strip() and len(tick.group(1)) <= len(fence) - len(marks) + 3
    return None if closes else fence


def left_open(text: str) -> str | None:
    """A comment or code block that is never closed: on GitHub it hides every rule after it."""
    for said in text.split("<!--")[1:]:
        inside, closed, _ = said.partition("-->")
        if not closed or any(_HEADING.match(line) for line in inside.split("\n")):
            return "a comment is not closed"
    fence = None
    for line in re.split(r"\r\n?|\n", text):
        fence = _fence_after(fence, line)
    return "a code block is not closed" if fence else None


def sections(text: str, file: str = "", markdown: bool = True) -> list[dict]:
    """Every section in order: {path, level, owner, for, text}. `path` holds the headings above it and its own.

    `text` is the section's own lines, markers included, without those of the sections under it. A file that is not
    Markdown is one section.
    """
    lines = re.split(r"\r\n?|\n", text)
    cuts, fence = [], None
    for i, line in enumerate(lines if markdown else []):
        was, fence = fence, _fence_after(fence, line)
        if was is None and fence is None and (m := _HEADING.match(line)):
            cuts.append((i, len(m.group(1)), m.group(2)))
    top = lines[: cuts[0][0]] if cuts else lines
    base = {"owner": OWNER, "for": list(AGENTS), **_markers(top, file)}
    out = [{"path": (), "level": 0, **base, "text": "\n".join(top)}]
    before_heading = False
    stack: list[dict] = []
    for n, (start, level, title) in enumerate(cuts):
        body = lines[start: cuts[n + 1][0] if n + 1 < len(cuts) else len(lines)]
        stack = [s for s in stack if s["level"] < level]
        above = stack[-1] if stack else out[0]
        # The title of a file is over everything in it, so its markers cover only its own lines.
        source = above if above["level"] > 1 else out[0]
        title = _plain_title(title)
        section = {"path": (*above["path"], title), "level": level, "owner": source["owner"], "for": source["for"], **_markers(body[1:], f"{file} {title}"), "text": "\n".join(body)}
        if any(_key(s["path"]) == _key(section["path"]) for s in out):
            raise RuleError(f"{file}: two sections are named {' > '.join(section['path'])}")
        # A marker just above a heading was meant for what follows it, so neither side may count as the agents'.
        if before_heading:
            section.update(owner=OWNER, unclear=True)
        last = [line for line in body if line.strip()][-1:]
        before_heading = len([line for line in body if line.strip()]) > 1 and bool(_LIKE_MARKER.search(last[0])) and bool(section.get("unclear"))
        stack.append(section)
        out.append(section)
    return out


def refused_changes(before: str | None, after: str | None, file: str = "", latest: str | None = None) -> list[dict]:
    """The parts of a change to one rule file that an agent may not make: [{file, section, why}]. Empty: all allowed.

    Ownership is read from the text before the change, so a change cannot make a rule the agent's own first, and from
    `latest`, the file on the target branch now, so an older branch cannot change what has become the owner's since.
    """
    markdown = file.endswith(".md") or not file
    whole = {"path": (), "text": ""}
    try:
        old = {_key(s["path"]): s for s in sections(before, file, markdown)} if before is not None else {}
        new = {_key(s["path"]): s for s in sections(after, file, markdown)} if after is not None else {}
        tip = {_key(s["path"]): s for s in sections(latest, file, markdown)} if latest is not None else {}
    except RuleError as err:
        return [_no(file, whole, f"it cannot be read: {err}")]
    out = []
    if after is not None and markdown and left_open(after) and not (before is not None and left_open(before)):
        out.append(_no(file, whole, f"{left_open(after)}, which hides the rules after it"))
    owners = lambda path, s: s["owner"] != AGENT or (path in tip and tip[path]["owner"] != AGENT)
    for path, s in old.items():
        now = new.get(path)
        if owners(path, s) and (s["text"].strip() or path):
            if now is None:
                out.append(_no(file, s, "the rule is the owner's and was removed or moved"))
            elif now["text"].rstrip("\n") != s["text"].rstrip("\n"):
                out.append(_no(file, s, "the rule is the owner's"))
            elif (now["owner"], now["for"]) != (s["owner"], s["for"]):
                out.append(_no(file, s, "the rule is the owner's, and a marker above it changes who owns it or who gets it"))
        elif (now is None or now["text"] != s["text"]) and latest is not None and (path not in tip or tip[path]["text"].rstrip("\n") != s["text"].rstrip("\n")) and (s["text"].strip() or path):
            out.append(_no(file, s, "this rule has changed on the target branch since; bring the branch up to date first, so it is clear whose it is now"))
        elif now is not None and now["owner"] != AGENT and s["text"].strip():
            out.append(_no(file, s, "an agent cannot hand its rule to the owner"))
    for path, s in new.items():
        if path in old or not (path or _says(s)):
            continue
        above = [next((known[path[:n]] for n in range(len(path) - 1, -1, -1) if path[:n] in known), None) for known in (old, tip)]
        if s["owner"] != AGENT or any(a and a["owner"] != AGENT for a in above) or (path in tip and tip[path]["owner"] != AGENT):
            out.append(_no(file, s, "an agent cannot add a rule that is the owner's"))
    return out


def _says(s: dict) -> bool:
    """Whether a section holds more than markers."""
    return any(line.strip() and not _MARKER.fullmatch(line) for line in s["text"].splitlines())


def _no(file: str, section: dict, why: str) -> dict:
    return {"file": file, "section": " > ".join(section["path"]) or "(the whole file)", "why": why}
