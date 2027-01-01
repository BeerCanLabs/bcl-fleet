# Tessa's and Thanos's commands as CI jobs

**State: built and tested with stand-ins; not used yet.** Nothing here ran on GitHub, in a cloud or on a running factory. Before the first use:

1. The owner of this repository protects the tag, then creates it ([steps](#the-tag), in that order).
2. The factory can start CI jobs (agent-factory pull request 1456).
3. Tessa's and Thanos's GitHub Apps have **Actions (write)**, and an owner of the organization accepted it.
4. For deploys, access to [AWS](it/cloud-access-for-ci-jobs-aws.md) or [Google Cloud](it/cloud-access-for-ci-jobs-gcp.md), once per account or project.

## Why

On a factory the agents share a runtime with no shell, no browser and no cloud tools, so `node thanos/cli.ts …` and Tessa's
browser and load checks cannot run there. The product's own GitHub Actions can run them. The agent starts a job, waits for it and
reads what it leaves, through the factory's CI connector. Outside a factory the commands stay as they are.

A product whose CI is not GitHub Actions is **not supported** for this yet.

## The two workflows

Each product gets two small files, `fleet-tessa.yml` and `fleet-thanos.yml`, the same for every product (`agentWorkflow` in
`thanos/src/agent-workflows.ts`). A file only calls the fleet's own workflow, `.github/workflows/tessa-job.yml` or `thanos-job.yml` in this repository, at the tag `ci-jobs-v1`.

| | Tessa | Thanos |
|---|---|---|
| Runs | Browser checks with the database check, or with the load checks | One command of `thanos/cli.ts` from a fixed list |
| Cloud access | None | AWS or Google Cloud, as the product's environment says, for one hour, through GitHub's own identity token; no key is stored |
| GitHub access | Read the repository | Read the repository, and ask for the identity token |
| Leaves | `result.json` with the qa-result and the comment, screenshots and logs | `result.json` with what the command said and the records after it |

- **One input, `request`, as JSON.** It is checked before anything runs: a fixed list of actions, only the fields that action takes,
  strict forms for each. The program reads it from GitHub's own record of the start (the event file), not from what the calling file passes on,
  and gives it to the command as separate arguments. It is never part of a shell command, and the log does not show it.
- **The fleet's code only.** The product's repository is not checked out, so nothing in a pull request runs here. Node, Terraform and
  the actions are pinned.
- **Only the product's own small file on the default branch, started by a dispatch, and only its first run.** The fleet's workflow refuses the rest. That
  matters because a run that is started again keeps the first starter's name, and because another workflow of the product could be started by
  something Thanos does. On GitHub anyone who may write to the repository can press the button; a job of theirs gets no cloud access, because the cloud
  checks who started it.
- **The account and the region** come from the environment record in the request, and the role has the same name in every account.
- **Thanos's jobs run one at a time,** and a run of somebody else does not take their place. Tessa's wait for a turn in the environment instead.
- **The tag moves with a fleet release,** so products and clouds need no change for one. Until its owner moves it, the jobs run the earlier version of `thanos/`. Whoever can move it decides what runs with the
  cloud access of every adopter. Before the first use a ruleset on this repository must let only its owner create or move `ci-jobs-*`.
- An organization that allows only chosen actions has to allow `BeerCanLabs/bcl-fleet` and `actions/*`.

## How the files get into a repository

- **A repository Flo makes** gets them with its first commits, before its default branch is protected.
- **Any other** gets one pull request with them, from a branch of its own, which a person merges. Flo opens it when a product is added and at each go
  on a map, so products from before an upgrade get it too. A repo that is not registered
  yet is proven to be the team's first; in a registered one agents open pull requests anyway, so no new proof is asked. She does not open again what a person closed.
- When the text of the files changes, the next look opens a new pull request. The fleet's own workflow changes without one.

## The tag

The rule comes first: a tag that exists before it could have been made by anyone who may write here.

1. This repository on GitHub: Settings, Rules, Rulesets, **New ruleset**, **New tag ruleset**. Name `ci-jobs`, enforcement **Active**.
2. Bypass list: only **Repository admin**. Target tags: include by pattern `ci-jobs-*`.
3. Rules: turn on **Restrict creations**, **Restrict updates**, **Restrict deletions** and **Block force pushes**. Create.
4. Then, as that admin, on the merged commit: `git tag ci-jobs-v1 <commit>` and `git push origin ci-jobs-v1`.
5. Check: the ruleset is Active, and `git ls-remote origin refs/tags/ci-jobs-v1` shows that commit.

## The records

The job cannot ask the portal. The agent reads the records there, sends them in the request, and writes the returned ones back. So the
job believes what the agent sends, including the answer to "Let Thanos create and deploy". This is the same trust as in a run of
the commands by the agent itself. What limits it is outside: the role decides the cloud account and what may be done there.
The result is written before the command starts and again after it, and the records are added even when the job was stopped, so
an interrupted `apply` is not lost.

## What the cloud must have

One role for each AWS account ([steps](it/cloud-access-for-ci-jobs-aws.md)), or one identity pool with one provider and one service account for each Google Cloud
project ([steps](it/cloud-access-for-ci-jobs-gcp.md)), made once. A job gets in only when all of these are true, and GitHub signs each of them:

| Claim | Must be |
|---|---|
| `job_workflow_ref` | the fleet's `thanos-job.yml` at its tag. A workflow of the product that asks by itself is refused; one that calls the fleet's is stopped there |
| `repository_owner_id` | the company's GitHub organization, by its number |
| `actor_id` | this company's Thanos, by the number of his GitHub App's account |

- AWS lists these as condition keys, and since May 12, 2026 takes `job_workflow_ref` instead of `sub`
  ([keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html),
  [history](https://docs.aws.amazon.com/IAM/latest/UserGuide/document-history.html)). The template of `sub` in a repository is not changed, so
  other cloud roles of a product go on working. AWS's pages disagree on whether a policy may leave `sub` out; the steps say what to add if it is refused. `sub` is not relied on: its form differs for repositories made after July 15, 2026.
- On Google Cloud the three tests stand on the provider, so another token never becomes an identity there. The identity is Thanos's number, and only it may
  use the service account. Google asks for the number of the project, which the product's environment record holds beside its ID (`projectNumber`).
- These statements come from search results of those pages, which could not be opened from where this was written. Read them again before
  the first real setup.
- An hour is the limit of the access. On Google Cloud Terraform is asked to stop some minutes before, so it saves what it did and is run again; nothing is
  started when less than half an hour is left. A job that a person cancels on GitHub can leave Terraform's lock behind. When a later job says that the state is
  locked and no other runs, a person removes the lock (`terraform force-unlock`, or the `default.tflock` file in the product's `-tfstate` bucket).

## Approval on the factory

An admin's policy lists each job by exact repository, workflow and branch (`ciJobs`). That is how the factory's permission works. The
fleet adds no step of its own (decided by the owner, December 28, 2026): when the person who adds the product may set policy, the
fleet writes the entries as part of adding it. Otherwise setup shows an admin the exact values, and one button writes them for every product
([guided-setup.md](guided-setup.md#setup-shows-whether-tessa-and-thanos-may-start-their-ci-jobs)). No deploy asks for approval.

Once each product has its own team ([factory-teams.md](factory-teams.md)), the factory adds the entries with the team, and no admin is needed for a new product.

## The agents' tools

`thanos_start`, `thanos_result`, `thanos_prepare_deploy` and `thanos_wait_deployed` (what a product's first deploy needs, and the deploy of a merged story, each in one call), `thanos_fix_checks` (the repair of a build job in one call) and `thanos_previews` (`skills/cloud-deploy/thanos_jobs.py`), `tessa_start` and `tessa_result` (`skills/qa/tessa_jobs.py`).

- The records go from the portal into the request and from the result to the portal in code, never through the model. So does the
  story, which is read from GitHub. The factory's own `github-actions` skill shows at most 12,000 characters of an output file, which
  would cut a record, so these tools read the file themselves. They are held to the same approvals.
- A result is used only from a run of the fleet's workflow file that an app started by a dispatch on the default branch, and only when the file at that commit is the
  fleet's letter for letter. A changed file could leave anything.
- **Thanos's result** is written to the portal only where the portal still has the record the job started from. So an old result, or one of a run with
  made-up records, changes nothing. A job that worked in another cloud account than the recorded one is not used either. He starts no second job while one runs, and a start first writes what an unread job left.
- **Tessa's result** counts only when the job was asked for the same checks of the same pull request and commit, the story as it is on GitHub now, and the address where the version is
  deployed now. A version that a CI/CD job deployed is found by Thanos's own status on the commit. When nothing was tested, it is no result.
- A deploy does not wait in the job for the test environment, because its cloud access ends after an hour. It answers that another version is being tested,
  and Thanos starts it again later.
- Each agent's GitHub App needs **Actions (write)** to start a job. An app that exists already gets it only when the person who
  manages the app adds it and an owner of the organization accepts.

## Still to do

- `preview sync` as a job: the command asks GitHub which pull requests are open, and the job has no access of Thanos's to ask with. He names each pull request
  instead (`preview-up`, `preview-down`), and `preview-sweep` removes the ones past their age.
- On Google Cloud pull requests are built only while previews are on
  ([thanos-environments.md](thanos-environments.md), section 4a). Without previews Tessa can test only what is merged.
- Terraform downloads its Google provider by version range, not pinned to one build. Terraform checks its publisher's signature.
- Entries of a product whose repository changed stay in the policy until an admin removes them.
