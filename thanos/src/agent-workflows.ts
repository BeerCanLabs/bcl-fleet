// The two small workflow files the fleet puts in a product's repository, so that Tessa and Thanos can run their tools there
// when they run on a factory (docs/agent-ci-jobs.md). They are the same for every product: each only calls the fleet's own
// workflow at a tag. GitHub tells the cloud which workflow a job runs, so the cloud can let in the fleet's and no other.

/** The files. Flo's onboard-product skill holds a copy of each (skills/onboard-product/fleet_workflows.py), compared by a test. */
export const WORKFLOWS = { tessa: '.github/workflows/fleet-tessa.yml', thanos: '.github/workflows/fleet-thanos.yml' } as const;
/** The tag products call. The fleet moves it with a release, so products and clouds need no change; a rule protects it. */
export const JOBS_TAG = 'ci-jobs-v1';
const FLEET = 'BeerCanLabs/bcl-fleet';
const called = (which: keyof typeof WORKFLOWS) => `${FLEET}/.github/workflows/${which}-job.yml`;

export function agentWorkflow(which: keyof typeof WORKFLOWS): string {
  const name = which === 'tessa' ? 'Tessa' : 'Thanos';
  return `# Started by ${name} on the Agent Factory. The fleet wrote this file; what it does is in the workflow it calls
# (https://github.com/${FLEET}, docs/agent-ci-jobs.md). It runs none of this repository's code.
name: Fleet ${name}
on:
  workflow_dispatch:
    inputs:
      request:
        description: What to do, as JSON. ${name} fills it in.
        required: true
        type: string
permissions: {}
${which === 'thanos' ? `# His jobs run one at a time, and a run that somebody else starts does not take their place.
concurrency:
  group: fleet-thanos-\${{ github.actor_id }}
  cancel-in-progress: false
` : ''}jobs:
  fleet:
    permissions:
      contents: read${which === 'thanos' ? '\n      id-token: write' : ''}
    uses: ${called(which)}@${JOBS_TAG}
`;
}

/** What goes into the agent's policy on the factory: exact values, one entry for a product. */
export function ciJobs(repository: string, branch: string): Record<keyof typeof WORKFLOWS, { repository: string; workflow: string; ref: string }> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch)) throw new Error('a CI job needs a repository and a branch');
  const of = (which: keyof typeof WORKFLOWS) => ({ repository, workflow: WORKFLOWS[which].split('/').at(-1)!, ref: branch });
  return { tessa: of('tessa'), thanos: of('thanos') };
}

/**
 * Who may take the one role of an AWS account: the fleet's Thanos workflow at its tag, called from a repository of this
 * organization, in a run that this Thanos started. Any other workflow, and any other person or app, is refused by AWS.
 * The ids are numbers, because a name can be given up and taken by somebody else.
 */
export function awsJobTrust(account: string, organizationId: string, thanosBotId: string): object {
  for (const [v, re, what] of [[account, /^[0-9]{12}$/, 'the AWS account'], [organizationId, /^[0-9]{1,20}$/, 'the id of the GitHub organization'], [thanosBotId, /^[0-9]{1,20}$/, "the id of Thanos's GitHub account"]] as const) {
    if (!re.test(v)) throw new Error(`${what} is not a number of that kind`);
  }
  const claim = (name: string) => `token.actions.githubusercontent.com:${name}`;
  return {
    Version: '2012-10-17',
    Statement: [{
      Effect: 'Allow', Action: 'sts:AssumeRoleWithWebIdentity',
      Principal: { Federated: `arn:aws:iam::${account}:oidc-provider/token.actions.githubusercontent.com` },
      Condition: { StringEquals: {
        [claim('aud')]: 'sts.amazonaws.com', [claim('job_workflow_ref')]: `${called('thanos')}@refs/tags/${JOBS_TAG}`,
        [claim('repository_owner_id')]: organizationId, [claim('actor_id')]: thanosBotId,
      } },
    }],
  };
}

/**
 * The same test for Google Cloud: what the one provider of a project lets in (docs/it/cloud-access-for-ci-jobs-gcp.md). It stands on the
 * provider, so a token of any other workflow, organization or person is refused before it becomes an identity there.
 */
export function gcpJobCondition(organizationId: string, thanosBotId: string): string {
  if (![organizationId, thanosBotId].every((v) => /^[0-9]{1,20}$/.test(v))) throw new Error("the ids of the GitHub organization and of Thanos's GitHub account are numbers");
  return `assertion.job_workflow_ref == '${called('thanos')}@refs/tags/${JOBS_TAG}' && assertion.repository_owner_id == '${organizationId}' && assertion.actor_id == '${thanosBotId}'`;
}
