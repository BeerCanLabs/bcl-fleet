import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryProductRegistry, validateRegistration } from '../src/registry/product.ts';

const ok = { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po' };

test('registers a product; repo lookup works; core record has no cost fields', async () => {
  const r = new InMemoryProductRegistry();
  const p = await r.register(ok);
  assert.equal(p.productId, 'widget-shop');
  assert.equal('costCenter' in p, false);
  assert.equal('biller' in p, false);
  assert.deepEqual(p.team, [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }]);
  assert.deepEqual(await r.productForRepo('Example-Org/Widget-Shop'), { productId: 'widget-shop' });
  assert.equal(await r.productForRepo('example-org/other'), null);
});

test('a repo belongs to exactly one product; v1 allows one repo', async () => {
  const r = new InMemoryProductRegistry();
  await r.register(ok);
  await assert.rejects(r.register({ ...ok, name: 'Other' }), /already claimed/);
  assert.match(validateRegistration({ ...ok, repos: ['a/b', 'a/c'] }).join(), /at most 1/);
  assert.deepEqual(validateRegistration({ ...ok, repos: ['a/b', 'a/c'] }, 2), []);
});

test('validation names every missing field', () => {
  const errs = validateRegistration({ name: '', repos: ['nope'], techLead: '', pm: '' }).join('\n');
  for (const f of ['name', 'owner/name', 'techLead', 'pm']) assert.match(errs, new RegExp(f));
});
