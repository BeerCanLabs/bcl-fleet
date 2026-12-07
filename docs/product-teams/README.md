# Product teams

- **PM:** register your product and name your tech lead. You don't need the repo.
- **Tech lead:** sign in, open your product, record the repo (one in v1), and send the install link to the repo owner.
- **Repo owner:** approve each fleet app's install (one approval per app).
- **Done when:** every agent shows a green check.
- Then: write stories with the DoR template and get them signed by your product's DoR signers.

## Reading the checks

One row per agent (Flow, Cody, Rev, and Archie if your product enabled it):

| You see | Meaning | What to do |
|---|---|---|
| Green check | The app is installed on the repo, has the permissions it needs, and a test read worked | Nothing |
| Not installed | The repo owner has not approved this app yet | Send them that app's install link |
| Failed: missing permissions | Installed, but with fewer permissions than the agent needs (listed) | Repo owner accepts the app's updated permissions in GitHub |
| Failed: suspended | The app's installation is suspended | Ask your IT team |
| Failed: probe failed | Installed, but the test read did not work | Ask your IT team |

## Your product's settings

Your product's settings (review strictness, number of reviewers, sprint length and budget, who signs stories, and
whether the product deploys) all have sensible defaults. Change them in the portal; you never edit code. The full
list is in [`process/tunables.md`](../../process/tunables.md).

If your product deploys (the default), a story is not Done until it is deployed to the configured environment (v1
default: DevSpace) with a passing smoke check. If it does not deploy, turn `deploy.enabled` off; Done then ends at
merged with green CI. Promoting a build from one environment to another is not in v1.

## Writing a story

Copy [`process/templates/story.md`](../../process/templates/story.md). Fill in every `<...>`. Write each acceptance
criterion as Given / When / Then with something a person or a test can see. Your signers sign in the portal; a
change to the goal, criteria or scope after signing needs new signatures.
