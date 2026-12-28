<!-- rule-owner: dale -->
<!-- rule-for: cody -->
# Cody checks the work before a pull request

Cody runs `self_check_open_pull_request` when a story's work is ready. The tool makes the checks below itself, reports only results it
saw, and opens the pull request only when every one passes. What fails is fixed first, so it costs no QA run and no
juror. After a fix round Cody runs it again on the same branch, and the result on the pull request is replaced.

## What is checked

- `pushed`: the checkout has no change that is not committed, and its commit is the head of the pushed branch.
- `tests`: the repo's own test command passes: `test_command` in `sdlc.yaml` on the default branch. A repo that sets none has
  the command Cody names, and the pull request says so.
- `criteria`: every acceptance criterion of the story, read from its issue, has a check that passes. A story whose criteria cannot all be read stops the check. A criterion whose
  `verify` is `manual`, `visual` or `doc` names its evidence instead, and the pull request says that nobody ran it.
- `rules`: a change to `process/` touches no rule that is the owner's ([RULE_OWNERS.md](../docs/RULE_OWNERS.md)).

Cody names the check of each criterion, so the pull request shows it and Rev's jurors judge whether it proves the criterion.

The result is attached to the pull request: the commit, each check, and for each criterion the command or evidence. It
does not replace CI, Tessa or Rev, who check again on their own.
