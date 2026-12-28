import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../../fleet/test/no-lookup.ts';
import { FakeFactory, type FakeFactoryOptions } from './fake-factory.ts';

export function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'bcl-fleet-'));
}

export async function withFactory<T>(opts: FakeFactoryOptions, fn: (factory: FakeFactory) => Promise<T>): Promise<T> {
  const factory = new FakeFactory(opts);
  await factory.listen();
  try { return await fn(factory); } finally { await factory.close(); }
}

export function captureIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: { write(t: string) { stdout += t; return true; }, isTTY: false },
      stderr: { write(t: string) { stderr += t; return true; }, isTTY: false },
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

export const sampleAnswers = {
  company: 'acme',
  agents: ['flow', 'cody', 'rev'],
  repos: ['acme/web'],
  githubApps: {
    flow: { installRepos: ['acme/web'] },
    cody: { installRepos: ['acme/web'] },
    rev: { installRepos: ['acme/web'] },
  },
  models: { flow: 'model-economy', cody: 'model-standard', rev: 'model-standard' },
  chatSurfaces: ['discord'],
};
