// Deploy one version in its turn (docs/thanos-environments.md section 5a): take the test environment, deploy, publish
// the record while still holding it, then leave it to QA or give it back.

import { deploy, type DeployInput } from './deploy.ts';
import { run, type Exec } from './exec.ts';
import { publishDeployment } from './publish.ts';
import { infraUsable, readInfra, withNames, writeDeployment, type DeploymentRecord } from './record.ts';
import { sharedStore, type SharedStore } from './shared-store.ts';
import { endTurn, holderName, isActive, startTesting, takeTurn, type Turn } from './turns.ts';
import { assertMayCreate } from './switch.ts';

export interface TurnOptions {
  testMinutes: number;
  waitMinutes: number;
  pollMs?: number;
  superseded?: () => Promise<string | undefined>;
  /** Write the record to the state bucket. */
  publish?: boolean;
}

/** not-deployed: this version did not get the environment, and nothing was changed or recorded. */
export type TurnResult = { record: DeploymentRecord } | { notDeployed: 'busy' | 'superseded'; reason: string };

export const turnStore = (input: Pick<DeployInput, 'stateDir' | 'env'>, exec: Exec = run) => sharedStore(input.stateDir, input.env, 'turns', exec);

export async function deployInTurn(input: DeployInput, opts: TurnOptions, exec: Exec = run): Promise<TurnResult> {
  const env = await withNames(input.stateDir, input.env);
  input = { ...input, env };
  await assertMayCreate(input.stateDir, env);
  // Without infrastructure there is nothing to share; deploy records why it cannot start.
  if (!infraUsable(await readInfra(input.stateDir, env.product, env.environment))) return { record: await deploy(input, exec) };
  const store = await turnStore(input, exec);
  const got = await takeTurn(store, { ...(input.pr ? { pr: input.pr } : {}), sha: input.sha }, opts);
  if ('superseded' in got) return { notDeployed: 'superseded', reason: got.superseded };
  if ('busy' in got) return { notDeployed: 'busy', reason: `the test environment is in use by ${holderName(got.busy.holder)} until ${got.busy.expiresAt} at the latest` };
  try {
    return { record: await inTurn(store, got.taken, input, opts, exec) };
  } catch (e) {
    // Give the environment back; the error is what matters.
    await endTurn(store, got.taken).catch(() => undefined);
    throw e;
  }
}

async function inTurn(store: SharedStore, turn: Turn, input: DeployInput, opts: TurnOptions, exec: Exec): Promise<DeploymentRecord> {
  let r = await deploy(input, exec);
  if (r.status === 'deployed' && input.pr) {
    const testing = await startTesting(store, turn, opts.testMinutes);
    if (!testing) {
      // Someone else has the environment now, so its record is theirs to write.
      return { ...r, status: 'failed', reason: 'the deploy took longer than its turn, and another version has the test environment now' };
    }
    r = { ...r, turn: { expiresAt: testing.expiresAt } };
    await writeDeployment(input.stateDir, r);
    if (opts.publish) await publishDeployment(input.stateDir, input.env, exec);
    return r;
  }
  // A failed version cannot be tested, and a version of the configured branch is not waiting for QA.
  if (opts.publish) await publishDeployment(input.stateDir, input.env, exec);
  await endTurn(store, turn);
  return r;
}

/** A deploy outside the turns must not replace a version under test. Throws with who has the environment. */
export async function assertNoOtherTurn(input: DeployInput, exec: Exec = run): Promise<void> {
  const env = await withNames(input.stateDir, input.env);
  if (!infraUsable(await readInfra(input.stateDir, env.product, env.environment))) return;
  const now = (await (await turnStore({ stateDir: input.stateDir, env }, exec)).read<Turn>())?.value;
  if (isActive(now) && !(input.pr !== undefined && now.holder.pr === input.pr && now.phase === 'testing')) {
    throw new Error(`the test environment is in use by ${holderName(now.holder)} until ${now.expiresAt} at the latest; wait with --take-turn, or replace it with --ignore-turn`);
  }
}
