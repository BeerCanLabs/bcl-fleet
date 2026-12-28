import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { applyUxGrooming } from '../../../portal/src/uxgroom/groom.ts';
import { DEFAULTS } from '../../../portal/src/config/schema.ts';

const examples = new URL('../../../process/templates/examples/', import.meta.url);
const read = (body: string) => {
  const r = spawnSync('python3', ['-B', '-c', 'import json, sys, open_checked; print(json.dumps(open_checked.criteria_of(sys.stdin.read())))'], { cwd: new URL('..', import.meta.url), input: body, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return Object.keys(JSON.parse(r.stdout) as Record<string, string>);
};

test('the self-check reads every criterion of a story the fleet wrote, also after UX grooming', () => {
  const config = { ...DEFAULTS, fleet: { ...DEFAULTS.fleet, uxDesigner: 'ux-designer' } };
  const stories = readdirSync(examples).filter((f) => f.startsWith('story-'));
  let groomed = 0;
  for (const file of stories) {
    const before = readFileSync(new URL(file, examples), 'utf8');
    const { woke, markdown, criteria } = applyUxGrooming(before, config);
    const ids = read(before);
    assert.ok(ids.length > 0, file);
    if (woke) groomed += 1;
    assert.deepEqual(new Set(read(markdown)), new Set([...ids, ...criteria.map((c) => c.id)]), file);
  }
  assert.ok(groomed > 0, 'one of the examples adds a new screen');
});
