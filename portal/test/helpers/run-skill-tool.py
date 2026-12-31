"""Runs one tool of a skill as the factory does: loads the skill's entry and calls the tool's handler. The arguments come on stdin.

    python3 run-skill-tool.py <skill> <entry> <tool>
    python3 run-skill-tool.py --serve <socket> <cache folder>

The second form runs the first for each request on the socket, in a fork of itself: a process of its own for every call, as
before, without starting Python and loading the standard library again each time. It loads no skill itself, so every call
reads its skill's modules and settings afresh. One request is a JSON line {argv, env, stdin}, its answer {code, out, err}.

CHAIN_CLOCK moves the clock of flow_ops_next_step by that many seconds; CHAIN_WAIT is how long it waits for checks.
"""
import atexit
import json
import os
import select
import signal
import socket
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path


def run() -> None:
    skill, entry, tool = sys.argv[1:4]
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "skills" / skill))
    module = __import__(entry)
    if skill == "flow-ops":
        import flow_next
        ahead = float(os.environ.get("CHAIN_CLOCK") or 0)
        flow_next._now = lambda: time.time() + ahead
        flow_next.TURN_LOOK_SECONDS = 0.05
        flow_next.WAIT_SECONDS, flow_next.LOOK_SECONDS, flow_next.NO_CHECKS_SECONDS = float(os.environ.get("CHAIN_WAIT") or 60), 0.05, 0.3
    print(next(t for t in module.tools() if t["name"] == tool)["handler"](json.load(sys.stdin), {}))


def answer(connection: socket.socket) -> None:
    """In the fork: one call, with its own environment, arguments and standard streams, ended as a process of its own ends."""
    request = json.loads(connection.makefile("rb").readline())
    os.environ.clear()
    os.environ.update(request["env"])
    sys.argv = [__file__, *request["argv"]]
    streams = [tempfile.TemporaryFile() for _ in range(3)]
    streams[0].write(request["stdin"].encode())
    streams[0].seek(0)
    for fd, stream in enumerate(streams):
        os.dup2(stream.fileno(), fd)
    sys.stdin, sys.stdout, sys.stderr = open(0, encoding="utf-8", closefd=False), open(1, "w", encoding="utf-8", closefd=False), open(2, "w", encoding="utf-8", closefd=False)
    code = 0
    try:
        run()
    except BaseException as err:  # noqa: BLE001
        code = err.code if isinstance(err, SystemExit) and isinstance(err.code, int) else 0 if isinstance(err, SystemExit) and err.code is None else 1
        if not isinstance(err, SystemExit):
            traceback.print_exc()
    threading._shutdown()
    atexit._run_exitfuncs()
    sys.stdout.flush()
    sys.stderr.flush()
    said = []
    for stream in streams[1:]:
        stream.seek(0)
        said.append(stream.read().decode("utf-8", "replace"))
    connection.sendall(json.dumps({"code": code, "out": said[0], "err": said[1]}).encode())


def serve(path: str, cache: str) -> None:
    # What the skills import of the standard library. A module missing here is only loaded by each call that needs it.
    import base64, calendar, collections, concurrent.futures, datetime, difflib, hashlib, hmac, http.client, io, re, secrets  # noqa: E401, F401
    import shlex, subprocess, unicodedata, urllib.error, urllib.parse, urllib.request, zipfile, zlib  # noqa: E401, F401
    sys.pycache_prefix, sys.dont_write_bytecode = cache, False  # compiled once, and nothing written beside the sources
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)  # nobody waits for a call's process
    server = socket.socket(socket.AF_UNIX)
    server.bind(path)
    server.listen(64)
    print("ready", flush=True)
    while True:
        ready = select.select([server, sys.stdin], [], [])[0]
        if sys.stdin in ready:  # the test process is gone
            return
        connection = server.accept()[0]
        if os.fork() == 0:
            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
            server.close()
            try:
                answer(connection)
            finally:
                os._exit(0)
        connection.close()


if __name__ == "__main__":
    if sys.argv[1] == "--serve":
        serve(*sys.argv[2:4])
    else:
        sys.dont_write_bytecode = True
        run()
