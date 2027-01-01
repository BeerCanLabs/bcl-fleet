# Let Thanos's GitHub jobs into a Google Cloud project

**For:** an owner of the Google Cloud project. **Once per project;** a new product needs nothing here.
**State:** a draft. **Not tried in a real project yet.** The commands were checked against the help of gcloud 594, not run. The design is in
[agent-ci-jobs.md](../agent-ci-jobs.md); what could not be checked is at the end.

A GitHub job gets access for one hour by showing who it is. No key is made or stored.

## 1. A project for the products, and three values

**Not the factory's project.** Thanos creates service accounts and acts as them, so in the factory's project he could act as the factory.

```sh
PROJECT=<a new project id>
gcloud projects create "$PROJECT" --name "Products"                              # add --organization or --folder when you use them
gcloud billing projects link "$PROJECT" --billing-account <BILLING ACCOUNT ID>    # gcloud billing accounts list
ORG_ID=<number of your GitHub organization>     # the id in https://api.github.com/orgs/<ORGANIZATION>
THANOS_ID=<number of your Thanos on GitHub>     # the id in https://api.github.com/users/<THANOS-APP>%5Bbot%5D
NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)'); echo "$NUMBER"
```

`<THANOS-APP>` is the last part of his GitHub App's address. The number of the project goes into the Product Portal: Thanos's environment of a
product, "Google Cloud project number".

## 2. Turn on what is needed

```sh
gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com cloudresourcemanager.googleapis.com \
  serviceusage.googleapis.com cloudbuild.googleapis.com compute.googleapis.com servicenetworking.googleapis.com vpcaccess.googleapis.com \
  sqladmin.googleapis.com secretmanager.googleapis.com artifactregistry.googleapis.com run.googleapis.com storage.googleapis.com --project "$PROJECT"
gcloud compute networks describe default --project "$PROJECT" --format='value(name)'   # must say: default
gcloud compute addresses create bcl-fleet-services --global --purpose VPC_PEERING --prefix-length 16 --network default --project "$PROJECT"
gcloud services vpc-peerings connect --service servicenetworking.googleapis.com --ranges bcl-fleet-services --network default --project "$PROJECT"
gcloud projects remove-iam-policy-binding "$PROJECT" --role roles/editor --format=none \
  --member "serviceAccount:$NUMBER-compute@developer.gserviceaccount.com"               # an error that there is none is fine
```

The two network commands make the one private connection through which every product of the project reaches its database. (In a project
whose first product made that connection before this page existed, remove that product last: the others use it.) The last one takes
Google's default account its wide rights, because Thanos can act as any account of the project.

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

The names `bcl-fleet-jobs` and `github` are fixed; the fleet looks for them. The last command lets Thanos himself give
only two roles on the project: an app access to its database, and a build its log. It is no wall around him: he can act as any other account of the project,
so keep accounts with more rights out of it. An organization that allows no public services (domain restricted sharing) has to except this
project, because a product's website is public.

## 5. Connect the GitHub organization to Cloud Build

```sh
REGION=<the region of your products, such as us-central1>
gcloud projects add-iam-policy-binding "$PROJECT" --role roles/secretmanager.admin --condition=None --format=none \
  --member "serviceAccount:service-$NUMBER@gcp-sa-cloudbuild.iam.gserviceaccount.com"
gcloud builds connections create github bcl-fleet --region "$REGION" --project "$PROJECT"     # open the address it prints and authorize
gcloud builds connections describe bcl-fleet --region "$REGION" --project "$PROJECT"          # open the second address and install the app
gcloud builds connections add-iam-policy-binding bcl-fleet --region "$REGION" --project "$PROJECT" \
  --member "serviceAccount:$SA" --role roles/cloudbuild.connectionAdmin
```

Authorize with a GitHub account of the team, not of one person, that may administer the organization's repositories. Install the app for **all repositories**, or only for the products'
repositories. With all, Thanos's jobs can link and build any repository of the organization, and perhaps read its code. With chosen ones they reach
no others, but somebody adds each new product's repository to the app, and until then Thanos cannot deploy it. Choose all when new products should need nobody. Run `describe` again: it must say `COMPLETE`. From then on Thanos links each
product's repository himself. Do this once for each region the products use. The name `bcl-fleet` is fixed.

## 6. Check it

1. `gcloud iam workload-identity-pools providers describe github --location global --workload-identity-pool bcl-fleet-jobs --project "$PROJECT"`: state
   ACTIVE, and the three tests in `attributeCondition`.
2. Let Thanos start one `check` for a product. In the job's log on GitHub, step "Google Cloud access for one hour", compare **GitHub's claims about this
   job** with the condition. When Google refuses, the log says why. Correct a value only to one that is as exact; never remove a test.
3. After it: IAM & Admin, Audit logs. The account `bcl-fleet-jobs` is used only at the times of Thanos's jobs.

**To stop it at once:** `gcloud iam service-accounts disable "$SA" --project "$PROJECT"`. A job that runs may keep its access for up to an hour.

## What could not be checked

Google's pages could not be opened from where this was written. Search results of them say: a project number is needed, not the ID; `google.subject` has at
most 127 characters; GitHub needs a condition; an access token lasts one hour; limits on granting roles work as in step 4; and one connection
serves many repositories, each linked by a command. Not confirmed by them:

- that these roles are enough. They were chosen from what Thanos's Terraform and commands create. A missing one shows as "permission denied" with its name in the job's output
- that Google refuses a second private connection in a network, which is why there is one for all
- the value of `actor_id` when an app starts a job, and the form of `job_workflow_ref` for a tag
- whether the role on the connection also lets the jobs read the code of repositories the app reaches
- that the role on the connection alone is enough to link a repository, and that a trigger for every branch but one builds a push of the fleet's
  apps at once, shows its check on the pull request, and builds nothing when a branch is deleted
- that Cloud Build's own account needs the role in step 5, which it uses to keep the connection's token
- that GitHub's machines have `gcloud`. The job prints its version, and stops when it is missing
