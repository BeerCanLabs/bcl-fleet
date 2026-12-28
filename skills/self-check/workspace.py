"""The factory's workspace of this run: git and build tools, and Cody's checkout. Its commands run as another user than the agent.

Everything about the factory's side is here, in one place. `runtime.workspace` is the factory's contract for skill code
(agent-factory docs/design/workspaces.md, TSK-727); it is there only in the factory's shared runtime.
"""
from __future__ import annotations

import shlex

from fleet_github import GateReadError, rec, text

#: The factory's own limit for one command.
MOST_SECONDS = 1200
#: Settings outside the repo could hide files from git, so in a workspace it reads none of the home folder's.
GIT_ENV = {"GIT_CONFIG_GLOBAL": "/dev/null", "HOME": "/nonexistent", "XDG_CONFIG_HOME": "/nonexistent"}
GIT_NO_HOME = ("-c", "core.excludesFile=/dev/null", "-c", "core.attributesFile=/dev/null")
#: No program of the checkout's settings is started, and no replaced commit is believed.
GIT_SAFE = ("--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null")
#: Everything that differs from the commit, also what a setting says to leave out. It is asked with a new index, because the
#: checkout's own can say that a changed file is clean.
STATUS = ("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")
#: Settings of the checkout, as `git config --list --show-scope` gives them, that make git look at other files than the tests use.
#: Git LFS sets a filter too; its own commands are fine.
MISLEADING = r"^(local|worktree|command)[[:space:]]+(core\.worktree=|core\.sparsecheckout=true|filter\.)"
HARMLESS = r"^[a-z]+[[:space:]]+filter\.lfs\.(clean=git-lfs clean -- %f|smudge=git-lfs smudge( --skip)? -- %f|process=git-lfs filter-process( --skip)?|required=[a-z]+)$"


def _factory_call():
    """The factory's function, or None outside a factory that has workspaces."""
    try:
        from runtime.workspace import workspace_call
    except ImportError:
        return None
    return workspace_call


def available() -> bool:
    return _factory_call() is not None


def ask_workspace(name: str, arguments: dict) -> dict:
    """The workspace's own answer. Anything that is not one is an error, never a pass."""
    ask = _factory_call()
    try:
        said = rec(ask(name, arguments)) if ask else {}
    except Exception:  # whatever goes wrong in the factory's code, the check did not pass
        said = {}
    # `code` says that there is no workspace to ask; an error of the tool itself has none.
    code = said.get("code")
    if code == "no_workspace":
        raise GateReadError("no_workspace", f"This agent has no workspace on the factory. A factory admin allows it one for {arguments.get('repository')}; until then nothing here can run the tests.")
    if code is not None or said.get("error") is not None or not said:
        why = text(said.get("error"))[:800] or "it gave no usable answer"
        if code is not None or not said:
            # It may have been a moment's trouble, or a factory where no workspace can be made; only its own words tell.
            raise GateReadError("workspace_failed", f"The workspace did not answer: {why.rstrip('.')}. Run the check once more. If it says the same, stop, and tell the person who asked.")
        raise GateReadError("workspace_failed", f"The workspace did not do {name}: {why}")
    return said


def name_of(line: str) -> str:
    """The name of a setting in a line of `git config --list --show-scope`, without its value."""
    return line.split("\t", 1)[-1].split("=", 1)[0]


class Workspace:
    """Where the checks run. The code under test runs as another user, in an environment without the run token."""

    isolated = True

    def __init__(self, repo: str):
        self.repo = repo

    def _shell(self, command: str, seconds: float) -> dict:
        seconds = min(max(1, int(seconds)), MOST_SECONDS)
        said = ask_workspace("workspace_run", {"repository": self.repo, "command": command, "timeout_seconds": seconds})
        code = said.get("exitCode")
        stopped = bool(said.get("stopped"))
        if not stopped and (not isinstance(code, int) or isinstance(code, bool)):
            raise GateReadError("workspace_failed", "The workspace did not say how a command ended. Run the check once more. If it says the same, stop, and tell the person who asked.")
        return {"passed": code == 0 and not stopped, "stopped": stopped, "seconds": seconds, "output": text(said.get("output"))}

    def run(self, command: list[str], seconds: float) -> dict:
        return self._shell(shlex.join(command), seconds)

    def git(self, *args: str, then: str = "", new_index: bool = False) -> str:
        """`then` makes long output short in the workspace: its answers are cut in the middle, and a cut could hide a line."""
        git = shlex.join(["env", *(f"{k}={v}" for k, v in GIT_ENV.items()), "git", *GIT_SAFE, *GIT_NO_HOME, *args])
        tail = f' | {then}' if then else ""
        fresh = f'd=$(mktemp -d) || exit 97; export GIT_INDEX_FILE="$d/index"; {shlex.join(["env", *(f"{k}={v}" for k, v in GIT_ENV.items()), "git", *GIT_SAFE, "read-tree", "HEAD"])} || exit 97; ' if new_index else ""
        done = self._shell(f'{fresh}said=$({git}) || exit 97; printf "%s\\n" "$said"{tail}; {'rm -rf "$d"; ' if new_index else ""}exit 0', 300)
        if not done["passed"]:
            raise GateReadError("checkout_unusable", f"git {args[0]} failed in the workspace")
        return done["output"].strip("\n")

    def settings(self) -> str:
        return self.git("config", "--local", "--list", then="sha256sum")

    def misleading(self) -> list[str]:
        found = self.git("config", "--list", "--show-scope", then=f"grep -iE {shlex.quote(MISLEADING)} | grep -vE {shlex.quote(HARMLESS)} | head -n 5")
        return [name_of(line) for line in found.splitlines() if line]

    def dirty(self) -> bool:
        return bool(self.git(*STATUS, then="head -n 5", new_index=True).strip())

    def hidden(self) -> list[str]:
        return [line[2:] for line in self.git("ls-files", "-v", then="grep -E '^(S|[a-z]) ' | head -n 5").splitlines() if line]

    def head(self) -> str:
        return self.git("rev-parse", "HEAD").strip()

    def ignored(self) -> list[str]:
        found = self.git("status", "--porcelain", "--ignored", "--untracked-files=normal", then="grep '^!! ' | grep -vE '(node_modules|__pycache__|\\.venv|venv)/$' | head -n 20")
        return [line[3:] for line in found.splitlines() if line]
