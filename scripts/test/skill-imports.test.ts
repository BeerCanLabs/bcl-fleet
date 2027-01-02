// The factory takes a skill's folder off Python's path as soon as the skill is loaded. A tool that imports a file of its own skill
// while it runs works in every test here and fails there, after the work is done.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const SKILLS = new URL('../../skills/', import.meta.url).pathname;

test('no tool of a skill imports a file of its own skill while it runs', () => {
  const late: string[] = [];
  let read = 0;
  for (const skill of readdirSync(SKILLS).filter((s) => statSync(join(SKILLS, s)).isDirectory())) {
    for (const file of readdirSync(join(SKILLS, skill)).filter((f) => f.endsWith('.py'))) {
      read += 1;
      readFileSync(join(SKILLS, skill, file), 'utf8').split('\n').forEach((line, i) => {
        const name = /^\s+(?:import|from)\s+([a-z_]\w*)/.exec(line)?.[1];
        if (name && existsSync(join(SKILLS, skill, `${name}.py`))) late.push(`skills/${skill}/${file}:${i + 1} ${line.trim()}`);
      });
    }
  }
  assert.ok(read > 20, `${read} files read`);
  assert.deepEqual(late, []);
});
