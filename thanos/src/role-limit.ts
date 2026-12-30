// The most that a role made by Thanos can ever do in an AWS account (docs/it/aws-access.yaml): without it, whoever may make
// roles and hand them to a job or a container could reach everything in the account.

import type { ExecResult } from './exec.ts';

export const ROLE_LIMIT = 'bcl-fleet-boundary';

/**
 * The ARN of that limit when the account has it, or undefined in an account set up before it existed. An unclear answer
 * counts as not there: where the limit is required, AWS itself then refuses the role.
 */
export async function roleLimit(account: string, aws: (args: string[]) => Promise<ExecResult>): Promise<string | undefined> {
  const arn = `arn:aws:iam::${account}:policy/${ROLE_LIMIT}`;
  const r = await aws(['iam', 'get-policy', '--policy-arn', arn, '--query', 'Policy.Arn', '--output', 'text']);
  return r.code === 0 && r.stdout.trim() === arn ? arn : undefined;
}
