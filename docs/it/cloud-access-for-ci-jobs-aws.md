# Let Thanos's GitHub jobs into an AWS account

**For:** someone who may change IAM in the AWS account. **Once per account.** About ten minutes.
**State:** a draft. Not checked against the AWS and GitHub documentation yet, and not tried in a real account. Do not use it yet. The design is in
[agent-ci-jobs.md](../agent-ci-jobs.md).

What it does: a GitHub job gets access for one hour by showing who it is. No key is made or stored.

You need: the account number, the region, and the repository as `owner/name` with its default branch.

## 1. Tell AWS to accept GitHub's word

IAM, Identity providers, **Add provider**:

- Type: OpenID Connect
- Provider URL: `https://token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`

When it is in the list already, someone did this step before. Leave it.

## 2. Make the role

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
      "token.actions.githubusercontent.com:sub": "repo:<OWNER/NAME>:ref:refs/heads/<BRANCH>"
    } }
  }]
}
```

Keep `StringEquals` and both lines. Without the `sub` line every repository on GitHub could use the role.

- **Permissions:** the same policies as the role that Thanos uses now. It makes and removes the database, the network, the load
  balancer, the containers, their roles and the CI/CD job.
- **Name:** `bcl-fleet-jobs`. **Maximum session duration:** 1 hour.

## 3. Protect the branch

Any workflow merged to that branch can use the role, not only the fleet's. On GitHub, Settings, Rules: the branch needs a pull
request with an approval before a merge, and nobody may push to it directly.

## 4. Check it

1. IAM, Roles, `bcl-fleet-jobs`, **Trust relationships**: `sub` names your repository and branch exactly, with no `*`.
2. After the first job: CloudTrail, Event history, event name `AssumeRoleWithWebIdentity`. The user name is
   `repo:<OWNER/NAME>:ref:refs/heads/<BRANCH>`. Any other name there means that the trust is too wide.

**To stop it at once:** delete the role. Running jobs keep their access for at most an hour.
