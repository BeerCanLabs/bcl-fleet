# Definition of Done

A story is Done only when **all** of these hold. Flow checks them after the deploy to dev; any failure reopens the
story.

1. **Criteria met.** Every acceptance criterion is met and evidenced on the PR (test name, CI link, screenshot or
   doc link), one piece of evidence per criterion.
2. **Quality gate passed** on the merged head SHA ([quality-dial.md](quality-dial.md)). Kept nits are notes, not
   blockers.
3. **CI green** on the PR head that merged, and the default branch is not red after the merge.
4. **Merged** by Flow at the reviewed head SHA.
5. **Deployed to dev.** The merge deployed to the product's dev environment, and the story's smoke check (from its
   testability lens) passed against dev. A product with no dev environment must set
   `dod.require_dev_deploy: false` in its configuration, and that choice shows on every demo.
6. **Docs updated** where behavior changed (user docs, runbook, or API reference).
7. **No secret** in the diff, PR text, comments, logs or memory (secrets scan green). See [secrets-rule.md](secrets-rule.md).
8. **Closed and shown.** The story is closed by the merge and shown at the sprint demo, where the PO accepts it.
