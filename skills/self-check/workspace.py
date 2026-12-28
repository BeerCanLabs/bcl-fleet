"""The factory's workspace of this run: git and build tools, and Cody's checkout. Its commands run as another user than the agent.

Everything about the factory's side is here, in one place. `runtime.workspace` is the factory's contract for skill code
(agent-factory docs/design/workspaces.md, TSK-727); it is there only in the factory's shared runtime.
"""
from __future__ import annotations

import re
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


#: Installed packages. They are not in the commit, and a new copy without them could run no test.
PACKAGES = ("node_modules", ".venv", "venv")
#: Makes the new copy in $d: the commit, an empty home folder, and the packages that were installed beside the checkout.
#: The files are compared with the commit before the packages come in, because a setting can leave some out. Only submodules that
#: were set up in the checkout are fetched. Packages are linked, not copied, so big ones cost no room; those of Python name their
#: folder in full, and are pointed to the new one; a folder whose name only begins the same is another one.
COPY = """d=$(mktemp -d) || exit 97
from=$(pwd -P)
trap '[ $? -eq 0 ] || {{ git worktree remove --force "$d/src"; rm -rf "${{d:?}}"; }} >/dev/null 2>&1' EXIT
mkdir "$d/home" && {git} worktree add --quiet --detach "$d/src" {commit} >&2 || exit 97
[ "$({git} -C "$d/src" rev-parse HEAD)" = {commit} ] || exit 97
if [ -f "$d/src/.gitmodules" ]; then {git} -C "$d/src" submodule --quiet update --recursive >&2 || exit 97; fi
(cd "$d/src" && export GIT_INDEX_FILE="$d/index" && {git} read-tree HEAD && differs=$({git} {status}) && [ -z "$differs" ] || {{ echo "files of the commit are missing or differ: $differs"; exit 97; }}) >&2 || exit 97
find . -name .git -prune -o -type d '(' {names} ')' -prune -print | while IFS= read -r p; do
  [ -e "$d/src/$p" ] && continue
  mkdir -p "$d/src/$(dirname "$p")" && {{ cp -al "$p" "$d/src/$p" 2>/dev/null || cp -aT "$p" "$d/src/$p"; }} || exit 97
  case "$p" in *node_modules) continue ;; esac
  {{ grep -lIF "$from" "$d/src/$p"/bin/*; grep -rlIF --include='*.pth' --include='__editable__*.py' "$from" "$d/src/$p/lib"; }} 2>/dev/null | while IFS= read -r f; do sed -i -e 's|'"$from"'\\([^A-Za-z0-9._-]\\)|'"$d"'/src\\1|g' -e 's|'"$from"'$|'"$d"'/src|' "$f" || exit 97; done || exit 97
done || exit 97
printf '%s\\n' "$d"
"""


class Workspace:
    """Where the checks run: in a new copy of the pushed commit with a home folder of its own, never in the folder the agent
    worked in, because the commands of a run share that one. They run as another user, without the run token."""

    isolated = True

    def __init__(self, repo: str):
        #: `fresh`: a new copy was made, so what ran, ran there.
        self.repo, self.commit, self.copy, self.fresh = repo, "", "", False

    def start(self, commit: str) -> None:
        git = shlex.join(["env", *(f"{k}={v}" for k, v in GIT_ENV.items()), "git", *GIT_SAFE, *GIT_NO_HOME, "-c", "core.sparseCheckout=false"])
        names = " -o ".join(f"-name {n}" for n in PACKAGES)
        done = self._shell(COPY.format(git=git, commit=shlex.quote(commit), names=names, status=shlex.join(STATUS)), MOST_SECONDS)
        where = done["output"].strip().splitlines()[-1:] or [""]
        if not done["passed"] or not re.fullmatch(r"/[A-Za-z0-9._/-]+", where[0]):
            raise GateReadError("workspace_failed", f"The workspace could not make a new copy of the commit for the checks: {done['output'][-500:].strip() or 'it said nothing'}. Run the check once more. If it says the same, stop, and tell the person who asked.")
        self.commit, self.copy, self.fresh = commit, where[0], True

    def changed(self) -> list[str]:
        """Files of the commit that a command changed in the copy: what runs after it would check something else. Compared with
        the pushed commit, not with the copy's own HEAD, which a command can move. New files are allowed."""
        git = shlex.join(["env", *(f"{k}={v}" for k, v in GIT_ENV.items()), "git", *GIT_SAFE, *GIT_NO_HOME, "-c", "core.sparseCheckout=false", "-c", "diff.autoRefreshIndex=true"])
        done = self._shell(f'cd {self.copy}/src && export GIT_INDEX_FILE={self.copy}/after && {git} read-tree {shlex.quote(self.commit)} && said=$({git} diff --no-ext-diff --name-only --ignore-submodules=untracked) || exit 97; printf "%s\n" "$said" | head -n 5', 300)
        if not done["passed"]:
            raise GateReadError("workspace_failed", "The workspace could not say which files a command changed. Run the check once more. If it says the same, stop, and tell the person who asked.")
        return [line for line in done["output"].splitlines() if line.strip()]

    def end(self) -> None:
        if self.copy:
            try:
                self._shell(f"git worktree remove --force {self.copy}/src; rm -rf {self.copy}", 300)
            except GateReadError:
                pass  # The workspace ends with the run, and takes the copy with it.
            self.copy = ""

    def _shell(self, command: str, seconds: float) -> dict:
        seconds = min(max(1, int(seconds)), MOST_SECONDS)
        said = ask_workspace("workspace_run", {"repository": self.repo, "command": command, "timeout_seconds": seconds})
        code = said.get("exitCode")
        stopped = bool(said.get("stopped"))
        if not stopped and (not isinstance(code, int) or isinstance(code, bool)):
            raise GateReadError("workspace_failed", "The workspace did not say how a command ended. Run the check once more. If it says the same, stop, and tell the person who asked.")
        return {"passed": code == 0 and not stopped, "stopped": stopped, "seconds": seconds, "output": text(said.get("output"))}

    def run(self, command: list[str], seconds: float) -> dict:
        if not self.copy:
            raise GateReadError("workspace_failed", "There is no copy of the commit to check.")
        return self._shell(f"cd {self.copy}/src && export HOME={self.copy}/home && {shlex.join(command)}", seconds)

    def git(self, *args: str, then: str = "", new_index: bool = False) -> str:
        """`then` makes long output short in the workspace: its answers are cut in the middle, and a cut could hide a line."""
        git = shlex.join(["env", *(f"{k}={v}" for k, v in GIT_ENV.items()), "git", *GIT_SAFE, *GIT_NO_HOME, *args])
        tail = f' | {then}' if then else ""
        reads = shlex.join(["env", *(f"{k}={v}" for k, v in GIT_ENV.items()), "git", *GIT_SAFE, "read-tree", "HEAD"])
        fresh = f'd=$(mktemp -d) || exit 97; export GIT_INDEX_FILE="$d/index"; {reads} || exit 97; ' if new_index else ""
        clean = 'rm -rf "$d"; ' if new_index else ""
        done = self._shell(f'{fresh}said=$({git}) || exit 97; printf "%s\\n" "$said"{tail}; {clean}exit 0', 300)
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
        """None of them reaches the checks: the new copy has the commit's files and the packages only."""
        return []
