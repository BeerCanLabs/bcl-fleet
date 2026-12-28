# Tessa's and Thanos's commands as CI jobs

**State: being built.** The two workflows and what they run are here, with tests. Nothing puts them in a product's repository yet,
no agent starts them, and nothing here ran on GitHub or in a cloud.

## Why

On a factory the agents share a runtime with no shell, no browser and no cloud tools, so `node thanos/cli.ts …` and Tessa's
browser and load checks cannot run there. The product's own GitHub Actions can run them. The agent starts a job, waits for it and
reads what it leaves, through the factory's CI connector. Outside a factory the commands stay as they are.

A product whose CI is not GitHub Actions is **not supported** for this yet.

## The two workflows

| | `fleet-tessa.yml` | `fleet-thanos.yml` |
|---|---|---|
| Runs | Browser checks with the database check, or with the load checks | One command of `thanos/cli.ts` from a fixed list |
| Cloud access | None | A role for one hour, through GitHub's own identity token; no key is stored |
| GitHub access | Read the repository | Read the repository, and ask for the identity token |
| Leaves | `result.json` with the qa-result and the comment, screenshots and logs | `result.json` with what the command said and the records after it |

- **One input, `request`, as JSON.** It is checked before anything runs: a fixed list of actions, only the fields that action takes,
  strict forms for each. It goes to the program as an environment variable and from there as separate arguments. It is never part
  of a shell command.
- **The fleet's code only,** at the commit written into the file. The product's repository is not checked out, so nothing in a pull
  request runs here. Node, Terraform and the actions are pinned.
- **Who may start it:** the agent's own GitHub App, and only the file on the default branch. Both names are written into the file. A
  repository variable would not do, because more people can change one.
- **One Thanos job at a time,** and a new one does not stop the one that runs.

## The records

The job cannot ask the portal. The agent reads the records there, sends them in the request, and writes the returned ones back. So the
job believes what the agent sends, including the answer to "Let Thanos create and deploy". This is the same trust as in a run of
the commands by the agent itself. What limits it is outside: the role decides the cloud account and what may be done there.
The result is written before the command starts and again after it, and the records are added even when the job was stopped, so
an interrupted `apply` is not lost.

## What the cloud must have

- **AWS:** GitHub's identity provider in the account, and a role that trusts `repo:<owner>/<repo>:ref:refs/heads/<branch>`
  (`awsJobTrust` in `thanos/src/agent-workflows.ts`). AWS cannot be told which workflow file, so any workflow merged to that branch
  could take the role too. A merge there can already deploy, so protect the branch.
- **Google Cloud:** a workload identity provider for GitHub, and a service account it may use.
- An hour is the limit of the access. An `apply` that takes longer fails and is run again.

## Approval on the factory

An admin's policy lists each job by exact repository, workflow and branch (`ciJobs`). That is how the factory's permission works. The
fleet adds no step of its own (decided by the owner, December 28, 2026): when the person who adds the product may set policy, the
fleet writes the entries as part of adding it. Otherwise setup shows an admin the exact values once. No deploy asks for approval.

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

1. Put the workflows into the repository when a product is added, and keep them up to date.
2. Where the cloud role for the job is recorded, and the exact steps for the one-time setup in a cloud account.
3. Writing the `ciJobs` entries when a product is added (`changePolicy` and `allowCiJob` in `access/agent-policy.ts` do the change),
   and the setup item that is ready only when they are there.
