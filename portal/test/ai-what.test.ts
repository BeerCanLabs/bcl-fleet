// What the portal writes down about a decision an AI sends (src/ai-what.ts): every such call has words, and they come from
// the call and hold no secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changes, shown, WHAT } from '../src/ai-what.ts';
import { offeredCalls, pathFields } from '../src/openapi.ts';

test('every call that needs the person\'s word has words of the portal\'s own, and none are left over', () => {
  const told = offeredCalls().filter((c) => c.ai === 'when told').map((c) => c.key);
  // The two that need it only when they let Flo protect a branch.
  const also = ['POST /portal-api/products', 'POST /portal-api/products/:product/repo'];
  assert.deepEqual(Object.keys(WHAT).sort(), [...told, ...also].sort());
  // Each says every id in the address, or it could be about something else.
  for (const c of offeredCalls().filter((x) => WHAT[x.key])) {
    const path = Object.fromEntries(pathFields(c.path).map((n) => [n, `the-${n}`]));
    const text = WHAT[c.key]!({ path, body: {} });
    for (const id of Object.values(path)) assert.ok(text.includes(id), `${c.key}: ${text}`);
  }
});

test('of settings those that change are written with their new value, so that a yes and a no are not the same', () => {
  const save = WHAT['PUT /portal-api/fleet-settings']!;
  const saved = { company_name: 'Acme', cloud: { target: 'aws', region: 'x' }, new_product: { checks: ['a'] } };
  assert.equal(save({ path: {}, body: { ...saved, cloud: { target: 'aws', region: 'us-east-1' }, new_product: { checks: ['b'] } }, saved }), 'Change the fleet configuration: cloud.region "us-east-1", new_product.checks ["b"]');
  assert.equal(save({ path: {}, body: { company_name: 'Acme' }, saved }), 'Change the fleet configuration: cloud empty, new_product empty');
  assert.equal(save({ path: {}, body: saved, saved }), 'Save the fleet configuration as it is');
  assert.deepEqual(changes({ a: 1 }, { a: { b: 1 } }), [{ name: 'a', value: { b: 1 } }]);
  for (const v of ['yes', 'no']) assert.equal(save({ path: {}, body: { thanos: { deploys: v, answered_by: 'user:somebody', answered_at: 'now' } }, saved: { thanos: { deploys: '', answered_by: '', answered_at: '' } } }), `Change the fleet configuration: thanos.deploys "${v}"`, 'who answered is the portal\'s to say');
  const rules = WHAT['PUT /api/products/:product/config']!;
  assert.equal(rules({ path: { product: 'shop' }, body: { approval_rule: { roles: ['tech_lead'] }, deploy: { enabled: false } }, saved: {} }), 'Change the rules of shop: approval_rule.roles ["tech_lead"], deploy.enabled false');
});

test('a value of a setting that is long, a secret, or says where one is, is not written down, and none can look like another setting', () => {
  const save = (body: Record<string, unknown>) => WHAT['PUT /portal-api/fleet-settings']!({ path: {}, body, saved: {} });
  assert.equal(save({ company_name: 'x'.repeat(200) }), 'Change the fleet configuration: company_name (too long to write down)');
  for (const value of [`ghp_${'a1B2'.repeat(9)}`, 'keymaster:thanos/shop']) {
    const text = save({ company_name: value });
    assert.ok(!text.includes(value) && /not written down/.test(text), text);
  }
  assert.doesNotMatch(save({ api_key: 'plain-words' }), /plain-words/);
  assert.equal(save({ company_name: 'A", thanos.deploys "no' }), 'Change the fleet configuration: company_name "A\\", thanos.deploys \\"no"');
});

test('a value is one short line, and never a secret or where one is kept', () => {
  assert.equal(shown('a\n\u202Eb'), 'a b');
  assert.equal(shown('x'.repeat(200)).length, 123);
  assert.match(shown(`ghp_${'a1B2'.repeat(9)}`), /^\(looks like a secret/);
  const env = WHAT['PUT /portal-api/thanos-environments/:id']!({ path: { id: 'shop' }, body: { cloud: 'aws', account: '123456789012', region: 'r', environment: 'test', credentialRef: 'keymaster:thanos/shop' } });
  assert.equal(env, 'Record the cloud environment of shop: cloud aws, account 123456789012, region r, environment test, and where its credential is kept');
});
