# Let Thanos's GitHub jobs into an AWS account

**For:** someone who may change IAM in the AWS account. **Once per account;** a new product needs nothing here.
**State:** a draft. Not tried in a real account yet; the claims are from search results of the official pages. The design is in [agent-ci-jobs.md](../agent-ci-jobs.md).

A GitHub job gets access for one hour by showing who it is. No key is made or stored.

## 1. Get two numbers from GitHub

Open these addresses in a browser and note the `id` in each. Put in your own names:

- Your organization: `https://api.github.com/orgs/<ORGANIZATION>`
- Your Thanos: `https://api.github.com/users/<THANOS-APP>%5Bbot%5D`, where `<THANOS-APP>` is the last part of his GitHub App's address

## 2. Create the access

[aws-access.yaml](aws-access.yaml) makes everything in one stack:

- the role `bcl-fleet-jobs`, which only your Thanos's GitHub jobs can use, one hour at a time
- the limit `bcl-fleet-boundary`: the most that any role made by Thanos can ever do. AWS refuses him a role without it, so he
  cannot give himself or anybody more access than this file does
- AWS's trust in GitHub's word, when the account does not have it yet

**Best is an AWS account that holds nothing but the fleet's products.** In an account with other systems, the names keep him apart from
them: he may change what is called `bcl-...` and the networks he tagged himself. Then do these two things as well:

- **Look for roles that already have such a name.** He could hand one of them to a build or a container. This lists the ones without
  the limit; it should print nothing, or only roles that Thanos made earlier:

  ```bash
  for r in $(aws iam list-roles --query "Roles[?starts_with(RoleName, 'bcl-')].RoleName" --output text); do
    aws iam get-role --role-name "$r" --query "Role.PermissionsBoundary" --output text | grep -q bcl-fleet-boundary || [ "$r" = bcl-fleet-jobs ] || echo "$r"
  done
  ```

- **Name every subnet of the other systems' networks** in `ProtectedSubnets`, so that he can start no container or load balancer in
  them, and update the stack when they get a new one. Not tried in a real account yet: check once, with a temporary role that has the same allow and deny statements, that
  `aws ecs create-service` and `aws elbv2 create-load-balancer` in such a subnet are refused with an explicit deny.

Look whether **IAM, Identity providers** lists `token.actions.githubusercontent.com`. When it does, say `no` in the last line.
Then, with your own values and in the region of your products:

```bash
aws cloudformation deploy --stack-name fleet-thanos-access --template-file docs/it/aws-access.yaml \
  --capabilities CAPABILITY_NAMED_IAM --parameter-overrides \
  OrganizationName=<ORGANIZATION> OrganizationId=<ORGANIZATION ID> ThanosId=<THANOS ID> \
  ProtectedSubnets=<SUBNET>,<SUBNET> CreateProvider=yes
```

Leave out `ProtectedSubnets` in an account of its own. Or in the console: CloudFormation, **Create stack**, upload the file. Also:

- **Own domains:** add `HostedZoneId=<ZONE>` when environments get their own domain name. He can change every record in that zone, so
  give him a zone of its own, such as `test.example.com`.
- **Secrets for the CI/CD job** (Thanos's GitHub App key and the secret that wakes him) need a name that starts with `bcl-`.
- **What stays after a destroy:** the old ECS task definitions. AWS cannot limit their removal to his own, so he may not remove any.

**An account that Thanos works in already:**

1. Have him remove all previews. Then delete a `bcl-fleet-jobs` role that was made by hand, and create the stack.
2. Give the limit to each role the list above still shows and that Thanos made, never to `bcl-fleet-jobs` itself. Without it he can no longer
   change their environments: `aws iam put-role-permissions-boundary --role-name <ROLE> --permissions-boundary arn:aws:iam::<ACCOUNT>:policy/bcl-fleet-boundary`
3. Have him run `apply` and `cicd-create` for each environment once, also before removing one: an environment from before cannot be
   removed until then.

## 3. What each condition keeps out

The role checks four things about a job, all exactly: it is for AWS, it is Thanos's job file at the tag `ci-jobs-v1`, it runs in your
organization, and Thanos started it. Never remove one and never put `*` in it.

## 4. Check it

1. IAM, Roles, `bcl-fleet-jobs`, **Trust relationships**: the four conditions under `StringEquals`, with your numbers.
2. Let Thanos start one `check` for a product. In the job's log on GitHub, step "AWS access for one hour", compare **GitHub's claims about this job** with the
   four values. When AWS refuses, the differing one is the reason. Not confirmed yet: that `actor_id` is the number from step 1, and the form
   of `job_workflow_ref` for a tag. Correct the role only to a value that is as exact; never remove a condition or put `*` in it.
3. After the first job that got in: CloudTrail, Event history, event name `AssumeRoleWithWebIdentity`. Each one names one of your repositories.

**To stop it at once:** delete the role or the stack. A job that runs keeps its access for at most an hour.
