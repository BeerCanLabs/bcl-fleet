# Every call of the portal

Everything a person can do on a page of the portal has a call, except what only a person may do. An AI finds the calls in two
places, both for someone who is signed in:

- `GET /api/openapi.json`: an OpenAPI 3.1 document.
- `POST /api/mcp`: the same calls as MCP tools, over streamable HTTP. It needs the token of an AI that signed in for a person
  ([portal-sign-in.md](portal-sign-in.md), "Your AI signs in as you"), in `X-Portal-Agent-Token`; a person's cookie does not work
  here. Each POST has one JSON answer. There are no sessions and no streams, so GET answers 405. The client has to be a
  program: a page in a browser on another site sends its own `Origin`, and the portal refuses that with 403
  `cross_site_request`, as it does for every change.

**One source.** Both are made from the access table in `portal/src/access-policy.ts`, which every request is checked against.
An address that is not in the table is in neither. `portal/src/calls.ts` adds what a call does and its fields, and lists every
page action with its call, or why it is for the person only. `portal/test/calls.test.ts` fails when an address has no words,
when words are left over, when a form or button in a page is not in the list, or when an action has no call.

**A tool is the call.** An MCP tool sends its call to the portal itself with the AI's own token. The rights, the rule that a
person has to tell their AI to approve, and the record are those of the call. A required field that is missing is an error of
the tool, and nothing is sent. Both messages count for fair use.

**What is not in them.** Pages, the health check, sign-in pages, and the addresses only the fleet's own agents may use.

`x-ai` says what an AI may do with a call: `may`, or `when told`, which needs `toldByPerson` in the body. A person in a
browser never sends `toldByPerson`, so the document does not mark it as required; the MCP tools do. An AI's call without a
field that is marked as required gets 400 `field_missing`.

**A PRD as a file.** `POST /portal-api/products/<id>/prd` takes `file`, with `name` and `contentBase64`, instead of `prd`.
The body is JSON. Only a person's own sign-in may also send a form (`multipart/form-data`) with a field `file`, as the page does; an
AI's call is always read as JSON, and a form from it gets 400 `invalid_json`. A file may have 10 MB; through an MCP tool about 350 KB,
because a message there has the limit of every other request. `session.file` in the answer says how much was read and what was not.
One person has one file read at a time: a second one meanwhile gets 503 `prd_file_busy`. The time it takes to read counts for fair use.

**When a call did not work.** The answer says why, in `errors` or `message`. 409 means that a person has to change something first,
503 that trying again later can help. The portal never answers 502 or 504: a proxy in front of the factory, such as Cloudflare,
replaces the body of those with its own text, and the reason would be lost. So a 502 or 504 comes from something in front of the portal, and it is not
known what became of the call.

**Maps as JSON.** `GET /api/products/<id>/maps` lists a product's maps, with the revision that counts, who approved it and whether
Flo was told to go. `GET /api/products/<id>/maps/<map>` has all of a map in that revision, so an AI can show it before the
person decides.
