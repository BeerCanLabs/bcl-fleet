import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, resolveConfig, uxDesignerEnabled } from '../src/config/schema.ts';
import { REQUIRED_PERMISSIONS } from '../src/github/identities.ts';
import { UxDesignerAgent } from '../src/uxdesigner/agent.ts';
import { flowWakeUxDesigner, liveDemo } from '../src/uxdesigner/flow.ts';
import { mergeOrDeployBlocked, uxDesignerRights } from '../src/uxdesigner/permissions.ts';
import { loadUxDesignerSkill } from '../src/uxdesigner/skill.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const on = resolveConfig({ fleet: { uxDesigner: {} } });

test('UX Designer skill loads with id ux-designer and forbids merge and deploy', () => {
  const skill = loadUxDesignerSkill(root);
  assert.equal(skill.id, 'ux-designer');
  assert.equal(skill.neverMerge, true);
  assert.equal(skill.neverDeploy, true);
  assert.equal(skill.permissions.contents, 'read');
  assert.notEqual(skill.permissions.contents, 'write');
  assert.equal(skill.permissions.actions, undefined);
});

test('permissions show the UX Designer cannot merge or deploy', () => {
  const rights = uxDesignerRights();
  assert.equal(rights.identity, 'uxDesigner');
  assert.deepEqual(rights.permissions, REQUIRED_PERMISSIONS.uxDesigner);
  assert.equal(rights.permissions.contents, 'read');
  assert.equal(rights.can_merge, false);
  assert.equal(rights.can_deploy, false);
  assert.equal(mergeOrDeployBlocked(rights), true);
});

test('Flow does not wake the UX Designer when fleet.uxDesigner is unset', () => {
  assert.equal(uxDesignerEnabled(DEFAULTS), false);
  const r = flowWakeUxDesigner({ config: DEFAULTS, root });
  assert.equal(r.woke, false);
  assert.equal(r.skipped, 'role_disabled');
  assert.equal(r.reply, null);
});

test('Flow wakes the UX Designer; it starts, loads its skill, and replies with model unset', () => {
  assert.equal(on.fleet.uxDesigner?.model, null);
  const r = flowWakeUxDesigner({ config: on, message: 'Are you live?', root, id: 'wake-1', at: '2026-12-20T00:00:00Z' });
  assert.equal(r.woke, true);
  assert.equal(r.started, true);
  assert.equal(r.skill, 'ux-designer');
  assert.equal(r.model, null);
  assert.equal(r.reply?.agent, 'uxDesigner');
  assert.equal(r.reply?.status, 'done');
  assert.match(r.reply?.summary ?? '', /live/i);
  assert.match(r.reply?.summary ?? '', /ux-designer/);
  assert.equal(r.reply?.outputs?.skill, 'ux-designer');
  assert.equal(r.reply?.outputs?.model, null);
  assert.equal(r.reply?.outputs?.can_merge, false);
  assert.equal(r.reply?.outputs?.can_deploy, false);
  assert.equal(r.rights?.can_merge, false);
  assert.equal(r.rights?.can_deploy, false);
});

test('a configured model is passed through and never invented', () => {
  const chosen = resolveConfig({ fleet: { uxDesigner: { model: 'example-model' } } });
  const r = flowWakeUxDesigner({ config: chosen, root });
  assert.equal(r.model, 'example-model');
  assert.equal(r.reply?.outputs?.model, 'example-model');
  assert.equal(DEFAULTS.fleet.uxDesigner, null);
});

test('merge and deploy requests are refused', () => {
  const agent = new UxDesignerAgent(on, root);
  agent.start();
  const merge = agent.handle({ type: 'ux-designer-wake', id: 'm1', at: '2026-12-20T00:00:00Z', action: 'merge' });
  const deploy = agent.handle({ type: 'ux-designer-wake', id: 'd1', at: '2026-12-20T00:00:00Z', action: 'deploy' });
  assert.equal(merge.status, 'refused');
  assert.equal(merge.reason, 'merge_refused');
  assert.equal(deploy.status, 'refused');
  assert.equal(deploy.reason, 'deploy_refused');
});

test('live demo transcript: wake, reply, no merge or deploy rights, model unset', () => {
  const demo = liveDemo(on, root);
  assert.equal(demo.wake.woke, true);
  assert.equal(demo.wake.reply?.status, 'done');
  assert.equal(demo.permissions?.can_merge, false);
  assert.equal(demo.permissions?.can_deploy, false);
  assert.equal(demo.merge_attempt?.status, 'refused');
  assert.equal(demo.deploy_attempt?.status, 'refused');
  assert.equal(demo.wake.model, null);
});

test('process and harness describe Flow waking the live UX Designer', () => {
  const processDoc = readFileSync(join(root, 'process/ux-designer-live.md'), 'utf8');
  const contract = readFileSync(join(root, 'harness/contract.md'), 'utf8');
  const events = readFileSync(join(root, 'harness/schemas/event.schema.json'), 'utf8');
  assert.match(processDoc, /Flow wakes the UX Designer/);
  assert.match(processDoc, /loads its skill/);
  assert.match(processDoc, /cannot merge or deploy/);
  assert.match(processDoc, /model.+unset|stays `null`/i);
  assert.match(contract, /ux-designer-wake/);
  assert.match(events, /ux-designer-wake/);
});
