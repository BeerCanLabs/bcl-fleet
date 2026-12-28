// A test file that reaches for the network fails with the address, even when the code it tests carries on without an answer
// (scripts/ci/no-network.mjs, scripts/ci/no-network-git, docs/CODEBUILD_CI.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runJob } from '../ci/test.mjs';

interface Result { code: number; failed: number; tests: number; out: string; outside: Array<{ address: string; times: number }> }

/** Runs one test file, whose body is `code`, the way the suite runs it. */
async function run(code: string): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), 'no-network-'));
  try {
    const file = join(dir, 'a.test.mjs');
    writeFileSync(file, `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('t', async () => {\n${code}\n});\n`);
    return await runJob({ kind: 'node', name: 'a.test.mjs', cwd: dir, cmd: process.execPath, args: ['--test', '--test-reporter=tap', file] }) as Result;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a connection to another machine is refused at once and named, though the test itself passes', async () => {
  const r = await run(`
    await assert.rejects(fetch('https://api.github.com/x'), (e) => e.cause.code === 'ENOTFOUND');
    await assert.rejects(fetch('https://api.github.com/y'));
    const net = await import('node:net');
    for (const to of [[443, '8.8.8.8'], [{ host: '2001:4860:4860::8888', port: 443 }]]) await new Promise((r) => net.connect(...to).on('error', r));
    const { lookup } = await import('node:dns/promises');
    await assert.rejects(lookup('github.com'), { code: 'ENOTFOUND' });
    const dns = await import('node:dns');
    await assert.rejects(dns.promises.resolve4('gitlab.com'), { code: 'ENOTFOUND' });
    await new Promise((r) => new dns.Resolver().resolveTxt('gitlab.com', r));`);
  assert.deepEqual([r.code, r.failed, r.tests], [0, 0, 1], r.out);
  assert.deepEqual(r.outside, [{ address: 'api.github.com:443', times: 2 }, { address: '8.8.8.8:443', times: 1 }, { address: '2001:4860:4860::8888:443', times: 1 }, { address: 'github.com', times: 1 }, { address: 'gitlab.com', times: 2 }]);
});

test('a git command and a program the test starts are held to the same', async () => {
  const r = await run(`
    const { execFileSync, spawnSync } = await import('node:child_process');
    const git = spawnSync('git', ['ls-remote', 'https://github.com/acme/web.git', 'refs/heads/main'], { encoding: 'utf8' });
    assert.equal(git.status, 128); assert.match(git.stderr, /tests do not reach the network/);
    const git2 = (...a) => spawnSync('git', a, { encoding: 'utf8' }).status;
    execFileSync('git', ['init', '-q', 'r']); execFileSync('git', ['-C', 'r', 'remote', 'add', 'origin', 'https://github.com/acme/by-name.git']);
    assert.deepEqual([git2('-C', 'r', 'fetch'), git2('-C', 'r', 'push', 'origin', 'main'), git2('-C', 'r', 'remote', 'update')], [128, 128, 128]);
    execFileSync(process.execPath, ['-e', "fetch('https://registry.npmjs.org/pg').catch(() => {})"]);`);
  assert.deepEqual([r.code, r.failed], [0, 0], r.out);
  assert.deepEqual(r.outside.map((o) => o.address), ['https://github.com/acme/web.git (git)', 'https://github.com/acme/by-name.git (git)', 'registry.npmjs.org:443']);
});

test('this machine, a socket file, a local repository and names that cannot exist are no reason to fail', async () => {
  const r = await run(`
    const http = await import('node:http'); const net = await import('node:net'); const { join } = await import('node:path');
    const server = http.createServer((q, s) => s.end('here')); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    for (const host of ['127.0.0.1', 'localhost']) assert.equal(await (await fetch('http://' + host + ':' + port)).text(), 'here');
    server.close(); server.closeAllConnections();
    const { networkInterfaces } = await import('node:os'); const { promisify } = await import('node:util'); const { lookup } = await import('node:dns');
    for (const { address } of Object.values(networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal)) {
      const own = http.createServer((q, s) => s.end('own')); await new Promise((r) => own.listen(0, '0.0.0.0', r));
      assert.equal(await (await fetch('http://' + address + ':' + own.address().port)).text(), 'own'); own.close(); own.closeAllConnections();
    }
    assert.equal(typeof (await promisify(lookup)('localhost')).address, 'string');
    const sock = net.createServer((c) => c.end('file')); await new Promise((r) => sock.listen(join(process.cwd(), 's'), r));
    await new Promise((r) => net.connect(join(process.cwd(), 's')).on('close', r).resume()); sock.close();
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '-q', '--bare', 'one']); execFileSync('git', ['clone', '-q', 'file://' + process.cwd() + '/one', 'two'], { stdio: 'ignore' });
    execFileSync('git', ['-C', 'two', 'remote', 'add', 'up', 'https://github.com/acme/web.git']);
    execFileSync('git', ['-C', 'two', '-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', 'do not fetch from it', '-m', 'https://github.com/acme/web']);
    await assert.rejects(fetch('http://factory.test/'), (e) => e.cause.code === 'ENOTFOUND');`);
  assert.deepEqual([r.code, r.failed, r.outside], [0, 0, []], r.out);
});
