// Sample database-backed website for testing Thanos and Tessa: a notes board built for the cloud hosting
// (docs/thanos-environments.md sections 4 and 4c). Serves HTML pages and a small JSON API, both backed by
// PostgreSQL, reached with DB_HOST, DB_PORT (default 5432), DB_NAME, DB_USER and DB_PASSWORD.
// Listens on PORT (default 8080). GET /health reports whether the database answers and the commit (BUILD_SHA).

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import pg from 'pg';

const port = Number(process.env.PORT ?? '8080');
const sha = process.env.BUILD_SHA ?? 'unknown';

const pool = process.env.DB_HOST
  ? new pg.Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? '5432'),
      database: process.env.DB_NAME ?? 'app',
      user: process.env.DB_USER ?? 'app',
      password: process.env.DB_PASSWORD ?? '',
      max: 4,
      connectionTimeoutMillis: 5000,
    })
  : undefined;
pool?.on('error', () => { /* a lost idle connection is reported by the next query */ });

let ready: Promise<void> | undefined;
async function ensureTable(): Promise<void> {
  if (!pool) throw new Error('database unavailable: DB_HOST is not set');
  ready ??= pool.query('CREATE TABLE IF NOT EXISTS notes (id SERIAL PRIMARY KEY, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())').then(() => undefined, (e) => { ready = undefined; throw e; });
  return ready;
}

async function dbOk(): Promise<boolean> {
  try { await ensureTable(); await pool!.query('SELECT count(*) FROM notes'); return true; } catch { return false; }
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => resolve(b)); });
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function notes(): Promise<Array<{ id: number; text: string }>> {
  await ensureTable();
  const r = await pool!.query('SELECT id, text FROM notes ORDER BY id');
  return r.rows.map((n: { id: number; text: string }) => ({ id: Number(n.id), text: n.text }));
}

async function addNote(text: string): Promise<{ id: number; text: string }> {
  await ensureTable();
  const r = await pool!.query('INSERT INTO notes (text) VALUES ($1) RETURNING id, text', [text]);
  return { id: Number(r.rows[0].id), text: r.rows[0].text };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/health') {
      const ok = await dbOk();
      return json(res, ok ? 200 : 503, { status: ok ? 'ok' : 'unhealthy', database: ok ? 'reachable' : 'unreachable', sha });
    }
    if (url.pathname === '/api/notes' && req.method === 'GET') return json(res, 200, { notes: await notes() });
    if (url.pathname === '/api/notes' && req.method === 'POST') {
      const raw = await readBody(req);
      let text = '';
      try { text = String((JSON.parse(raw) as { text?: unknown }).text ?? ''); } catch { text = new URLSearchParams(raw).get('text') ?? ''; }
      if (!text.trim()) return json(res, 400, { error: 'text is required' });
      return json(res, 201, await addNote(text.trim()));
    }
    if (url.pathname === '/notes' && req.method === 'POST') {
      const text = new URLSearchParams(await readBody(req)).get('text') ?? '';
      if (text.trim()) await addNote(text.trim());
      res.writeHead(303, { location: '/' });
      return res.end();
    }
    if (url.pathname === '/' && req.method === 'GET') {
      const list = (await notes()).map((n) => '<li data-note-id="' + n.id + '">' + esc(n.text) + '</li>').join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><head><title>Notes board</title></head><body>\n<h1>Notes board</h1>\n<form method="post" action="/notes"><label>Note <input name="text" id="note-text"></label> <button type="submit" id="add-note">Add note</button></form>\n<ul id="notes">' + list + '</ul>\n<p id="build">Build ' + esc(sha.slice(0, 12)) + '</p>\n</body></html>');
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  } catch (e) {
    json(res, 503, { error: (e as Error).message });
  }
});

server.listen(port, process.env.HOST ?? '0.0.0.0', () => {
  const a = server.address();
  console.log('notes board listening on ' + (typeof a === 'object' && a ? a.port : port));
});
