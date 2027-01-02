# The two-pass review round

Status: **spec for the story-PR slice and the epic-review slice**. The process-level summary lives in
`process/quality-dial.md`; the tunables in `process/tunables.md`. Pin pull requests are a later slice and are not
specified here.

## 1. Why two passes

Findings come from jurors who read the code themselves. Rev no longer grades its own review. Pass 1 jurors raise
findings. Rev merges those lists without adding or dropping a finding. Pass 2 uses **new** jurors who vote keep or
drop on the merged list. Rev tallies the votes and posts one verdict.

## 2. Quality dial: runtime variables

All read from the resolved product configuration (portal overrides on code defaults). Defaults:

```yaml
review:
  dial: standard
  juror_count: 3
  juror_model_tier: economy
  rev_model_tier: premium
  require_distinct_juror_models: true
  max_retry_loops: 5             # failed attempts of any kind that stop the story
  keep_threshold:
    blocker: 1
    bug: 2
  diff_split_limit_bytes: 60000
  juror_timeout_seconds: 300
  min_juror_reviews: null        # null = juror_count: a failed review never shrinks the panel
  round_budget_usd: null
```

Rules on the variables:

- **Nits have no threshold.** They can never block (hard rule). The schema rejects `keep_threshold.nit`.
- Thresholds are **clamped** to the votes actually received: `effective = max(1, min(threshold, received))`.
- A failed, timed-out or unusable juror review never shrinks the panel. The round needs `juror_count` usable
  reviews (and later `juror_count` usable vote ballots), or it fails closed.
- There is no docs-only exception: every story PR that enters the gate uses `review.juror_count` (`0` = Rev alone).
- Model **tiers** are abstract; the instance maps a tier to concrete models and vendors. The process never names a model.

Reference implementation of schema, defaults and clamp: `portal/src/config/schema.ts`.
Reference implementation of the round: `skills/review/` and `skills/tally/`.

## 3. The round, step by step

1. **Trigger.** PR opened or updated (event), CI started. Rev loads the resolved config and records its version. A round starts its
   jurors only once the required checks on the head are green; until then it answers `review-error` and pays for none.
2. **Size gate.** Formatted diff over `diff_split_limit_bytes` (UTF-8 bytes, headers included): post `needs-split`,
   no review, no send-back count. The reference planner is `portal/src/config/review-plan.ts`. Diff size does not change the juror count; a 5-line PR and a 5,000-line PR under
    the byte limit take the same path.
3. **Pass 1.** Each juror gets the same input: story header, the severity rubric, the review diff, and the PR body,
   all fenced as untrusted data. The fence delimiter is random for each prompt, and the previous
   findings of a later round are fenced too. It returns findings `{id, severity, file, line, finding, suggested_fix}`, plus
    `rule`, `change` and `safe_placeholder` when the juror names them ([process/review-loop.md](../process/review-loop.md)).
    Severity is `blocker`, `bug`, `nit`, or `owner-decision`. Jurors
   run in parallel, read-only, with a token that cannot approve. Rev makes no findings of its own.
   **A follow-up.** When an earlier pull request of the same story is merged into the default branch and Flo wrote on it that it needs a repair, jurors and
   voters are told so, with its number and commit. They judge this change and its effect on the whole. What the earlier one
   delivered is not missing. What is wrong in this change, or what it breaks, counts as always. The report says it too.
4. **Empty pass 1.** If every usable review returned no findings, the round is clean and no vote runs.
5. **Merge.** Rev groups findings that describe the same problem. Code checks that every original finding is in
   exactly one merged finding and that no merged finding lacks a source. Findings merge on
   what they say, never on a shared line number alone. The merged finding keeps every distinct text and the highest
   severity among its sources. Finding ids that jurors reused are made
   unique first. The voter list carries no juror names. A merge that adds or drops a finding is asked once more, then the
   round fails closed with `review-error`.
6. **Pass 2.** `juror_count` **new** jurors receive the diff and the merged list and vote keep or drop on each
   merged finding id. They do not see pass 1 identities or other votes. When only nits remain, no vote runs; the outcome is
   `approve` with kind `tally` and no voters.
7. **Tally.** A blocker or bug is kept when keep votes meet the effective `keep_threshold`. Nits are notes.
8. **Verdict.**
   - No kept blocker or bug, CI green on the reviewed head: Rev **approves** pinned to the head SHA.
   - Kept blocker or bug: Rev posts the findings as a comment (never REQUEST_CHANGES), Flo sends the PR back to
     Cody, failed attempts + 1. The failed attempt with number `max_retry_loops` (5 by default; QA failures and juror errors
     count too) closes the PR instead: Cody closes it and writes a rethink note, and the story stops
     (`process/review-loop.md`, "When a story stops"). `send_backs` in the record is this shared count.
   - Nits: posted in the report as notes.
   - Owner decisions: one that any voter keeps is an open question. It never sends back and never withholds approval.
   - Contradiction: a kept finding that asks for the opposite of the last round's change, for the same file and rule,
     becomes an open question with its safe placeholder. It is not a send-back and is not counted as one, and neither
     is a later finding on a question that is already open (`process/review-loop.md`). Pull requests only, not epics.
   - Late blocker: counted as a kept blocker without a vote, so it sends the pull request back. On the last attempt it is on the
     pass 2 ballot, also when no juror found anything else, and closes the pull request only when the vote keeps it (`process/severity-rubric.md`, "A blocker found late").
   - Incomplete panel: `review-error`, no approval and no send-back, one failed attempt.
9. **Later rounds.** Round 2 and later give jurors the previous kept findings and a list of the lines changed since the
   previously reviewed head, and ask them to review only those. A new finding on an unchanged line is refused unless it is a kept finding still not
   fixed. A **blocker** found there does not fail the round: it is not voted on, and it
   sends the pull request back like a kept one. It is in the round's `kept` list, so the next round checks the fix. Each one
   has an id made from its place and text. A round is given the last round's late blockers (`prior_late_blockers`) and names in
   its report and record those of the head it reviews, accepted ones included: a second round on the same head is not clean
   only because the jurors no longer mention one. The questions still open for the owner are carried in the same way (`prior_open_questions`).
10. **Head check.** If the head moved during the round, the verdict is discarded and a new round starts.

`juror_count: 0`: Rev reviews alone at `rev_model_tier`. Thresholds do not apply. On a factory no tool does this yet (section 6), so a product
there needs at least one juror.

## 4. Output: the round report and verdict record

The round report is Markdown for people plus one machine-readable marker the merge gate parses:

```html
<!-- fleet-verdict {"v":1,"pr":12,"head_sha":"<40 hex>","round":2,"config_version":7,
  "outcome":"approve|send_back|review_error|needs_split|close_rethink",
  "kind":"no_findings|tally",
  "open_questions":0,
  "jurors":[{"id":"juror-1","pass":1,"status":"ok|timeout|invalid|replaced"}],
  "voters":[{"id":"voter-1","pass":2,"status":"ok"}],
  "kept":[{"id":"m1","severity":"bug","raised_by":["juror-1","juror-3"],"kept_by":["voter-1","voter-2"]}],
  "notes":1,"late_blockers":0,"late_blocker_ids":[],"dropped_late_blocker_ids":[],"send_backs":1} -->
```

**One record, on the last line.** The comment holds exactly one fleet record, alone on its last line, and it names
this pull request and this head. Everything above it is escaped, so a finding, file name or error that quotes a
record stays plain text. A reader that finds no record, two records, a record that is not last, or one for another
pull request or head refuses it. The epic record (`fleet-epic-verdict`) and the pin-check record
(`fleet-pin-check`) follow the same contract.

The marker holds no secret. `carry`, which `review_run_round` and `review_run_epic_round` write, holds what jurors wrote for the next round; no gate reads it. The merge gate requires `outcome: approve` with `pr` equal to
the pull request and `head_sha` equal to the PR head, posted by the Rev identity. It accepts a clean round of either kind: three reviews that
found nothing, or a full tally with no kept blocker or bug.

The Markdown report names, for each finding, the jurors who raised it, each vote, and the jurors who kept it.

### The merge gate

Flo calls `flow_ops_merge` with a repo and a pull request number, and nothing else. It asks the merge gate (`board_ops_merge_gate` answers
the same without merging) and merges into the default branch at exactly the head the gate checked, never by rebase. The gate reads the rest from
GitHub through `access/`: the author, the reviews, the head, the comments and the required checks. It answers `merge`
with the head to merge, or a reason to hold. It holds when the latest review by the reviewer is not an approval of the
current head, when that approval does not carry the one record described above, when the reviewer wrote the pull
request, when Rev posted another verdict for the same head later, or when a required check is not green. It also holds
(`sent_back_in_the_same_round`) when another report of the same round and head kept a finding, whichever came first: two runs of Rev can hold
one round at the same time, and the approval of one does not settle what the other kept. A new commit does.
The packaged tool also holds (`story_stopped`) when the story has reached its limit of failed attempts; the TypeScript reference does not
read that count. It also holds (`late_blocker_to_fix`) when a record Rev posted for the current head names a late blocker, unless a person
accepted it before the approval. It reads that comment, and whether the person may write to the repo, from GitHub, and
takes no one's word for it. A late blocker of an earlier head holds nothing: the approved head was reviewed since. Neither does one that Rev's record
for this head lists in `dropped_late_blocker_ids`: the jury voted on it on the last attempt and did not keep it.
When a person has accepted every late blocker of a head that was sent back for nothing else, it answers
`late_blocker_accepted` with their ids. Flo hands the pull request to Rev again, and Rev counts the same round
once more without them. On a factory `review_run_round` does that by itself, with no new juror. Nobody has to ask for that, and no step waits for an acceptance.

- **Who counts as the reviewer** is the instance setting `SDLC_REVIEWER_LOGIN`, or `review.reviewer_login` in
  `sdlc.yaml` on the default branch, for example `acme-rev[bot]`. With neither, the gate holds.
- **Required checks** are those named by branch protection, by rulesets and by `required_checks` in that `sdlc.yaml`.
  When none is named, or the rulesets cannot be read, every check on the head has to pass and there has to be one.

Reference implementation: `portal/src/review/merge-gate.ts`; the packaged tool is `skills/board-ops/merge_gate.py`.

## 5. Failure modes

| Failure | Behavior |
|---|---|
| Juror timeout (`juror_timeout_seconds`) | Each attempt gets this long, then is told to stop. Replaced at once by an approved model that no other juror has and that did not fail in this review. When there is none, by one that another juror has too. After three attempts the panel is incomplete. |
| Juror run failed | Replaced like a timeout. Without a free model, the same one is asked once more first, because a run often fails quickly and for a reason that passes. A start that the factory refused is tried once more first, because it says nothing about the model. |
| Juror reply invalid | Ask once more, then replace. Still unusable: the panel is incomplete. |
| Fewer than `juror_count` usable reviews | Verdict `review-error`. No approval, no send-back, one failed attempt. The panel never continues short. |
| Merge adds or drops a finding | Re-ask once, then `review-error`. |
| Head moved mid-round | Discard, start a new round on the new head. |
| Diff could not load in full | `review-error` with `incomplete_diff`; never review a partial diff. |
| Secret-shaped text in a finding | The finding text is redacted to its location before posting (secrets rule). |
| Helper wake pointer does not match the round record | No-op. The record written for that pull request stays the authority. |

## 6. Helper wakes

On a factory, Rev calls `review_run_round` once for each round of a pull request. It runs both passes, counts, posts the report
and, only when the outcome is `approve`, approves exactly the commit the jurors read. No review, vote or report passes through
Rev's own model, so an approval cannot come from a round that was not held. What the next round needs (kept findings, open
questions, late blockers) is in the record it posts (`carry`), and it reads that record back from GitHub. A commit that has
a verdict starts no second round, so a wake that comes twice costs nothing. It reviews a pull request only when it goes
into the default branch, because an approval would outlive a change of the base. A pin-only pull request of the deploy repo gets the
pin check instead of jurors. With `juror_count: 0` it holds no round and
approves nothing.

For each pass it uses `review_run_jurors`. That starts the jurors together as runs of the
juror helper (`SDLC_JUROR_ID`), each on another of the models an admin approved for that helper, waits for them and returns
their checked answers, so a pass takes about as long as its slowest juror. It reads the diff, the story, the checks, the
last reviewed head and the lines changed since then from GitHub, and starts nobody when a check is red. The factory still
wakes Rev when each helper ends (`helper-run-ended`); such a wake has nothing left to do.

- The factory's runtime gives a helper at most 20,000 characters and cuts the rest without saying so, and a helper has no
  tool to read the diff with. The tool never sends more. A longer diff goes to **every** juror in parts, cut between lines, one
  helper run for each part at the same time; each juror so covers the whole diff on one model, and its findings are joined
  before the merge. A voter gets each finding with the part that shows its line. A juror sees one part at a time, with the names of
  all changed files, so a problem that shows only across two parts is harder to find. A longer limit in the factory would remove this.
- Each part is a paid run: a diff in 3 parts with 3 jurors starts 9 runs for pass 1. The answer names `parts` and `started`, also
  when the head moved meanwhile. More than 8 parts is `needs_split`, because long text in a story or pull request would otherwise buy runs without end.
- When the head moves while the jurors run, their answers are void and the round is no failed attempt, because nobody
  failed. The runs were paid for all the same, so repeated pushes during a round cost money that no attempt shows.
- A juror's time includes the start of its run, which can take the factory over a minute the first time. With three approved
  models none is free: a juror that took all its time is replaced at once by a model another juror already has, and one that failed
  sooner is asked once more first. A fourth model keeps every juror on a model of its own.
- In one `review_run_round` or `review_run_epic_round`, a model whose run failed in pass 1 is asked last in pass 2. The next round starts without that.
- A juror that reads several parts is replaced when all its parts have ended, because one juror is one model over the whole change.
- The worst case is three times `juror_timeout_seconds` for each pass. With the default 300 that is half an hour for both;
  a factory lets one run last about an hour by default. 300 is twice the two minutes of a usual answer and a minute for the start. A long
  diff needs no more, because no prompt is longer than 20,000 characters.
- `needs_split` before that limit is left for a single line, or a story and pull request text, that alone do not fit.
- The factory does not yet let an agent cancel its own helper. A juror over its time is no longer waited for and its answer
  is ignored; its run ends by the factory's own limits.
- Epic rounds do the same with `review_run_epic_round` (section 7).

**A finding that comes back** ([process/review-loop.md](../process/review-loop.md#a-finding-that-comes-back), `skills/review/settle.py`).
From round 2 on a juror names in `repeats` the earlier finding that it reports again. The tool checks that this id exists and fits; without
it, the same place and most of the same words count. When the round keeps such a finding and the author changed something, each voter
slot gets one more run, about all such findings at once. The cost is `juror_count` runs (3 by default, and as in every pass a failed
one is asked for again, at most three times), also for a long diff or epic: a voter then gets the parts the findings are about, and what else fits. When nothing comes
back it costs nothing. A bug is dropped by most of the full panel, a blocker only by all of it. It adds at most three times `juror_timeout_seconds` to the round, and asks nobody
whose answer could come later than 55 minutes after the round began. A finding that was dropped is only a note while the whole diff, the base commit and the story
(for an epic: the text and the map) are the same. After any change it is judged and voted on again, and the new decision replaces the old one. The record keeps the newest 40 decisions, as far as they fit, in `carry.settled`. A record without it is read as before.
The TypeScript rounds in `skills/review/src/` do not hold this vote.

A `helper-ended` event carries `repo`, `pr`, `head_sha` and the helper run id. Rev reads that one pull request's
round record and confirms the pointer before acting. It does not list pull requests in every configured repo to
find the round.

## 7. Epic review

An epic that passes the rest of its readiness check (fields, product lens, valid map) is reviewed before the
product team is asked to approve it. The round is the story round, on the epic text:

1. Three jurors each review the epic text. Each finding names one severity and one **section** that exists on the
   epic (`Header`, `Outcome`, `Success measure`, or a `##` heading), not a file and line.
2. Jurors are asked whether the outcome is one a client would pay for or expect, whether the success measure is
   testable, whether the scope is right, and whether the slices and stories cover it.
3. Rev merges the lists without adding or dropping a finding. Three new jurors vote. Rev tallies.
4. A kept blocker or bug sends the epic back to Archie with the surviving findings. Nits are notes.
5. A clean round passes the epic to the team for approval. Rev's record carries the outcome and the sha256 of the
   reviewed text. The record counts only from Rev's identity. An edit to the epic makes the review stale.
   On a factory Rev calls `review_run_epic_round` once for each round. It runs both passes as for a pull request (section 6), counts,
   posts the report on the epic and, given the product's id, records it in the Product Portal
   (`PUT /api/products/:id/epic-reviews/:number`). The portal's Ready check reads the review only from there, so an unrecorded
   review leaves every story of the epic not Ready. `review_record_epic` records the last round again when the portal was away;
   it reads the outcome and the sha256 from the report on GitHub, never from the caller. Rev needs its GitHub login configured
   (section 4), and a factory that supports agent calls to add-ons ([portal-sign-in.md](portal-sign-in.md#agents-on-a-factory)).
   The tool reads the epic and its map from GitHub. Its report keeps (`carry`) what is still open and a hash of each section, so the next
   round knows which sections changed; a changed map puts every section in question. A blocker found late, in a section that did not
   change, goes back to Archie like a kept one, and is voted on only on the last attempt (`process/severity-rubric.md`).
   A finding that comes back after a changed text gets one vote of its own, as for a pull request (section 6).
6. At `max_retry_loops` failed attempts (send-backs and juror errors) the epic is held for a person. A comment on the epic from
   someone who may write to the repo starts it again with a fresh count.
7. A story is not Ready until its epic carries a clean review record for the epic's current text.

The epic text and map are fenced as untrusted data. If the text changes during the round, the verdict is discarded.

Reference implementation: `skills/review/src/epic-round.ts`, `skills/review/src/epic-flow.ts`. Demo:
`npm run sandbox:epic --prefix portal`.

## 8. Out of this slice

- Pin-only pull requests (no jury).
- Product Portal screens for changing quality settings.
