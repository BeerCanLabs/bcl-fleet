<!-- rule-owner: dale -->
<!-- rule-for: cody -->
# Cody checks the work before review

Cody opens the pull request as a draft on the first push ([work-online.md](work-online.md)). The self-check decides when it
is ready for review: Cody runs `self_check_ready_for_review` when the story's work is done. The tool makes the checks below itself, reports
only results it saw, and marks the draft ready only when every one passes. What fails keeps it a draft, with the reason on the
pull request, and is fixed first, so it costs no QA run and no juror. After a fix round, or any
other push, Cody runs it again. The pull request is a draft while the check runs, unless the same commit passed before, and becomes ready again only when it passes.

## What is checked

- `pushed`: the checkout has no change that is not committed, and its commit is the head of the pushed branch.
- `tests`: the repo's own test command passes: `test_command` in `sdlc.yaml` on the default branch. A repo that sets none has
  the command Cody names, and the pull request says so.
- `criteria`: every acceptance criterion of the story, read from its issue, has a check that passes. A story whose criteria cannot all be read stops the check. A criterion whose
  `verify` is `manual`, `visual` or `doc` names its evidence instead, and the pull request says that nobody ran it.
- `rules`: a change to `process/` touches no rule that is the owner's ([RULE_OWNERS.md](../docs/RULE_OWNERS.md)).

Cody names the check of each criterion, so the pull request shows it and Rev's jurors judge whether it proves the criterion.

The result is attached to the pull request: the commit, each check, and for each criterion the command or evidence. It
does not replace CI, Tessa or Rev, who check again on their own. It also names files that git ignores and the tests could use, except
installed packages. The tests run without the run token and apart from other processes. Where the machine does not allow the
second, the result says so.

## Nobody reviews a draft
<!-- rule-for: flow, cody, rev, tessa -->

Tessa, Rev and the jurors start only on a pull request that is ready. When it holds a self-check, that check must have passed for
the current commit: after a later push, also one with GitHub's "Update branch", they wait, and Flo has Cody run it again. A pull request without a self-check, such as a person's own, does not wait for one. A failed self-check is not one of the
story's failed attempts ([review-loop.md](review-loop.md#when-a-story-stops)).
