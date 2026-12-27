#!/usr/bin/env node
// Write a versioned fleet-definition artifact. Signing is the release pipeline's job; this writes the unsigned payload.
// Usage: node src/definition-cli.ts --version <semver> [--commit <sha>] [--out <file>]

import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { currentContent, recordContent } from './content-lock.ts';
import { buildDefinition, DEFINITION_VERSION, gitCommit, publishedDefinitionPath } from './definition.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const version = arg('--version') ?? DEFINITION_VERSION;
  try {
    const def = buildDefinition({ version, commit: arg('--commit') ?? gitCommit() });
    const text = `${JSON.stringify(def, null, 2)}\n`;
    const out = arg('--out') ?? publishedDefinitionPath(version);
    // The published artifact is only written when nothing changed under a version already recorded.
    if (!arg('--out') && version === DEFINITION_VERSION) recordContent(currentContent(undefined, def));
    writeFileSync(out, text);
    process.stderr.write(`wrote ${out}\n`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
