"""Thanos's commands as CI jobs: thanos_start and thanos_result (docs/agent-ci-jobs.md). The job checks the request again."""
from __future__ import annotations

import json
import os
import re
import time
import urllib.parse
from datetime import datetime, timezone

import fleet_portal
from fleet_jobs import REPO, JobError, _ci, _object, default_branch, handler, mine, portal, product_of, read_product, result, shown, start

WORKFLOW = "fleet-thanos.yml"
OUTPUT = "fleet-thanos"
ACTIONS = ("check", "plan", "apply", "destroy", "deploy", "deployment", "turn-show", "turn-release", "preview-up", "preview-down", "preview-sweep", "preview-list", "cicd-create", "cicd-build", "cicd-status", "switch-push")
#: Tool argument -> the request's own name.
FIELDS = {"sha": "sha", "pr": "pr", "image": "image", "allow_delete": "allowDelete", "take_turn": "takeTurn", "branch": "branch", "wake": "wake", "github_app": "githubApp"}
#: What a job changes and the portal keeps: request and result name -> where it is in the portal's answer.
KEPT = ("infrastructure", "deployment", "cicdJob")
#: Actions that work on previews, whose records go and come too.
PULLS = ("preview-up", "preview-down", "preview-sweep")
_PREVIEW = re.compile(r"pr-[1-9][0-9]{0,8}")


def _kept(product: str, name: object) -> dict:
    """The portal's records of the product's own environment, None for one that is not there, and those of its previews by name."""
    all_of = portal("GET", fleet_portal.call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/results"))
    of = lambda key: all_of.get(key) or {}
    names = [n for n in {**of("infrastructure"), **of("deployments")} if _PREVIEW.fullmatch(n)]
    return {"infrastructure": of("infrastructure").get(name), "deployment": of("deployments").get(name), "cicdJob": all_of.get("cicdJob") or None, "released": of("released").get(name),
            "previewSettings": all_of.get("previewSettings") or None, "previews": {n: {"infrastructure": of("infrastructure").get(n), "deployment": of("deployments").get(n)} for n in names}}


#: What the portal keeps from the start of a first creation until the job's own record is there. The fleet's cloud can change meanwhile, and
#: without a record the product would follow it, away from what the job is making. Only the portal has it: no job is given one.
PINNED = "Its creation was started, and the job has not said yet what it made."


def _pinned(infra: object) -> bool:
    return isinstance(infra, dict) and infra.get("status") == "applying" and infra.get("reason") == PINNED


def _keep_infra(product: str, name: object, record: dict | None) -> None:
    at = f"/api/agent/products/{urllib.parse.quote(product, safe='')}/infrastructure/{urllib.parse.quote(str(name), safe='')}"
    portal("PUT", fleet_portal.call("PUT", at, record)) if record else portal("DELETE", fleet_portal.call("DELETE", at))


def _start(arguments: dict) -> dict:
    product, action = product_of(arguments), arguments.get("action")
    if action not in ACTIONS:
        raise JobError("input_invalid", f"action is one of {', '.join(ACTIONS)}")
    now = read_product(product)
    repo, earlier = now["repository"], _settle(product, now)
    name = now["environment"].get("environment")
    kept = _kept(product, name)
    had_pin = _pinned(kept["infrastructure"])
    if had_pin:
        kept["infrastructure"] = None
    pin = action == "apply" and not had_pin and not kept["deployment"] and (not kept["infrastructure"] or bool(kept["infrastructure"].get("nothingMade")))
    if pin:
        at = now["environment"]
        _keep_infra(product, name, {"product": product, "environment": name, "cloud": at.get("cloud"), "stack": at.get("stack") or "database-website", "resources": [], "appliedAt": "",
                                    "status": "applying", "reason": PINNED, "startedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")})
        now = read_product(product)  # from here on it stays what it is
    records = {"environment": now["environment"], "switch": {"thanos": now.get("thanos"), "deploy": now.get("deploy")}}
    previews = kept.pop("previews")
    records.update({key: value for key, value in kept.items() if value})
    if action in PULLS and previews:
        records["previews"] = {n: {k: v for k, v in p.items() if v} for n, p in previews.items()}
    if now["environment"].get("cloud") == "gcp" and not now["environment"].get("projectNumber"):
        raise JobError("project_number_missing", f"Google asks for the number of the project {now['environment'].get('account')} when a job signs in, and it is not recorded. A fleet admin adds it to the environment of {product} in the Product Portal.")
    request = {"action": action, "product": product, "records": records}
    # False means "not asked for"; the job takes only true.
    request.update({to: arguments[given] for given, to in FIELDS.items() if arguments.get(given) not in (None, False)})
    if action == "cicd-create" and not kept["cicdJob"] and not arguments.get("branch"):
        request["branch"] = default_branch(repo)
    try:
        started = start(repo, WORKFLOW, request)
    except JobError as err:
        if pin and err.error != "start_unknown":
            _keep_infra(product, name, kept["infrastructure"])
        raise
    return {**started, **({"earlier_job": earlier} if earlier else {})}


def _unpin(product: str, now: dict, run_id: object, left: dict) -> None:
    """The job ended and recorded no infrastructure, so it began nothing and the product is free again. Not when it was stopped halfway, or
    when what is there is still changing: then something may exist. An older job than the last one says nothing about this."""
    name = now["environment"].get("environment")
    records, before = (left.get(k) if isinstance(left.get(k), dict) else {} for k in ("records", "before"))
    began = not left.get("refused") and (left.get("action") != "apply" or left.get("exitCode") is None or records.get("infrastructure") not in (None, before.get("infrastructure")))
    if began or _CHANGING.search(str(left.get("reason") or "")) or not _pinned(_kept(product, name)["infrastructure"]):
        return
    if next(iter(mine(now["repository"], WORKFLOW)), {}).get("id") == run_id:
        _keep_infra(product, name, before.get("infrastructure"))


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
        _unpin(product, now, run_id, left)
        return {"finished": True, "succeeded": False, "reason": left.get("reason"), "url": got["url"]}
    name = now["environment"].get("environment")
    if left.get("product") != product or left.get("environment") != name:
        raise JobError("other_run", f"This result is about {left.get('product')}/{left.get('environment')}, not {product}/{name}.")
    # Jobs of the version before do not say the region.
    if left.get("account") != now["environment"].get("account") or left.get("region") not in (None, now["environment"].get("region")):
        # Whoever starts the job names the account, and could name one of their own.
        raise JobError("other_run", f"This job worked in another cloud account or region than the one recorded for {product} now. Its result is not used.")
    out = {"finished": True, "succeeded": left["ok"], "action": left.get("action"), "output": shown(left.get("output")), "url": got["url"]}
    if left.get("reason"):
        out["reason"] = shown(left["reason"])
    out["recorded"], older = _record(product, name, left)
    _unpin(product, now, run_id, left)
    if older:
        out["note"] = f"Not written to the portal, because it has changed since the job started: {', '.join(older)}."
    return out


def _record(product: str, name: str, left: dict) -> tuple[list[str], list[str]]:
    """Writes what the job changed. A record is written only while the portal still has the one the job started from, so an old
    result, or one of a job somebody else started with made-up records, changes nothing. Returns what is there now and what is not."""
    records, before = left.get("records"), left.get("before")
    if not isinstance(records, dict) or not isinstance(before, dict):
        return [], []
    now, done, older, refused = _kept(product, name), [], [], []
    write = _writer(product, done, older, refused)
    gone = left["ok"] and left.get("action") == "destroy"
    write(name, "", now, before, records, gone)
    was, new = (x.get("previews") if isinstance(x.get("previews"), dict) else {} for x in (before, records))
    for n in [n for n in new if _PREVIEW.fullmatch(n) and isinstance(new[n], dict)]:
        # The command clears a preview's record only when the preview is gone, also when another one could not be removed.
        write(n, f" of {n}", now["previews"].get(n) or {}, was.get(n) if isinstance(was.get(n), dict) else {}, new[n], left.get("exitCode") is not None)
    if refused:
        # The others are written first: one bad record must not cost a good one.
        raise JobError("record_refused", f"{' '.join(refused)} Written: {', '.join(done) or 'nothing'}.")
    return done, older


#: As the CI/CD job's record says that a part of it failed.
_NOT_DONE = re.compile(r"\bnot (granted|created|updated)\b")


def _not_done(job: dict) -> list[str]:
    return [n for n in job.get("notes") or [] if isinstance(n, str) and _NOT_DONE.search(n)]


def _first_made(new: dict, have: object) -> dict:
    """The job is renewed in place, and its command then gives the time of now. The time it has started at merges from stays, or what it has
    built already would look older than it. A job that was only made in part may have missed some, so that one counts from now."""
    if not isinstance(have, dict) or not have.get("createdAt") or _not_done(have) or any(have.get(k) != new.get(k) for k in ("environment", "cloud", "job", "repo", "branch", "serviceIdentity")):
        return new
    return {**new, "createdAt": have["createdAt"]}


def _writer(product: str, done: list[str], older: list[str], refused: list[str]):
    where = urllib.parse.quote(product, safe="")

    def write(environment: str, of: str, now: dict, before: dict, records: dict, gone: bool) -> None:
        env = urllib.parse.quote(str(environment), safe="")
        for key in KEPT:
            new, have, had = records.get(key) or None, now.get(key) or None, before.get(key) or None
            removed = new is None and key == "infrastructure" and gone and (have or had)
            if new is None and not removed:
                continue
            if key == "cicdJob" and new:
                new = _first_made(new, have)
            what = ("cicd job" if key == "cicdJob" else key) + of
            if have == new:
                done.append(("infrastructure is gone" if not of else f"{of[4:]} is gone") if removed else f"{what} already")
            elif have != had and not (key == "infrastructure" and _pinned(have) and (not had or had.get("nothingMade"))):
                older.append(what)
            else:
                try:
                    if removed:
                        # Clears the deployment record too.
                        portal("DELETE", fleet_portal.call("DELETE", f"/api/agent/products/{where}/infrastructure/{env}"))
                        done.append(("infrastructure is gone" if not of else f"{of[4:]} is gone"))
                        return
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
    return write


def _previews(arguments: dict) -> dict:
    product, on = product_of(arguments), arguments.get("enabled")
    if not isinstance(on, bool):
        raise JobError("input_invalid", "enabled is true or false")
    now = _kept(product, None)["previewSettings"] or {"max": 2, "maxAgeHours": 24}
    settings = {"enabled": on, "max": arguments.get("max", now.get("max", 2)), "maxAgeHours": arguments.get("max_age_hours", now.get("maxAgeHours", 24))}
    portal("PUT", fleet_portal.call("PUT", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/previews", {"settings": settings}))
    return {"settings": settings, "note": "On Google Cloud, start cicd-create next: it makes or removes the job that builds pull requests."}


#: A job takes up to about ten minutes, and another one of the product may have to end first.
FIX_SECONDS, PAUSE_SECONDS = 20 * 60, 15
#: What passes by itself. No person can do anything about it.
PASSES = ("job_running", "github_unreachable", "portal_unreachable", "upstream_unreachable", "upstream_timeout", "addon_unavailable", "unhealthy", "start_unknown", "http_500", "http_502", "http_503", "http_504")


def _passes(err: JobError | fleet_portal.PortalError) -> bool:
    return err.error in PASSES or (err.error == "portal_failed" and " answered 5" in err.reason)


def _one_after_another(product: str, out: dict) -> None:
    """Starts cicd-create when no other job of the product runs, and stays until it ends. `out` keeps what is known, also when it raises."""
    until = time.monotonic() + FIX_SECONDS
    while True:
        try:
            if out.get("run_id") is None:
                job = _start({"product_id": product, "action": "cicd-create"})
                out.update(run_id=job["run_id"], finished=False, url=job.get("url"))
                if job["run_id"] is None:
                    return
            left = int(until - time.monotonic())
            out.update(_finished(product, read_product(product), out["run_id"], max(left, 0)))
            if out["finished"] or left <= 0:
                return
        except (JobError, fleet_portal.PortalError) as err:
            if not _passes(err) or time.monotonic() >= until:
                raise
            time.sleep(min(PAUSE_SECONDS, max(until - time.monotonic(), 0)))


def _why(out: dict) -> object:
    """The cause the command found: a job that could not be made is in its output, and not in the reason."""
    made = out.get("output", {}).get("cicdJob") if isinstance(out.get("output"), dict) else None
    if not isinstance(made, dict):
        return out.get("reason")
    notes = made["job"].get("notes") if isinstance(made.get("job"), dict) else None
    # When a part of it failed, detail tells what did work.
    return "; ".join(_not_done({"notes": notes})) or made.get("detail") or out.get("reason")


def _fix_checks(arguments: dict) -> dict:
    """The whole repair of a pull request's build job in one call: an agent has few steps, and a run that ends before it wakes Flo stops the work.
    Every answer holds what to wake her with, also when nothing worked."""
    known = {key: arguments.get(key) for key in ("repo", "epic", "product_id", "map_id", "pr")}
    if not all(isinstance(known[k], int) and not isinstance(known[k], bool) and known[k] > 0 for k in ("epic", "pr")) or not isinstance(known["repo"], str) or not isinstance(known["map_id"], str):
        raise JobError("input_invalid", "repo, epic, map_id and pr are those of Flo's data")
    product, out = product_of(arguments), {}

    def person(why: object) -> dict:
        return {"checks": "person", "needs": f"A fleet admin has to get the build job of {product} working: {' '.join(str(why or 'the log of the job on GitHub says why').split())[:400]}"}

    try:
        name = read_product(product)["environment"].get("environment")
        before = _kept(product, name)["cicdJob"]
        _one_after_another(product, out)
        if not out["finished"] or out["succeeded"]:
            same = lambda record: {k: v for k, v in (record or {}).items() if k != "createdAt"}
            if out["finished"] and arguments.get("failed") is True and before and same(before) == same(_kept(product, name)["cicdJob"]):
                # Nothing was wrong with the job: what it builds does not build.
                said = {"checks": "cody", "needs": "The build job is as it should be and the build failed, so the cause is in the repo: read the log of the check and repair what does not build."}
            else:
                said = {"checks": "fixed"}
        else:
            said = person(_why(out))
    except (JobError, fleet_portal.PortalError) as err:
        out.update(succeeded=False, error=err.error, reason=err.reason)
        # Flo starts the checks again, and comes back when they still fail. After three times in a day she tells the team.
        said = {"checks": "fixed"} if _passes(err) else person(err.reason)
    return {**out, "wake_flow": {**known, **said}, "next": "Call wake_agent for Flo in your next step, with the values in wake_flow as the message. Flo starts the checks again; do not check them first."
            + (" Only when you can solve it yourself in one step do that before, and call this tool again." if said["checks"] == "person" else "")}


#: A build and a deploy take up to about fifteen minutes, and another version may have the test environment first.
DEPLOY_SECONDS, LOOK_SECONDS = 25 * 60, 45
#: What no change in the repo repairs.
_ACCESS = re.compile(r"permission|denied|forbidden|unauthor|credential|quota|billing|not enabled|\b40[13]\b", re.I)


#: With what comes before the first deploy. Flo takes Thanos for lost after 40 minutes.
FIRST_SECONDS = 35 * 60
#: Each step is tried this often in a call, and again only for a cause that passes.
TRIES = 2
#: The cloud still works on what an earlier job began. Nothing failed, so this is waited for and not counted.
_CHANGING = re.compile(r"\bstill (changing|working)\b", re.I)
#: A job that GitHub dropped left no result. It is started again this often in a call.
DROPPED_TRIES = 3
#: What such a job looks like, and one whose result was cut off on its way. The portal's record says what was deployed.
_NOTHING_LEFT = ("no_result", "unreadable_result")
_AGAIN = re.compile(r"\b(run|start) (\w+ )?again\b|time limit|timed? ?out|\block|overlap|conflict|concurrent|temporar|unavailable|too many requests|\b(429|50[0234])\b", re.I)
#: What Google Cloud says while an account that was just made is not known everywhere, or while two products change the project's
#: permissions at once. It takes a minute or two, so this is tried more often.
_SETTLES = re.compile(r"service account \S+ does not exist|policy modification failed", re.I)
SETTLE_TRIES, SETTLE_PAUSE = 4, 30
#: Causes that are said as they are, without a code before them.
PLAIN = ("environment_missing", "environment_removed", "not_allowed", "not_created", "still_creating")


def _lacks(product: str, name: object, kept: dict, planned: bool) -> str | None:
    """The next command before the product's CI/CD job can deploy, or None when everything is there."""
    infra, job = kept["infrastructure"], kept["cicdJob"]
    status = str((infra or {}).get("status") or "")
    if not infra and kept["deployment"]:
        return None  # it runs, and was made before the portal kept this record
    if status.startswith("destroy") or (job and not infra):
        # Only a person has it removed, so it does not come back by itself.
        raise JobError("environment_removed", f"The environment of {product} was removed, or is being removed, so nothing was created. A fleet admin asks Thanos to create it again, or the product owner turns deploys off in the product's settings.")
    if not infra or infra.get("nothingMade") or (status not in ("", "ready") and not infra.get("appliedAt")):
        return "apply" if planned else "plan"
    broken = not kept["deployment"] and bool(_not_done(job or {}))
    return "cicd-create" if not job or job.get("environment", name) != name or broken else None


def _not_created(product: str, why: object) -> JobError:
    return JobError("not_created", f"Thanos could not create what {product} runs on, so it is not deployed: {' '.join(str(why or 'the log of his job on GitHub says why').split())[:400]}")


def _plan_problem(out: dict) -> str:
    """Why the plan may not be carried out. A first creation removes nothing, so anything else is for a person."""
    plan = out.get("output")
    if not out["succeeded"] or not isinstance(plan, dict) or not isinstance(plan.get("changes"), list):
        notes = plan.get("notes") if isinstance(plan, dict) else None
        return " ".join(n for n in notes or [] if isinstance(n, str)) or str(out.get("reason") or "the plan could not be read")
    gone = [f"{c.get('kind')} {c.get('name')}" for c in plan["changes"] if not isinstance(c, dict) or c.get("action") not in ("create", "change", "no change")]
    return f"the plan would remove or replace {', '.join(gone[:5])}, and only a person may decide that" if gone else ""


def _ready(product: str, until: float) -> bool:
    """Creates what the first deploy needs and is not there: the infrastructure after a plan, then the CI/CD job. Each from the portal's
    records, so a call that ended halfway is gone on with, and two at once do not do it twice. True when this call did some of it."""
    planned, did, tried = False, False, {}

    def look() -> tuple[dict, str | None]:
        now = read_product(product)
        name = now["environment"].get("environment")
        return now, _lacks(product, name, _kept(product, name), planned)

    while True:
        try:
            now, step = look()
            if step is None:
                return did
            if now.get("thanos") != "on":
                raise JobError("not_allowed", 'Thanos may not create and deploy. A fleet admin turns it on in fleet setup ("Let Thanos create and deploy").')
            # A job of another call may be at it, or have left what nobody read.
            _settle(product, now)
            now, step = look()
            if step is None:
                return did
            if time.monotonic() >= until:
                raise JobError("still_creating", f"What {product} runs on is not all there yet. Nothing is wrong; the next call goes on with it.")
            job = _start({"product_id": product, "action": step})
            tried[step] = tried.get(step, 0) + 1
            out = {"finished": False}
            while job["run_id"] is not None and not out["finished"]:
                left = int(until - time.monotonic())
                if left <= 0:
                    raise JobError("still_creating", f"What {product} runs on is still being created. Nothing is wrong; the next call goes on with it.")
                try:
                    out = _finished(product, read_product(product), job["run_id"], left)
                except (JobError, fleet_portal.PortalError) as err:
                    if err.error == "no_result" and tried[step] < TRIES:
                        break  # GitHub drops a job that waits when another one of the product is started
                    if not _passes(err) or time.monotonic() >= until:
                        raise
                    time.sleep(PAUSE_SECONDS)
            did = True
            if not out["finished"]:
                time.sleep(PAUSE_SECONDS)
                continue
            why = _plan_problem(out) if step == "plan" else "" if out["succeeded"] else str(_why(out) or out.get("reason") or "no reason was given")
            planned = step == "plan" and not why
            if why and _CHANGING.search(why):
                tried[step] -= 1
                tried["plan"] = 0  # it is planned again, as what is there has changed by then
                time.sleep(SETTLE_PAUSE)
                continue
            settles = step == "cicd-create" and bool(_SETTLES.search(why))
            if why and (tried[step] >= (SETTLE_TRIES if settles else TRIES) or not (settles or _AGAIN.search(why))):
                raise _not_created(product, why)
            if not why and tried[step] > SETTLE_TRIES:
                raise _not_created(product, f"{step} worked, and the portal does not have its record")
            if why:
                time.sleep(SETTLE_PAUSE if settles else PAUSE_SECONDS)
        except (JobError, fleet_portal.PortalError) as err:
            if not _passes(err) or time.monotonic() >= until:
                raise
            time.sleep(PAUSE_SECONDS)


def _when(text: object) -> float:
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _build_merged(product: str, repo: str, commit: str, job: dict | None) -> dict | None:
    """A CI/CD job starts at a push. What was merged before the job was there is built once, as the branch is now: that holds the commit.
    Returns what to tell Flo when that is not possible, unless it turns out to be deployed already."""
    if not job or not _when(job.get("createdAt")):
        return None
    branch = str(job.get("branch") or default_branch(repo))
    seen = _object(_ci("GET", f"/repos/{repo}/compare/{commit}...{urllib.parse.quote(branch, safe='/')}"))
    base, later = seen.get("base_commit"), seen.get("commits")
    merged = _when((((base if isinstance(base, dict) else {}).get("commit") or {}).get("committer") or {}).get("date"))
    if seen.get("status") not in ("ahead", "identical") or not merged or _when(job["createdAt"]) < merged:
        return None
    newest = later[-1].get("sha") if isinstance(later, list) and later and len(later) == seen.get("total_commits") and isinstance(later[-1], dict) else commit
    started = _start({"product_id": product, "action": "cicd-build", "sha": newest if re.fullmatch(r"[0-9a-f]{40}", str(newest)) else commit})
    if started["run_id"] is None:
        return None
    out = _finished(product, read_product(product), started["run_id"], 300)
    if out["finished"] and not out["succeeded"]:
        if "action must be one of" in str(out.get("reason")):
            # The jobs on GitHub are of a version that cannot build it. The next merge holds this commit and starts the job.
            return {"outcome": "cody", "needs": "Nothing is wrong with the code. The product's CI/CD job was made after this merge and starts at the next one: merge a small change, such as a line in the README, and it deploys both."}
        raise _not_created(product, f"its first build did not start: {out.get('reason')}")
    return None


def _build_broke(repo: str, commit: str, job: dict | None) -> dict | None:
    """What to tell Flo when the CI/CD job's build of this commit failed, as its check on GitHub says. A failed deploy is in the portal's
    record, with its cause; a build that never got that far leaves only this."""
    names = [str(n) for n in ((job or {}).get("job"), (job or {}).get("buildJob")) if n]
    try:
        runs = _object(_ci("GET", f"/repos/{repo}/commits/{commit}/check-runs?per_page=100")).get("check_runs")
        states = _object(_ci("GET", f"/repos/{repo}/commits/{commit}/status?per_page=100")).get("statuses")
    except JobError:
        return None  # the portal's record stays the one that counts
    found = [(str(r.get("name")), r.get("conclusion") in ("failure", "timed_out"), (r.get("output") or {}).get("summary")) for r in runs or [] if isinstance(r, dict)]
    found += [(str(s.get("context")), s.get("state") in ("failure", "error"), s.get("description")) for s in states or [] if isinstance(s, dict)]
    for name, failed, said in found:
        if failed and any(re.search(rf"(?<![\w-]){re.escape(n)}(?![\w-])", name) for n in names):
            why = " ".join(str(said or "").split())[:300]
            return {"outcome": "person" if _ACCESS.search(why) else "cody", "needs": f"The build of {commit[:12]} failed before it was deployed, in the check {name[:100]}. Its log says why{': ' + why if why else '.'}"}
    return None


def _holds(repo: str, version: str, commit: str) -> bool:
    """Whether this version has the commit in it."""
    return version == commit or _object(_ci("GET", f"/repos/{repo}/compare/{commit}...{version}")).get("status") in ("ahead", "identical")


def _has_dockerfile(repo: str, commit: str) -> bool:
    try:
        _ci("GET", f"/repos/{repo}/contents/Dockerfile?ref={commit}")
    except JobError as err:
        if err.error == "http_404":
            return False
        raise
    return True


def _deployed(product: str, repo: str, commit: str) -> dict:
    """Waits until the product's CI/CD job has deployed the commit: {outcome, sha?, needs?}."""
    began = time.monotonic()
    until = began + DEPLOY_SECONDS
    try:
        now = read_product(product)
    except JobError as err:
        # Nothing was recorded because nothing is deployed, or a fleet admin still has to do it.
        if err.error == "environment_missing" and fleet_portal.call("GET", f"/api/agent/products/{urllib.parse.quote(product, safe='')}/environment")[1].get("deploy") is False:
            return {"outcome": "no-deploy"}
        raise
    if now.get("deploy") is False:
        return {"outcome": "no-deploy"}
    if str(now["repository"]).lower() != repo.lower():
        # The product's one CI/CD job builds this repo. Another commit there, or a small change here, would deploy nothing of the story.
        return {"outcome": "person", "needs": f"Only {now['repository']} of {product} is deployed, and this story is in {repo}. The team tests it another way, or asks a fleet admin how its repos are to be deployed."}
    if not _has_dockerfile(repo, commit):
        return {"outcome": "cody", "needs": "There is no Dockerfile at the root of the repo, so the product cannot be deployed. The section 'What a product that deploys looks like' of your rule sheet says what it needs."}
    if _ready(product, began + FIRST_SECONDS):
        until = began + FIRST_SECONDS
    name, last, looked, other, dropped = now["environment"].get("environment"), "no deploy of it was recorded", False, None, 0
    while True:
        try:
            kept = _kept(product, name)
            record = kept["deployment"] or {}
            version = str(record.get("sha") or "")
            if re.fullmatch(r"[0-9a-f]{40}", version) and _holds(repo, version, commit):
                if record.get("status") == "deployed":
                    return {"outcome": "deployed", "sha": version}
                why = " ".join(str(record.get("reason") or "no reason was recorded").split())[:400]
                last = f"{version[:12]}, a later version that holds it, failed: {why}"
                if version == commit:  # else it is the story of the later one that is repaired, and brings this one along
                    return {"outcome": "person" if _ACCESS.search(why) else "cody", "needs": f"The deploy of {version[:12]} failed: {why}"}
            if other:
                return other  # said only after what the deploys left was read once more
            if time.monotonic() >= until:
                return {"outcome": "failed", "needs": f"After {int(until - began) // 60} minutes the commit is not deployed: {last}"}
            if not looked:
                other = _build_merged(product, repo, commit, kept["cicdJob"])
                looked = True
            broke = _build_broke(repo, commit, kept["cicdJob"])
            # The CI/CD job cannot reach the portal. This job reads what it left, and the portal keeps it.
            job = _start({"product_id": product, "action": "deployment"})
            if job["run_id"] is not None:
                got = _finished(product, read_product(product), job["run_id"], 300)
                if got.get("reason"):
                    last = str(got["reason"])[:300]
                if got["finished"]:
                    other = other or broke
        except (JobError, fleet_portal.PortalError) as err:
            dropped += err.error in _NOTHING_LEFT
            if not (_passes(err) or (err.error in _NOTHING_LEFT and dropped < DROPPED_TRIES)) or time.monotonic() >= until:
                raise
            last = err.reason
        time.sleep(min(LOOK_SECONDS, max(until - time.monotonic(), 0)))


def _stopped(err: JobError | fleet_portal.PortalError) -> dict:
    return {"outcome": "failed" if _passes(err) or err.error in ("still_creating", *_NOTHING_LEFT) else "person", "needs": f"{'' if err.error in PLAIN else err.error + ': '}{' '.join(err.reason.split())[:500]}"}


def _wait_deployed(arguments: dict) -> dict:
    """What follows the merge of a story, in one call. Every answer holds what to wake Flo with."""
    known = {key: arguments.get(key) for key in ("repo", "epic", "product_id", "map_id", "story", "pr")}
    commit = arguments.get("commit")
    if not all(isinstance(known[k], int) and not isinstance(known[k], bool) and known[k] > 0 for k in ("epic", "story", "pr")) or not isinstance(known["repo"], str) or not REPO.fullmatch(known["repo"]) or not isinstance(known["map_id"], str) or not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise JobError("input_invalid", "repo, epic, map_id, story, pr and commit are those of Flo's data")
    product = product_of(arguments)
    try:
        said = _deployed(product, known["repo"], commit)
    except (JobError, fleet_portal.PortalError) as err:
        said = _stopped(err)
    back = {"type": "story-deploy", "agent": "thanos", **known, "run": os.environ.get("FACTORY_RUN_ID") or "", **said}
    return {**said, "wake_flow": f"Thanos is done with the deploy of story #{known['story']} of {known['repo']}. {json.dumps(back, ensure_ascii=False)}",
            "next": "Call wake_agent for Flo in your next step, with wake_flow as the message, unchanged, whatever the outcome is. She has the cause repaired by the one who can."}


def _prepare(arguments: dict) -> dict:
    """What a product's first deploy needs, before its first story is merged. Every answer holds what to wake Flo with."""
    known = {key: arguments.get(key) for key in ("repo", "epic", "product_id", "map_id")}
    if not isinstance(known["epic"], int) or isinstance(known["epic"], bool) or known["epic"] < 1 or not isinstance(known["repo"], str) or not REPO.fullmatch(known["repo"]) or not isinstance(known["map_id"], str):
        raise JobError("input_invalid", "repo, epic, product_id and map_id are those of Flo's data")
    product = product_of(arguments)
    try:
        said = {"outcome": "no-deploy"}
        if read_product(product).get("deploy") is not False:
            _ready(product, time.monotonic() + FIRST_SECONDS)
            said = {"outcome": "ready"}
    except (JobError, fleet_portal.PortalError) as err:
        said = _stopped(err)
    back = {"type": "deploy-ready", "agent": "thanos", **known, **said}
    return {**said, "wake_flow": f"Thanos is done with the place to deploy {product}. {json.dumps(back, ensure_ascii=False)}",
            "next": "Call wake_agent for Flo in your next step, with wake_flow as the message, unchanged, whatever the outcome is."}


_TEXT, _YES = {"type": "string"}, {"type": "boolean"}


def tools() -> list[dict]:
    product = {"type": "string", "description": "The product's id in the portal."}
    return [
        {"name": "thanos_start", "handler": handler(_start),
         "description": "On a factory: starts one of Thanos's commands as a CI job in the product's repository. Reads the records it needs from the portal. Returns run_id, not the result. Outside a factory use node thanos/cli.ts.",
         "parameters": {"type": "object", "required": ["product_id", "action"], "properties": {
             "product_id": product, "action": {"type": "string", "enum": list(ACTIONS)}, "sha": {**_TEXT, "description": "The full commit, for deploy, turn-release, preview-up and cicd-build."},
             "pr": {"type": "integer", "minimum": 1, "description": "For deploy, turn-release, preview-up and preview-down."}, "image": {**_TEXT, "description": "For deploy: the stored image with its @sha256 digest."},
             "allow_delete": {**_YES, "description": "For apply: turns data protection off. Only when a person asked for the environment to be removed."}, "take_turn": {**_YES, "description": "For deploy: only when no other version is being tested. When one is, the answer says so; start it again later."},
             "branch": {**_TEXT, "description": "For cicd-create: the branch whose merges are deployed. Default: the one recorded for the job, else the repository's default branch."},
             "wake": {"type": "object", "description": "For cicd-create: {url, agent, secret}, the secret by its name.", "properties": {"url": _TEXT, "agent": _TEXT, "secret": _TEXT}},
             "github_app": {"type": "object", "description": "For cicd-create: {appId, keySecret, installationId}, the key by the name of its secret.", "properties": {"appId": _TEXT, "keySecret": _TEXT, "installationId": _TEXT}},
             "dryRun": _YES}}},
        {"name": "thanos_fix_checks", "handler": handler(_fix_checks),
         "description": "For Flo's checks-failed: brings the product's CI/CD job, and the one that builds pull requests, up to date, waits for it, writes its records and returns what to wake Flo with. It does what cicd-status, cicd-create and reading the result do one by one.",
         "parameters": {"type": "object", "required": ["repo", "epic", "product_id", "map_id", "pr"], "properties": {
             "repo": {**_TEXT, "description": "This and the others as in Flo's data."}, "epic": {"type": "integer", "minimum": 1}, "product_id": product, "map_id": _TEXT, "pr": {"type": "integer", "minimum": 1},
             "failed": {**_YES, "description": "true when the conclusion of a check in Flo's data is failure: its build ran and did not work. Not for action_required, cancelled or stale."}, "dryRun": _YES}}},
        {"name": "thanos_wait_deployed", "handler": handler(_wait_deployed),
         "description": "For Flo's story-merged: waits up to 25 minutes until the product's CI/CD job has deployed the merged commit, keeps its record in the portal, and returns what to wake Flo with. When the product's infrastructure or its CI/CD job is not there, it creates that first, which takes up to 35 minutes. Start nothing beside it.",
         "parameters": {"type": "object", "required": ["repo", "epic", "product_id", "map_id", "story", "pr", "commit"], "properties": {
             "repo": {**_TEXT, "description": "This and the others as in Flo's data."}, "epic": {"type": "integer", "minimum": 1}, "product_id": product, "map_id": _TEXT, "story": {"type": "integer", "minimum": 1}, "pr": {"type": "integer", "minimum": 1},
             "commit": {**_TEXT, "description": "The commit that merged the story."}, "dryRun": _YES}}},
        {"name": "thanos_prepare_deploy", "handler": handler(_prepare),
         "description": "For Flo's deploy-setup: creates the product's infrastructure and its CI/CD job when they are not there, keeps their records in the portal, and returns what to wake Flo with. Takes up to 35 minutes; asked again it goes on where it stopped. Start nothing beside it.",
         "parameters": {"type": "object", "required": ["repo", "epic", "product_id", "map_id"], "properties": {
             "repo": {**_TEXT, "description": "This and the others as in Flo's data."}, "epic": {"type": "integer", "minimum": 1}, "product_id": product, "map_id": _TEXT, "dryRun": _YES}}},
        {"name": "thanos_previews", "handler": handler(_previews),
         "description": "Turns previews of pull requests on or off for a product. Only when a person asked: each preview costs money while it exists. On Google Cloud a pull request is built, and Tessa can test it before the merge, only while they are on.",
         "parameters": {"type": "object", "required": ["product_id", "enabled"], "properties": {
             "product_id": product, "enabled": _YES, "max": {"type": "integer", "minimum": 1, "maximum": 10, "description": "How many at once. Default 2."}, "max_age_hours": {"type": "integer", "minimum": 1, "maximum": 168, "description": "Default 24."}, "dryRun": _YES}}},
        {"name": "thanos_result", "handler": handler(_result),
         "description": "Reads what a job started with thanos_start left, and writes its records to the portal. Call it for every job, also one that failed; the next start does it for one you missed. succeeded is true only when the command worked; finished false means call it again.",
         "parameters": {"type": "object", "required": ["product_id", "run_id"], "properties": {
             "product_id": product, "run_id": {"type": "integer"}, "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 300, "description": "Wait up to this long for it to finish. Use 300: a job takes minutes, and you have few steps in a run."}, "dryRun": _YES}}},
    ]
