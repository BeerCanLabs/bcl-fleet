"""Issues the fleet keeps on GitHub: epics, stories and phases. Each carries a record on its last line that says which one it is, so the
same request twice makes one issue."""
from __future__ import annotations

import hashlib
import json
import re

from fleet_github import REPO, GateReadError, may_write, read, read_all, rec, records, segment, text
from fleet_markers import format_marker, is_int, one_line
from fleet_write import WriteLost, check_text, plain_text, send

#: Stands in a text for the number of its own issue, which nobody knows before it exists.
OWN_NUMBER = "{{number}}"
MAX_PAGES = 30


def checked(repo, number) -> tuple[str, int]:
    if not isinstance(repo, str) or not REPO.fullmatch(repo) or not is_int(number) or number < 1:
        raise GateReadError("input_invalid", "repo must be owner/name and an issue is named by its number")
    return repo, int(number)


def digest(said: str) -> str:
    return hashlib.sha256(said.encode("utf-8")).hexdigest()


def same_text(a: str, b: str) -> bool:
    return a.replace("\r\n", "\n").strip() == b.replace("\r\n", "\n").strip()


def trusted(repo: str, post: dict) -> bool:
    """Written by an app installed here or by someone who may write to the repo. A stranger's text is no record, and neither is one that a
    workflow of the product posts: no agent writes as github-actions."""
    user = rec(post.get("user"))
    who = text(user.get("login"))
    if user.get("type") == "Bot":
        return who.lower() != "github-actions[bot]"
    return who != "" and may_write(repo, who)


def read_issue(repo: str, number: int) -> dict:
    issue = rec(read(f"/repos/{repo}/issues/{number}"))
    if "pull_request" in issue:
        raise GateReadError("input_invalid", f"{repo}#{number} is a pull request and not an issue")
    return issue


def labels_of(issue: dict) -> list[str]:
    return [text(rec(i).get("name")) for i in issue.get("labels") or []]


def last_labelled(repo: str, number: int, name: str) -> tuple[dict, str]:
    """The account that put this label on last, and when."""
    given = [e for e in read_all(f"/repos/{repo}/issues/{number}/timeline") if e.get("event") == "labeled" and rec(e.get("label")).get("name") == name]
    return (rec(given[-1].get("actor")), text(given[-1].get("created_at"))) if given else ({}, "")


def set_label(repo: str, number: int, name: str, on: bool, own: bool = False) -> bool:
    """Puts a label on an issue or takes it off. True when it changed. With `own` it takes off only what an app put on."""
    if (name in labels_of(rec(read(f"/repos/{repo}/issues/{number}")))) == on:
        return False
    if own and not on and last_labelled(repo, number, name)[0].get("type") != "Bot":
        return False
    try:
        status, _ = send("POST", f"/repos/{repo}/issues/{number}/labels", {"labels": [name]}) if on else send("DELETE", f"/repos/{repo}/issues/{number}/labels/{segment(name)}", {})
    except WriteLost as err:
        raise GateReadError("label_not_changed", f"{err}. Call this again.") from None
    # 404 for taking it off: it is off already.
    if status not in ((200,) if on else (200, 204, 404)):
        raise GateReadError("label_not_changed", f"GitHub answered {status} for the label {name} on {repo}#{number}.")
    return True


def _record_in(issue: dict, record: str) -> dict:
    """The record in an issue an app made. People write below it too, so it can stand anywhere; the last one counts."""
    if "pull_request" in issue or rec(issue.get("user")).get("type") != "Bot":
        return {}
    for raw in reversed(re.findall(rf"<!-- {record} (\{{[^\n]*?\}}) -->", text(issue.get("body")))):
        try:
            return rec(json.loads(raw))
        except ValueError:
            continue
    return {}


def find(repo: str, label: str, record: str, key: dict) -> dict | None:
    """The issue that carries this record. The oldest one, should there be two."""
    is_it = lambda issue: all(_record_in(issue, record).get(k) == v for k, v in key.items())  # noqa: E731
    found = None
    for page in range(1, MAX_PAGES + 1):
        batch = records(read(f"/repos/{repo}/issues?state=all&labels={label}&per_page=100&page={page}"))
        found = next((i for i in reversed(batch) if is_it(i)), found)
        if len(batch) < 100:
            break
    else:
        raise GateReadError("incomplete_read", f"{repo} has more than {MAX_PAGES * 100} issues with the label {label}")
    # Someone may have taken the label off, so before a new one is made the newest issues are looked at too.
    for page in range(1, 11) if found is None else ():
        batch = records(read(f"/repos/{repo}/issues?state=all&per_page=100&page={page}"))
        found = next((i for i in reversed(batch) if is_it(i)), None)
        if found or len(batch) < 100:
            break
    return found


def keys_of(repo: str, label: str, record: str) -> list[tuple[str, int]]:
    """(key, number) of the issues with this label whose record has a key, oldest first."""
    issues: list[dict] = []
    for page in range(1, MAX_PAGES + 1):
        batch = records(read(f"/repos/{repo}/issues?state=all&labels={label}&per_page=100&page={page}"))
        issues += batch
        if len(batch) < 100:
            return [(k, int(i["number"])) for i in reversed(issues) if isinstance(k := _record_in(i, record).get("key"), str)]
    raise GateReadError("incomplete_read", f"{repo} has more than {MAX_PAGES * 100} issues with the label {label}")


def _change(repo: str, number: int, fields: dict) -> None:
    try:
        status, _ = send("PATCH", f"/repos/{repo}/issues/{number}", fields)
    except WriteLost as err:
        now = read_issue(repo, number)
        if all(same_text(text(now.get(k)), v) for k, v in fields.items()):
            return
        raise GateReadError("issue_not_saved", f"{err}, and {repo}#{number} is not changed. Call this again.") from None
    if status != 200:
        raise GateReadError("issue_not_saved", f"GitHub answered {status} for a change of {repo}#{number}.")


def reopen(repo, number) -> dict:
    repo, number = checked(repo, number)
    if read_issue(repo, number).get("state") == "open":
        return {"number": number, "reopened": False}
    _change(repo, number, {"state": "open"})
    return {"number": number, "reopened": True}


def save(repo: str, label: str, record: str, key: dict, title, said, replaces=None, closed: bool = False, may_create=None) -> dict:
    """Makes the issue with this record, or changes the one that is there. A text is only replaced by someone who names what it said."""
    title = one_line(plain_text(title))[:250]
    body = f"{plain_text(said).rstrip()}\n\n{format_marker(record, {'v': 1, **key})}"
    check_text(body)
    issue, made = find(repo, label, record, key), False
    if issue is None:
        if may_create:
            may_create()
        try:
            status, issue = send("POST", f"/repos/{repo}/issues", {"title": title, "body": body, "labels": [label]})
        except WriteLost as err:
            status, issue = 201, find(repo, label, record, key)
            if issue is None:
                raise GateReadError("issue_not_saved", f"{err}, and the issue is not there. Call this again.") from None
        if status != 201 or not is_int(issue.get("number")):
            raise GateReadError("issue_not_saved", f"GitHub answered {status} for a new issue in {repo}. The agent's GitHub App needs issues: write there.")
        made = True
    number, was = int(issue["number"]), text(issue.get("body"))
    final = body.replace(OWN_NUMBER, str(number))
    fields = {}
    if not same_text(was, final):
        # The placeholder still there: an earlier call made the issue and could not finish.
        if not same_text(was, body) and replaces != digest(was):
            raise GateReadError("text_changed", f"{repo}#{number} has another text now. Read it, keep what others changed, and give its text_sha256 as replaces_sha256.")
        fields["body"] = final
    # A title someone else gave stays, unless the caller says which text it knows.
    if text(issue.get("title")) != title and (made or replaces == digest(was)):
        fields["title"] = title
    if closed and issue.get("state") == "open":
        fields["state"] = "closed"
    if fields:
        _change(repo, number, fields)
    if not made and label not in labels_of(issue):
        set_label(repo, number, label, True)
    return {"number": number, "created": made, "changed": bool(fields) and not made, "url": text(issue.get("html_url")), "text_sha256": digest(text(read_issue(repo, number).get("body")))}
