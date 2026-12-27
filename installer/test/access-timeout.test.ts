// The access layer's GitHub requests do not wait for ever.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { defaultGitHubFetch, githubJson } from '../../access/http.ts';

test('a GitHub request that is never answered fails', { timeout: 10_000 }, async () => {
  const server = createServer(() => {});
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  try {
    for (const fetchFn of [defaultGitHubFetch, () => new Promise<never>(() => {})]) {
      await assert.rejects(githubJson(fetchFn, url, { token: 't', timeoutMs: 100 }), /GitHub did not answer GET/);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
