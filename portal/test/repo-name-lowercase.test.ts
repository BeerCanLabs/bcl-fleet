import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandRepoName, planNewProduct } from '../src/setup/new-product.ts';

test('the naming rule gives a repo name in lowercase; a name the team typed stays as typed', () => {
  assert.equal(expandRepoName('{name}', { scope_id: 'fleet-test', name: 'Fleet test product' }), 'fleet-test-product');
  assert.equal(expandRepoName('App-{scope_id}', { scope_id: 'widget-shop', name: 'Widget Shop' }), 'app-widget-shop');
  const defaults = { github_org: 'Example-Org', repo_name_rule: '{name}', board_title_rule: '{name}' };
  assert.equal(planNewProduct(defaults, { name: 'Widget Shop', scope_id: 'widget-shop' }).repo, 'Example-Org/widget-shop');
  assert.equal(planNewProduct(defaults, { name: 'Widget Shop', scope_id: 'widget-shop', repo_name: 'WidgetShop' }).repo, 'Example-Org/WidgetShop');
});
