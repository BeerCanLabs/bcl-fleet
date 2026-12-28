// The browser Tessa uses. Every request Chromium makes, of any kind and at every redirect hop, goes through a filtering
// proxy on this machine, which refuses a host that the run's policy does not allow before anything is sent to it.
// Chromium is also told not to resolve names or use UDP on its own, so there is no way round the proxy.

import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { chromium, type Browser, type LaunchOptions } from 'playwright';
import { bareHost } from './allowlist.ts';
import { pinnedLookup, resolveHost, type NetworkPolicy } from './network.ts';

export interface GuardProxy {
  url: string;
  /** One line per refused request: method and origin only, never a path or query. */
  refused: string[];
  close: () => Promise<void>;
}

export async function startGuardProxy(policy: NetworkPolicy): Promise<GuardProxy> {
  const refused: string[] = [];
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    return socket;
  };
  let ownPort = 0;
  const check = async (method: string, origin: string, hostname: string, port: number) => {
    const resolved = await resolveHost(hostname, policy);
    const self = resolved.ok && port === ownPort && resolved.addresses.some((a) => a.address === '127.0.0.1');
    if (resolved.ok && !self) return resolved.addresses;
    refused.push(`${method} ${origin} refused before sending: ${resolved.ok ? 'the guard proxy itself' : resolved.reason}`);
    return undefined;
  };

  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
      if (url.protocol !== 'http:') throw new Error('not http');
    } catch {
      res.destroy();
      return;
    }
    const port = Number(url.port || 80);
    const addresses = await check(req.method ?? 'GET', url.origin, url.hostname, port);
    if (!addresses) {
      // The body is fixed: nothing from the refused address may appear on the page.
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end('blocked');
      return;
    }
    const headers: IncomingHttpHeaders = { ...req.headers, host: url.host };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const up = httpRequest({ host: bareHost(url.hostname), port, method: req.method, path: url.pathname + url.search, headers, lookup: pinnedLookup(addresses), agent: false }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    up.on('socket', track);
    // Dropped, not answered, so the browser reports an unreachable preview as a network error.
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  };

  const server = createServer((req, res) => { void forward(req, res).catch(() => res.destroy()); });
  server.on('connection', track);
  // HTTPS and WebSockets arrive as CONNECT host:port.
  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => {});
    void (async () => {
      const target = new URL(`https://${req.url}`);
      const port = Number(target.port || 443);
      const addresses = await check('CONNECT', `${target.hostname}:${port}`, target.hostname, port);
      if (!addresses) {
        client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      const up = track(connect({ host: bareHost(target.hostname), port, lookup: pinnedLookup(addresses) }));
      up.on('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      up.on('error', () => client.destroy());
      client.on('close', () => up.destroy());
    })().catch(() => client.destroy());
  });
  server.on('upgrade', (_req, socket) => socket.destroy());

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('the guard proxy failed to bind');
  ownPort = address.port;
  return {
    url: `http://127.0.0.1:${ownPort}`,
    refused,
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function launch(options: LaunchOptions): Promise<Browser> {
  const executablePath = process.env.QA_BROWSER_PATH;
  try {
    return await chromium.launch({ ...options, executablePath: executablePath || undefined });
  } catch (first) {
    try {
      return await chromium.launch({ ...options, executablePath: '/usr/bin/google-chrome' });
    } catch {
      throw first;
    }
  }
}

export interface GuardedBrowser {
  browser: Browser;
  refused: string[];
  close: () => Promise<void>;
}

export async function launchGuardedBrowser(policy: NetworkPolicy): Promise<GuardedBrowser> {
  const proxy = await startGuardProxy(policy);
  try {
    const browser = await launch({
      headless: true,
      // "<-loopback>" sends loopback through the proxy too; Chromium would otherwise connect to it directly.
      proxy: { server: proxy.url, bypass: '<-loopback>' },
      args: [
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-quic',
        '--dns-prefetch-disable',
        '--disable-background-networking',
      ],
    });
    return {
      browser,
      refused: proxy.refused,
      close: async () => {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([browser.close().catch(() => undefined), new Promise((r) => { timer = setTimeout(r, 5_000); })]);
        clearTimeout(timer);
        await proxy.close();
      },
    };
  } catch (err) {
    await proxy.close();
    throw err;
  }
}
