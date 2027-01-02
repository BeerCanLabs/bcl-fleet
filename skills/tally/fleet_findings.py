"""Reading a juror's findings: classes, optional fields and the scope of a later round.

Python twin of skills/review/src/parse.ts. The classes are those of process/severity-rubric.md.
"""
from __future__ import annotations

from fleet_markers import is_int

SEVERITY_RANK = {"nit": 1, "owner-decision": 2, "bug": 3, "blocker": 4}


class FindingError(ValueError):
    pass


def _items(reply, key: str):
    if isinstance(reply, list):
        return reply
    if isinstance(reply, dict) and isinstance(reply.get(key), list):
        return reply[key]
    return None


def _text(value) -> bool:
    return isinstance(value, str) and value.strip() != ""


#: The place of a finding about the pull request as a whole, such as that it changes nothing. It is never a changed file.
NO_FILE = "(pull request)"
#: The id of the finding that a pull request changes nothing.
NOTHING_ID = "no-changes"


def reverted(previous: list, changed_files: list[str] | None) -> list[str]:
    """The files of earlier findings that the pull request does not change now, NO_FILE among them."""
    if changed_files is None:
        return []
    named = (k.get("file") for k in previous if isinstance(k, dict) and not k.get("section"))
    return list(dict.fromkeys(n for n in named if isinstance(n, str) and n and n not in changed_files))


def parse_findings(reply, juror: str, changed_files: list[str] | None = None, sections: list[str] | None = None, either: bool = False,
                   gone: list[str] = ()) -> list[dict]:
    """Findings of one juror. Raises FindingError when any of them is not usable.

    A pull request finding names a file and a line. With `sections`, the names an epic has, it names one of those
    instead. `either` takes both kinds, for a merge that does not say what was reviewed. A pull request finding may also name a file
    in `gone` (see `reverted`): reverting a file need not fix what was found in it. Any other file the pull request does not change
    makes the reply unusable.
    """
    items = _items(reply, "findings")
    if items is None:
        raise FindingError("reply is not a findings list")
    out = []
    for i, raw in enumerate(items):
        if not isinstance(raw, dict):
            raise FindingError(f"finding {i} is not an object")
        if not isinstance(raw.get("severity"), str) or raw["severity"] not in SEVERITY_RANK:
            raise FindingError(f"finding {i} has no single severity")
        section = raw["section"].strip() if (sections is not None or either) and _text(raw.get("section")) else None
        if sections is not None and section is None:
            raise FindingError(f"finding {i} missing section")
        if sections is not None and section not in sections:
            raise FindingError(f"finding {i} names a section the ticket does not have")
        if section is None:
            if not isinstance(raw.get("file"), str) or not raw["file"]:
                raise FindingError(f"finding {i} missing file")
            if not is_int(raw.get("line")) or raw["line"] < 1:
                raise FindingError(f"finding {i} missing line")
        if not _text(raw.get("finding")):
            raise FindingError(f"finding {i} missing text")
        found = {
            "id": raw["id"] if isinstance(raw.get("id"), str) and raw["id"] else f"{juror}-{i + 1}",
            "severity": raw["severity"],
            "file": section or raw["file"],
            "line": 1 if section else int(raw["line"]),
            "finding": raw["finding"],
        }
        if section:
            found["section"] = section
        if isinstance(raw.get("suggested_fix"), str):
            found["suggested_fix"] = raw["suggested_fix"]
        for key in ("rule", "change", "safe_placeholder", "repeats"):
            if _text(raw.get(key)):
                found[key] = raw[key].strip()
        if changed_files is not None and not section and found["file"] not in changed_files and found["file"] not in gone:
            raise FindingError(f"finding {found['id']} is not on a changed file")
        out.append(found)
    return out


def _in_scope(finding: dict, changed: list[dict], previous_kept: list[dict], gone: list[str]) -> bool:
    if any(c.get("file") == finding["file"] and c.get("line") == finding["line"] for c in changed):
        return True
    if not finding.get("section") and finding["file"] in gone:
        return True  # None of its lines is in the pull request now, so no line can put it out of scope.
    if finding.get("section"):
        return any((k.get("section") or k.get("file")) == finding["section"] for k in previous_kept)
    return any(k.get("file") == finding["file"] and is_int(k.get("line")) and abs(k["line"] - finding["line"]) <= 5 for k in previous_kept)


def scope_later_round(findings: list[dict], round_no: int, changed: list[dict], previous_kept: list[dict], gone: list[str] = ()) -> tuple[list[dict], list[dict]]:
    """(findings in scope, late blockers). A new finding on an unchanged line is refused unless it is a blocker."""
    if round_no <= 1:
        return findings, []
    kept, late = [], []
    for f in findings:
        if _in_scope(f, changed, previous_kept, gone):
            kept.append(f)
        elif f["severity"] == "blocker":
            late.append(f)
        else:
            raise FindingError(f"finding_out_of_scope: {f['file']}:{f['line']}")
    return kept, late


def parse_ballot(reply, merged_ids: list[str]) -> list[dict]:
    """One voter's ballot: exactly one keep or drop for every merged finding."""
    items = _items(reply, "votes")
    if items is None:
        raise FindingError("vote reply is not a list")
    votes: list[dict] = []
    seen: set[str] = set()
    for raw in items:
        if not isinstance(raw, dict):
            raise FindingError("vote is not an object")
        fid, vote = raw.get("finding_id"), raw.get("vote")
        if vote is None and isinstance(raw.get("keep"), bool):
            # The other way models write it. A ballot that says both, and not the same, is refused below.
            vote = "keep" if raw["keep"] else "drop"
        elif isinstance(raw.get("keep"), bool) and raw["keep"] != (vote == "keep"):
            raise FindingError("vote says keep and drop")
        if not isinstance(fid, str) or vote not in ("keep", "drop"):
            raise FindingError("vote missing finding_id or vote")
        if fid not in merged_ids:
            raise FindingError(f"vote names unknown finding {fid}")
        if fid in seen:
            raise FindingError(f"ballot votes twice on {fid}")
        seen.add(fid)
        votes.append({"finding_id": fid, "vote": vote})
    for fid in merged_ids:
        if fid not in seen:
            raise FindingError(f"ballot missing vote for {fid}")
    return votes
