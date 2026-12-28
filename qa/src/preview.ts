// Tiny static preview server for fixture stories and local demos. No secrets, no product data.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

export interface PreviewServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

function send(res: ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
}

export async function startPreview(root: string, port = 0): Promise<PreviewServer> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const host = req.headers.host ?? '127.0.0.1';
    const url = new URL(req.url ?? '/', `http://${host}`);
    if (url.pathname === '/hang') {
      return; // never responds; used to prove timeouts
    }
    if (url.pathname === '/health') {
      send(res, 200, JSON.stringify({ ok: true }), 'application/json; charset=utf-8');
      return;
    }
    if (url.pathname === '/console-error') {
      send(res, 200, `<!doctype html><title>error</title><script>console.error('preview boom'); fetch('/missing-asset.json')</script><p>Broken preview</p>`, TYPES['.html']);
      return;
    }
    // A path that is not valid percent-encoding is kept as written, so it is looked up as a file
    // name as written and gets the usual 404, instead of throwing and stopping the server.
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      rel = url.pathname;
    }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = normalize(join(root, rel));
    if (!file.startsWith(normalize(root + sep))) {
      send(res, 403, 'forbidden');
      return;
    }
    const candidate = existsSync(file) && statSync(file).isFile() ? file : join(root, rel.replace(/^\//, ''), 'index.html');
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      send(res, 404, 'not found');
      return;
    }
    send(res, 200, readFileSync(candidate), TYPES[extname(candidate)] ?? 'application/octet-stream');
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('preview server failed to bind');
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: () => new Promise((resolve, reject) => {
      server.closeAllConnections?.();
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node src/preview.ts <directory> [port]');
    process.exit(2);
  }
  const port = process.argv[3] ? Number(process.argv[3]) : 4173;
  const preview = await startPreview(dir, port);
  console.log(preview.url);
}
