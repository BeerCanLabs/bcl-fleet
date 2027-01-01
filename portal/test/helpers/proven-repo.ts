// Saves an existing product on a portal pointed at a factory, for tests that are about what comes after its repo is
// registered. The portal hands out the code and wakes Flo to look for it, as for a person; what she would find on GitHub is
// put in the registry here. How it is found is tested in repo-ownership.test.ts.

import type { FlowRunRecord, InMemoryProductRegistry } from '../../src/registry/product.ts';

export async function saveWithProvenRepo(base: string, cookie: string, registry: InMemoryProductRegistry, product: { repos: string[] } & Record<string, unknown>): Promise<{ status: number; flowRun?: FlowRunRecord }> {
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const saved = await post('/portal-api/products', product);
  const first = await saved.json() as { product: { productId: string; reposToProve?: string[] }; flowRun?: FlowRunRecord };
  // With no factory there is nobody to ask, and the repo is registered as given.
  if (!first.product.reposToProve) return { status: saved.status, ...(first.flowRun ? { flowRun: first.flowRun } : {}) };
  const { productId } = first.product;
  const repo = product.repos[0]!;
  await (await post(`/portal-api/products/${productId}/repo`, { action: 'code' })).arrayBuffer();
  const checked = await post(`/portal-api/products/${productId}/repo`, { action: 'check' });
  const answer = await checked.json() as { flowRun?: FlowRunRecord };
  await registry.claimProvenRepo(productId, repo, { repo, provenBy: 'x', githubLogin: 'x', issue: 1, provenAt: '', codeSha256: '', issuedAt: '', expiresAt: '' });
  // She finds the board its sdlc.yaml names, or makes one (factory-onboarding.test.ts). Without one she is not told to go on a map.
  await registry.recordNewProductSetup(productId, { board: `${repo.split('/')[0]}/projects/7`, boardUrl: `https://github.com/orgs/${repo.split('/')[0]}/projects/7`, sdlcCommit: 'a'.repeat(40) });
  return { status: checked.status, ...(answer.flowRun ? { flowRun: answer.flowRun } : {}) };
}
