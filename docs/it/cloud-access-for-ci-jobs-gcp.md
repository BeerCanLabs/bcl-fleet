# Let Thanos's GitHub jobs into a Google Cloud project

**For:** an owner of the Google Cloud project. **Once per project;** only step 5 is for each product.
**State:** a draft. **Not tried in a real project yet.** The commands were checked against the help of gcloud 594, not run. The design is in
[agent-ci-jobs.md](../agent-ci-jobs.md); what could not be checked is at the end.

A GitHub job gets access for one hour by showing who it is. No key is made or stored.

**Use a project for the products only, not the factory's.** Thanos creates service accounts and acts as them, so in a project that holds the factory he
could act as the factory.

## 1. Fill in three values

```sh
PROJECT=<project id>
ORG_ID=<number of your GitHub organization>     # the id in https://api.github.com/orgs/<ORGANIZATION>
THANOS_ID=<number of your Thanos on GitHub>     # the id in https://api.github.com/users/<THANOS-APP>%5Bbot%5D
NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)'); echo "$NUMBER"
```

`<THANOS-APP>` is the last part of his GitHub App's address. The number of the project goes into the Product Portal: Thanos's environment of a
product, "Google Cloud project number".

## 2. Turn on what is needed

```sh
gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com cloudresourcemanager.googleapis.com \
  serviceusage.googleapis.com cloudbuild.googleapis.com compute.googleapis.com --project "$PROJECT"
gcloud compute networks describe default --project "$PROJECT" --format='value(name)'   # must say: default
```

## 3. Tell Google to accept GitHub's word

```sh
gcloud iam workload-identity-pools create bcl-fleet-jobs --location global --project "$PROJECT"
gcloud iam workload-identity-pools providers create-oidc github --location global --workload-identity-pool bcl-fleet-jobs --project "$PROJECT" \
  --issuer-uri https://token.actions.githubusercontent.com --attribute-mapping 'google.subject=assertion.actor_id' \
  --attribute-condition "assertion.job_workflow_ref == 'BeerCanLabs/bcl-fleet/.github/workflows/thanos-job.yml@refs/tags/ci-jobs-v1' && assertion.repository_owner_id == '$ORG_ID' && assertion.actor_id == '$THANOS_ID'"
```

Keep all three tests in the condition; each one keeps somebody out. Add no other provider to this pool.

## 4. Make the account the jobs work as

```sh
SA="bcl-fleet-jobs@$PROJECT.iam.gserviceaccount.com"
gcloud iam service-accounts create bcl-fleet-jobs --display-name "BCL Fleet jobs" --project "$PROJECT"
gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" --role roles/iam.workloadIdentityUser \
  --member "principal://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/bcl-fleet-jobs/subject/$THANOS_ID"
for ROLE in artifactregistry.admin cloudbuild.builds.editor cloudsql.admin compute.networkAdmin iam.serviceAccountAdmin iam.serviceAccountUser \
  run.admin secretmanager.admin serviceusage.serviceUsageAdmin storage.admin vpcaccess.admin; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "roles/$ROLE" --condition=None --format=none
done
cat > only-two-roles.yaml <<'YAML'
title: only-two-roles
expression: api.getAttribute('iam.googleapis.com/modifiedGrantsByRole', []).hasOnly(['roles/cloudsql.client', 'roles/logging.logWriter'])
YAML
gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role roles/resourcemanager.projectIamAdmin \
  --condition-from-file only-two-roles.yaml --format=none
```

The names `bcl-fleet-jobs` and `github` are fixed; the fleet looks for them. The last command lets Thanos give an app access to its
database and a build its log, and no other role on the project. An organization that allows no public services (domain restricted sharing) has to except this
project, because a product's website is public.

## 5. For each product: connect its repository to Cloud Build

In the Google Cloud console: Cloud Build, Triggers, region **global**, **Connect repository**, GitHub (Cloud Build GitHub App), choose the repository, and
make no trigger. It needs an admin of the repository. Without it Thanos's `cicd-create` says that the repository must be connected.

## 6. Check it

1. `gcloud iam workload-identity-pools providers describe github --location global --workload-identity-pool bcl-fleet-jobs --project "$PROJECT"`: state
   ACTIVE, and the three tests in `attributeCondition`.
2. Let Thanos start one `check` for a product. In the job's log on GitHub, step "Google Cloud access for one hour", compare **GitHub's claims about this
   job** with the condition. When Google refuses, the log says why. Correct a value only to one that is as exact; never remove a test.
3. After it: IAM & Admin, Audit logs. The account `bcl-fleet-jobs` is used only at the times of Thanos's jobs.

**To stop it at once:** `gcloud iam service-accounts disable "$SA" --project "$PROJECT"`. A job that runs may keep its access for up to an hour.

## What could not be checked

Google's pages could not be opened from where this was written. Search results of them say: a project number is needed, not the ID; `google.subject` has at
most 127 characters; GitHub needs a condition; an access token lasts one hour; limits on granting roles work as in step 4; and a repository is connected
in the console. Not confirmed by them:

- that these roles are enough. They were chosen from what Thanos's Terraform and commands create. A missing one shows as "permission denied" with its name in the job's output
- the value of `actor_id` when an app starts a job, and the form of `job_workflow_ref` for a tag
- that GitHub's machines have `gcloud`. The job prints its version, and stops when it is missing
