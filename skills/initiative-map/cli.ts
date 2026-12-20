// Fleet initiative-map skill. JSON maps call the same sdlc-map CLI local users run.
// Usage: node skills/initiative-map/cli.ts <validate|render|upgrade> <dir-or-file> [--theme <file>] [--out <dir>]

import { runSkill } from '../map-skill.ts';

runSkill('initiative-map', process.argv.slice(2));
