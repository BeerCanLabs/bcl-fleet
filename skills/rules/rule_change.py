"""Whether an agent may make a change to the rule files, read from GitHub (docs/RULE_OWNERS.md)."""
from __future__ import annotations

from fleet_github import REPO, GateReadError, read, read_all, read_file, read_pull, rec, segment, text
from fleet_markers import is_sha
from rule_sections import refused_changes

#: What the markers mean, and the code that reads them and makes the sheets, are the owner's.
#: So is the code that makes the check count: the merge gate, and what runs the tests in CI.
OWNERS_FILE = "docs/RULE_OWNERS.md"
ALWAYS_OWNER = (OWNERS_FILE, "scripts/rule-sheets.py", "scripts/test/rule-sheets.test.ts", "scripts/ci/test.mjs", "scripts/pack-skill.mjs",
                "skills/board-ops/board_ops.py", "skills/board-ops/merge_gate.py")
GUARD = "skills/rules/"
#: Made from process/ by scripts/rule-sheets.py. A test in CI fails when one is not what process/ says.
MADE = "skills/rules/sheets/"
#: GitHub lists at most this many files in a comparison.
MAX_COMPARED_FILES = 300


def is_rule_file(path: str) -> bool:
    return path.startswith("process/") or _always_owner(path)


def _always_owner(path: str) -> bool:
    return path in ALWAYS_OWNER or (path.startswith(GUARD) and not path.startswith(MADE))


def _path(path: str) -> str:
    return "/".join(segment(p) for p in path.split("/"))


def _contents(repo: str, path: str, ref: str, missing: bool = False) -> str | None:
    said = read_file(f"/repos/{repo}/contents/{_path(path)}?ref={ref}")
    if said is None and not missing:
        raise GateReadError("incomplete_diff", f"{path} could not be read at {ref[:12]}")
    return said


def _is_plain_file(repo: str, path: str, ref: str) -> bool:
    """GitHub answers a link with the text of the file it leads to, which anyone could change later."""
    folder, _, name = path.rpartition("/")
    listed = read(f"/repos/{repo}/contents/{_path(folder)}?ref={ref}")
    return any(rec(f).get("name") == name and rec(f).get("type") == "file" for f in (listed if isinstance(listed, list) else []))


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
    if pr is not None:
        files = read_all(f"/repos/{repo}/pulls/{int(pr)}/files")
        if len(files) != pull["changed_files"]:
            raise GateReadError("incomplete_diff", "GitHub did not list every changed file")
    nothing = {"allowed": True, "head_sha": head, "checked": [], "refused": []}
    if pr is not None and not any(is_rule_file(text(f.get(k))) for f in files for k in ("filename", "previous_filename")):
        return nothing
    compared = rec(read(f"/repos/{repo}/compare/{segment(base)}...{head}"))
    start = text(rec(compared.get("merge_base_commit")).get("sha"))
    if not is_sha(start):
        raise GateReadError("github_failed", "GitHub did not say where the branch starts")
    # Only a repo that has owner markers has rules of the fleet: in any other, process/ is a folder like the rest. Read from
    # before the change, so a change cannot switch the check off.
    if all(_contents(repo, OWNERS_FILE, ref, missing=True) is None for ref in (start, segment(base))):
        return nothing
    if pr is None:
        files = compared.get("files")
        if not isinstance(files, list) or len(files) >= MAX_COMPARED_FILES:
            raise GateReadError("incomplete_diff", "GitHub did not list every changed file")
    checked, refused = [], []
    for f in map(rec, files):
        path, before, status = text(f.get("filename")), text(f.get("previous_filename")), f.get("status")
        moved = [(before, True, False)] if status == "renamed" and before else []
        for name, old, new in (*moved, (path, status not in ("added", "renamed", "copied"), status != "removed")):
            if not is_rule_file(name):
                continue
            checked.append(name)
            if _always_owner(name):
                refused.append({"file": name, "section": "(the whole file)", "why": "what the owner markers mean, and the code that checks them, are the owner's"})
            elif new and not _is_plain_file(repo, name, head):
                refused.append({"file": name, "section": "(the whole file)", "why": "a rule file must be a plain file, not a link"})
            else:
                latest = _contents(repo, name, segment(base), missing=True)
                if old and latest is None:
                    refused.append({"file": name, "section": "(the whole file)", "why": "the file was moved or removed on the target branch since; bring the branch up to date first"})
                    continue
                refused += refused_changes(_contents(repo, name, start) if old else None, _contents(repo, name, head) if new else None, name, latest)
    return {"allowed": not refused, "head_sha": head, "checked": checked, "refused": refused}
