"""Thanos's commands as CI jobs: thanos_start and thanos_result (docs/agent-ci-jobs.md). The job checks the request again."""
from __future__ import annotations

import urllib.parse

import fleet_portal
from fleet_jobs import JobError, handler, portal, product_of, read_product, result, shown, start

WORKFLOW = "fleet-thanos.yml"
OUTPUT = "fleet-thanos"
ACTIONS = ("check", "plan", "apply", "destroy", "deploy", "deployment", "turn-show", "turn-release", "preview-sync", "preview-list", "preview-down", "cicd-create", "cicd-status", "switch-push")
#: Tool argument -> the request's own name.
FIELDS = {"sha": "sha", "pr": "pr", "image": "image", "allow_delete": "allowDelete", "take_turn": "takeTurn", "wake": "wake", "github_app": "githubApp"}



def _start(arguments: dict) -> dict:
    product, action = product_of(arguments), arguments.get("action")
    if action not in ACTIONS:
        raise JobError("input_invalid", f"action is one of {', '.join(ACTIONS)}")
    now = read_product(product)
    # `results` holds a record for each environment; the job is about the product's own one.
    kept = portal("GET", fleet_portal.call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/results"))
    name = now["environment"].get("environment")
    records = {"environment": now["environment"], "switch": {"thanos": now.get("thanos"), "deploy": now.get("deploy")}}
    for key, value in (("infrastructure", (kept.get("infrastructure") or {}).get(name)), ("deployment", (kept.get("deployments") or {}).get(name)),
                       ("previewSettings", kept.get("previewSettings")), ("cicdJob", kept.get("cicdJob"))):
        if value:
            records[key] = value
    request = {"action": action, "product": product, "records": records}
    # False means "not asked for"; the job takes only true.
    request.update({to: arguments[given] for given, to in FIELDS.items() if arguments.get(given) not in (None, False)})
    return start(now["repository"], WORKFLOW, request, alone=True)


def _result(arguments: dict) -> dict:
    product = product_of(arguments)
    now = read_product(product)
    got = result(now["repository"], WORKFLOW, arguments.get("run_id"), arguments.get("wait_seconds"), OUTPUT)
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
    if not got["newest"]:
        # A later job started from the portal's records; writing older ones over its result would undo it.
        return {**out, "recorded": [], "note": "A later job has run since, so these records were not written to the portal."}
    out["recorded"] = _record(product, name, left)
    return out


def _record(product: str, name: str, left: dict) -> list[str]:
    records = left.get("records") if isinstance(left.get("records"), dict) else {}
    where, env, done = urllib.parse.quote(product, safe=""), urllib.parse.quote(str(name), safe=""), []
    if records.get("infrastructure"):
        portal("PUT", fleet_portal.call("PUT", f"/api/agent/products/{where}/infrastructure/{env}", records["infrastructure"]))
        done.append("infrastructure")
    elif left["ok"] and left.get("action") == "destroy":
        portal("DELETE", fleet_portal.call("DELETE", f"/api/agent/products/{where}/infrastructure/{env}"))
        return ["infrastructure is gone"]
    if records.get("deployment"):
        portal("PUT", fleet_portal.call("PUT", f"/api/agent/products/{where}/deployments/{env}", records["deployment"]))
        done.append("deployment")
    if records.get("cicdJob"):
        portal("PUT", fleet_portal.call("PUT", f"/api/agent/products/{where}/cicd-job", records["cicdJob"]))
        done.append("cicd job")
    return done


_TEXT, _YES = {"type": "string"}, {"type": "boolean"}


def tools() -> list[dict]:
    product = {"type": "string", "description": "The product's id in the portal."}
    return [
        {"name": "thanos_start", "handler": handler(_start),
         "description": "On a factory: starts one of Thanos's commands as a CI job in the product's repository. Reads the records it needs from the portal. Returns run_id, not the result. Outside a factory use node thanos/cli.ts.",
         "parameters": {"type": "object", "required": ["product_id", "action"], "properties": {
             "product_id": product, "action": {"type": "string", "enum": list(ACTIONS)}, "sha": {**_TEXT, "description": "The full commit, for deploy and turn-release."},
             "pr": {"type": "integer", "minimum": 1}, "image": {**_TEXT, "description": "For deploy: the stored image with its @sha256 digest."},
             "allow_delete": {**_YES, "description": "For apply: turns data protection off. Only when a person asked for the environment to be removed."}, "take_turn": _YES,
             "wake": {"type": "object", "description": "For cicd-create: {url, agent, secret}, the secret by its name.", "properties": {"url": _TEXT, "agent": _TEXT, "secret": _TEXT}},
             "github_app": {"type": "object", "description": "For cicd-create: {appId, keySecret, installationId}, the key by the name of its secret.", "properties": {"appId": _TEXT, "keySecret": _TEXT, "installationId": _TEXT}},
             "dryRun": _YES}}},
        {"name": "thanos_result", "handler": handler(_result),
         "description": "Reads what a job started with thanos_start left, and writes its records to the portal. Call it for every job, also one that failed. succeeded is true only when the command worked; finished false means call it again.",
         "parameters": {"type": "object", "required": ["product_id", "run_id"], "properties": {
             "product_id": product, "run_id": {"type": "integer"}, "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 60, "description": "Wait up to this long for it to finish."}, "dryRun": _YES}}},
    ]
