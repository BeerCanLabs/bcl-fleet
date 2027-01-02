# Product teams

- **PM:** sign in to the Product Portal and enable your product for the fleet in Flo's chat (product onboarding, `/ui/setup/product`), so the fleet's agents can work on it. Name your tech lead. You don't need the repo.
- **Tech lead:** sign in, open your product, and choose **The fleet's GitHub Apps on this product's repo**. It shows which apps are not on the repo yet.
- **An admin of the repo:** open the link of each missing app and add the repo. Where your factory offers it, one GitHub authorization does it for all six, and for a brand-new product it creates the repo as well.
- You do not need an organization owner for a new repo, unless your organization turned off adding repos for repo admins, or an app is not installed on the organization yet.
- **Done when:** every agent shows a green check.
- Then: give a PRD and approve the intent map that Archie makes of it. Nobody signs the stories of an approved map.
- If your fleet lists the optional cost module: record the product's cost center, get billing approved on that cost center, then activate. Work starts only while that billing stays approved. After a run finishes, its cost lands on the cost center and the team approves it.

## Reading the checks

One row per fleet agent (Flo, Archie, Cody, Rev, Tessa and Thanos, and the UX Designer only if `fleet.uxDesigner` is set):

| You see | Meaning | What to do |
|---|---|---|
| Green check | The app is installed on the repo, has the permissions it needs, and a test read worked | Nothing |
| Not installed | The app is not on this repo yet | An admin of the repo adds it from the product's page |
| Failed: missing permissions | Installed, but with fewer permissions than the agent needs (listed) | Repo owner accepts the app's updated permissions in GitHub |
| Failed: suspended | The app's installation is suspended | Ask your IT team |
| Failed: probe failed | Installed, but the test read did not work | Ask your IT team |

## Who can approve an app install

An organization owner installs the fleet's apps once, for selected repositories only. After that, an admin of a repo adds that repo to them, and no owner
is needed for a new repo. The exception is an organization that turned off installs by repository admins: there an owner
adds each repo. If GitHub will not let you approve, it offers to
send a request to an organization owner.

## Your product's settings

Your product's settings (review strictness, number of reviewers, juror model tier, retry loop count, phase
budget, who signs stories, and whether the product deploys) have defaults. A phase has no preset length: it
runs until its demos are green ([when a demo is green](../../process/phases.md#when-a-demo-is-green)) unless you set a time box for that phase. The number of phases
is the longest chain of dependent slices on the epic map, not a clock. Change juror count, juror model tier
and retry loop count on the portal's quality settings page; you never edit code. The next review round uses
the saved values and records the settings version. A product you have not changed keeps the shipped defaults.
The full list is in [`process/tunables.md`](../../process/tunables.md).

If your product deploys (the default), a story is not Done until it is deployed to the configured environment (v1
default: DevSpace) with a passing smoke check. If it does not deploy, turn `deploy.enabled` off; Done then ends at
merged with green CI. Promoting a build from one environment to another is not in v1. The configured
environment is your product's first runtime environment. The fleet merges on its own gate and never pauses a
merge or a deploy to wait for a human approval; promotion beyond the first runtime environment, and any human
gate in CD, is your company's decision, made through your branch protection and runtime CD pipeline. See
[the fleet principle](../../process/workflow.md#principle-the-fleet-checks-intent-it-does-not-gate-runtime-environments).

## Handing over a PRD

Give Archie a PRD ([process/templates/prd.md](../../process/templates/prd.md)): paste it on your product's page, or choose a
file there. Word (.docx), PowerPoint (.pptx), PDF, .md and .txt work, up to 10 MB. The page then shows the text that was read
and says what was not, such as pictures and charts. An older .doc or .ppt has to be saved as .docx or .pptx first. Archie proposes epics and an epic
map and sends that packet to your team for approval. Each proposed item is shown in your role view. Nothing is
approved until a person on the team records a decision. Archie will not break an unapproved epic into stories.
After the right role approves the current version, Archie writes the draft stories. Another product team cannot
see your grooming. Details: [`process/grooming.md`](../../process/grooming.md).

## Reviewing a grooming item

Open the epic, story, or epic map as your role. Product sees outcome, scope, and acceptance criteria. Design sees
the user-facing change, or that there is none. Engineering sees architecture, dependencies, tests, and security.
Your assistant posts an approval only after you explicitly tell it to record that decision. Details:
[`process/grooming.md`](../../process/grooming.md).

## Approving an epic map

Before any story of an epic can be Ready, the epic needs an epic map: how many slices (demos) it has and how many
phases it takes. That phase count is the longest chain of dependent slices, not a time box, with a plain
"Working at end of phase N" line for each phase. You will find it as a picture on the
epic issue, with the label `epic-map:proposed`. Read it, then apply `epic-map:approved` if it is right. If the map
changes later, the label goes back to `proposed` and the epic's stories wait until you approve again. Details:
[`process/epic-map.md`](../../process/epic-map.md).

An intent map is approved on its page in the Product Portal instead, without a label. When such a map is changed later, work
goes on from the one you approved last until you approve the change
([`process/definition-of-ready.md`](../../process/definition-of-ready.md#the-epic-gate)).

## Following the work

The fleet works online. Every epic and story is a GitHub issue. A project board shows each item, and the card
moves when the work moves: not ready, ready, in progress, in review, done. Issues, pull requests and the board
are written in plain words. Each issue and pull request says what is done, what is next and where the branch is,
so anyone on the team can see the state of the work without asking an agent. Details:
[`process/work-online.md`](../../process/work-online.md).

## Writing a story

Copy [`process/templates/story.md`](../../process/templates/story.md). Fill in every `<...>`. Tag the story
`frontend` or `backend`. If the UI needs an API, write the contract story first and point the UI story at it.
Write each acceptance criterion as Given / When / Then with something a person or a test can see. A front-end
story names accessibility, and a visual or browser check with where it runs (where the product is deployed, or in the demo). A story of an
[approved intent map](../../process/definition-of-ready.md#stories-of-an-approved-intent-map) needs no signature. For any other, your signers sign; a
change to the goal, criteria or scope after signing needs new signatures. Cody stays one coder for both layers
([`process/frontend.md`](../../process/frontend.md)).

change to the goal, criteria or scope after signing needs new signatures.

Each epic also records the architecture check against DRAFT, the company's architecture catalog, with gaps listed.
DRAFT is part of every fleet, so this rule is always in your Definition of Ready.
