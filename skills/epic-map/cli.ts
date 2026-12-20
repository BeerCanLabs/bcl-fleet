// Fleet epic-map skill. JSON maps call the same sdlc-map CLI local users run.
// Usage: node skills/epic-map/cli.ts <validate|render|upgrade> <dir-or-file> [--theme <file>] [--out <dir>]

import { runSkill } from '../map-skill.ts';

runSkill('epic-map', process.argv.slice(2));
