"""Factory entry for the fleet's flow-ops skill: the writes of Flo. Those on the plan (map, phase, board, Ready check) are in flow_plan.py.

Only Flo adopts it. Each tool decides from what GitHub says at that moment, with the same code as the gates of board-ops,
and then makes one fixed write: it merges only what the merge gate allows, and posts only records it made itself.
"""
from __future__ import annotations

from pathlib import Path

import fleet_attempts
import flow_checks
import flow_next
import flow_plan
import merge_rules
import qa_gate
from fleet_github import GateReadError, answer, is_dry, read, read_all, read_pull, rec, text
from fleet_issues import checked, reopen, set_label, trusted
from fleet_markers import read_marker
from fleet_write import WriteLost, comment, plain_text, send

HERE = Path(__file__).resolve().parent
SKILL_ID = "flow-ops"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")
BLOCKED = "blocked"


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def _merge(repo, pr, limit=None) -> dict:
    pull = read_pull(repo, pr)
    path = f"/repos/{repo}/pulls/{pull['number']}"
    merged = lambda: rec(read(path)).get("merged") is True
    if pull["state"] != "open" and merged():
        return {"merged": True, "already": True, "head_sha": pull["head"]}
    gate = merge_rules.run(repo, pr, limit)
    if not gate["merge"]:
        return {"merged": False, **{k: v for k, v in gate.items() if k != "merge"}}
    if pull["base"] != pull["default_branch"]:
        return {"merged": False, "reason": "not_the_default_branch", "head_sha": gate["head_sha"], "base": pull["base"]}
    allowed = rec(read(f"/repos/{repo}"))
    # A rebase makes new commits, which nobody reviewed.
    methods = [m for m, key in (("merge", "allow_merge_commit"), ("squash", "allow_squash_merge")) if allowed.get(key) is not False]
    status = None
    for method in methods:
        try:
            # GitHub refuses when the head is another one by now.
            status, made = send("PUT", f"/repos/{repo}/pulls/{pull['number']}/merge", {"sha": gate["head_sha"], "merge_method": method})
        except WriteLost as err:
            if merged():
                return {"merged": True, "head_sha": gate["head_sha"], "method": method}
            raise GateReadError("merge_not_done", f"{err}, and the pull request is not merged. Call this again.") from None
        if status == 200 and made.get("merged") is True:
            return {"merged": True, "head_sha": gate["head_sha"], "merge_sha": text(made.get("sha")), "method": method}
        if status != 405:  # 405: a rule of the branch does not take this method, for example a linear history
            break
    return {"merged": False, "head_sha": gate["head_sha"], **({"reason": "github_refused", "status": status} if methods else {"reason": "merge_method_not_allowed"})}


def _merge_and_go_on(repo, pr, limit=None) -> dict:
    """What an approved map waited for is merged: the answer says how the epic goes on."""
    done = _merge(repo, pr, limit)
    epics = [flow_checks.waiting_epic(repo, n) for n in fleet_attempts.stories_of(read_pull(repo, pr)["body"], repo)] if done["merged"] else []
    epic = next((n for n in epics if n), 0)
    return {**done, **({"next": {"tool": "flow_ops_next_step", "arguments": {"repo": repo, "epic": epic, "checks": "fixed"}}} if epic else {})}


def _posts(repo: str, attempts: dict) -> list[dict]:
    """The comments on the story and all its pull requests, oldest first."""
    numbers = [*attempts["pulls"], *([attempts["story"]] if attempts["story"] else [])]
    return sorted((c for n in dict.fromkeys(numbers) for c in read_all(f"/repos/{repo}/issues/{n}/comments")), key=lambda c: text(c.get("created_at")))


def _since_restart(repo: str, posts: list[dict], closing: list[int]) -> list[dict]:
    """Those after the last one that restarts a stopped story: a comment of a person of the team, or Flo's record of a person's go.
    `closing` are the pull requests that close the story: who opened one wrote its code. One that only names the story says nothing about that."""
    agents = {text(rec(p.get("user")).get("login")).lower() for p in posts if fleet_attempts.is_record(text(p.get("body"))) and trusted(repo, p)}
    wrote = fleet_attempts.authors(repo, closing) if any(fleet_attempts.is_go(text(p.get("body"))) for p in posts) else set()
    for i in reversed(range(len(posts))):
        user, said = rec(posts[i].get("user")), text(posts[i].get("body"))
        person = user.get("type") == "User" and not posts[i].get("performed_via_github_app") and "<!-- fleet-" not in said
        go = fleet_attempts.go_of(posts[i], agents, wrote)
        stops = [text(p.get("created_at")) for p in posts[:i] if fleet_attempts.fails(text(p.get("body"))) and trusted(repo, p)] if go else []
        if (person or (go and go > max(stops, default=""))) and trusted(repo, posts[i]):
            return posts[i + 1:]
    return posts


def _record_qa(result, limit=None) -> dict:
    """Gates one qa-result and posts the record of a failure, once for each head. A restart begins a new count, so it is posted again after one."""
    decision = qa_gate.run(result, limit)
    said = decision.pop("comment", None)
    if said is None:
        return {**decision, "posted": False}
    pr = int(result["pr"])
    failure = fleet_attempts.failure_of(said, pr)
    attempts = fleet_attempts.read_attempts(result["repo"], pr, limit, story=int(result["story"]))
    for post in _since_restart(result["repo"], _posts(result["repo"], attempts), attempts["closing"]):
        if fleet_attempts.failure_of(text(post.get("body")), pr) == failure and trusted(result["repo"], post):
            return {**decision, "posted": False, "already": True}
    return {**decision, "posted": True, **comment(result["repo"], pr, said)}


def _sync_stop(repo, pr, limit=None) -> dict:
    """Makes the pull request and the story say what the count of failed attempts says now."""
    attempts = fleet_attempts.run(repo, pr, limit)
    said = attempts.pop("comment", None)
    out: dict = {**attempts, "posted": False}
    posts = _posts(repo, attempts)
    stop = lambda some: any(read_marker(text(p.get("body")), "fleet-story-stopped") is not None and trusted(repo, p) for p in some)
    if said:
        if not stop(_since_restart(repo, posts, attempts["closing"])):
            out.update(posted=True, **comment(repo, attempts["pr"], said))
    if attempts["story"] and (said or stop(posts)):  # without a stop the label has another reason
        out["label_changed"] = set_label(repo, attempts["story"], BLOCKED, bool(said), own=True)  # one a person put there is theirs to take off
    return out


def _next_step(*given) -> dict:
    return flow_next.next_step(_merge, *given, sync=_sync_stop)


def _comment(repo, number, said) -> dict:
    repo, number = checked(repo, number)
    return comment(repo, number, plain_text(said))


def _tool(fn, *keys):
    def handler(arguments: dict, context: dict) -> str:
        return answer(fn, *(arguments.get(k) for k in keys), dry=is_dry(arguments, context), plan={k: arguments.get(k) for k in keys if k in ("repo", "pr", "number", "epic")})
    return handler


def tools() -> list[dict]:
    repo, pr = {"type": "string", "description": "owner/name"}, {"type": "integer", "minimum": 1}
    epic = {"type": "integer", "minimum": 1, "description": "The epic issue."}
    limit = {"type": "integer", "minimum": 1, "maximum": 10, "description": "The product's review.max_retry_loops: how many failed attempts stop a story (default 5)."}
    dry = {"dryRun": {"type": "boolean"}}
    return [
        {
            "name": "flow_ops_instructions",
            "description": "Returns the instructions of the fleet's flow-ops skill: its needs, tools, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "flow_ops_next_step",
            "description": "For an epic whose map the team approved in the Product Portal, and every story of it until it is done: finds the next step from what GitHub and the portal say, does what is yours to do (saves, merges and shows the map, opens the phase issue, takes a place for the stories that may start, merges their pull requests, says that a story is done and that the checks of a demo passed, closes the phase issues and the epic that are done), and answers with do: wake (call wake_agent for each of wakes, with its message unchanged; its agent is a role, and wake_agent takes the id in your list that is this role or ends in it), again (call this tool again now with the same values, but without checks and needs), call (call the tool in call with its arguments, then do what why says), wait, tell_team (say why to the team; it is on GitHub already) or none. Call it on every wake about such an epic or one of its stories, with every value of the wake that has the name of a parameter here (issue of a coder-ended is story). When the answer has then: again, call it again after you gave the wakes. It waits up to 15 minutes for checks, and sends what does not pass to the agent who can solve it. Calling it twice does nothing twice.",
            "parameters": {"type": "object", "properties": {
                "repo": repo, "product_id": {"type": "string", "description": "product.id of a phase-start, or the product_id your wake gave."}, "map_id": {"type": "string", "description": "map.id of a phase-start, or the map_id your wake gave."},
                "epic": epic, "pr": {"type": "integer", "minimum": 1, "description": "The pull request a review-outcome names, when the wake gives neither the epic nor the map."},
                "again": {"type": "boolean", "description": "true only when the factory refused the wake of the last answer, or that agent's run is known to have failed: then the wake is given again at once."},
                "checks": {"type": "string", "enum": ["fixed", "cody", "thanos", "person"], "description": "Only when your wake gives it: what the agent you sent the checks to says. fixed: the cause is gone, so they run again. cody or thanos: that one can solve it. person: only a person can."},
                "needs": {"type": "string", "description": "The needs your wake gives, word for word."},
                "story": {"type": "integer", "minimum": 1, "description": "The story the wake is about: its story, or the issue of a coder-ended."},
                "agent": {"type": "string", "description": "The agent the wake names: cody, rev, thanos or tessa."}, "outcome": {"type": "string", "description": "The outcome the wake gives, word for word."},
                "sha": {"type": "string", "description": "The sha the wake gives."}, "run": {"type": "string", "description": "The run the wake names."},
                "go_at": {"type": "string", "description": "go.at of the wake, when its data holds go: when a person told you to go. What waited for a person then goes on."},
                "review_failed": {"type": "string", "description": "Only when a review-outcome or epic-review-outcome says review_error with a reason: that reason. The review was not held, so Rev is woken again, a few times at most."}, "max_retry_loops": limit, **dry}, "required": ["repo"]},
            "handler": _tool(_next_step, "repo", "product_id", "map_id", "epic", "pr", "again", "max_retry_loops", "checks", "needs", "review_failed", "story", "agent", "outcome", "sha", "run", "go_at"),
        },
        {
            "name": "flow_ops_merge",
            "description": "Merges a pull request into the default branch when the merge gate allows it, at exactly the commit the gate checked. It asks the gate itself (the same as board_ops_merge_gate), so call only this. merged false comes with the gate's reason; nothing was merged then. When the answer has next, an approved map waited for this: call that tool with its arguments in the same turn.",
            "parameters": {"type": "object", "properties": {"repo": repo, "pr": pr, "max_retry_loops": limit, **dry}, "required": ["repo", "pr"]},
            "handler": _tool(_merge_and_go_on, "repo", "pr", "max_retry_loops"),
        },
        {
            "name": "flow_ops_record_qa",
            "description": "Gates one qa-result (the same as board_ops_qa_gate) and posts the record of a failure on the pull request, once for each commit, so it counts as a failed attempt. Returns the action to take next.",
            "parameters": {"type": "object", "properties": {"result": {"type": "object", "description": "The qa-result, exactly as Tessa returned it."}, "max_retry_loops": limit, **dry}, "required": ["result"]},
            "handler": _tool(_record_qa, "result", "max_retry_loops"),
        },
        {
            "name": "flow_ops_sync_stop",
            "description": "Counts the story's failed attempts (the same as board_ops_attempts) and makes GitHub say it: when the story has stopped it posts why, once, and puts the label blocked on the story; when someone on the team has restarted it, or told Flo to go, it takes the label off. Start no agent on the story while stopped is true.",
            "parameters": {"type": "object", "properties": {"repo": repo, "pr": pr, "max_retry_loops": limit, **dry}, "required": ["repo", "pr"]},
            "handler": _tool(_sync_stop, "repo", "pr", "max_retry_loops"),
        },
        {
            "name": "flow_ops_comment",
            "description": "Posts a comment in your own words on an issue or pull request: a handoff note, a decision brief, a budget message. It refuses fleet records and anything shaped like a secret.",
            "parameters": {"type": "object", "properties": {"repo": repo, "number": {"type": "integer", "minimum": 1, "description": "The issue or pull request."}, "text": {"type": "string"}, **dry}, "required": ["repo", "number", "text"]},
            "handler": _tool(_comment, "repo", "number", "text"),
        },
        {
            "name": "flow_ops_save_map",
            "description": "Puts an epic's map on a branch of the product's repo and opens its pull request, or brings that pull request up to date. For a map approved in the Product Portal give product_id and map_id. Leave map out: it takes the approved one, or else the last one handed over on the epic. saved true means this map is on the default branch already. Hand the pull request to Rev like any other and merge it with flow_ops_merge.",
            "parameters": {"type": "object", "properties": {"repo": repo, "epic": epic, "map": {"type": "object", "description": "Only for a map in the old format that came with your wake and is not in the Product Portal: that data, unchanged."}, "product_id": {"type": "string", "description": "For a map approved in the Product Portal, with map_id: the product's id there. The tool reads the map itself."}, "map_id": {"type": "string", "description": "The map's id in the portal, for example epic-3."}, "part": {"type": "integer", "minimum": 1}, "parts": {"type": "integer", "minimum": 1, "maximum": 20, "description": "When that map is too long for one call (about 8 demos): call this once for each part, in order. Every part has kind, template, version and epic, and a share of the lists."}, **dry}, "required": ["repo", "epic"]},
            "handler": _tool(flow_plan.save_map, "repo", "epic", "map", "part", "parts", "product_id", "map_id"),
        },
        {
            "name": "flow_ops_show_map",
            "description": "Shows the epic map that is on the default branch on the epic issue, once for each version, and says where the team approves it: in the Product Portal for a new-format map, or for an old .yaml map with the label, which it keeps true (an approval of an earlier version is taken off). Returns the slices with their phases, demo lines and dependencies. It never approves.",
            "parameters": {"type": "object", "properties": {"repo": repo, "epic": epic, "take_back_approval": {"type": "boolean", "description": "true when someone who may not approve put epic-map:approved on the epic."}, **dry}, "required": ["repo", "epic"]},
            "handler": _tool(flow_plan.show_map, "repo", "epic", "take_back_approval"),
        },
        {
            "name": "flow_ops_save_phase",
            "description": "Opens the one phase issue of a phase of an epic, or changes or closes it. {{number}} in the text becomes the issue's own number. To change a text give replaces_sha256: the text_sha256 this tool or board_ops_read_issue answered last.",
            "parameters": {"type": "object", "properties": {"repo": repo, "epic": epic, "phase": {"type": "integer", "minimum": 1}, "title": {"type": "string"}, "text": {"type": "string", "description": "The whole text, after process/templates/phase.md."}, "replaces_sha256": {"type": "string"}, "close": {"type": "boolean", "description": "true after the retro."}, **dry}, "required": ["repo", "epic", "phase", "title", "text"]},
            "handler": _tool(flow_plan.save_phase, "repo", "epic", "phase", "title", "text", "replaces_sha256", "close"),
        },
        {
            "name": "flow_ops_set_card",
            "description": "Puts an epic, story or phase issue on the product's board (backlog.project in sdlc.yaml) in the column of its real state, and adds it to the board when it is not there. It never changes the board's columns or views.",
            "parameters": {"type": "object", "properties": {"repo": repo, "number": {"type": "integer", "minimum": 1}, "state": {"type": "string", "enum": list(flow_plan.COLUMNS)}, "column": {"type": "string", "description": "The adopter's own name for that state, when it is not the usual one."}, **dry}, "required": ["repo", "number", "state"]},
            "handler": _tool(flow_plan.set_card, "repo", "number", "state", "column"),
        },
        {
            "name": "flow_ops_check_ready",
            "description": "Asks the Product Portal whether stories are Ready. It reads the stories, their epic and the epic's map from GitHub, so give only their numbers. Only ready true counts; errors say what is missing.",
            "parameters": {"type": "object", "properties": {"repo": repo, "product_id": {"type": "string"}, "stories": {"type": "array", "minItems": 1, "maxItems": 20, "items": {"type": "integer", "minimum": 1}}, **dry}, "required": ["repo", "product_id", "stories"]},
            "handler": _tool(flow_plan.check_ready, "repo", "product_id", "stories"),
        },
        {
            "name": "flow_ops_reopen_story",
            "description": "Opens a closed story again, after a failed deploy or when the owner reopens it at the demo.",
            "parameters": {"type": "object", "properties": {"repo": repo, "number": {"type": "integer", "minimum": 1}, **dry}, "required": ["repo", "number"]},
            "handler": _tool(reopen, "repo", "number"),
        },
    ]
