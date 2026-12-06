# Definition of Ready

A story may start only when all of these hold and the product's DoR signers have signed it (template:
`templates/story.md`):

1. A user-facing goal in one sentence.
2. Acceptance criteria that a reviewer can check against a diff or a test.
3. Scope fits one PR (under the review size limit).
4. Dependencies named and either done or explicitly stubbed.
5. Repo(s) named, and each is claimed by the product in the portal.
6. Security note: does the story touch auth, secrets, data or deploy? If yes, which rule applies.
7. Signed by every signer role the product requires, on the current version of the story.
