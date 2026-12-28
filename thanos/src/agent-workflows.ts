// The two workflows the fleet puts in a product's repository, so that Tessa and Thanos can run their tools there when they
// run on a factory (docs/agent-ci-jobs.md). What differs between products is written into the file when it is made: a
// repository variable could be changed by anyone who may write to the repository, and the file on the default branch cannot.

import { readFileSync } from 'node:fs';
import { NODE } from './cicd.ts';

export type JobSignIn =
  | { cloud: 'aws'; roleArn: string; region: string }
  | { cloud: 'gcp'; provider: string; serviceAccount: string; project: string };
export interface WorkflowOptions { branch: string; fleetCommit: string; tessaApp: string; thanosApp: string; signIn: JobSignIn }

export const WORKFLOWS = { tessa: '.github/workflows/fleet-tessa.yml', thanos: '.github/workflows/fleet-thanos.yml' } as const;

const TERRAFORM = { url: 'https://releases.hashicorp.com/terraform/1.9.8/terraform_1.9.8_linux_amd64.zip', sha256: '186e0145f5e5f2eb97cbd785bc78f21bae4ef15119349f6ad4fa535b83b10df8' };

const must = (v: string, re: RegExp, what: string): string => {
  if (typeof v !== 'string' || !re.test(v)) throw new Error(`${what} is not usable in a workflow`);
  return v;
};
// GitHub gives a running job a token that says which repository, branch and workflow it is. The cloud changes it for keys
// that end after an hour, and only for the repository and branch its role names.
const token = (audience: string) => `curl -fsS -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=${audience}"`;

function signInSteps(s: JobSignIn): string {
  if (s.cloud === 'aws') {
    const role = must(s.roleArn, /^arn:aws(-[a-z-]+)?:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,200}$/, 'the AWS role');
    const region = must(s.region, /^[a-z]{2}(-[a-z]+)+-[0-9]$/, 'the AWS region');
    return `      - name: Cloud access for one hour
        env:
          AWS_REGION: ${region}
        run: |
          set -euo pipefail
          jwt=$(${token('sts.amazonaws.com')} | jq -er .value)
          echo "::add-mask::$jwt"
          keys=$(aws sts assume-role-with-web-identity --role-arn ${role} --role-session-name fleet-thanos --duration-seconds 3600 --web-identity-token "$jwt" --query Credentials --output json)
          for pair in AWS_ACCESS_KEY_ID:AccessKeyId AWS_SECRET_ACCESS_KEY:SecretAccessKey AWS_SESSION_TOKEN:SessionToken; do
            value=$(jq -er ".\${pair#*:}" <<< "$keys")
            echo "::add-mask::$value"
            echo "\${pair%%:*}=$value" >> "$GITHUB_ENV"
          done
          echo "AWS_REGION=${region}" >> "$GITHUB_ENV"`;
  }
  const provider = must(s.provider, /^projects\/[0-9]{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/, 'the Google Cloud identity provider');
  const account = must(s.serviceAccount, /^[a-z0-9-]{1,60}@[a-z0-9.-]{1,80}\.iam\.gserviceaccount\.com$/, 'the Google Cloud service account');
  const project = must(s.project, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'the Google Cloud project');
  return `      - name: Cloud access for one hour
        run: |
          set -euo pipefail
          file="$RUNNER_TEMP/google.json"
          (umask 077; jq -n --arg url "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=https://iam.googleapis.com/${provider}" --arg auth "Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" '{
            type: "external_account", audience: "//iam.googleapis.com/${provider}", subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
            token_url: "https://sts.googleapis.com/v1/token",
            service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${account}:generateAccessToken",
            credential_source: {url: $url, headers: {Authorization: $auth}, format: {type: "json", subject_token_field_name: "value"}}}' > "$file")
          curl -fsSL -o "$RUNNER_TEMP/terraform.zip" ${TERRAFORM.url}
          echo "${TERRAFORM.sha256}  $RUNNER_TEMP/terraform.zip" | sha256sum -c -
          mkdir "$RUNNER_TEMP/terraform" && unzip -q "$RUNNER_TEMP/terraform.zip" -d "$RUNNER_TEMP/terraform"
          echo "$RUNNER_TEMP/terraform" >> "$GITHUB_PATH"
          gcloud auth login --quiet --cred-file="$file"
          gcloud config set project ${project}
          echo "GOOGLE_APPLICATION_CREDENTIALS=$file" >> "$GITHUB_ENV"`;
}

export function agentWorkflow(which: keyof typeof WORKFLOWS, o: WorkflowOptions): string {
  const app = (v: string) => must(v, /^[a-z0-9][a-z0-9-]{0,60}$/, 'the name of the GitHub App');
  const values: Record<string, string> = {
    BRANCH: must(o.branch, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, 'the branch'),
    FLEET_COMMIT: must(o.fleetCommit, /^[0-9a-f]{40}$/, 'the fleet commit'),
    NODE_URL: NODE.url, NODE_SHA256: NODE.sha256, TESSA_APP: app(o.tessaApp), THANOS_APP: app(o.thanosApp), SIGN_IN: which === 'thanos' ? signInSteps(o.signIn) : '',
  };
  const text = readFileSync(new URL(`../../jobs/workflows/fleet-${which}.yml`, import.meta.url), 'utf8').replace(/__([A-Z0-9_]+?)__/g, (_m, k: string) => {
    if (!Object.hasOwn(values, k)) throw new Error(`the workflow has an unknown placeholder ${k}`);
    return values[k]!;
  });
  return text;
}

/** What an admin of the factory, or the fleet for one who may, puts in the agent's policy: exact values, one per agent. */
export function ciJobs(repository: string, branch: string): Record<keyof typeof WORKFLOWS, { repository: string; workflow: string; ref: string }> {
  must(repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'the repository');
  must(branch, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, 'the branch');
  const of = (which: keyof typeof WORKFLOWS) => ({ repository, workflow: WORKFLOWS[which].split('/').at(-1)!, ref: branch });
  return { tessa: of('tessa'), thanos: of('thanos') };
}

/**
 * Who may take the AWS role: a workflow on this branch of this repository. AWS cannot be told which workflow file, so any
 * workflow that was merged there could take it too. That is what a merge there can already do: the CI/CD job deploys it.
 */
export function awsJobTrust(account: string, repository: string, branch: string): object {
  must(account, /^[0-9]{12}$/, 'the AWS account');
  ciJobs(repository, branch);
  return {
    Version: '2012-10-17',
    Statement: [{
      Effect: 'Allow', Action: 'sts:AssumeRoleWithWebIdentity',
      Principal: { Federated: `arn:aws:iam::${account}:oidc-provider/token.actions.githubusercontent.com` },
      Condition: { StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': `repo:${repository}:ref:refs/heads/${branch}`,
      } },
    }],
  };
}
