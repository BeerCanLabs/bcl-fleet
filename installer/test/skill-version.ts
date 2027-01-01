import { readFileSync } from 'node:fs';

/** The version a skill of this repo says it has, so that raising it needs no change in a test. */
export function skillVersion(id: string): string {
  const version = /^version: *(\S+)$/m.exec(readFileSync(new URL(`../../skills/${id}/skill.yaml`, import.meta.url), 'utf8'))?.[1];
  if (!version) throw new Error(`skills/${id}/skill.yaml has no version`);
  return version;
}
