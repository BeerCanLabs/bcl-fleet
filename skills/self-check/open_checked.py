"""Cody's check of a story before review (process/self-check.md): it decides whether the pull request is a draft.

The checks to make are the list on Cody's own rule sheet (cody-sheet.md, made by scripts/rule-sheets.py). The story, its
criteria and the pushed head come from GitHub. The tests are run by this code, in the factory's workspace or in a checkout
on this machine, never reported by the agent.
"""
from __future__ import annotations

import http.client
import json
import os
import re
import shlex
import signal
import subprocess
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

import rule_change
import workspace
from fleet_github import REPO, GateReadError, NoRedirect, read, read_all, read_file, rec, segment, text
from fleet_attempts import self_check_passed, stories_of
from fleet_markers import _SECRETS, escape_comments, format_marker, is_int, is_sha, one_line

SHEET = Path(__file__).resolve().parent / "cody-sheet.md"
HEADING = "## self-check.md: What is checked "
TIMEOUT_SECONDS = 1800
#: Not run by a command: a person or a page is the evidence (the story template's `verify`).
BY_HAND = ("manual", "visual", "doc")
MOVED = "The branch or the checkout changed while the checks ran. Commit, push and run it again."
START, END = "<!-- self-check:start -->", "<!-- self-check:end -->"
#: What a test needs from the environment. The run token and every other secret stay out of the code under test.
PASS_ON = ("PATH", "LANG", "LC_ALL", "TMPDIR", "TZ")
#: The story template's ways to verify a criterion.
WAYS = ("unit", "integration", "e2e", "visual", "manual", "doc")
#: Checks that no edit of the sheet can take away.
ALWAYS = {"pushed", "tests", "criteria"}
_KEY_BLOCK = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)|\A.*?-----END [A-Z ]*PRIVATE KEY-----", re.DOTALL)
_OWN_MARK = re.compile(r"<!--\s*(?:fleet-|self-check:)", re.IGNORECASE)


def _stop(error: str, reason: str) -> GateReadError:
    return GateReadError(error, reason)


def checks_on_sheet() -> list[str]:
    """The checks Cody's rule sheet asks for. One this tool cannot make, or a line it cannot read, is an error, never skipped."""
    _, found, rest = SHEET.read_text(encoding="utf-8").partition(HEADING)
    lines = [line for line in rest.partition("\n## ")[0].split("\n") if line.startswith("-")]
    names = [m.group(1) if (m := re.match(r"- `([a-z-]+)`: ", line)) else line for line in lines]
    unknown = [n for n in names if n not in CHECKS]
    if not found or unknown or not ALWAYS <= set(names):
        raise _stop("rule_sheet_unusable", f"Cody's rule sheet does not list the checks as this tool knows them: {', '.join(unknown) or 'one of ' + ', '.join(sorted(ALWAYS)) + ' is missing'}")
    return names


def _unreadable(why: str) -> GateReadError:
    return _stop("story_criteria_unreadable", f"{why} Write the story's criteria as in process/templates/story.md, so none is missed.")


def _header_criteria(body: str) -> dict[str, str] | None:
    """{id: verify} from the block at the top of the story, read strictly: what is not understood is an error."""
    lines = body.split("\n")
    starts = [i for i, line in enumerate(lines) if re.match(r"[\"']?acceptance_criteria[\"']?\s*:", line)]
    if not starts:
        return None
    if len(starts) > 1:
        raise _unreadable("The story has more than one acceptance_criteria block.")
    start = starts[0]
    if re.sub(r"#.*", "", lines[start].split(":", 1)[1]).strip():
        raise _unreadable("The acceptance_criteria block is not a list with one item for each line.")
    items: list[list[tuple[str, str]]] = []
    dash = keys = -1
    for line in lines[start + 1:]:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "\t" in line[:len(line) - len(line.lstrip())]:
            raise _unreadable("The acceptance_criteria block is indented with tabs.")
        indent = len(line) - len(line.lstrip(" "))
        item = re.match(r" *-( +)(?=\S)", line)
        if item and (dash < 0 or indent == dash):
            dash, keys = indent, indent + 1 + len(item.group(1))
            items.append([])
            line, indent = " " * keys + line[keys:], keys
        elif indent == 0:
            if re.match(r"(?:[A-Za-z_][A-Za-z0-9_]*\s*:|---\s*$)", line):
                break
            raise _unreadable(f"This line in acceptance_criteria is not indented: {line.strip()[:80]}")
        if not items or indent < keys:
            raise _unreadable(f"This line of acceptance_criteria is out of place: {line.strip()[:80]}")
        if indent > keys and re.match(r"-\s+[\"']?id[\"']?\s*:", line.strip()):
            raise _unreadable(f"This criterion is indented too far: {line.strip()[:80]}")
        if indent == keys:
            pair = re.match(r"([a-z_]+): *(.*)$", line[keys:])
            if not pair:
                raise _unreadable(f"This line of acceptance_criteria could not be read: {line.strip()[:80]}")
            items[-1].append((pair.group(1), re.sub(r"\s+#.*$", "", pair.group(2)).strip().strip("\"'")))
    out: dict[str, str] = {}
    for item in items:
        ids, ways = [v for k, v in item if k == "id"], [v for k, v in item if k == "verify"]
        if len(ids) != 1 or not re.fullmatch(r"[A-Za-z0-9_.-]+", ids[0]) or ids[0] in out:
            raise _unreadable("Every criterion needs one id of its own.")
        if len(ways) != 1 or ways[0] not in WAYS:
            raise _unreadable(f"{ids[0]} needs one verify: {', '.join(WAYS)}.")
        out[ids[0]] = ways[0]
    if not out:
        raise _unreadable("The acceptance_criteria block is empty.")
    return out


#: A line that begins with an id: "- **AC2.** ...", "### AC2: ...", "2. [ ] AC2 ...".
_ID_LINE = re.compile(r"\s*(?:#+ +)?(?:[-*+] +|\d+[.)] +)?(?:\[[ xX]\] *)?[*_`]*(([A-Za-z]+-?)[0-9]+[a-z]?)\b")


def _list_section(body: str) -> str:
    """What is under the heading Acceptance criteria, with the smaller headings in it."""
    every = list(re.finditer(r"^(#{1,6}) +Acceptance criteria\b.*$", body, re.MULTILINE | re.IGNORECASE))
    if len(every) > 1:
        raise _unreadable("The story has more than one heading Acceptance criteria.")
    if not every:
        return ""
    found = every[0]
    rest = body[found.end():]
    after = re.search(rf"^#{{1,{len(found.group(1))}}} ", rest, re.MULTILINE)
    return rest[:after.start()] if after else rest


def _listed_criteria(section: str) -> dict[str, str]:
    """{id: verify or ""} of a story that has only the list. A line that is neither a criterion nor part of one is an error."""
    out: dict[str, str] = {}
    for line in section.split("\n"):
        introduces = not out and re.match(r"[^\s*+|#-].*:$", line.strip()) and not _ID_LINE.match(line)
        if not line.strip() or introduces or line.startswith("#") or (out and re.match(r"(?:  |\t)", line)):
            continue
        name = re.match(r" ?(?:[-*+] |\d+[.)] )? *(?:\[[ xX]\] )?\*\*([A-Za-z]+-?[0-9]+[a-z]?)\b", line)
        if not name or name.group(1) in out:
            raise _unreadable(f"This line of the acceptance criteria has no id of its own: {line.strip()[:80]}")
        way = re.findall(r"verify: *([^)*]+)", line)
        out[name.group(1)] = way[0].strip() if len(way) == 1 else ""
    return out


def _none_left(section: str, known) -> None:
    """Every line that begins like a criterion's id names one that was read."""
    kinds = {re.sub(r"[0-9]+[a-z]?$", "", n) for n in known}
    for line in section.split("\n"):
        m = _ID_LINE.match(line)
        bold = m and line[:m.start(1)].endswith("**")
        if m and (bold or m.group(2) in kinds) and m.group(1) not in known:
            raise _unreadable(f"This line names a criterion that is not in the list: {line.strip()[:80]}")


def criteria_of(body: str) -> dict[str, str]:
    """{id: verify} of every acceptance criterion of the story. Raises when one could have been missed."""
    body = body.replace("\r\n", "\n").replace("\r", "\n")
    for gone in re.findall(r"<!--.*?-->", body, flags=re.DOTALL):
        # Marks of a comment that are meant as text would take the criteria between them away without a word.
        begins = any((m := _ID_LINE.match(line)) and line[:m.start(1)].endswith("**") for line in gone.split("\n"))
        if begins or re.search(r"^#+ +Acceptance criteria\b", gone, re.MULTILINE | re.IGNORECASE):
            raise _unreadable("A comment in the story hides acceptance criteria. Remove it.")
    head, section = _header_criteria(body), _list_section(re.sub(r"<!--.*?-->", "", body, flags=re.DOTALL))
    if head is None:
        listed = _listed_criteria(section)
        wrong = [n for n, way in listed.items() if way and way not in WAYS]
        if wrong:
            raise _unreadable(f"{wrong[0]} needs one verify: {', '.join(WAYS)}.")
        _none_left(section, listed)
        return listed
    # The block is what counts. It may hold more than the list: UX grooming lists its criteria under a heading of its own.
    begins = [(line, _ID_LINE.match(line)) for line in section.split("\n")]
    listed = {m.group(1) for line, m in begins if m and line[:m.start(1)].endswith("**")}
    # Anywhere else, as in a table, a bold word counts only when it is named like the criteria in the block.
    kinds = {re.sub(r"[0-9]+[a-z]?$", "", n) for n in head}
    listed |= {n for n in re.findall(r"\*\*([A-Za-z]+-?[0-9]+[a-z]?)\b", section) if re.sub(r"[0-9]+[a-z]?$", "", n) in kinds}
    if listed - set(head):
        raise _unreadable(f"The list below names criteria that the block at the top does not have: {', '.join(sorted(listed - set(head)))}.")
    _none_left(section, head)
    loose = next((line for line in section.split("\n") if listed and re.match(r"(?:[-*+]|\d+[.)]) ", line) and not _ID_LINE.match(line)), None)
    if loose:
        raise _unreadable(f"This line of the acceptance criteria has no id: {loose.strip()[:80]}")
    return head


def _has_secret(*texts: str) -> bool:
    return any(p.search(t) for p in _SECRETS for t in texts)


def _hide(said: str) -> str:
    said = _KEY_BLOCK.sub("[redacted secret-shaped text]", said)
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    said = said.replace(token, "[redacted secret-shaped text]") if token else said
    return "\n".join("[redacted secret-shaped text]" if _has_secret(line) else line for line in said.splitlines())


def _alone() -> list[str]:
    """What starts a command with its own view of processes: it cannot read another process's environment, where the run
    token is, and everything it started ends with it. Empty when this machine does not allow that.

    A shell stays above the command: the first process of such a space ignores signals it sends itself, so a test that
    aborts would otherwise go on and pass. A command of root gives up the right to unmount /proc, which hides the rest.
    """
    if _alone.found is None:
        root = os.geteuid() == 0
        way = ["unshare", *([] if root else ["--user", "--map-current-user"]), "--pid", "--fork", "--mount-proc", "--kill-child", "--",
               *(["setpriv", "--bounding-set", "-sys_admin,-sys_ptrace", "--"] if root else []), "sh", "-c", '"$@"; exit $?', "sh"]
        try:
            ok = subprocess.run([*way, "sh", "-c", "! umount /proc 2>/dev/null"], capture_output=True, timeout=20, check=False).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            ok = False
        _alone.found = way if ok else []
    return _alone.found


_alone.found = None


def _run(command: list[str], where: Path, seconds: float) -> dict:
    with tempfile.TemporaryFile() as out, tempfile.TemporaryDirectory() as home:
        env = {**{k: os.environ[k] for k in PASS_ON if k in os.environ}, "HOME": home}
        try:
            process = subprocess.Popen([*_alone(), *command], cwd=where, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        except (OSError, ValueError) as err:
            return {"passed": False, "output": f"could not start: {getattr(err, 'strerror', None) or err}"}
        try:
            code = process.wait(timeout=seconds)
        except subprocess.TimeoutExpired:
            code = None
        finally:
            # What the tests left running goes with them.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
        out.seek(max(0, out.seek(0, os.SEEK_END) - 60_000))
        said = out.read().decode("utf-8", "replace")
    return {"passed": code == 0, "stopped": code is None, "seconds": seconds, "output": said}


def _shown(done: dict) -> str:
    """What a command said, without secrets and cut at a line, so a cut never leaves half of a secret unseen."""
    lines = _hide(done["output"]).split("\n")
    while len(lines) > 1 and sum(map(len, lines)) + len(lines) > 3000:
        lines.pop(0)
    said = "\n".join(lines)[-3000:]
    return f"stopped after {done['seconds']:g} s\n{said}" if done.get("stopped") else said


def _git(where: Path, *args: str, more: dict | None = None) -> str:
    try:
        # A setting of the checkout can make git start a program, so git gets no more than the tests do.
        done = subprocess.run([*_alone(), "git", *workspace.GIT_SAFE, "-C", str(where), *args], capture_output=True, text=True, timeout=300, env={**{k: os.environ[k] for k in (*PASS_ON, "HOME") if k in os.environ}, **(more or {})}, check=False)
    except (OSError, subprocess.TimeoutExpired):
        done = None
    if done is None or done.returncode != 0:
        raise GateReadError("checkout_unusable", f"git {args[0]} failed in the checkout")
    return done.stdout


class Checkout:
    """A working copy on this machine."""

    fresh = False

    def __init__(self, where: Path):
        self.where = where

    def start(self, commit: str) -> None:
        """The checks run in the working copy itself."""

    def changed(self) -> list[str]:
        """The working copy is compared with the commit again when everything has run."""
        return []

    def end(self) -> None:
        """Nothing was made."""

    @property
    def isolated(self) -> bool:
        return bool(_alone())

    def run(self, command: list[str], seconds: float) -> dict:
        return _run(command, self.where, seconds)

    def settings(self) -> str:
        return _git(self.where, "config", "--local", "--list")

    def misleading(self) -> list[str]:
        posix = lambda pattern: pattern.replace("[[:space:]]", r"\s")
        return [workspace.name_of(s) for s in _git(self.where, "config", "--list", "--show-scope").splitlines() if re.match(posix(workspace.MISLEADING), s, re.IGNORECASE) and not re.match(posix(workspace.HARMLESS), s)]

    def dirty(self) -> bool:
        with tempfile.TemporaryDirectory() as folder:
            index = {"GIT_INDEX_FILE": str(Path(folder) / "index")}
            _git(self.where, "read-tree", "HEAD", more=index)
            return bool(_git(self.where, *workspace.STATUS, more=index).strip())

    def hidden(self) -> list[str]:
        return [line[2:] for line in _git(self.where, "ls-files", "-v").splitlines() if line[:1] == "S" or line[:1].islower()]

    def head(self) -> str:
        return _git(self.where, "rev-parse", "HEAD").strip()

    def ignored(self) -> list[str]:
        """Files git ignores that are in the checkout. The tests can use them, and nobody else has them."""
        usual = ("node_modules/", "__pycache__/", ".venv/", "venv/")
        found = [line[3:] for line in _git(self.where, "status", "--porcelain", "--ignored", "--untracked-files=normal").splitlines() if line.startswith("!! ")]
        return [f for f in found if not f.endswith(usual)]


def _place(repo: str, checkout):
    """Where the checks run: the checkout that was named, else the run's workspace."""
    if (checkout is None or checkout == "") and workspace.available():
        return workspace.Workspace(repo)
    where = Path(str(checkout or ""))
    if not where.is_absolute() or not (where / ".git").exists():
        raise GateReadError("input_invalid", "checkout must be the full path of the repo's working copy")
    return Checkout(where)


def _command(value, name: str) -> list[str]:
    if not isinstance(value, list) or not value or not all(isinstance(v, str) and v and "\0" not in v for v in value):
        raise GateReadError("input_invalid", f"{name} must be a command as a list of words, for example [\"npm\", \"test\"]")
    return value


# --- the checks: each returns what is wrong, empty when it passes ----------------------------------------------------

def _pushed(w: dict) -> list[str]:
    place, wrong = w["place"], []
    if place.settings() != w["git_settings"]:
        wrong.append("The git settings of the checkout changed while the checks ran.")
    misleading = place.misleading()
    if misleading:
        wrong.append(f"The checkout has git settings that make git look at other files than the tests use: {', '.join(misleading[:5])}. Remove them. When the repo needs one, stop and tell a person.")
    if place.dirty():
        wrong.append("The checkout has changes that are not committed.")
    hidden = place.hidden()
    if hidden:
        wrong.append(f"Git is told not to look at changes in {', '.join(hidden[:5])} (skip-worktree or assume-unchanged).")
    if w["local"] != w["head"]:
        wrong.append(f"The checkout is at {w['local'][:12]} and the pushed branch at {w['head'][:12]}. Pull or push, so both are the same commit; never force.")
    return wrong


def _tests(w: dict) -> list[str]:
    done = w["place"].run(w["test_command"], w["seconds"])
    if done["passed"]:
        changed = w["changed"] = w["place"].changed()
        return [f"The tests changed files of the commit: {', '.join(changed)}. What they checked is not what was pushed. Commit the change, or let the tests only report it."] if changed else []
    if done.get("stopped") and isinstance(w["place"], workspace.Workspace):
        return [f"The tests did not finish in the {done['seconds'] / 60:g} minutes one command gets in the workspace. Make them faster, or let the repo's test_command run fewer of them and CI the rest.\n{_shown(done)}"]
    return [f"The tests fail: {' '.join(w['test_command'])}\n{_shown(done)}"]


def _criteria(w: dict) -> list[str]:
    wrong = []
    for name, verify in w["criteria"].items():
        given = w["evidence"].get(name)
        if given is None:
            wrong.append(f"{name} has no check. Every acceptance criterion of the story needs one.")
        elif given.get("command") is not None:
            command = given["command"]
            done = w["place"].run(command, w["seconds"])
            w["shown"].append((name, "passed" if done["passed"] else "FAILED", f"`{one_line(' '.join(command)).replace('`', '')}`"))
            if not done["passed"]:
                wrong.append(f"{name} is not met: {' '.join(command)}\n{_shown(done)}")
            elif changed := [f for f in w["place"].changed() if f not in w.get("changed", [])]:
                wrong.append(f"The command that checks {name} changed files of the commit: {', '.join(changed)}. What is checked after it is not what was pushed. Let it only report.")
        elif verify not in BY_HAND:
            wrong.append(f"{name} is verified by {verify or 'a test'}, so it needs a command that checks it.")
        elif not text(given.get("evidence")).strip():
            wrong.append(f"{name} names no evidence.")
        else:
            w["shown"].append((name, f"not run ({verify})", one_line(given["evidence"])))
    wrong += [f"{name} is not a criterion of the story." for name in w["evidence"] if name not in w["criteria"]]
    return wrong


def _rules(w: dict) -> list[str]:
    return [f"{r['file']}, {r['section']}: {r['why']}. Only a person may change it." for r in rule_change.run(w["repo"], branch=w["branch"])["refused"]]


def _repo_test_command(repo: str, base: str) -> list[str] | None:
    """test_command of sdlc.yaml on the default branch, when the repo sets one. Any form but one plain command is an error."""
    said = (read_file(f"/repos/{repo}/contents/sdlc.yaml?ref={segment(base)}") or "").replace("\r\n", "\n")
    found = re.findall(r"^[\"']?test_command[\"']?[ \t]*:(.*)$", said, re.MULTILINE)
    if not found:
        return None
    wrong = _stop("settings_unreadable", "test_command in sdlc.yaml must be one command on one line, such as npm test. Put anything longer in a script and name that.")
    value = found[0].strip()
    try:
        if value[:1] in ("'", '"'):
            end = value.index(value[0], 1)
            value, rest = value[1:end], value[end + 1:].strip()
            if rest and not rest.startswith("#"):
                raise wrong
            words = shlex.split(value)
        elif value.startswith("["):
            words = json.loads(value)
        else:
            words = shlex.split(re.sub(r"(?:^|\s)#.*$", "", value))
        if len(found) > 1 or words in (["null"], ["~"]) or any(re.search(r"[;&|<>`$]", w) for w in words):
            raise wrong
        return _command(words, "test_command in sdlc.yaml")
    except (ValueError, TypeError):
        raise wrong from None


CHECKS = {"pushed": _pushed, "tests": _tests, "criteria": _criteria, "rules": _rules}


def _write(method: str, path: str, body: dict, headers: dict | None = None) -> dict:
    """The writes of this skill, all on the one pull request. Cody's own GitHub App makes them, through the factory."""
    base, token = ((os.environ.get(k) or "").strip().rstrip("/") for k in ("GITHUB_BASE_URL", "FACTORY_RUN_TOKEN"))
    req = urllib.request.Request(base + path, data=json.dumps(body).encode("utf-8"), method=method, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "fleet-self-check", **(headers or {})})
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=30) as resp:
            return rec(json.loads(resp.read().decode("utf-8")))
    except urllib.error.HTTPError as err:
        with err:
            raise GateReadError("pull_request_not_changed", f"GitHub answered {err.code}; look at the pull request before trying again") from None
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError):
        raise GateReadError("pull_request_not_changed", "GitHub gave no usable answer; look at the pull request before trying again") from None


def _send(method: str, path: str, body: dict) -> dict:
    if _has_secret(*(v for v in body.values() if isinstance(v, str))):
        raise GateReadError("secret_rejected", "The text for the pull request holds something shaped like a secret.")
    return _write(method, path, body)


def _set_draft(repo: str, pull: dict, draft: bool) -> None:
    """GitHub offers this change through GraphQL only. The header names the org to the factory, which picks the app's token by it."""
    field = "convertPullRequestToDraft" if draft else "markPullRequestReadyForReview"
    query = f"mutation($id: ID!) {{ {field}(input: {{pullRequestId: $id}}) {{ pullRequest {{ isDraft }} }} }}"
    said = _write("POST", "/graphql", {"query": query, "variables": {"id": text(pull.get("node_id"))}}, {"X-GitHub-Org": repo.split("/")[0]})
    if rec(rec(rec(said.get("data")).get(field)).get("pullRequest")).get("isDraft") is not draft:
        raise GateReadError("draft_state_not_changed", f"GitHub did not {'turn the pull request back into a draft' if draft else 'mark the pull request ready for review'}. The agent's GitHub App needs pull requests: write and contents: write.")


def _result(w: dict, names: list[str], failed: list[dict]) -> str:
    cell = lambda said: said.replace("\\", "\\\\").replace("|", "\\|")
    rows = [f"| {n} | {state} | {cell(how)} |" for n, state, how in w["shown"]]
    whose = "set by the repo" if w["repo_command"] else "named by Cody, because `sdlc.yaml` on the default branch sets no `test_command`. To settle it, add one line there, for example `test_command: npm test`"
    if failed:
        # The first line says what failed. The output of the tests stays with Cody.
        said = [f"**Not ready for review.** Cody's check failed on `{w['head']}`, so this stays a draft:", "", *(f"- {f['check']}: {one_line(f['problem'].split(chr(10))[0])[:300]}" for f in failed)]
    else:
        said = [f"Cody's check passed on `{w['head']}`: {', '.join(names)}."]
    lines = ["## Self-check", "", *said, "", f"Tests: `{one_line(' '.join(w['test_command'])).replace('`', '')}` ({whose})."]
    if w["place"].fresh:
        lines += ["They ran in a new copy of this commit, with the packages that were installed in the workspace."]
    if rows:
        lines += ["Cody named the check of each criterion; read whether it proves it.", "", "| Criterion | Result | Check or evidence |", "|---|---|---|", *rows]
    if w["ignored"]:
        lines += ["", f"Present in the checkout and ignored by git, so not in this branch: {one_line(', '.join(w['ignored'][:10])).replace('`', '')}."]
    if not w["place"].isolated:
        lines += ["", "This machine could not keep the tests apart from other processes, so code under test could have read their environment."]
    record = {"v": 1, "story": w["story"], "head_sha": w["head"], "isolated": w["place"].isolated, "passed": not failed, "checks": names, "criteria": list(w["criteria"])}
    # The record is the last line of the text, as for every fleet record (docs/rev-flip.md section 4).
    shown = escape_comments("\n".join(lines))
    return f"{START}\n{shown}\n{END}\n\n{format_marker('fleet-self-check', record)}"


def _record_only(found: re.Match) -> str:
    """Nothing for a record, whole or without its end; anything else stays, because a person wrote it."""
    if found.group(1):
        said = found.group(1)
    else:
        said = found.group(2).strip()
    try:
        json.loads(said)
        return ""
    except RecursionError:
        return ""
    except ValueError:
        return "" if re.fullmatch(r'\{"v": ?1,', said) else found.group(0)  # Broken by a new line after its first field.


def _without_result(body: str) -> str:
    # A record that lost its end goes only when its line holds nothing else; what is left of any other is for a person.
    body = re.sub(r"<!--\s*fleet-self-check\s*(\{[^\n]*?\})\s*-->|^<!--\s*fleet-self-check\s*(\{[^\n\r]*)(?=\r?$)", _record_only, body, flags=re.MULTILINE)
    return re.sub(rf"\n*{re.escape(START)}.*?{re.escape(END)}", "", body, flags=re.DOTALL).rstrip()


def _head(repo: str, branch: str) -> str:
    return text(rec(rec(read(f"/repos/{repo}/branches/{segment(branch)}")).get("commit")).get("sha"))


def _ours(repo: str, story: int, base: str, pull: dict) -> dict:
    """The pull request, when it is open for this story and its text can take the result."""
    number, body = pull.get("number"), text(pull.get("body"))
    if text(pull.get("state")) == "closed":
        raise GateReadError("pull_request_not_open", f"Pull request #{number} was closed.")
    if text(rec(pull.get("base")).get("ref")) != base or story not in stories_of(body, repo):
        raise GateReadError("other_pull_request", f"Pull request #{number} is open from this branch, but not into {base} for story #{story}.")
    left = _without_result(body)
    if START in left or END in left or re.search(r"<!--\s*fleet-self-check\s*\{", left):
        raise GateReadError("result_marks_broken", f"In the text of pull request #{number} the last result is damaged: one of the lines {START} and {END} is gone, or the end of the fleet-self-check record. Repair or remove it, so nobody's text is removed with it.")
    return pull


def _draft_until_checked(repo: str, story: int, branch: str, base: str) -> dict | None:
    """The branch's pull request. One that is ready becomes a draft now, before anything can fail or stop: whatever happens
    to this run, nobody reviews a commit that did not pass."""
    here = lambda p: text(rec(rec(p.get("head")).get("repo")).get("full_name")).lower() == repo.lower()
    mine = lambda p: text(rec(p.get("head")).get("ref")) == branch and here(p)
    pulls = read_all(f"/repos/{repo}/pulls")
    pull = next((p for p in pulls if mine(p)), None)
    if pull is None:
        # A repair on a new branch never reaches the pull request it is for.
        other = next((p for p in pulls if here(p) and rec(p.get("user")).get("type") == "Bot" and text(rec(p.get("base")).get("ref")) == base and story in stories_of(text(p.get("body")), repo)), None)
        if other:
            raise GateReadError("other_pull_request", f"Pull request #{other.get('number')} is open for story #{story}, on the branch {text(rec(other.get('head')).get('ref'))}. Work on that branch: "
                                "give it to workspace_open as `branch` at the start of a run. When this run has another branch open already, end it and wake Flo with outcome failed and this sentence as needs.")
        return None
    if text(rec(pull.get("base")).get("ref")) != base or story not in stories_of(text(pull.get("body")), repo):
        return _ours(repo, story, base, pull)
    if pull.get("draft") is not True and not self_check_passed(text(pull.get("body")), text(rec(pull.get("head")).get("sha"))):
        _set_draft(repo, pull, True)
    return _ours(repo, story, base, pull)


def _open(repo: str, story: int, branch: str, base: str, title: str, body: str) -> dict:
    closes = "" if story in stories_of(body, repo) else f"Closes #{story}\n\n"
    pull = _send("POST", f"/repos/{repo}/pulls", {"title": title, "head": f"{repo.split('/')[0]}:{branch}", "base": base, "draft": True, "body": f"{closes}{body}"})
    if not is_int(pull.get("number")):
        raise GateReadError("pull_request_not_changed", "GitHub's answer names no pull request; look whether it exists before trying again")
    return pull


def _asked(repo, story, branch) -> tuple[int, str]:
    if not isinstance(repo, str) or not REPO.fullmatch(repo) or not is_int(story) or story < 1 or not isinstance(branch, str) or not branch:
        raise GateReadError("input_invalid", "repo must be owner/name, story a number and branch a name")
    base = text(rec(read(f"/repos/{repo}")).get("default_branch"))
    if not base or branch == base:
        raise GateReadError("input_invalid", "branch must be a pushed branch other than the default one")
    return int(story), base


def _texts(title, body) -> None:
    if not isinstance(title, str) or not title.strip() or not isinstance(body, str):
        raise GateReadError("input_invalid", "title and body are required")
    if _OWN_MARK.search(body):
        raise GateReadError("input_invalid", "body may not hold a fleet record or the marks of a self-check; the tool adds its own")


def open_draft(repo, story, branch, title, body) -> dict:
    """The draft of the first push. The story's branch gets one pull request, always as a draft."""
    story, base = _asked(repo, story, branch)
    pull = _draft_until_checked(repo, story, branch, base)
    if pull is not None:
        return {"opened": False, "pr": int(pull["number"])}
    _texts(title, body)
    return {"opened": True, "pr": int(_open(repo, story, branch, base, title, body.rstrip())["number"])}


def run(repo, story, branch, checkout, title, body, test_command, criteria, seconds=None) -> dict:
    story, base = _asked(repo, story, branch)
    pull = _draft_until_checked(repo, story, branch, base)

    _texts(title, body)
    if not isinstance(criteria, list) or not all(isinstance(c, dict) and isinstance(c.get("id"), str) for c in criteria) or len({c["id"] for c in criteria}) != len(criteria):
        raise GateReadError("input_invalid", "criteria must be a list of {id, command or evidence}, each id once")
    for c in criteria:
        if c.get("command") is not None:
            _command(c["command"], f"the command of {c['id']}")
    words = [w for c in criteria for v in c.values() for w in (v if isinstance(v, list) else [v]) if isinstance(w, str)]
    if _has_secret(title, body, *words, *(w for w in (test_command if isinstance(test_command, list) else []) if isinstance(w, str))):
        raise GateReadError("secret_rejected", "The title, the body or a check holds text shaped like a secret.")
    seconds = TIMEOUT_SECONDS if seconds is None else seconds
    if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 0 < seconds <= 7200:
        raise GateReadError("input_invalid", "timeout_seconds must be a number up to 7200")
    place = _place(repo, checkout)
    names = checks_on_sheet()
    head = _head(repo, branch)
    if not is_sha(head):
        raise GateReadError("input_invalid", "branch must be a pushed branch other than the default one")
    asked = criteria_of(text(rec(read(f"/repos/{repo}/issues/{story}")).get("body")))
    if not asked:
        raise GateReadError("story_without_criteria", f"Story #{story} lists no acceptance criteria, so nothing can be checked against it.")
    set_by_repo = _repo_test_command(repo, base)
    if not set_by_repo and not test_command:
        raise GateReadError("input_invalid", "Nothing says how to run the tests. Pass test_command, for example [\"npm\", \"test\"], and add a line such as `test_command: npm test` to sdlc.yaml on the default branch, so every run uses the same one.")
    w = {"repo": repo, "story": story, "branch": branch, "head": head, "place": place, "seconds": seconds,
         "local": place.head(), "git_settings": place.settings(), "ignored": place.ignored(),
         "test_command": set_by_repo or _command(test_command, "test_command"), "repo_command": bool(set_by_repo),
         "criteria": asked, "evidence": {c["id"]: c for c in criteria}, "shown": []}

    failed = []
    try:
        for name in names:
            wrong = CHECKS[name](w)
            failed += [{"check": name, "problem": p[:4000]} for p in wrong]
            if wrong and name == "pushed":
                break  # What would be tested is not what would be reviewed.
            if name == "pushed":
                place.start(head)
    finally:
        place.end()
    # Tests may take long and may write files: the result is for this commit only.
    if not failed and _pushed({**w, "local": place.head(), "head": _head(repo, branch)}):
        failed = [{"check": "pushed", "problem": MOVED}]

    result = _result(w, names, failed)
    if pull is None:
        pull = _open(repo, story, branch, base, title, f"{body.rstrip()}\n\n{result}")
    else:
        # Read again: people and agents may have changed its text or state while the tests ran.
        pull = _ours(repo, story, base, rec(read(f"/repos/{repo}/pulls/{int(pull['number'])}")))
        # Back to a draft before anything else, so nobody reviews work that failed.
        if failed and pull.get("draft") is not True:
            _set_draft(repo, pull, True)
        _send("PATCH", f"/repos/{repo}/pulls/{int(pull['number'])}", {"body": f"{_without_result(text(pull.get('body')))}\n\n{result}"})
    if not failed:
        if pull.get("draft") is not False:
            _set_draft(repo, pull, False)
        # GitHub marks a pull request ready, not a commit: one pushed in this moment was not checked.
        if _head(repo, branch) != head:
            _set_draft(repo, pull, True)
            failed = [{"check": "pushed", "problem": MOVED}]
    return {"passed": not failed, "ready_for_review": not failed, "pr": int(pull["number"]), "head_sha": head, "checks": names, "isolated": w["place"].isolated, **({"failed": failed} if failed else {})}
