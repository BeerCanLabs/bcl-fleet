// Every pass has 3 reviewers, and every pass but the clean last one has 3 new voters (docs/rev-flip.md): 12 juror runs a
// story.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askFinleyEstimate, InMemoryEstimateStore, PASSES_PER_STORY, TOKEN_BASELINE } from '../../modules/cost/estimates.ts';
import { InMemoryFactorySource } from '../../modules/cost/factory.ts';
import { COST_MODULE } from '../../modules/cost/charges.ts';

const roles = { chiefArchitect: 'a', finops: 'f', conductor: 'c', coder: 'd', reviewer: 'r', qa: 't' };

test('a live estimate counts twelve juror runs a story', async () => {
  const factory = new InMemoryFactorySource();
  for (const id of Object.values(roles)) factory.setAgent({ agentId: id, currentModel: 'm', approvedModels: ['m'] });
  factory.setCatalogPrice({ name: 'm', inputPerMTok: 1, outputPerMTok: 1, subscription: false });
  factory.setJurorGrantModels(['m']);
  const estimate = await askFinleyEstimate({ productId: 'p', stories: 2 }, {
    modules: [COST_MODULE], factory, roleAgents: roles, store: new InMemoryEstimateStore(),
    registry: { get: async () => ({ productId: 'p' }) },
  } as never);
  const jurors = estimate.roles.filter((r) => r.role.startsWith('juror-'));
  assert.equal(3 * PASSES_PER_STORY + 3 * (PASSES_PER_STORY - 1), 12);
  assert.equal(jurors.reduce((n, r) => n + r.runs, 0), 2 * 12);
  assert.equal(jurors.reduce((n, r) => n + r.input_tokens, 0), 2 * 12 * TOKEN_BASELINE.juror.input);
});
