#!/usr/bin/env node
// Retired: the separate Tessa install path. Tessa is one of the six fleet agents installed by the one
// install path (docs/it/install-path.md). This command prints that and changes nothing.

console.error([
  'The separate Tessa install path is retired. Tessa is installed by the one fleet install path:',
  '  node fleet/cli.ts <factory-url>',
  'Nothing was changed.',
].join('\n'));
process.exit(2);
