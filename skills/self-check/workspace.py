"""The factory's workspace of this run: git and build tools, and Cody's checkout. Its commands run as another user than the agent.

Everything about the factory's side is here, in one place. `runtime.workspace` is the factory's contract for skill code
(agent-factory docs/design/workspaces.md, TSK-727); it is there only in the factory's shared runtime.
"""
from __future__ import annotations

import shlex

from fleet_github import GateReadError, rec, text

#: The factory's own limit for one command.
MOST_SECONDS = 1200
#: Settings outside the repo could hide files from git, so it reads none: not the home folder's, and no replaced commits.
GIT_ENV = {"GIT_CONFIG_GLOBAL": "/dev/null", "HOME": "/nonexistent", "XDG_CONFIG_HOME": "/nonexistent"}
GIT_SAFE = ("--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.excludesFile=/dev/null", "-c", "core.attributesFile=/dev/null")
#: Settings of the checkout itself that make git look at other files than the tests use. Git LFS has a filter of its own.
MISLEADING = r"^(core\.(worktree|sparsecheckout|checkstat|trustctime)|extensions\.worktreeconfig|include(if)?\..*|filter\.([^l]|l[^f]|lf[^s]|lfs[^.]).*)$"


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
            raise GateReadError("workspace_failed", "The workspace did not say how a command ended. Run the check again.")
        return {"passed": code == 0 and not stopped, "stopped": stopped, "seconds": seconds, "output": text(said.get("output"))}

    def run(self, command: list[str], seconds: float) -> dict:
        return self._shell(shlex.join(command), seconds)

    def git(self, *args: str, then: str = "") -> str:
        """`then` makes long output short in the workspace: its answers are cut in the middle, and a cut could hide a line."""
        git = shlex.join(["env", *(f"{k}={v}" for k, v in GIT_ENV.items()), "git", *GIT_SAFE, *args])
        tail = f' | {then}' if then else ""
        done = self._shell(f'said=$({git}) || exit 97; printf "%s\\n" "$said"{tail}; exit 0', 60)
        if not done["passed"]:
            raise GateReadError("checkout_unusable", f"git {args[0]} failed in the workspace")
        return done["output"].strip("\n")

    def settings(self) -> str:
        return self.git("config", "--local", "--list", then="sha256sum")

    def misleading(self) -> list[str]:
        return [s for s in self.git("config", "--local", "--name-only", "--list", then=f"grep -iE {shlex.quote(MISLEADING)} | head -n 5").splitlines() if s]

    def dirty(self) -> bool:
        return bool(self.git("status", "--porcelain", "--untracked-files=all", then="head -n 5").strip())

    def hidden(self) -> list[str]:
        return [line[2:] for line in self.git("ls-files", "-v", then="grep -E '^(S|[a-z]) ' | head -n 5").splitlines() if line]

    def head(self) -> str:
        return self.git("rev-parse", "HEAD").strip()

    def ignored(self) -> list[str]:
        found = self.git("status", "--porcelain", "--ignored", "--untracked-files=normal", then="grep '^!! ' | grep -vE '(node_modules|__pycache__|\\.venv|venv)/$' | head -n 20")
        return [line[3:] for line in found.splitlines() if line]
