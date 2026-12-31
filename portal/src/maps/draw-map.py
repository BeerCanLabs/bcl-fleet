"""Draws one map with the intent map skill's own renderer, for portal/src/maps/draw.ts.

Usage: python3 -I -B draw-map.py <the skill's folder>, with the map as JSON on stdin.
Answers one JSON object: {"html": <the page>, "refused": [<what the skill's own rules say against the map>]}.
The page has the bytes `cli/map.py render <file> --format html --theme default --out <page>` writes.
"""
import json
import sys

sys.path.insert(0, sys.argv[1])

from core.convert import normalize_epic_map  # noqa: E402
from core.titles import title_findings  # noqa: E402
from core.validate import check_map  # noqa: E402
from render.html import render_html  # noqa: E402

data = json.loads(sys.stdin.buffer.read().decode("utf-8"))
checked = check_map(data)
view = checked.get("view")
refused = [] if checked["ok"] else checked["errors"]
if refused and (data.get("approval") or {}).get("state") == "approved":
    # The team approves a map in the portal, so what the skill asks of the author before an approval is not said against it.
    refused = check_map({**data, "approval": {**data["approval"], "state": "proposed"}})["errors"]
# A title from before the skill's rule for titles is not said against a stored map. A new map from Archie has met the rule.
titles = {message for message, _ in title_findings(data)}
refused = [error for error in refused if error not in titles]
if view is None:
    # The portal accepts slices that wait for each other (docs/archie-intent-map.md, section 9); the skill draws them too.
    view = data if data.get("kind") == "initiative-map" else normalize_epic_map(data)[0]
json.dump({"html": render_html(view, theme="default"), "refused": refused}, sys.stdout)
