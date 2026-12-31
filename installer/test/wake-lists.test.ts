// The factory refuses a wake of an agent that is not on the caller's wakeAgents, so the installed lists hold every
// wake the fleet's specs call for.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet } from '../src/command.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const CALLED_FOR: Array<[caller: string, target: string, where: string]> = [
  ['flow', 'cody', 'Flo soul: assign Cody; harness/contract.md: qa-result sends a story back to Cody'],
  ['flow', 'rev', 'Flo soul: hand pull requests to Rev; harness/contract.md: review-requested, epic-ready-for-review'],
  ['flow', 'tessa', 'harness/contract.md: qa-requested; docs/flow-handoff.md'],
  ['flow', 'thanos', 'docs/flow-handoff.md: Flo builds and deploys with Thanos'],
  ['flow', 'archie', 'harness/contract.md: a send-back of an epic goes to Archie'],
  ['tessa', 'flow', 'harness/contract.md: Tessa reports a qa-result to Flo'],
  ['rev', 'flow', 'harness/contract.md: review-outcome and epic-review-outcome'],
  ['cody', 'flow', 'harness/contract.md: coder-ended'],
  ['thanos', 'flow', 'process/portal-wakes.md: checks-failed ends with a wake of Flo'],
  ['archie', 'flow', 'Archie returns a map to Flo'],
  ['archie', 'rev', 'Archie asks Rev for review'],
];

test('every wake the specs call for is allowed on the installed agents', async () => {
  await withFactory({}, async (factory) => {
    await runFleet(['install', '--url', factory.url, '--yes'], captureIo().io, { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' } });
    for (const [caller, target, where] of CALLED_FOR) {
      const allowed = factory.agents.get(`acme-${caller}`)!.policy.wakeAgents as string[];
      assert.ok(allowed.includes(`acme-${target}`), `${caller} may not wake ${target} (${where})`);
    }
  });
});
