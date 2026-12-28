# Let Thanos's GitHub jobs into an AWS account

**For:** someone who may change IAM in the AWS account. **Once per account;** a new product needs nothing here.
**State:** a draft. Not tried in a real account yet; the claims are from search results of the official pages. The design is in [agent-ci-jobs.md](../agent-ci-jobs.md).

A GitHub job gets access for one hour by showing who it is. No key is made or stored.

## 1. Get two numbers from GitHub

Open these addresses in a browser and note the `id` in each. Put in your own names:

- Your organization: `https://api.github.com/orgs/<ORGANIZATION>`
- Your Thanos: `https://api.github.com/users/<THANOS-APP>%5Bbot%5D`, where `<THANOS-APP>` is the last part of his GitHub App's address

## 2. Tell AWS to accept GitHub's word

IAM, Identity providers, **Add provider**: type OpenID Connect, URL `https://token.actions.githubusercontent.com`, audience
`sts.amazonaws.com`. When it is in the list already, leave it.

## 3. Make the role

IAM, Roles, **Create role**, **Custom trust policy**. Paste this and change the three marked values:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Principal": { "Federated": "arn:aws:iam::<ACCOUNT>:oidc-provider/token.actions.githubusercontent.com" },
    "Condition": { "StringEquals": {
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:job_workflow_ref": "BeerCanLabs/bcl-fleet/.github/workflows/thanos-job.yml@refs/tags/ci-jobs-v1",
      "token.actions.githubusercontent.com:repository_owner_id": "<ORGANIZATION ID>",
      "token.actions.githubusercontent.com:actor_id": "<THANOS ID>"
    } }
  }]
}
```

Keep all four lines and `StringEquals`. Each one keeps somebody out.

If AWS refuses the policy because it does not test `sub`, add this beside `StringEquals`, with your organization's name and number:

```text
"StringLike": { "token.actions.githubusercontent.com:sub": ["repo:<ORGANIZATION>/*", "repo:<ORGANIZATION>@<ORGANIZATION ID>/*"] }
```

- **Permissions:** the same policies as the role that Thanos uses now.
- **Name:** exactly `bcl-fleet-jobs`; the fleet looks for this name. **Maximum session duration:** 1 hour.

## 4. Check it

1. IAM, Roles, `bcl-fleet-jobs`, **Trust relationships**: the four conditions, and no `*` in them.
2. Let Thanos start one `check` for a product. In the job's log on GitHub, step "AWS access for one hour", compare **GitHub's claims about this job** with the
   four values. When AWS refuses, the differing one is the reason. Not confirmed yet: that `actor_id` is the number from step 1, and the form
   of `job_workflow_ref` for a tag. Correct the role only to a value that is as exact; never remove a condition or put `*` in it.
3. After the first job that got in: CloudTrail, Event history, event name `AssumeRoleWithWebIdentity`. Each one names one of your repositories.

**To stop it at once:** delete the role. A job that runs keeps its access for at most an hour.
