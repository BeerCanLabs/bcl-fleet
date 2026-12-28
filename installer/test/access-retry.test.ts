// The access layer's GitHub requests: one that only reads is sent again after a temporary error, any other never is.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StandaloneRepoCreator } from '../../access/create-repo.ts';
import { defaultGitHubFetch, githubGraphql, githubJson } from '../../access/http.ts';
import type { TokenBroker } from '../../access/interface.ts';

/** A stand-in GitHub: `answer` gets each request with how many came before it. */
async function standIn(t: TestContext, answer: (n: number, ...args: Parameters<RequestListener>) => void) {
  const seen: string[] = [];
  const server = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); answer(seen.length - 1, req, res); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const json = (res: Parameters<RequestListener>[1], status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

for (const status of [500, 502, 503, 504]) {
  test(`a read is sent again after one ${status}`, async (t) => {
    const gh = await standIn(t, (n, _q, res) => json(res, n ? 200 : status, { n }));
    assert.deepEqual(await githubJson(defaultGitHubFetch, `${gh.url}/x`, { token: 't' }), { status: 200, body: { n: 1 } });
    assert.equal(gh.seen.length, 2);
  });
}

test('a read is sent again after a dropped connection', async (t) => {
  const gh = await standIn(t, (n, req, res) => { if (n) json(res, 200, {}); else req.socket.destroy(); });
  assert.equal((await githubJson(defaultGitHubFetch, `${gh.url}/x`, { token: 't' })).status, 200);
  assert.equal(gh.seen.length, 2);
});

test('a read whose answer stops part way is sent again, and never taken for an empty answer', async (t) => {
  let cuts = 1;
  const gh = await standIn(t, (_n, req, res) => {
    if (cuts-- <= 0) return json(res, 200, { whole: true });
    res.writeHead(200, { 'content-length': '100' });
    res.write('{"who', () => req.socket.destroy());
  });
  assert.deepEqual((await githubJson(defaultGitHubFetch, `${gh.url}/x`, { token: 't' })).body, { whole: true });
  assert.equal(gh.seen.length, 2);
  cuts = 9;
  await assert.rejects(githubJson(defaultGitHubFetch, `${gh.url}/x`, { token: 't' }));
  assert.equal(gh.seen.length, 5);
});

test('a GraphQL query is sent again; a mutation is not', async (t) => {
  const gh = await standIn(t, (n, _q, res) => json(res, n % 2 ? 200 : 502, { data: { n } }));
  assert.deepEqual((await githubGraphql(defaultGitHubFetch, gh.url, 't', 'query($l:String!){organization(login:$l){id}}', {})).data, { n: 1 });
  assert.equal((await githubGraphql(defaultGitHubFetch, gh.url, 't', 'mutation($p:ID!){x(id:$p){id}}', {})).status, 502);
  assert.equal(gh.seen.length, 3);
});

test('an error that lasts is returned after three tries, and a definite answer at once', async (t) => {
  const gh = await standIn(t, (_n, req, res) => json(res, req.url === '/gone' ? 404 : 503, {}));
  assert.equal((await githubJson(defaultGitHubFetch, `${gh.url}/down`, { token: 't' })).status, 503);
  assert.equal(gh.seen.length, 3);
  assert.equal((await githubJson(defaultGitHubFetch, `${gh.url}/gone`, { token: 't' })).status, 404);
  assert.equal(gh.seen.length, 4);
});

test('a request that changes something is sent once, whatever goes wrong', async (t) => {
  const gh = await standIn(t, (_n, req, res) => { if (req.url === '/drop') req.socket.destroy(); else json(res, 503, {}); });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal((await githubJson(defaultGitHubFetch, `${gh.url}/x`, { method, token: 't' })).status, 503);
    await assert.rejects(githubJson(defaultGitHubFetch, `${gh.url}/drop`, { method, token: 't' }));
  }
  assert.equal(gh.seen.length, 8);
});

test('all the tries together stay inside the time limit', async (t) => {
  const gh = await standIn(t, (_n, _q, res) => json(res, 503, {}));
  const started = Date.now();
  await assert.rejects(githubJson(defaultGitHubFetch, `${gh.url}/x`, { token: 't', timeoutMs: 100 }), { code: 'github_timeout' });
  assert.ok(Date.now() - started < 240, 'it did not wait for the next try');
  await new Promise((ok) => setTimeout(ok, 400));
  assert.equal(gh.seen.length, 1, 'and sent nothing afterwards');
});

test('creating a repo carries on after one temporary error, and creates it once', async (t) => {
  const gh = await standIn(t, (n, req, res) => {
    if (n === 0) json(res, 502, {});
    else if (req.method === 'GET') json(res, 404, {});
    else json(res, 201, { full_name: 'acme/widgets', default_branch: 'main' });
  });
  const broker = { tokenForOrg: async () => ({ token: 't' }) } as unknown as TokenBroker;
  const made = await new StandaloneRepoCreator(broker, defaultGitHubFetch, gh.url).createOrgRepo('flow', { org: 'acme', name: 'widgets', visibility: 'private' });
  assert.equal(made.fullName, 'acme/widgets');
  assert.deepEqual(gh.seen, ['GET /repos/acme/widgets', 'GET /repos/acme/widgets', 'POST /orgs/acme/repos', 'DELETE /installation/token'], 'the last call gives the token back');
});
