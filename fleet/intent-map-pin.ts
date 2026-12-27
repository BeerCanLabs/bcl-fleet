// Prints the BCL_INTENT_MAP_PIN setting for one commit of the intent map skill, after you have reviewed that commit
// (docs/archie-intent-map.md, section 10).
//
// Usage: node fleet/intent-map-pin.ts <full commit>
// It downloads the commit to a temporary folder, or reads it from BCL_INTENT_MAP_SOURCE, and changes no setting.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadCommit, skillDigest } from './intent-map-source.ts';

const commit = process.argv[2] ?? '';
const work = mkdtempSync(join(tmpdir(), 'intent-map-pin-'));
try {
  await downloadCommit(commit, join(work, 'copy'));
  console.log(`BCL_INTENT_MAP_PIN=${commit}@sha256:${skillDigest(join(work, 'copy'))}`);
} catch (e) {
  console.error(`intent-map-pin: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
