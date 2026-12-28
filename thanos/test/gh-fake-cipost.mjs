// Local fake of the GitHub API for cipost.test.ts. Arguments: request log file, file holding the pull requests for a commit.
// It prints its port once it listens.
import { createServer } from 'node:http';
import { appendFileSync, readFileSync } from 'node:fs';
const [logFile, pullsFile] = process.argv.slice(2);
const comments = []; let id = 100;
createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
  const p = new URL(req.url, 'http://x').pathname;
  const send = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  appendFileSync(logFile, req.method + ' ' + p + '\n');
  if (req.method === 'POST' && /\/statuses\//.test(p)) return send(201, { url: 's' });
  if (/\/commits\/[0-9a-f]+\/pulls$/.test(p)) { let pulls = []; try { pulls = JSON.parse(readFileSync(pullsFile, 'utf8')); } catch { /* none */ } return send(200, pulls); }
  if (/\/issues\/\d+\/comments$/.test(p) && req.method === 'GET') return send(200, comments);
  if (/\/issues\/(\d+)\/comments$/.test(p) && req.method === 'POST') { const c = { id: id++, pr: p.split('/')[4], body: JSON.parse(b).body }; comments.push(c); return send(201, { html_url: 'c' + c.id }); }
  const m = p.match(/\/issues\/comments\/(\d+)$/);
  if (m && req.method === 'PATCH') { const c = comments.find((c) => c.id === Number(m[1])); if (c) c.body = JSON.parse(b).body; return send(200, { html_url: 'c' + m[1] }); }
  send(404, {});
}); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });
