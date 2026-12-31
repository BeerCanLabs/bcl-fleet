// The juror helper's standing text follows the definition: an earlier release's text had jurors answer a review with votes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { buildDefinition } from '../src/definition.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';

// The definition as it is built now, not the published copy, which is made at release.
const definition = buildDefinition({ commit: 'abcdef1' });
const file = join(tempHome(), 'definition.json');
writeFileSync(file, JSON.stringify(definition));
const prompt = definition.helpers[0]!.prompt;
const OLD = 'You are a review juror. Vote on the findings.';

const context = (): CommandCtx => ({ env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' }, retryDelaysMs: [10, 10] });

async function fleet(factory: FakeFactory, ctx: CommandCtx, ...args: string[]) {
  const cap = captureIo();
  const code = await runFleet([...args, '--url', factory.url, ...(args[0] === 'status' ? [] : ['--definition', file])], cap.io, ctx);
  return { code, out: cap.stdout, err: cap.stderr };
}

const old = (f: FakeFactory) => f.helpers.set('acme-juror', { id: 'acme-juror', name: 'Our juror', prompt: OLD, description: 'ours', egress: ['a'], approvedModels: ['model-a'] });
const posts = (f: FakeFactory) => f.writes.filter((w) => w.method === 'POST' && w.path === '/api/v1/registry/subagents').length;

test('the juror is told that a task asks for a review or for a vote, and never both', () => {
  assert.match(prompt, /a review, where you return findings, or a vote on a list of findings, where you return votes/);
  assert.match(prompt, /A review never holds votes, and a vote never holds new findings/);
});

test('install brings the text of an existing juror helper up to date and keeps what the factory has beside it', async () => {
  await withFactory({}, async (factory) => {
    old(factory);
    const ctx = context();
    const r = await fleet(factory, ctx, 'install', '--yes');
    assert.match(r.out, /bring the juror helper acme-juror to the text of this definition/, r.out + r.err);
    assert.deepEqual(factory.helpers.get('acme-juror'), { id: 'acme-juror', name: 'Our juror', prompt, description: 'ours', egress: ['a'], approvedModels: ['model-a'] });
    assert.equal(posts(factory), 1);
  });
});

test('status and the plan show an outdated juror helper, and upgrade updates it once', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await fleet(factory, ctx, 'install', '--yes');
    assert.doesNotMatch((await fleet(factory, ctx, 'status')).out, /outdated/);
    old(factory);
    const status = await fleet(factory, ctx, 'status');
    assert.match(status.out, /outdated {2}acme-juror/, status.err);
    const r = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(factory.helpers.get('acme-juror')!.prompt, prompt, r.out + r.err);
    const before = posts(factory);
    await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(posts(factory), before, 'nothing to send the second time');
  });
});

test('a factory that refuses the new text leaves an open step and fails nothing', async () => {
  await withFactory({ answer: (m, p) => (m === 'POST' && p === '/api/v1/registry/subagents' ? { status: 403, body: { error: 'forbidden' } } : undefined) }, async (factory) => {
    old(factory);
    const r = await fleet(factory, context(), 'install', '--yes');
    assert.notEqual(r.code, 1, r.out + r.err);
    assert.match(r.out, /Open step: the factory did not take the text of the juror helper acme-juror \(HTTP 403\)/);
    assert.equal(factory.helpers.get('acme-juror')!.prompt, OLD);
  });
});

test('a helper the factory lists without its text is said to be unread, by plan and status', async () => {
  const hidden = (m: string, p: string) => (m === 'GET' && p === '/api/v1/registry/subagents/acme-juror' ? { status: 200, body: { id: 'acme-juror' } } : undefined);
  await withFactory({}, async (factory) => {
    const ctx = context();
    await fleet(factory, ctx, 'install', '--yes');
    factory.opts.answer = hidden;
    const status = await fleet(factory, ctx, 'status');
    assert.match(status.out, /unread {3}acme-juror: its text could not be read/, status.err);
    const before = posts(factory);
    const r = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.match(r.out, /could not read the text of the juror helper acme-juror/, r.err);
    assert.equal(posts(factory), before);
  });
});
