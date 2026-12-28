"""Thanos's commands as CI jobs: thanos_start and thanos_result (docs/agent-ci-jobs.md). The job checks the request again."""
from __future__ import annotations

import urllib.parse

import fleet_portal
from fleet_jobs import JobError, default_branch, handler, mine, portal, product_of, read_product, result, shown, start

WORKFLOW = "fleet-thanos.yml"
OUTPUT = "fleet-thanos"
ACTIONS = ("check", "plan", "apply", "destroy", "deploy", "deployment", "turn-show", "turn-release", "cicd-create", "cicd-status", "switch-push")
#: Tool argument -> the request's own name.
FIELDS = {"sha": "sha", "pr": "pr", "image": "image", "allow_delete": "allowDelete", "take_turn": "takeTurn", "branch": "branch", "wake": "wake", "github_app": "githubApp"}
#: What a job changes and the portal keeps: request and result name -> where it is in the portal's answer.
KEPT = ("infrastructure", "deployment", "cicdJob")


def _kept(product: str, name: object) -> dict:
    """The portal's records of the product's own environment, None for one that is not there."""
    all_of = portal("GET", fleet_portal.call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/results"))
    of = lambda key: (all_of.get(key) or {}).get(name)
    return {"infrastructure": of("infrastructure"), "deployment": of("deployments"), "cicdJob": all_of.get("cicdJob") or None, "released": of("released")}


def _start(arguments: dict) -> dict:
    product, action = product_of(arguments), arguments.get("action")
    if action not in ACTIONS:
        raise JobError("input_invalid", f"action is one of {', '.join(ACTIONS)}")
    now = read_product(product)
    repo, earlier = now["repository"], _settle(product, now)
    kept = _kept(product, now["environment"].get("environment"))
    records = {"environment": now["environment"], "switch": {"thanos": now.get("thanos"), "deploy": now.get("deploy")}}
    records.update({key: value for key, value in kept.items() if value})
    request = {"action": action, "product": product, "records": records}
    # False means "not asked for"; the job takes only true.
    request.update({to: arguments[given] for given, to in FIELDS.items() if arguments.get(given) not in (None, False)})
    if action == "cicd-create" and not kept["cicdJob"] and not arguments.get("branch"):
        request["branch"] = default_branch(repo)
    return {**start(repo, WORKFLOW, request), **({"earlier_job": earlier} if earlier else {})}


def _settle(product: str, now: dict) -> dict | None:
    """The job before this one: it must be over, and what it left must be in the portal, or this one starts from old records."""
    last = next(iter(mine(now["repository"], WORKFLOW)), None)
    if not last:
        return None
    if last.get("status") != "completed":
        raise JobError("job_running", f"Job {last['id']} is not finished. Read its result first.")
    try:
        done = _finished(product, now, last["id"], 0)
    except JobError as err:
        # Nothing to keep: it ran nothing, was about another environment, or its output is gone.
        if err.error in ("no_result", "other_run", "unreadable_result", "workflow_changed", "workflow_missing"):
            return None
        if err.error == "record_refused":
            # It would be refused each time, and nothing could ever start again.
            return {"run_id": last["id"], "recorded": [], "note": err.reason}
        raise
    written = [k for k in done.get("recorded", []) if not k.endswith("already")]
    return {"run_id": last["id"], "succeeded": done["succeeded"], "recorded": written} if written else None


def _result(arguments: dict) -> dict:
    product = product_of(arguments)
    return _finished(product, read_product(product), arguments.get("run_id"), arguments.get("wait_seconds"))


def _finished(product: str, now: dict, run_id: object, wait: object) -> dict:
    got = result(now["repository"], WORKFLOW, run_id, wait, OUTPUT)
    if not got["finished"]:
        return {"finished": False, "url": got["url"]}
    left = got["left"]
    if left.get("refused"):
        return {"finished": True, "succeeded": False, "reason": left.get("reason"), "url": got["url"]}
    name = now["environment"].get("environment")
    if left.get("product") != product or left.get("environment") != name:
        raise JobError("other_run", f"This result is about {left.get('product')}/{left.get('environment')}, not {product}/{name}.")
    out = {"finished": True, "succeeded": left["ok"], "action": left.get("action"), "output": shown(left.get("output")), "url": got["url"]}
    if left.get("reason"):
        out["reason"] = shown(left["reason"])
    out["recorded"], older = _record(product, name, left)
    if older:
        out["note"] = f"Not written to the portal, because it has changed since the job started: {', '.join(older)}."
    return out


def _record(product: str, name: str, left: dict) -> tuple[list[str], list[str]]:
    """Writes what the job changed. A record is written only while the portal still has the one the job started from, so an old
    result, or one of a job somebody else started with made-up records, changes nothing. Returns what is there now and what is not."""
    records, before = left.get("records"), left.get("before")
    if not isinstance(records, dict) or not isinstance(before, dict):
        return [], []
    where, env = urllib.parse.quote(product, safe=""), urllib.parse.quote(str(name), safe="")
    now, done, older, refused = _kept(product, name), [], [], []
    gone = left["ok"] and left.get("action") == "destroy"
    for key in KEPT:
        new = records.get(key) or None
        if new is None and not (gone and key == "infrastructure"):
            continue
        what = "cicd job" if key == "cicdJob" else key
        if now[key] == new:
            done.append(f"{what} already")
        elif now[key] != (before.get(key) or None):
            older.append(what)
        elif new is None:
            portal("DELETE", fleet_portal.call("DELETE", f"/api/agent/products/{where}/infrastructure/{env}"))
            return ["infrastructure is gone"], []
        else:
            try:
                if key == "infrastructure":
                    portal("PUT", fleet_portal.call("PUT", f"/api/agent/products/{where}/infrastructure/{env}", new))
                elif key == "deployment":
                    portal("PUT", fleet_portal.call("PUT", f"/api/agent/products/{where}/deployments/{env}", new))
                else:
                    portal("PUT", fleet_portal.call("PUT", f"/api/agent/products/{where}/cicd-job", new))
                done.append(what)
            except JobError as err:
                if err.error != "record_refused":
                    raise
                refused.append(f"{what}: {err.reason}")
    if refused:
        # The others are written first: one bad record must not cost a good one.
        raise JobError("record_refused", f"{' '.join(refused)} Written: {', '.join(done) or 'nothing'}.")
    return done, older


_TEXT, _YES = {"type": "string"}, {"type": "boolean"}


def tools() -> list[dict]:
    product = {"type": "string", "description": "The product's id in the portal."}
    return [
        {"name": "thanos_start", "handler": handler(_start),
         "description": "On a factory: starts one of Thanos's commands as a CI job in the product's repository. Reads the records it needs from the portal. Returns run_id, not the result. Outside a factory use node thanos/cli.ts.",
         "parameters": {"type": "object", "required": ["product_id", "action"], "properties": {
             "product_id": product, "action": {"type": "string", "enum": list(ACTIONS)}, "sha": {**_TEXT, "description": "The full commit, for deploy and turn-release."},
             "pr": {"type": "integer", "minimum": 1}, "image": {**_TEXT, "description": "For deploy: the stored image with its @sha256 digest."},
             "allow_delete": {**_YES, "description": "For apply: turns data protection off. Only when a person asked for the environment to be removed."}, "take_turn": {**_YES, "description": "For deploy: only when no other version is being tested. When one is, the answer says so; start it again later."},
             "branch": {**_TEXT, "description": "For cicd-create: the branch whose merges are deployed. Default: the one recorded for the job, else the repository's default branch."},
             "wake": {"type": "object", "description": "For cicd-create: {url, agent, secret}, the secret by its name.", "properties": {"url": _TEXT, "agent": _TEXT, "secret": _TEXT}},
             "github_app": {"type": "object", "description": "For cicd-create: {appId, keySecret, installationId}, the key by the name of its secret.", "properties": {"appId": _TEXT, "keySecret": _TEXT, "installationId": _TEXT}},
             "dryRun": _YES}}},
        {"name": "thanos_result", "handler": handler(_result),
         "description": "Reads what a job started with thanos_start left, and writes its records to the portal. Call it for every job, also one that failed; the next start does it for one you missed. succeeded is true only when the command worked; finished false means call it again.",
         "parameters": {"type": "object", "required": ["product_id", "run_id"], "properties": {
             "product_id": product, "run_id": {"type": "integer"}, "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 60, "description": "Wait up to this long for it to finish."}, "dryRun": _YES}}},
    ]
