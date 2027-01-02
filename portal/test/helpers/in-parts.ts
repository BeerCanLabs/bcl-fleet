// `test` for a long test file that scripts/ci/test.mjs runs in several processes at once. TEST_PART=2/4 keeps every fourth test,
// from the second on; without it every test runs. Each test belongs to exactly one part.
import { test as nodeTest } from 'node:test';

type Body = Parameters<typeof nodeTest>[0];
const [part, parts] = (process.env.TEST_PART ?? '1/1').split('/').map(Number) as [number, number];
if (!(Number.isInteger(part) && Number.isInteger(parts) && part >= 1 && part <= parts)) throw new Error(`TEST_PART is ${process.env.TEST_PART}, not like 2/4`);
let seen = 0;

export function test(name: string, body: Body): void {
  if (seen++ % parts === part - 1) void nodeTest(name, body);
}
