"""The factory's workspace of this run: a container of its own with git and build tools, where Cody's checkout is.

Everything about the factory's side is here, in one place: it is internal to the factory and may still change
(agent-factory TSK-727). The socket is there only when an admin gave the agent a workspace.
"""
from __future__ import annotations

import http.client
import json
import os
import shlex
import socket

from fleet_github import GateReadError, rec, text

#: The factory's own limit for one command.
MOST_SECONDS = 1200


class _Socket(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float):
        super().__init__("workspace", timeout=timeout)
        self.path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def socket_path() -> str:
    return (os.environ.get("FACTORY_WORKSPACE_SOCKET") or "").strip()


def call(name: str, arguments: dict, seconds: float = 60) -> dict:
    """The workspace's own answer. Anything that is not one is an error, never a pass."""
    connection = _Socket(socket_path(), seconds)
    try:
        connection.request("POST", "/call", json.dumps({"name": name, "arguments": arguments}), {"Content-Type": "application/json"})
        said = rec(json.loads(connection.getresponse().read().decode("utf-8")))
    except (OSError, http.client.HTTPException, ValueError):
        raise GateReadError("workspace_failed", f"The workspace gave no usable answer to {name}. Run the check again.") from None
    finally:
        connection.close()
    if said.get("error") is not None or not said:
        raise GateReadError("workspace_failed", f"The workspace refused {name}: {text(said.get('error'))[:300] or 'it gave no reason'}")
    return said


class Workspace:
    """Where the checks run. The code under test shares no machine and no environment with the run token."""

    isolated = True

    def __init__(self, repo: str):
        self.repo = repo

    def _shell(self, command: str, seconds: float) -> dict:
        seconds = min(max(1, int(seconds)), MOST_SECONDS)
        said = call("workspace_run", {"repository": self.repo, "command": command, "timeout_seconds": seconds}, seconds + 60)
        code = said.get("exitCode")
        stopped = bool(said.get("stopped"))
        if not stopped and (not isinstance(code, int) or isinstance(code, bool)):
            raise GateReadError("workspace_failed", "The workspace did not say how a command ended. Run the check again.")
        return {"passed": code == 0 and not stopped, "stopped": stopped, "seconds": seconds, "output": text(said.get("output"))}

    def run(self, command: list[str], seconds: float) -> dict:
        return self._shell(shlex.join(command), seconds)

    def git(self, *args: str, then: str = "") -> str:
        """`then` makes long output short in the workspace: its answers are cut in the middle, and a cut could hide a line."""
        git = shlex.join(["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", *args])
        tail = f' | {then}' if then else ""
        done = self._shell(f'said=$({git}) || exit 97; printf "%s\\n" "$said"{tail}; exit 0', 60)
        if not done["passed"]:
            raise GateReadError("checkout_unusable", f"git {args[0]} failed in the workspace")
        return done["output"].strip("\n")

    def settings(self) -> str:
        return self.git("config", "--local", "--list", then="sha256sum")

    def dirty(self) -> bool:
        return bool(self.git("status", "--porcelain", "--untracked-files=all", then="head -n 5").strip())

    def hidden(self) -> list[str]:
        return [line[2:] for line in self.git("ls-files", "-v", then="grep -E '^(S|[a-z]) ' | head -n 5").splitlines() if line]

    def head(self) -> str:
        return self.git("rev-parse", "HEAD").strip()

    def ignored(self) -> list[str]:
        found = self.git("status", "--porcelain", "--ignored", "--untracked-files=normal", then="grep '^!! ' | grep -vE '(node_modules|__pycache__|\\.venv|venv)/$' | head -n 20")
        return [line[3:] for line in found.splitlines() if line]
