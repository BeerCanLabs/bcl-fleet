# Tessa's and Thanos's commands as CI jobs

**State: built and tested with stand-ins; not used yet.** Nothing here ran on GitHub, in a cloud or on a running factory. Before the first use:

1. The owner of this repository creates the tag `ci-jobs-v1` and a ruleset that lets only them create, move or delete `ci-jobs-*`.
2. The factory can start CI jobs (agent-factory pull request 1456).
3. Tessa's and Thanos's GitHub Apps have **Actions (write)**, and an owner of the organization accepted it.
4. For deploys, the [role in AWS](it/cloud-access-for-ci-jobs-aws.md).

## Why

On a factory the agents share a runtime with no shell, no browser and no cloud tools, so `node thanos/cli.ts …` and Tessa's
browser and load checks cannot run there. The product's own GitHub Actions can run them. The agent starts a job, waits for it and
reads what it leaves, through the factory's CI connector. Outside a factory the commands stay as they are.

A product whose CI is not GitHub Actions is **not supported** for this yet. Neither are deploys to Google Cloud.

## The two workflows

Each product gets two small files, `fleet-tessa.yml` and `fleet-thanos.yml`, the same for every product (`agentWorkflow` in
`thanos/src/agent-workflows.ts`). A file only calls the fleet's own workflow, `.github/workflows/tessa-job.yml` or `thanos-job.yml` in this repository, at the tag `ci-jobs-v1`.

| | Tessa | Thanos |
|---|---|---|
| Runs | Browser checks with the database check, or with the load checks | One command of `thanos/cli.ts` from a fixed list |
| Cloud access | None | A role for one hour, through GitHub's own identity token; no key is stored |
| GitHub access | Read the repository | Read the repository, and ask for the identity token |
| Leaves | `result.json` with the qa-result and the comment, screenshots and logs | `result.json` with what the command said and the records after it |

- **One input, `request`, as JSON.** It is checked before anything runs: a fixed list of actions, only the fields that action takes,
  strict forms for each. It goes to the program as an environment variable and from there as separate arguments. It is never part
  of a shell command.
- **The fleet's code only.** The product's repository is not checked out, so nothing in a pull request runs here. Node, Terraform and
  the actions are pinned.
- **Only the file on the default branch runs.** On the factory only the agent can start it. On GitHub anyone who may write to the
  repository can press the button too; a job of theirs gets no cloud access, because the cloud checks who started it.
- **The account and the region** come from the environment record in the request, and the role has the same name in every account.
- **One job of each kind at a time,** and a new one does not stop the one that runs.
- **The tag moves with a fleet release,** so products and clouds need no change for one. Whoever can move it decides what runs with the
  cloud access of every adopter. Before the first use a ruleset on this repository must let only its owner create or move `ci-jobs-*`.
- An organization that allows only chosen actions has to allow `BeerCanLabs/bcl-fleet` and `actions/*`.

## How the files get into a repository

- **A repository Flo makes** gets them with its first commits, before its default branch is protected.
- **Any other** gets one pull request with them, from a branch of its own, which a person merges. Flo opens it when a product is added and at each go
  on a map, so products from before an upgrade get it too. She does not open again what a person closed.
- When the text of the files changes, the next look opens a new pull request. The fleet's own workflow changes without one.

## The records

The job cannot ask the portal. The agent reads the records there, sends them in the request, and writes the returned ones back. So the
job believes what the agent sends, including the answer to "Let Thanos create and deploy". This is the same trust as in a run of
the commands by the agent itself. What limits it is outside: the role decides the cloud account and what may be done there.
The result is written before the command starts and again after it, and the records are added even when the job was stopped, so
an interrupted `apply` is not lost.

## What the cloud must have

One role for each cloud account, made once ([AWS steps](it/cloud-access-for-ci-jobs-aws.md)). Adding a product needs nothing there. The
role lets in a job only when all of these are true, and GitHub signs each of them:

| Claim | Must be |
|---|---|
| `job_workflow_ref` | the fleet's `thanos-job.yml` at its tag. A workflow of the product, merged or not, is refused |
| `repository_owner_id` | the company's GitHub organization, by its number |
| `actor_id` | this company's Thanos, by the number of his GitHub App's account |

- AWS lists these as condition keys, and since May 12, 2026 takes `job_workflow_ref` instead of `sub`
  ([keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html),
  [history](https://docs.aws.amazon.com/IAM/latest/UserGuide/document-history.html)). The template of `sub` in a repository is not changed, so
  other cloud roles of a product go on working. `sub` is not used at all: its form differs for repositories made after July 15, 2026.
- Google Cloud can map any claim of the token and test it
  ([guide](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)). The steps for it are not written yet.
- These statements come from search results of those pages, which could not be opened from where this was written. Read them again before
  the first real setup.
- An hour is the limit of the access. An `apply` that takes longer fails and is run again.

## Approval on the factory

An admin's policy lists each job by exact repository, workflow and branch (`ciJobs`). That is how the factory's permission works. The
fleet adds no step of its own (decided by the owner, December 28, 2026): when the person who adds the product may set policy, the
fleet writes the entries as part of adding it. Otherwise setup shows an admin the exact values, and one button writes them for every product
([guided-setup.md](guided-setup.md#setup-shows-whether-tessa-and-thanos-may-start-their-ci-jobs)). No deploy asks for approval.

## The agents' tools

`thanos_start` and `thanos_result` (`skills/cloud-deploy/thanos_jobs.py`), `tessa_start` and `tessa_result` (`skills/qa/tessa_jobs.py`).

- The records go from the portal into the request and from the result to the portal in code, never through the model. So does the
  story, which is read from GitHub. The factory's own `github-actions` skill shows at most 12,000 characters of an output file, which
  would cut a record, so these tools read the file themselves. They are held to the same approvals.
- A result is used only from a run of the fleet's workflow file, on the default branch, started by hand. Any other run could leave
  anything. It must be about the same product and environment.
- Thanos starts no second job while one runs, and an older result is not written over a newer one.
- Each agent's GitHub App needs **Actions (write)** to start a job. An app that exists already gets it only when the person who
  manages the app adds it and an owner of the organization accepts.

## Still to do

The steps and the values for Google Cloud.
