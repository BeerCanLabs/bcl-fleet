"""Whether an agent may make a change to the rule files, read from GitHub (docs/RULE_OWNERS.md)."""
from __future__ import annotations

from fleet_github import REPO, GateReadError, read, read_file, read_pull, rec, segment, text
from fleet_markers import is_sha
from rule_sections import refused_changes

#: What the markers mean is the owner's own rule.
ALWAYS_OWNER = "docs/RULE_OWNERS.md"
#: GitHub lists at most this many files in a comparison.
MAX_COMPARED_FILES = 300


def is_rule_file(path: str) -> bool:
    return path.startswith("process/") or path == ALWAYS_OWNER


def _contents(repo: str, path: str, ref: str) -> str:
    said = read_file(f"/repos/{repo}/contents/{'/'.join(segment(p) for p in path.split('/'))}?ref={ref}")
    if said is None:
        raise GateReadError("incomplete_diff", f"{path} could not be read at {ref[:12]}")
    return said


def run(repo, pr=None, branch=None) -> dict:
    if (pr is None) == (branch is None):
        raise GateReadError("input_invalid", "give pr or branch, not both")
    if pr is not None:
        pull = read_pull(repo, pr)
        base, head = pull["base"], pull["head"]
    else:
        if not isinstance(repo, str) or not REPO.fullmatch(repo) or not isinstance(branch, str) or not branch:
            raise GateReadError("input_invalid", "repo must be owner/name and branch a name")
        base = text(rec(read(f"/repos/{repo}")).get("default_branch"))
        head = text(rec(rec(read(f"/repos/{repo}/branches/{segment(branch)}")).get("commit")).get("sha"))
    if not base or not is_sha(head):
        raise GateReadError("github_failed", f"GitHub's answer for {repo} is incomplete")
    compared = rec(read(f"/repos/{repo}/compare/{segment(base)}...{head}"))
    start, files = text(rec(compared.get("merge_base_commit")).get("sha")), compared.get("files")
    if not is_sha(start) or not isinstance(files, list) or len(files) >= MAX_COMPARED_FILES:
        raise GateReadError("incomplete_diff", "GitHub did not list every changed file")
    checked, refused = [], []
    for f in map(rec, files):
        path, before = text(f.get("filename")), text(f.get("previous_filename"))
        for name, old, new in ((before, True, False), (path, f.get("status") not in ("added", "renamed", "copied"), f.get("status") != "removed")):
            if not name or not is_rule_file(name) or (name == before and f.get("status") != "renamed"):
                continue
            checked.append(name)
            if name == ALWAYS_OWNER:
                refused.append({"file": name, "section": "(the whole file)", "why": "what the owner markers mean is the owner's"})
            else:
                refused += refused_changes(_contents(repo, name, start) if old else None, _contents(repo, name, head) if new else None, name)
    return {"allowed": not refused, "head_sha": head, "checked": checked, "refused": refused}
