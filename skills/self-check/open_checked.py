"""Cody's check of a story before its pull request (process/self-check.md), and the pull request it allows.

The checks to make are the list on Cody's own rule sheet (cody-sheet.md, made by scripts/rule-sheets.py). The story, its
criteria and the pushed head come from GitHub; the tests are run here, in the checkout, never reported by the agent.
"""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

import rule_change
from fleet_github import REPO, GateReadError, NoRedirect, read, read_all, rec, segment, text
from fleet_markers import _SECRETS, escape_comments, format_marker, is_int, is_sha, one_line

SHEET = Path(__file__).resolve().parent / "cody-sheet.md"
HEADING = "## self-check.md: What is checked "
TIMEOUT_SECONDS = 1800
#: Not run by a command: a person or a page is the evidence (the story template's `verify`).
BY_HAND = ("manual", "visual", "doc")
START, END = "<!-- self-check:start -->", "<!-- self-check:end -->"
#: What a test needs from the environment. The run token and every other secret stay out of the code under test.
PASS_ON = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ")


def checks_on_sheet() -> list[str]:
    """The checks Cody's rule sheet asks for. One this tool cannot make is an error, never skipped."""
    _, found, rest = SHEET.read_text(encoding="utf-8").partition(HEADING)
    names = re.findall(r"^- `([a-z-]+)`:", rest.partition("\n## ")[0], re.MULTILINE)
    if not found or not names or set(names) - set(CHECKS):
        raise GateReadError("rule_sheet_unusable", f"Cody's rule sheet asks for checks this tool does not make: {', '.join(sorted(set(names) - set(CHECKS))) or 'none found'}")
    return names


def criteria_of(body: str) -> dict[str, str]:
    """{id: verify} of the story's acceptance criteria, from the block at its top or its list."""
    out: dict[str, str] = {}
    head = re.search(r"^acceptance_criteria:[^\n]*\n((?:[ -].*\n|\n)*)", body, re.MULTILINE)
    for item in re.split(r"^\s*- (?=id:)", head.group(1), flags=re.MULTILINE)[1:] if head else []:
        name = re.match(r"id:\s*[\"']?([A-Za-z0-9_.-]+)", item)
        verify = re.search(r"^\s*verify:\s*[\"']?([a-z0-9]+)", item, re.MULTILINE)
        if name:
            out[name.group(1)] = verify.group(1) if verify else ""
    if not out:
        for name, said in re.findall(r"^\s*[-*] \*\*([A-Za-z]+[0-9]+)\.?\*\*(.*)$", body, re.MULTILINE):
            verify = re.search(r"verify:\s*([a-z0-9]+)", said)
            out[name] = verify.group(1) if verify else ""
    return out


def _hide(said: str) -> str:
    return "\n".join("[redacted secret-shaped text]" if any(p.search(line) for p in _SECRETS) else line for line in said.splitlines())


def _run(command: list[str], where: Path, seconds: float) -> dict:
    env = {k: os.environ[k] for k in PASS_ON if k in os.environ}
    with tempfile.TemporaryFile() as out:
        try:
            process = subprocess.Popen(command, cwd=where, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as err:
            return {"passed": False, "output": f"could not start: {err.strerror or err}"}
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
        out.seek(max(0, out.seek(0, os.SEEK_END) - 3000))
        said = _hide(out.read().decode("utf-8", "replace"))
    return {"passed": code == 0, "output": said if code is not None else f"stopped after {seconds:g} s\n{said}"}


def _git(where: Path, *args: str) -> str:
    done = subprocess.run(["git", "-C", str(where), *args], capture_output=True, text=True, timeout=60, env={k: os.environ[k] for k in PASS_ON if k in os.environ}, check=False)
    if done.returncode != 0:
        raise GateReadError("checkout_unusable", f"git {args[0]} failed in the checkout")
    return done.stdout


def _command(value, name: str) -> list[str]:
    if not isinstance(value, list) or not value or not all(isinstance(v, str) and v for v in value):
        raise GateReadError("input_invalid", f"{name} must be a command as a list of words, for example [\"npm\", \"test\"]")
    return value


# --- the checks: each returns what is wrong, empty when it passes ----------------------------------------------------

def _pushed(w: dict) -> list[str]:
    wrong = []
    if _git(w["checkout"], "status", "--porcelain").strip():
        wrong.append("The checkout has changes that are not committed.")
    if w["local"] != w["head"]:
        wrong.append(f"The checkout is at {w['local'][:12]} and the pushed branch at {w['head'][:12]}. Push first.")
    return wrong


def _tests(w: dict) -> list[str]:
    done = _run(w["test_command"], w["checkout"], w["seconds"])
    return [] if done["passed"] else [f"The tests fail: {' '.join(w['test_command'])}\n{done['output']}"]


def _criteria(w: dict) -> list[str]:
    wrong = []
    for name, verify in w["criteria"].items():
        given = w["evidence"].get(name)
        if given is None:
            wrong.append(f"{name} has no check. Every acceptance criterion of the story needs one.")
        elif given.get("command") is not None:
            command = _command(given["command"], f"the command of {name}")
            done = _run(command, w["checkout"], w["seconds"])
            w["shown"].append((name, "passed" if done["passed"] else "FAILED", f"`{one_line(' '.join(command)).replace('`', '')}`"))
            if not done["passed"]:
                wrong.append(f"{name} is not met: {' '.join(command)}\n{done['output']}")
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


CHECKS = {"pushed": _pushed, "tests": _tests, "criteria": _criteria, "rules": _rules}


def _write(method: str, path: str, body: dict) -> dict:
    """The one write of this skill: the pull request. Cody's own GitHub App makes it, through the factory."""
    base, token = ((os.environ.get(k) or "").strip().rstrip("/") for k in ("GITHUB_BASE_URL", "FACTORY_RUN_TOKEN"))
    req = urllib.request.Request(base + path, data=json.dumps(body).encode("utf-8"), method=method, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "fleet-self-check"})
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=30) as resp:
            return rec(json.loads(resp.read().decode("utf-8")))
    except urllib.error.HTTPError as err:
        with err:
            raise GateReadError("pull_request_not_opened", f"GitHub answered {err.code}; look whether the pull request exists before trying again") from None
    except (urllib.error.URLError, OSError, ValueError):
        raise GateReadError("pull_request_not_opened", "GitHub gave no usable answer; look whether the pull request exists before trying again") from None


def _result(w: dict, names: list[str]) -> str:
    rows = [f"| {n} | {state} | {how.replace('|', chr(92) + '|')} |" for n, state, how in w["shown"]]
    lines = [START, "## Self-check", "", f"Cody's check passed on `{w['head']}`: {', '.join(names)}.", f"Tests: `{one_line(' '.join(w['test_command'])).replace('`', '')}`", "",
             "| Criterion | Result | Check or evidence |", "|---|---|---|", *rows]
    record = {"v": 1, "story": w["story"], "head_sha": w["head"], "checks": names, "criteria": list(w["criteria"])}
    return "\n".join([lines[0], escape_comments("\n".join(lines[1:])), "", format_marker("fleet-self-check", record), END])


def run(repo, story, branch, checkout, title, body, test_command, criteria, seconds=None) -> dict:
    if not isinstance(repo, str) or not REPO.fullmatch(repo) or not is_int(story) or story < 1 or not isinstance(branch, str) or not branch:
        raise GateReadError("input_invalid", "repo must be owner/name, story a number and branch a name")
    if not isinstance(title, str) or not title.strip() or not isinstance(body, str):
        raise GateReadError("input_invalid", "title and body are required")
    if not isinstance(criteria, list) or not all(isinstance(c, dict) and isinstance(c.get("id"), str) for c in criteria) or len({c["id"] for c in criteria}) != len(criteria):
        raise GateReadError("input_invalid", "criteria must be a list of {id, command or evidence}, each id once")
    if any(p.search(f"{title}\n{body}\n{json.dumps(criteria)}\n{json.dumps(test_command)}") for p in _SECRETS):
        raise GateReadError("secret_rejected", "The title, the body or a check holds text shaped like a secret.")
    seconds = TIMEOUT_SECONDS if seconds is None else seconds
    if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 0 < seconds <= 7200:
        raise GateReadError("input_invalid", "timeout_seconds must be a number up to 7200")
    where = Path(str(checkout or ""))
    if not where.is_absolute() or not (where / ".git").exists():
        raise GateReadError("input_invalid", "checkout must be the full path of the repo's working copy")
    names = checks_on_sheet()
    base = text(rec(read(f"/repos/{repo}")).get("default_branch"))
    head = text(rec(rec(read(f"/repos/{repo}/branches/{segment(branch)}")).get("commit")).get("sha"))
    if not base or not is_sha(head) or branch == base:
        raise GateReadError("input_invalid", "branch must be a pushed branch other than the default one")
    asked = criteria_of(text(rec(read(f"/repos/{repo}/issues/{int(story)}")).get("body")))
    if not asked:
        raise GateReadError("story_without_criteria", f"Story #{int(story)} lists no acceptance criteria, so nothing can be checked against it.")
    w = {"repo": repo, "story": int(story), "branch": branch, "head": head, "checkout": where, "local": _git(where, "rev-parse", "HEAD").strip(), "seconds": seconds,
         "test_command": _command(test_command, "test_command"), "criteria": asked, "evidence": {c["id"]: c for c in criteria}, "shown": []}

    failed = []
    for name in names:
        wrong = CHECKS[name](w)
        failed += [{"check": name, "problem": p[:4000]} for p in wrong]
        if wrong and name == "pushed":
            break  # What would be tested is not what would be reviewed.
    about = {"head_sha": head, "checks": names}
    if failed:
        return {"passed": False, "opened": False, **about, "failed": failed}
    # Tests may take long and may write files: the result is for this commit only.
    if _pushed({**w, "local": _git(where, "rev-parse", "HEAD").strip(), "head": text(rec(rec(read(f"/repos/{repo}/branches/{segment(branch)}")).get("commit")).get("sha"))}):
        return {"passed": False, "opened": False, **about, "failed": [{"check": "pushed", "problem": "The branch or the checkout changed while the checks ran. Commit, push and run it again."}]}

    owner = repo.split("/")[0]
    open_now = [p for p in read_all(f"/repos/{repo}/pulls") if text(rec(p.get("head")).get("ref")) == branch and text(rec(rec(p.get("head")).get("repo")).get("full_name")).lower() == repo.lower()]
    result = _result(w, names)
    if open_now:
        number, said = int(open_now[0]["number"]), text(open_now[0].get("body"))
        kept = re.sub(rf"\n*{re.escape(START)}.*?{re.escape(END)}", "", said, flags=re.DOTALL).rstrip()
        _write("PATCH", f"/repos/{repo}/pulls/{number}", {"body": f"{kept}\n\n{result}"})
        return {"passed": True, "opened": False, "updated": True, "pr": number, **about}
    closes = "" if re.search(rf"\bcloses #{int(story)}\b", body, re.IGNORECASE) else f"Closes #{int(story)}\n\n"
    clean = body.replace(START, "").replace(END, "").rstrip()
    made = _write("POST", f"/repos/{repo}/pulls", {"title": title, "head": f"{owner}:{branch}", "base": base, "draft": True, "body": f"{closes}{clean}\n\n{result}"})
    if not is_int(made.get("number")):
        raise GateReadError("pull_request_not_opened", "GitHub's answer names no pull request; look whether it exists before trying again")
    return {"passed": True, "opened": True, "pr": int(made["number"]), **about}
