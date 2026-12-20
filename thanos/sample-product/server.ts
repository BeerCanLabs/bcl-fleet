// Sample database-backed website for testing Thanos and Tessa locally: a notes board.
// Serves HTML pages and a small JSON API, both backed by a SQLite database file (NOTES_DB).
// GET /health reports whether the database answers.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const dbPath = process.env.NOTES_DB;
const port = Number(process.env.PORT ?? '8080');
const sha = process.env.BUILD_SHA ?? 'unknown';

function openDb(): DatabaseSync | undefined {
  if (!dbPath) return undefined;
  try {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at TEXT NOT NULL)');
    return db;
  } catch {
    return undefined;
  }
}

function dbOk(): boolean {
  const db = openDb();
  if (!db) return false;
  try { db.prepare('SELECT count(*) AS n FROM notes').get(); return true; } catch { return false; } finally { db.close(); }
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

function notes(): Array<{ id: number; text: string }> {
  const db = openDb();
  if (!db) throw new Error('database unavailable');
  try { return db.prepare('SELECT id, text FROM notes ORDER BY id').all() as Array<{ id: number; text: string }>; } finally { db.close(); }
}

function addNote(text: string): { id: number; text: string } {
  const db = openDb();
  if (!db) throw new Error('database unavailable');
  try {
    const r = db.prepare('INSERT INTO notes (text, created_at) VALUES (?, ?)').run(text, new Date().toISOString());
    return { id: Number(r.lastInsertRowid), text };
  } finally { db.close(); }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/health') {
      const ok = dbOk();
      return json(res, ok ? 200 : 503, { status: ok ? 'ok' : 'unhealthy', database: ok ? 'reachable' : 'unreachable', sha });
    }
    if (url.pathname === '/api/notes' && req.method === 'GET') return json(res, 200, { notes: notes() });
    if (url.pathname === '/api/notes' && req.method === 'POST') {
      const raw = await readBody(req);
      let text = '';
      try { text = String((JSON.parse(raw) as { text?: unknown }).text ?? ''); } catch { text = new URLSearchParams(raw).get('text') ?? ''; }
      if (!text.trim()) return json(res, 400, { error: 'text is required' });
      return json(res, 201, addNote(text.trim()));
    }
    if (url.pathname === '/notes' && req.method === 'POST') {
      const text = new URLSearchParams(await readBody(req)).get('text') ?? '';
      if (text.trim()) addNote(text.trim());
      res.writeHead(303, { location: '/' });
      return res.end();
    }
    if (url.pathname === '/' && req.method === 'GET') {
      const list = notes().map((n) => `<li data-note-id="${n.id}">${esc(n.text)}</li>`).join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><title>Notes board</title></head><body>
<h1>Notes board</h1>
<form method="post" action="/notes"><label>Note <input name="text" id="note-text"></label> <button type="submit" id="add-note">Add note</button></form>
<ul id="notes">${list}</ul>
<p id="build">Build ${esc(sha.slice(0, 12))}</p>
</body></html>`);
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  } catch (e) {
    json(res, 503, { error: (e as Error).message });
  }
});

server.listen(port, '127.0.0.1', () => {
  const a = server.address();
  console.log(`notes board listening on ${typeof a === 'object' && a ? a.port : port}`);
});
