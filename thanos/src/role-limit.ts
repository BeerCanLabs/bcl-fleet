// The most that a role made by Thanos can ever do in an AWS account (docs/it/aws-access.yaml): without it, whoever may make
// roles and hand them to a job or a container could reach everything in the account.

import type { ExecResult } from './exec.ts';

export const ROLE_LIMIT = 'bcl-fleet-boundary';

/**
 * The ARN of that limit when the account has it, or undefined in an account set up before it existed. A role that may not
 * even ask is from before too: the setup file lets it ask. Any other failure stops the work, because going on without the
 * limit would take it off a role that has it.
 */
export async function roleLimit(account: string, aws: (args: string[]) => Promise<ExecResult>): Promise<string | undefined> {
  const arn = `arn:aws:iam::${account}:policy/${ROLE_LIMIT}`;
  const r = await aws(['iam', 'get-policy', '--policy-arn', arn, '--query', 'Policy.Arn', '--output', 'text']);
  if (r.code !== 0 && !/NoSuchEntity|AccessDenied/.test(r.stderr)) throw new Error(`AWS did not say whether this account limits the roles Thanos makes, so nothing was changed; try again: ${r.stderr.trim().split('\n')[0]}`);
  return r.code === 0 && r.stdout.trim() === arn ? arn : undefined;
}
