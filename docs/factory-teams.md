# Each product has its own team on the factory

Product teams do not wait for each other, and what an agent learns for one product is not known in a job for another. For that each product
has a team of its own on the factory, `fleet-<product id>`, and every job for the product belongs to it.

## The one approval

Making a team, and letting agents work for it, takes a factory admin. So that not every product needs one, a fleet admin approves it once, in fleet
setup under **Each product has its own team**. It approves:

- that the portal makes teams whose id begins with `fleet-`, for people who sign in to the portal, and lets the six fleet agents work for them;
- that Tessa starts `fleet-tessa.yml` and Thanos `fleet-thanos.yml` in the repos of a product, always on the default branch;
- that Cody works in the repos of a product, without a further approval for each repo;
- that the portal may wake Flo for a product's team when nobody is signed in. Only the portal has the secret for that. Thanos's
  webhook has no such right, because its secret is in the cloud of every product.

Nothing else: the factory refuses another agent, file, team or repo. Products that are there already get their team at once.

**New products in 24 hours.** There is no limit on how many products a fleet has. The admin says how many new ones in 24 hours are normal (20 when
nothing is changed). Teams that a factory admin adds do not count, so the products that are there when an admin approves use up nothing. When more are added later, new ones pause until a fleet admin has looked and presses **Switch new products on again**. Products
that are there are not affected. The portal tells every fleet
admin at the top of every page, with the link to switch new products on again. It cannot send mail or chat messages, and neither can the factory; a factory
with an event bus also puts the pause there (`ADDON_SETUP_PAUSED`).

**Many products.** Giving each its team can take longer than the page waits. It goes on by itself, and the page shows how many are done.

**Withdraw the approval.** Products keep their team, agents, jobs and memory, and the portal goes on waking Flo for them. People and repos can still be taken
off. A new product waits, also after a restart of the portal, and so does another repo or another person for one that is there; the page says that a fleet admin has to approve again.
When everybody on a team was replaced meanwhile, the factory keeps the old people on it, because it leaves no team without people. The page names them: they have access
until a fleet admin approves again or removes the team.

## What the portal does

| When | What |
|---|---|
| A product is added | It makes the team, as the person who adds it: the people on the product team, and its repos. While nobody is the product owner, who added it is on it too, as in the portal |
| People or repos change | It tells the factory, at once or at the next start. Somebody who left the product is off its team too and can start no job for it, also when they added it. When something new may not be added now, the one who left is taken off all the same. When the factory did not take a change, the product's page says so and who still has access, and the next change or start sends it again |
| Someone starts Flo or Archie | The job carries the product's team. A person on several teams is not asked: the job belongs to the product it was started for |
| The portal wakes Flo by itself | The same, in the signed call. When the factory does not accept the team, nothing starts, and the map's page says why |
| An agent wakes another one, or a helper or schedule starts | The factory keeps the team of the job that starts it |

- **Not approved yet, or an older factory:** products work as before, without a team. Fleet setup says what to do.
- **The factory refuses a team** (paused, withdrawn, no answer): a new product waits, and the page says who can do what. Its first job never starts without a
  team. A product that was under way before the approval goes on without one.
- **A repo the fleet's GitHub Apps are not on:** the product gets its team, without the jobs in that repo. The page says so, and the next start tries again.
- **Somebody deleted the team on the factory:** its id is never used again, so the product gets the next one, such as `fleet-shop-2`, with an empty memory.
  The start that found out goes on with the new team. When it cannot be made now, the product's jobs wait, and the page says for whom.
- **A factory that does not take Cody's repos in the approval yet:** all the rest is approved, and an admin still allows his repos for each product
  ([it/install-path.md](it/install-path.md), "Cody's workspace"). Fleet setup says so. After the factory is updated, press **Approve** again.
- **A product cannot be removed in the portal,** so its team is not either. An admin deletes it on the factory.

## Memory

Flo and Archie remember a product from one job to the next. The approval switches that on, and only when no job of theirs can be without a team, because
jobs without a team share one memory:

- every product has its team; and
- no approved map is being worked on since before its product had a team. The agents in that work wake each other without one, so the memory stays off, and
  fleet setup names the products. When the work is finished, or the portal has started Flo there again for lost work, the
  portal switches it on.

The portal finishes this by itself, and so it does for a product that began before products had teams: the regular round (every 90 seconds) does it while the admin
who approved is signed in, with that admin's rights, because the approval alone does not cover the settings of an agent. Nobody approves twice. When that admin is
not signed in, or the factory did not take it, every fleet admin sees at the top of each page that memory can be switched on, with the link to **Approve**. A team
that the factory refused, for example because of a repo of another product, is left to a person. So is a memory that somebody switched off at the factory later, and, after
an update from a fleet before 0.48.3, one of which the portal does not know whether it was ever on: then **Approve** once more. The approval has to cover the agents as they are
now, and it is read again right before the memory is switched on.

When the factory does not show their settings, the portal takes nothing for known: fleet setup says so, and memory is not switched on until it can be read.

Cody, Rev, Tessa and Thanos start each job with nothing. The team keeps memories apart, and the factory enforces it. Each wake from the portal, also the
one it signs itself, names the product too (`project_id`), and the factory gives both on when one agent wakes another. So all jobs for a product use one notebook.

## Within one product

An agent that works for teams does all its jobs at the same time, also Flo, Archie and Thanos. What must happen once is kept in order by the fleet:

- **A story starts once.** The portal gives each story out once (`portal/src/stories/board.ts`).
- **One run of Flo's at a time looks at an approved map** (`portal/src/stories/flow-turns.ts`). A second one waits until the first has found the step and written it
  down, and then finds that somebody was woken. A run that works says so every five minutes. One that ended without a word
  holds the turn for 20 minutes at most. The turns are in the portal's data folder (`flow-turns.json`), so a restart gives none away that is in use. With a
  portal from before this, Flo's tool works without turns.
- **Deploys do not overlap.** GitHub runs Thanos's jobs in a repo one after the other, and each deploy takes the environment's turn, which the CI/CD
  job takes too ([agent-ci-jobs.md](agent-ci-jobs.md)). GitHub keeps one job waiting: a third one that comes meanwhile takes its place.
- **A failed deploy** in the cloud starts Thanos without a team. He keeps no memory, and the two rules above hold for him.

Code: `portal/src/setup/product-teams.ts` (all calls to the factory about it). Tests: `portal/test/product-teams.test.ts`, `portal/test/approved-map-chain.test.ts`,
`skills/flow-ops/tests/test_next.py`, `thanos/test/turns.test.ts`.
