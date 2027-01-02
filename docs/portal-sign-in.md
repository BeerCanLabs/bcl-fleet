# Product Portal sign-in

This page is the sign-in design for the Product Portal. It closes GA gap 10 in [ga.md](ga.md):
"Sign-in to the Product Portal, which setup, registration and approvals depend on, identifies a real person."
Ticket: BeerCanLabs/bcl-fleet#104.

## Intent

A portal session is created only for a person whose identity the BCL Agent Factory has verified.
A name typed into the portal proves nothing and must never create a session on a deployed portal.

The portal is deployed with the factory, so it trusts the factory's sign-in. The portal has no
passwords, no user list and no identity provider of its own.

## How the factory authenticates people

Checked in `BeerCanLabs/agent-factory` at `6a19d5c` and against the running factory on December 20, 2026.

- **People sign in at the factory's `/login` page** with one of the identity providers the factory
  admin configured: Google, Meta, Cloudflare, Microsoft Entra or a generic OIDC provider
  (`packages/control-plane/src/login.ts`). The factory accepts only a verified email.
- **Browser sessions** are the factory's own `factory_session` cookie. It is host-only (it names no
  domain), so a browser never sends it to another host such as `portal.<domain>`.
- **The factory is an OAuth 2.1 authorization server** (`packages/control-plane/src/mcp-oauth.ts`).
  Its metadata is at `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`.
  Public clients register themselves (`POST /api/v1/auth/register`, dynamic client registration).
  Registered redirect URIs may be any `https:` URL, or `http:` on `127.0.0.1` or `localhost`.
  PKCE with S256 is required. The authorize step sends a person who is not signed in to `/login`,
  and asks the person to approve access for the client (consent) unless an admin marked the client
  trusted.
- **Access tokens** are bound to a resource: `<issuer>/api` for the factory API, or `<issuer>/mcp`.
  When the client names no resource, the token is for `<issuer>/mcp` only and the API refuses it.
- **No ID token and no userinfo endpoint.** The factory's own design note
  (`docs/design/fleet-installer-factory-contract.md`, section 6, in `agent-factory`) says a client
  learns who signed in by calling `GET /api/v1/whoami` with the person's access token for
  `<issuer>/api`. `200` means the token is valid and `actor` is the person.
- **The CLI and the fleet installers** sign in through the same factory login (loopback PKCE) or a
  device code, and then call the API with the token they received.

## Design

The portal is an OAuth 2.1 public client of the factory, using the authorization code flow with PKCE.

1. A person who is not signed in opens a portal page and is sent to `/auth/login`.
2. `/auth/login` shows one button, **Sign in with the Agent Factory**. There is no name field.
3. The button goes to `GET /auth/factory/start`. The portal makes a random `state` and a PKCE
   verifier, puts them with the page to return to in a short-lived `HttpOnly` cookie that only the portal
   can read or change (AES-256-GCM, with a key made when the portal starts), and redirects the browser to the factory's authorization endpoint
   with `response_type=code`, the portal's client id, `redirect_uri=<portal>/auth/callback`,
   `state`, the S256 challenge and `resource=<issuer>/api`.
4. The factory signs the person in with its own login page if needed, and asks them to approve
   access. It redirects back to `GET /auth/callback?code=...&state=...`.
5. The callback accepts the answer only when `state` matches the sign-in in this browser's cookie, and
   only once. The portal keeps no list of waiting sign-ins, so starting many cannot push out someone else's. A callback from another browser is refused and leaves the pending
   sign-in alone, so it cannot cancel the real person's sign-in. The portal exchanges the code and the verifier at the factory's token
   endpoint, then calls `GET /api/v1/whoami` on the factory API with the access token.
6. Only a `200` from whoami with a non-empty `actor` creates a portal session. The session's
   principal is that `actor` (for example `user:dale.sackrider`). The portal keeps
   the person's factory access token and refresh token with their session, in memory on the server, to read
   and start things in the factory as that person ([flow-handoff.md](flow-handoff.md)). While that person is signed in, the portal also uses
   them to have Archie do work again that failed ([archie-intent-map.md](archie-intent-map.md), section 12). They are never sent
   to the browser, written to disk or logged, and they are dropped when the session ends.
   After sign-in the portal returns only to a page on the portal itself. A return path that a
   browser would read as another site, such as one starting with `/\\` or containing a backslash,
   tab or newline, goes to `/ui/setup` instead.
7. Any failure (refused sign-in, wrong or reused state, failed exchange, whoami not `200`) creates no
   session and shows the sign-in page again with a plain message.

The portal client id comes from `PORTAL_FACTORY_CLIENT_ID` when the deploying team registered one.
Otherwise the portal registers itself once with the factory's dynamic client registration, for the
redirect URI `<portal>/auth/callback`.

### Configuration

| Setting | Meaning |
|---|---|
| `PORTAL_FACTORY_URL` | The factory URL. The portal discovers the authorization server from it. Required for sign-in on a deployed portal. |
| `PORTAL_PUBLIC_URL` | The portal's own public URL, used to build the callback `<portal>/auth/callback`. Required for sign-in. |
| `PORTAL_FACTORY_CLIENT_ID` | Optional. A client id registered with the factory for this portal. |
| `PORTAL_FACTORY_SCOPE` | Optional. The scope the portal asks for. Unset, the factory gives its default, which is below admin. |
| `PORTAL_DEV_TYPED_LOGIN` | Development only. See below. |
| `PORTAL_SESSION_IDLE_MINUTES` | Optional. A session nobody used for this long ends. Default 60. |
| `PORTAL_SESSION_MAX_HOURS` | Optional. A session ends this long after sign-in, however much it is used. Default 12. |
| `PORTAL_TRUSTED_PROXY_COUNT` | Optional. How many proxies are in front of the portal, 0 to 8; on a factory the factory's own number, given to `fleet install` or `fleet upgrade` as `--trusted-proxies`. Used only to count new AI sign-ins by address. |
| `PORTAL_FAIR_USE_FACTOR` | Optional. Multiplies the fair-use limits below. Default 1. `0` turns them off. |
| `PORTAL_SESSION_LIMIT` | Optional. The most sessions kept at once. Default 5000. The least recently used ends first. One person keeps at most 10. |

When `PORTAL_FACTORY_URL` or `PORTAL_PUBLIC_URL` is missing, the portal creates no sessions at all
and the sign-in page says sign-in is not configured.

### After a restart or an update

People stay signed in, and an AI they let in goes on, when the portal starts again on the same data folder. For that the
folder `sign-ins` holds one file for each session and one for each AI, readable only by the portal's own user (0600):

- **What is in it.** When it began, when it was last used and when it ends; for an AI also its name and its person. The
  session's cookie and the AI's token are there only as SHA-256 hashes. Whose session it is, is there as a hash that differs for
  each session, so that the limit of 10 for one person also counts the sessions from before a restart. The person's factory authorization is encrypted
  (AES-256-GCM) with a key made from the cookie, and the cookie for an AI with a key made from its token. Those keys are in the
  browser and with the AI, never in the folder, so a copy of the folder signs nobody in. The factory gives an add-on no secret of its
  own, and none is needed. Who can read the portal's memory, or a request on its way, can still read them.
- **What is not.** What a person may do. The first request after a restart asks the factory again who they are.
- **When it goes.** With the sign-in: at sign-out, **End now**, a refused renewal, or when the time is up. A file that
  makes no sense, was changed, or is of another factory counts as signed out. A disk that cannot be read for a moment signs nobody
  out. If a file cannot be deleted, this portal still does not accept it any more, tries again every minute, and says so: `POST
  /api/ai/end` answers with `notDeleted` and a `message`, and the page shows the same, because a restart could bring that sign-in
  back. What nobody comes back for is removed within about a minute
  of its end; the factory is then not told, as the portal cannot read the authorization without the cookie.
- **Two portals at once.** The factory stops the old portal before it starts the new one. Should two run on one folder, only one at
  a time renews an authorization: it takes a lock, reads the file again and uses what the other one wrote, because the
  factory takes a second use of a refresh token for theft. A portal that stops waits for a renewal on its way. What one portal
  ends stays ended, also while the other one is writing the file, and an authorization that arrives after the sign-out is revoked. Each looks at
  most one second later whether the other ended a session. Only a portal killed between the factory's answer and the write loses
  that one sign-in.

Codes that wait for an approval are only in memory: after a restart the AI asks for a new one.

### When access ends

- **Sessions run out**: after an hour without use and twelve hours after sign-in, unless the settings above say otherwise.
  A restart of the portal does not end them ("After a restart or an update", below).
- **Decisions ask the factory again.** Before an approval, a go, a team or config change, or a fleet admin's change, the
  portal asks the factory's `whoami` who the person is. If the factory no longer accepts their sign-in, or knows them as
  someone else, the session ends and nothing is changed (401 `session_ended`). If the factory cannot be asked, nothing is
  changed either (503 `identity_not_confirmed`), and the person can try again. Whether someone is a fleet admin is taken
  from the same fresh answer. Reading pages does not ask.
- **Signing out revokes the tokens** at the factory when its discovery names a `revocation_endpoint` on the factory's own
  address. The same happens when a session runs out. When the factory offers none, the tokens run out on their own.
- **Leaving a team ends access to the product at once.** Who is a member is the product's current team. The product
  manager and tech lead named at registration, and the recorded owner, count only when they are on the team, except that
  the recorded owner keeps access while the team has no product owner.

### Your AI signs in as you

A person can let their own AI, from any vendor, use the portal as them. The AI needs no more than to call an address.
Root [AGENTS.md](../AGENTS.md) tells an AI how. An AI that has only the portal's address is told so too: the sign-in page and every
JSON answer 401 `unauthorized` or `session_ended` name `POST /api/ai/sign-in` and that file (in the answer's `ai`), and nothing else.

1. The AI asks for a code: `POST /api/ai/sign-in` with `{"name": "what it calls itself"}`. No sign-in is needed. The answer
   has `device_code` (only the AI keeps it), `user_code` such as `KTRX-9QHM`, `verification_uri` (the link),
   `expires_in` (600 seconds) and `interval` (5 seconds).
2. The AI shows the person the link and the code. The person opens the link, signs in to the portal as usual, types the code,
   sees what the AI calls itself, and presses **Approve** or **Refuse**. The link has no code in it, so a link that somebody
   sends around lets nobody in by one press. The page says what is allowed, that the portal can't check the name, and to type
   a code only when the person asked their own AI just now.
3. The AI asks for its token: `POST /api/ai/token` with `{"device_code": "…"}`, waiting `interval` seconds between two
   questions. Until the person decided the answer is 400 with `error`: `authorization_pending`, or `slow_down` when it asks
   too often. `access_denied` means refused, `expired_token` means run out, used or unknown. Then once 200 with
   `access_token`, `token_type` (`Bearer`), `expires_in`, `person` and `ends_at`.
4. It sends the token with every call, in `Authorization: Bearer …` or in `X-Portal-Agent-Token: …`. The factory's front door
   removes `Authorization` from requests to an add-on, so with a portal on a factory only the second one arrives.

**What it is.** The token is the portal's own. It stands for the person's portal session on the server; the AI never gets
the factory's or GitHub's token, a password or a cookie. A request with it is judged as that person's in every way: the same
products, the same team rules, a fleet admin only if they are one. A cookie on the same request does not count.

**When it ends.** After 8 hours, or with the person's session if that ends sooner (12 hours after they signed in). At once when the person presses
**End now**, signs out of the portal in any browser, is no longer known to the factory (asked before every decision,
and otherwise every five minutes). A restart of the portal does not end it. While it lasts every page of the portal says "An AI agent
acts for you until 6:00 PM" with **End now**, in any browser where the person is signed in. The AI does not keep that browser
signed in: an hour without use ends it there as before. `/ui/ai` lists who acts for the person and what they told it to
approve. `GET /api/ai/access` says the same to the AI, and `POST /api/ai/end` lets it end itself.

**What your AI may do.** `ai` in the access table says so for each address, and `aiMay` in `portal/src/access-policy.ts`
gives the rule for the rest:

- *may*: reading, and ordinary work such as registering a product, adding the agents to its repos or sending a PRD.
- *when told*: every approval and every change of a team or a setting. An AI gives an approval only when told to. The call
  must carry `"toldByPerson"` in its JSON body: what the person told the AI to approve, in 10 to 500 characters. Without it
  the answer is 403 `person_must_tell`. `"protectBranch": true` needs it too, wherever it is sent. The portal writes down the
  person, their AI, what is approved, those words, the call and the time in `ai-approvals.jsonl` in the data folder before it
  carries the call out, and the answer after it. If it can't write, nothing is approved.
  *What is approved* is the portal's own description, made from the call that is carried out: "Approve map epic-1 of
  widget-shop, revision 3". Of settings it has those that change, each with its new value when
  that is short: `thanos.deploys "yes"`. It never has a secret, or where one is kept. `/ui/ai` shows
  it first, then the result (done, done in part, refused, did not work), then what the AI says it was told. The portal can't
  know whether the person really said that. That is why the record exists and the person sees both.
  A call of an AI has to have every field that [calls.md](calls.md) marks as required, or it is 400 `field_missing`. So an
  approval always names the revision or version the person read. A map approved this way says "through their AI", and an
  approval of what the fleet's agents may do has the AI's name in the portal's record and in the reason the factory keeps.
- *person only*: letting an AI in, signing in and out of the portal, creating and installing GitHub Apps and signing in to
  GitHub. Every page is for a person
  in a browser too; what a page does has a call of its own. The answer is 403 `person_only`, with the link for the person
  in `url`.

**Against misuse.** Codes work for ten minutes and once. Whoever opens a code first is the only one who can decide it. The
form works only from the portal's own page, for that person's session and that request. Codes and tokens are kept in memory,
tokens and device codes only as SHA-256 hashes, and none is logged. A person can enter 20 wrong codes in ten minutes; at
most 5 AIs act for one person, and a sixth ends the first. An AI counts against the person's fair use. A call that was still
being sent when the person pressed **End now** is not carried out.

**How many sign-ins.** Asking for a code needs no sign-in, so somebody could ask without end. Nobody is refused because of
others: at most 10,000 codes wait at once, and then the oldest that no person has opened goes. When
`PORTAL_TRUSTED_PROXY_COUNT` is set, one network address also gets no more than 30 codes a minute, and it is the address
with the most codes that loses its oldest. The setting is the number of proxies in front, the same as
`FACTORY_TRUSTED_PROXY_COUNT` of the factory, which passes `X-Forwarded-For` on as it came. Without it the portal can't tell
which address in that header is true, so it uses none.

A login in front of the factory that only a browser can pass, such as an access proxy, stops an AI too. Whoever runs it has
to let calls to the portal's `/api` and `/portal-api` through to the portal, which checks each of them.

Code: `portal/src/ai-access.ts`, `portal/src/ai-records.ts`, `portal/src/ui/ai-access.ts`. Tests:
`portal/test/ai-access.test.ts`.

### Fair use

One signed-in person, or a script running as them, cannot crowd out everyone else. Each person has an allowance that fills
up again steadily; a full one can be used at once. All of a person's sign-ins share it.

| | A person | An agent, all its runs together |
|---|---|---|
| Requests | 600 a minute | 6,000 a minute |
| Requests that change something | 300 a minute | 3,000 a minute |
| Data sent | 20 MB a day | 200 MB an hour |
| PRD files, over the size of other requests | 100 MB an hour | 100 MB an hour |
| Reading PRD files, large or small | 10 minutes an hour | 10 minutes an hour |

A request above that is answered 429 `too_many_requests` and is not carried out. The answer, and its `Retry-After` header,
say in how many seconds to try again; a page says the same in words. A refused request is not counted. Signing in, the health
check and static files are not limited. The limits are in memory, for each running portal, so a restart starts them afresh.
They are far above what the portal's own pages and the fleet's agents use. Small-work requests that nobody has sized yet are
limited too, to 200 for each person, so that one person cannot flood triage. Requests that have been sized have no limit
([process/small-work.md](../process/small-work.md)).

Code: `portal/src/fair-use.ts`. Tests: `portal/test/fair-use.test.ts`.

### What the browser is told

Every answer carries a content security policy that runs only the portal's own scripts (by file, or by the SHA-256 of the
script in the page), lets forms lead only to the portal and GitHub, and lets only the factory's own address frame the
portal. It also carries `X-Content-Type-Options`, `Referrer-Policy` and `Cache-Control: no-store`, and
`Strict-Transport-Security` when the portal's public address is HTTPS. Style attributes are allowed, because the maps
place their boxes with them. A page that gets a new inline script must be listed in `portalScripts` in
`portal/src/server.ts`; `portal/test/access-ends.test.ts` fails when a page has one the policy would stop.

A write whose `Origin` (or `Sec-Fetch-Site`) says it came from another site is refused with 403 `cross_site_request`. A
request with neither header is not from a page and goes on to the usual checks.

### What stays the same

Setup, registration, approvals, team and config routes keep reading the signed-in person from the
portal session. They now record the factory `actor` of a verified person.

The portal shows who is signed in, and a **Sign out** button ends the portal session.

### Development stub

The old typed-name sign-in (`POST /auth/login` with a `principal`) stays only as a development and
test stub:

- It is **off by default**.
- The portal process turns it on only when `PORTAL_DEV_TYPED_LOGIN=1` **and** `PORTAL_FACTORY_URL`
  is not set. A deployed portal is configured with its factory, so the stub cannot be reached there
  even if the flag is set by mistake.
- With it on, the portal listens on `127.0.0.1` only, so no other machine can reach it.
- The automated tests turn it on inside the test process only.

When the stub is off, `POST /auth/login` creates no session and answers `404`.

## Who may use each address

Every address of the portal is closed unless the access table in `portal/src/access-policy.ts` opens it. The table is
checked before any handler runs. An address that is not in it is answered 404, so a new route does nothing until someone
decides there who may use it.

| Who | What |
|---|---|
| Anyone | `/healthz`, `/readyz`, `/auth/*`, the two static files the pages load, and `POST /api/ai/sign-in` and `/api/ai/token`, which say nothing about the portal or its people. Nothing else. |
| Any signed-in person | The portal's start pages, guided setup, new-product plans and registering a product. |
| A member of the product, or a fleet admin | The product's record, team list, config, checks, install links, review rounds, activation, estimates, costs and Ready checks, its start state, and its repos and small work. The person who owns the cost center may also see and approve its billing. |
| The product's current team only | Its maps, comments, approvals, grooming and drafts. A fleet admin who is not on the team may not decide for it. |
| The product owner | Changing the team or the config ([process/approval.md](../process/approval.md)). |
| A fleet admin | The fleet configuration, budget, GitHub Apps, environments, the fleet's test product, also its repo when the admin is not on its team, and team repairs. |

Someone not signed in gets 401, or the sign-in page for a page. A signed-in person outside a product gets the same 404 as
for a product that does not exist. Lists hold only what the person may see. A small-work request for a repo no product
claims can be read by the person who submitted it, and sized or started only by a fleet admin or an agent.
`portal/test/route-access.test.ts` asks for every address in the table as someone not signed in, an outsider, a member, a
fleet admin and an agent.

### Agents on a factory

On a portal that runs as a factory add-on, the factory says which agent is calling. This needs a factory that supports
agent calls to add-ons.

1. The agent's run sends its run token to the address in `FACTORY_ADDON_FLEET_URL`, followed by the portal's own path.
2. The factory checks the run and the agent's grant, removes every credential from the request, and adds
   `X-Factory-Agent-Assertion`: an ES256 statement, valid for a minute, of the agent's full id, its run and the add-on.
3. The portal checks the statement with the factory's keys (`$FACTORY_URL/jwks`, kept for at most five minutes) and finds
   the agent by its full installed id. Each agent may use only the addresses that name it in
   `portal/src/access-policy.ts`.

- A statement that is wrong in any way, or keys that cannot be read, is 401 `agent_assertion_invalid`. An agent that is not
  one of this fleet's is 403 `agent_not_in_fleet`; one at another agent's address is 403 `agent_not_allowed`.
- A request with a statement is the agent's and nobody else's. A person's sign-in on it is not looked at, no session is
  started, and an agent never counts as a person or a fleet admin.
- `PORTAL_AGENT_TOKENS` is not read there. A portal that finds it set says so in its log.
- The ids are `<PORTAL_FLEET_COMPANY>-<agent>`, as the install gives them. `PORTAL_FLOW_AGENT_ID`, `PORTAL_REV_AGENT_ID`,
  `PORTAL_ARCHIE_AGENT_ID`, `PORTAL_TESSA_AGENT_ID` and `PORTAL_THANOS_AGENT_ID` name another one.
- What each agent is granted: [install-path.md](it/install-path.md#each-agents-portal-actions). Agents call through one helper
  for each language: `access/factory-addon.ts` and `fleet_portal.py` in the skills.

### Agents on a portal that is not on a factory

The fleet's agents have no portal session. An agent that calls the portal sends a service credential, which the deploying
team makes and gives to both sides. **With none configured, no agent is let in.**

| Setting | Meaning |
|---|---|
| `PORTAL_AGENT_TOKENS` | `name=token` entries separated by commas or new lines, for example `rev=<token>,flow=<token>`. Names are lowercase. A token is at least 32 characters with no spaces, for example from `openssl rand -hex 32`. Give each agent its own. |
| `PORTAL_AGENT_TOKENS_FILE` | A file with the same entries, for a deployment that mounts secrets as files. |

- The agent sends the token as `Authorization: Bearer <token>`, or in the `X-Portal-Agent-Token` header.
- It opens only these addresses: `GET /api/repos/{owner}/{name}`, `/api/small-work` and what is under it,
  `GET /api/start-state/:id`, `POST /api/runs/start` and `/finish`, `POST /api/qa/gate`, and, for a product,
  `review-rounds`, `ready`, and reading `stories` and `epic-reviews`. Only the agent named `flow` may start and finish
  stories (`stories/next`, `stories/next-round`, `stories/finish`, `stories/waiting`, `stories/demo-check`). Any other address answers 403.
- A person on the product, and no agent, may give back the place of a story that nobody works on:
  `POST /api/products/:id/stories/release` with `{ "story": 12 }`.
- `PUT /api/products/:id/epic-reviews/:number` records Rev's review of an epic, with
  `{ "outcome": "pass_to_approval", "text_sha256": "<sha256 of the epic text>" }`. Only the agent named `rev` may use it.
- To replace a token, list the agent twice with the old and the new token, move the agent to the new one, then remove the
  old entry. Settings are read when the portal starts.
- A malformed entry stops the portal at start, with a message that names the entry's place and never its value. Tokens are
  kept in memory as SHA-256 digests, compared in constant time, and never logged.

## Team member ids

Approvals and product access compare the signed-in principal with the ids on the product team.
With real sign-in the principal is the factory `actor`, so team members must be listed by their
factory `actor`. Setup already offers the signed-in person as the product manager. Other people
are still typed by name in setup today, which is part of guided setup (GA gap 9), not this change.

### Team members through the products API (intent, December 20, 2026)

Guided setup now picks the tech lead and product manager from factory identities, but the older
products API still takes typed names. The old registration form at `/` ("Register a product") posts
to `POST /api/products` with a typed tech lead and product manager, and `POST /portal-api/products`
and `PUT /api/products/:id/team` accept the same. A product registered that way lists its team by
names that are not anyone's factory `actor`, so the real people cannot open its maps, comment,
approve the map or tell Flo to go.

Intended: on a portal pointed at a factory, team members are recorded by their factory `actor`,
whichever way the product is registered or its team changed.

- A person the portal knows as a factory identity is one who has signed in to the portal through
  the factory, or the signed-in person. (People listed on earlier product teams were offered in
  guided setup, but an earlier team may itself hold typed names, so they do not count here. Intended,
  December 20, 2026: on a portal pointed at a factory, guided setup no longer offers them; see
  [guided-setup.md](guided-setup.md), P6.)
- `POST /api/products`, `POST /portal-api/products` and `PUT /api/products/:id/team` refuse, with
  HTTP 400 and a message that names each id that is not a known factory identity and says to use
  the person's factory identity (for example `user:dale.sackrider`) or to have that person sign in
  to the portal once, when `pm`, `techLead` or a team member id is not a known factory identity.
  Nothing is registered or changed.
- `POST /api/products` requires a signed-in person, as the other product routes do, and answers
  `401` when nobody is signed in.
- The old registration form at `/` says that the tech lead and product manager are factory
  identities, and shows the signed-in person's factory identity.
- Since the change described in [guided-setup.md](guided-setup.md), "The old registration form at `/` gives way to guided setup", on a portal pointed at a factory `/` no longer serves the old registration form: it sends a signed-in person to guided setup at `/ui/setup`.
- When no factory is configured (local development and tests, where the typed-name sign-in stub may
  be on), the products API and the team route accept typed names. Registering still needs a signed-in person.

On `main` since [PR #137](https://github.com/BeerCanLabs/bcl-fleet/pull/137) (merged December 20, 2026, 11:01 PM MST), the portal does this.
The known factory identities are the signed-in person and the factory actors in the known-people list
(`known-people.json`), which records each person who signs in to the portal. The refusal is HTTP 400 with
`team_not_factory_identity` and names each unknown id. On the team route, a team that is not valid is still
refused by the usual team validation. Code: `portal/src/setup/team-identities.ts` and `portal/src/server.ts`.

### Repairing products registered before #137 (intent, December 20, 2026)

#137 stops new typed team names, but products registered before it can still hold them. On a portal
pointed at a factory, a product whose team lists a typed name such as `pat.po` as product owner is
broken for the people who should own it: the signed-in person who registered it (its recorded owner)
gets 404 on its maps, and a team change is refused (403), even when that person is a fleet admin,
because only the product owner on the team may change the team and that product owner is a typed name
nobody can sign in as. The stored `pm` and `techLead` can hold the same typed names.

Intended: on a portal pointed at a factory, a fleet admin can repair such a product.

- **Who may repair.** Only a fleet admin (the same fleet admin check as the fleet configuration: a
  factory admin, or a person named in `PORTAL_FLEET_ADMINS`). Someone not signed in gets 401; a
  signed-in person who is not a fleet admin gets 403.
- **Which products.** A product needs repair when any id on its team, or its stored `pm` or
  `techLead`, is not a known factory identity (the known-people list of people who have signed in to
  the portal through the factory). A fleet admin can list the products that need repair. A product
  that needs no repair is not changed by the repair, so the repair cannot be used to take over a
  healthy product's team.
- **The repair.** The fleet admin gives the team the product should have, by factory identity. Every
  id on that team must be a known factory identity, as for `PUT /api/products/:id/team` since #137;
  otherwise the repair is refused with HTTP 400 and `team_not_factory_identity`, and nothing changes.
  The team must be valid by the usual team validation, and it must include a product owner whose id
  is a known factory identity, so the product has someone who can change its team afterwards.
- **What happens to the stored product.** The stored team becomes the given team. `pm` becomes the
  product owner on the new team. `techLead` becomes the tech lead on the new team, or, when the new
  team has no tech lead, stays if it is a known factory identity and otherwise becomes `pm`. The
  recorded owner, the product id, name, repos and everything else stay as they are. The product's
  kept drafts, maps and approvals are not touched. After the repair, the people on the new team can
  open the product's maps, and its product owner can change the team and the product config.
- **Routes.** `GET /api/admin/team-repairs` lists the products that need repair, with each product's
  team, `pm`, `techLead`, recorded owner and the ids that are not known factory identities.
  `PUT /api/admin/products/:id/team-repair` with `{ "team": [...] }` repairs one product and answers
  the stored product and what it held before. A product that needs no repair answers 409.
- When no factory is configured (local development and tests), typed names are valid team members,
  so there is nothing to repair and these routes answer 404.

On `main` since [PR #140](https://github.com/BeerCanLabs/bcl-fleet/pull/140) (merged December 20, 2026, 11:51 PM MST), the portal does this. `GET /api/admin/team-repairs` and `PUT /api/admin/products/:id/team-repair` use the
fleet admin check. Code: `portal/src/setup/team-repair.ts`, `portal/src/server.ts` and `repairTeam` in
`portal/src/registry/product.ts`. Run on December 20, 2026 at about 11:42 PM MST against the portal started locally and
pointed at a local factory fake, signed in through that fake, with `user:dale.sackrider` named in `PORTAL_FLEET_ADMINS`,
and a product "Legacy" stored as registered before #137 (team `pat.po` as product owner and `tl.lee` as tech lead, recorded
owner `user:dale.sackrider`). On `main` at `161d19a`, the recorded owner got 404 on `/ui/products/legacy/maps`, and changing
the team with `PUT /api/products/legacy/team` was refused (403) even for the fleet admin; the repair routes answered 404.
On the #140 branch, the fleet admin listed "Legacy" and "Legacy Two" (a product whose team holds the typed member `qa.sam`)
with `GET /api/admin/team-repairs`; a repair that named `tl.lee` was refused (400, `team_not_factory_identity`); a repair to
`user:pat.owner` as product owner and `user:lee.tech` as tech lead was saved (200). Afterwards the stored team was those two,
`pm` was `user:pat.owner`, `techLead` was `user:lee.tech`, and the recorded owner was still `user:dale.sackrider`;
`user:pat.owner` opened the maps (200) and changed the team (200) and the product config (200).

## Factory platform

This design uses only factory endpoints that exist today: discovery, dynamic client registration,
authorize, token and whoami. It needs no change to the factory platform. Two deployment facts are
for whoever deploys the portal: the portal needs a public URL whose callback the factory accepts
(`https:`, or loopback `http:`), and the first sign-in shows the factory's consent screen unless an
admin marks the portal client trusted.

## The Portal as a factory add-on service (intent, December 22, 2026)

Dale, December 22, 2026: the fleet install puts the Product Portal on the Agent Factory as an add-on service at
`/fleet` on the factory's own address (for example `https://factory.example/fleet`), signed in with the factory's own
sign-in ([ga.md](ga.md), "What the install does, and what guided setup does"). The factory side is `agent-factory`
DESIGN_AUTHORITY.md section 6.20 and `docs/design/addon-services.md` there. Map demos d4 ("Portal image serves under
a base path") and d5 ("Portal data survives a redeploy") in
[maps/fleet-install-portal.epic-map.json](maps/fleet-install-portal.epic-map.json).

### What the factory gives the Portal

The factory runs the Portal image and sets:

| Variable | What the Portal does with it |
|---|---|
| `ADDON_BASE_PATH` | The path the Portal lives under, for example `/fleet`. |
| `FACTORY_PUBLIC_URL` | The factory's public address. People sign in through it, and it is the OAuth issuer. |
| `FACTORY_URL` | The factory's internal API address. The Portal's own calls to the factory go here. |
| `ADDON_DATA_DIR` | A folder that survives restarts and upgrades. All Portal data is kept here. |
| `ADDON_NAME`, `HTTPS_PROXY`, `HTTP_PROXY` | Not read by the Portal today. |

The factory's front door sends `/fleet` and everything under it to the Portal with the path unchanged. It removes
the factory's own `factory_session` cookie and any `Authorization` header first, so the Portal never sees a
person's factory session and must sign people in itself, as described above.

### How the Portal behaves under a base path

- **Every page, file, API route, redirect and link is under the base path.** `/fleet` opens the Portal's start
  page, `/fleet/ui/setup` is guided setup, `/fleet/api/...` is the API. A redirect from the Portal goes to a
  `/fleet/...` address, and every link and form in a page and in the browser code points under `/fleet`. A path
  outside the base path gets `404`.
- **Health check.** `GET <base path>/healthz` (for example `/fleet/healthz`) answers `200` with `{"ok":true}`
  and needs no sign-in. The factory and the image's `HEALTHCHECK` use it. With no base path it is `/healthz`.
- **Sign-in.** The portal's public address is `FACTORY_PUBLIC_URL` plus the base path, so the callback is
  `<FACTORY_PUBLIC_URL>/fleet/auth/callback`, and the portal registers that redirect URI with the factory. The
  browser is sent to the factory's public sign-in. The code exchange, the token refresh and `whoami` are server
  calls and go to `FACTORY_URL`. The token is still asked for `resource=<issuer>/api`, where the issuer is the
  public factory address. The portal sends codes, verifiers and tokens only to the factory: discovery that names a
  token endpoint, registration endpoint or resource on any other origin is refused, and registration, the code
  exchange and every token refresh never follow a redirect (a token answer other than `200` fails). A sign-in waits for
  its callback for ten minutes, in the browser's own cookie.
- **Cookies.** The Portal's session cookie has `Path=/fleet` and its sign-in cookie `Path=/fleet/auth`, so the
  browser sends them only to the Portal, never to the rest of the factory.
- **Data.** Products, team and config, approvals, grooming records, maps and comments, drafts, setup answers,
  known people, the fleet state Thanos and Tessa share, and the Intent Map copy are kept under `ADDON_DATA_DIR`.
  A restart, or a new image started with the same folder, keeps them, and people stay signed in.
- **Settings the Portal fills in.** When they are not set, the Portal sets `PORTAL_BASE_PATH` from
  `ADDON_BASE_PATH`, `PORTAL_FACTORY_URL` from `FACTORY_PUBLIC_URL`, `PORTAL_PUBLIC_URL` from `FACTORY_PUBLIC_URL`
  plus the base path, `PORTAL_FACTORY_INTERNAL_URL` from `FACTORY_URL`, `PORTAL_DATA_DIR` from `ADDON_DATA_DIR`,
  `BCL_FLEET_STATE_DIR` to `<ADDON_DATA_DIR>/fleet-state` and `BCL_FLEET_HOME` to `<ADDON_DATA_DIR>/fleet-home`.
  When the factory gives the add-on its own sign-in client (`ADDON_OAUTH_CLIENT_ID`, the factory's AS5), the Portal
  uses it as `PORTAL_FACTORY_CLIENT_ID` and asks for `admin` (`PORTAL_FACTORY_SCOPE`). That client is first-party,
  so the person signs in with their own grants and the admin can do setup work such as reading GitHub App
  installations. A `PORTAL_FACTORY_CLIENT_ID` that is already set is kept, with no scope added.
  The image sets `PORTAL_PORT` to `8080`. A value that is already set is kept, so the `PORTAL_*` settings above still work.
- **No base path.** With neither `ADDON_BASE_PATH` nor `PORTAL_BASE_PATH` set, the Portal behaves as before: it
  serves from `/` with cookies on `Path=/`.

How links get the base path: the Portal's pages and browser code are written with paths from `/`. Under a base
path the Portal adds the base path to each `Location` header and cookie path, to each `href`, `src`, `action` and
quoted portal path (`/ui/...`, `/api/...`, `/portal-api/...`, `/auth/...`, `/settings`) in a page or in the browser
code, and to link fields (`url`, `href` and names ending in `Url` or `Href`) in a JSON answer. One known edge: text
that is itself a quoted portal path inside a page's embedded data (for example a story whose text starts with
`/api/`) is shown with the base path in front.

### The image

`portal/Dockerfile` builds one image from the repo root (`docker build -f portal/Dockerfile .`):

- Node 22 on a small base, the Portal and the fleet code it imports, production dependencies only, no tests, no
  build step (Node runs the TypeScript directly).
- Runs as a non-root user. It writes only to `ADDON_DATA_DIR` (default `/data` in the image) and `/tmp`, so it runs
  with a read-only root file system.
- Listens on `8080`. `HEALTHCHECK` calls `<base path>/healthz` with the image's own `wget`, so it starts no second Node
  process.
- No secrets, keys or company names are in the image. The factory supplies everything at run time.

Publishing the image from bcl-fleet CI, pinned by digest, is the install's part of the map (demo d11), not this
change.

### A factory whose sign-in has its own hostname (December 23, 2026)

A factory can run sign-in on an auth hostname of its own: its discovery
(`/.well-known/oauth-protected-resource`) names an authorization server such as `https://factory-auth.example`, not
the factory origin. The Portal reads that discovery from the factory itself (the internal address when factory-hosted),
so it trusts the origin named there as the factory's own. A hostile discovery would already control the sign-in, so
this adds no new trust. With that origin:

- The Portal's server calls (metadata, registration, token, whoami, and the token endpoint stored for refreshes) go to
  the internal address, because the same control plane serves the auth hostname.
- The browser goes to the auth hostname's public `/authorize`.
- An authorization, token or registration endpoint, or a resource, on any other origin is refused, and nothing is sent
  there. The auth origin belongs to one discovery run: a run that fails leaves nothing behind.
