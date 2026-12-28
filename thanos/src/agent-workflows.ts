// The two small workflow files the fleet puts in a product's repository, so that Tessa and Thanos can run their tools there
// when they run on a factory (docs/agent-ci-jobs.md). Each calls the fleet's own workflow at a tag; everything that is done is
// there. GitHub tells the cloud which workflow a job runs, so the cloud can let in the fleet's and no other.

export type JobSignIn =
  | { cloud: 'aws'; roleArn: string; region: string }
  | { cloud: 'gcp'; provider: string; serviceAccount: string; project: string };
export interface WorkflowOptions { tessaApp: string; thanosApp: string; signIn: JobSignIn }

export const WORKFLOWS = { tessa: '.github/workflows/fleet-tessa.yml', thanos: '.github/workflows/fleet-thanos.yml' } as const;
/** The tag products call. The fleet moves it with a release, so products and clouds need no change; a rule protects it. */
export const JOBS_TAG = 'ci-jobs-v1';
const FLEET = 'BeerCanLabs/bcl-fleet';
export const calledWorkflow = (which: keyof typeof WORKFLOWS) => `${FLEET}/.github/workflows/${which}-job.yml@refs/tags/${JOBS_TAG}`;

const must = (v: string, re: RegExp, what: string): string => {
  if (typeof v !== 'string' || !re.test(v)) throw new Error(`${what} is not usable in a workflow`);
  return v;
};

function signIn(s: JobSignIn): string[] {
  if (s.cloud === 'aws') {
    return [
      `aws_role: ${must(s.roleArn, /^arn:aws(-[a-z-]+)?:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,200}$/, 'the AWS role')}`,
      `aws_region: ${must(s.region, /^[a-z]{2}(-[a-z]+)+-[0-9]$/, 'the AWS region')}`,
    ];
  }
  return [
    `google_provider: ${must(s.provider, /^projects\/[0-9]{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/, 'the Google Cloud identity provider')}`,
    `google_account: ${must(s.serviceAccount, /^[a-z0-9-]{1,60}@[a-z0-9.-]{1,80}\.iam\.gserviceaccount\.com$/, 'the Google Cloud service account')}`,
    `google_project: ${must(s.project, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'the Google Cloud project')}`,
  ];
}

export function agentWorkflow(which: keyof typeof WORKFLOWS, o: WorkflowOptions): string {
  const app = must(which === 'tessa' ? o.tessaApp : o.thanosApp, /^[a-z0-9][a-z0-9-]{0,60}$/, 'the name of the GitHub App');
  const name = which === 'tessa' ? 'Tessa' : 'Thanos';
  const inputs = [`app: ${app}`, ...(which === 'thanos' ? signIn(o.signIn) : [])];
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
# One at a time, and never stopped by the next.
concurrency:
  group: fleet-${which}
  cancel-in-progress: false
jobs:
  fleet:
    permissions:
      contents: read${which === 'thanos' ? '\n      id-token: write' : ''}
    uses: ${calledWorkflow(which).replace('refs/tags/', '')}
    with:
      request: \${{ inputs.request }}
${inputs.map((i) => `      ${i}`).join('\n')}
`;
}

/** What goes into the agent's policy on the factory: exact values, one entry for a product. */
export function ciJobs(repository: string, branch: string): Record<keyof typeof WORKFLOWS, { repository: string; workflow: string; ref: string }> {
  must(repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'the repository');
  must(branch, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, 'the branch');
  const of = (which: keyof typeof WORKFLOWS) => ({ repository, workflow: WORKFLOWS[which].split('/').at(-1)!, ref: branch });
  return { tessa: of('tessa'), thanos: of('thanos') };
}

/**
 * Who may take the one role of an AWS account: the fleet's Thanos workflow at its tag, called from a repository of this
 * organization, in a run that this Thanos started. Any other workflow, and any other person or app, is refused by AWS.
 * The ids are numbers, because a name can be given up and taken by somebody else.
 */
export function awsJobTrust(account: string, organizationId: string, thanosBotId: string): object {
  must(account, /^[0-9]{12}$/, 'the AWS account');
  must(organizationId, /^[0-9]{1,20}$/, 'the id of the GitHub organization');
  must(thanosBotId, /^[0-9]{1,20}$/, "the id of Thanos's GitHub account");
  const claim = (name: string) => `token.actions.githubusercontent.com:${name}`;
  return {
    Version: '2012-10-17',
    Statement: [{
      Effect: 'Allow', Action: 'sts:AssumeRoleWithWebIdentity',
      Principal: { Federated: `arn:aws:iam::${account}:oidc-provider/token.actions.githubusercontent.com` },
      Condition: { StringEquals: {
        [claim('aud')]: 'sts.amazonaws.com', [claim('job_workflow_ref')]: calledWorkflow('thanos'),
        [claim('repository_owner_id')]: organizationId, [claim('actor_id')]: thanosBotId,
      } },
    }],
  };
}
