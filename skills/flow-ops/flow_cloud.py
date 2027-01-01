"""What a product's first deploy needs, made while Cody builds its first story, for flow_ops_next_step.

A product's CI/CD job starts at a push, so a story merged before there is one is not deployed by it. So Thanos makes the place to deploy and that job as
soon as the team said go, and no story is merged before they are there. Whether they are is what the portal keeps, not what an agent said
(docs/flow-handoff.md, "The first deploy").
"""
from __future__ import annotations

import json

import fleet_portal
import flow_next
import flow_story
from fleet_github import rec, text
from fleet_issues import digest

STEP = "cloud_setup"
#: Only a person can go on. Nobody sees here when they did, so Thanos is asked again after a while, or when somebody of the team wrote on the epic.
STOPPED = ("cloud_needs_a_person", f"{STEP}-stuck")


def _state(e) -> tuple[str, str]:
    """(there, waits, failed, missing or removed, why). A portal from before this, or one that does not answer, holds up nothing."""
    try:
        status, got = fleet_portal.call("GET", f"/api/agent/products/{e.ids['product']}/environment")
    except fleet_portal.PortalError:
        return "there", ""
    setup = rec(rec(got).get("setup")) if status == 200 else {}
    return text(setup.get("state")) or "there", text(setup.get("why"))


def set_up(e, heard: dict) -> list[dict]:
    """The step about it for this look, in a list: a wake of Thanos or a person to tell. Empty when it is there or he is at it. Sets e.no_deploy_yet."""
    state, why = _state(e)
    e.no_deploy_yet = state != "there"
    if not e.no_deploy_yet:
        return []
    about = dict(e.at)
    try:
        _next(e, state, why, heard if heard.get("agent") == "thanos" and not heard.get("story") else {})
    except flow_next._Stop as found:
        return [] if found.step["do"] == "wait" else [found.step]
    finally:
        e.at, e.failed = about, {}
    return []


def _next(e, state: str, why: str, heard: dict) -> None:
    on, product = e.number, e.ids["product"]
    if state in ("missing", "removed"):
        said = why or f"The environment of {product} was removed, so Thanos does not create it again by himself. A fleet admin asks him to, or the product owner turns deploys off in the product's settings."
        e.tell(f"cloud_{state}", on, digest(said)[:32], f"{product} cannot be deployed yet, so its stories are built and not merged. {said} {flow_next.GOES_ON}")
    e._answered(on)
    marks = flow_next.since_go(e.marks(on))
    stops, asked = [at for s, _, at in marks if s in STOPPED], [at for s, _, at in marks if s == STEP]
    if stops and max(stops) >= max(asked, default=0.0) and not e.again and e.go <= max(stops) and flow_next._now() - max(stops) < flow_story.retry_after(len(stops)) and not flow_story.word_since(e, [on], max(stops)):
        e.stop(STOPPED[0], "tell_team", f"{product} cannot be deployed yet, so its stories are built and not merged. Epic #{on} says what stopped Thanos. {flow_next.GOES_ON}", said_on=on, posted=False)
    if heard.get("outcome") == "person" and not (stops and max(stops) >= max(asked, default=0.0)):
        needs = heard.get("needs") or "Look at the last run of Thanos in the factory."
        e.tell(STOPPED[0], on, digest(f"{needs} {len(stops)}")[:32], f"{product} cannot be deployed yet, so its stories are built and not merged. {needs} {flow_next.GOES_ON}")
    if heard and heard.get("outcome") != "person":
        e.failed = {"thanos": heard.get("needs") or "the portal does not have its record"}
    # After a person settled something he is asked anew, as often as before.
    e.wake(STEP, "thanos", on, f"cloud {len(stops)}", f"{product} has no place to deploy to yet, and its first story may be merged only then.",
           f"Create what {product} runs on and its CI/CD job. Call thanos_prepare_deploy once with this data: it creates only what is missing. {json.dumps({'type': 'deploy-setup', **e.names}, ensure_ascii=False)} Then wake Flo with its wake_flow, unchanged.", same="cloud")
