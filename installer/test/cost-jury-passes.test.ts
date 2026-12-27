// A review round has 3 reviewers and 3 new voters (docs/rev-flip.md), so each juror model runs twice a round.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askFinleyEstimate, InMemoryEstimateStore, PASSES_PER_STORY, TOKEN_BASELINE } from '../../modules/cost/estimates.ts';
import { InMemoryFactorySource } from '../../modules/cost/factory.ts';
import { COST_MODULE } from '../../modules/cost/charges.ts';

const ROUNDS = PASSES_PER_STORY - 1;
const roles = { chiefArchitect: 'a', finops: 'f', conductor: 'c', coder: 'd', reviewer: 'r' };

test('a live estimate counts six juror runs a round', async () => {
  const factory = new InMemoryFactorySource();
  for (const id of Object.values(roles)) factory.setAgent({ agentId: id, currentModel: 'm', approvedModels: ['m'] });
  factory.setCatalogPrice({ name: 'm', inputPerMTok: 1, outputPerMTok: 1, subscription: false });
  factory.setJurorGrantModels(['m']);
  const estimate = await askFinleyEstimate({ productId: 'p', stories: 2 }, {
    modules: [COST_MODULE], factory, roleAgents: roles, store: new InMemoryEstimateStore(),
    registry: { get: async () => ({ productId: 'p' }) },
  } as never);
  const jurors = estimate.roles.filter((r) => r.role.startsWith('juror-'));
  assert.equal(jurors.reduce((n, r) => n + r.input_tokens, 0), 2 * ROUNDS * 6 * TOKEN_BASELINE.juror.input);
});
