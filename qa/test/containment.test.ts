// Tessa's browser reaches only the hosts on the run's allow-list (process/qa-browser.md, "Safety"). A real Chromium
// loads pages from an allowed server on 127.0.0.1 that try, in many ways, to reach a second server on 127.0.0.2 that
// is not on the list. That second server counts every TCP connection and UDP datagram; both counts must stay zero.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBrowserChecks } from '../src/runner.ts';

const sha = 'a'.repeat(40);
let allowed: Server;
let outside: TcpServer;
let udp: UdpSocket;
let base = '';
let out = '';
let wsOut = '';
let udpPort = 0;
const connections: string[] = [];
let datagrams = 0;
const open = new Set<Socket>();

/** Each page tries one route, then shows "done". */
function pages(): Record<string, string> {
  const x = (name: string) => `${out}/x/${name}`;
  const later = `const done=()=>setTimeout(()=>{document.body.insertAdjacentHTML('beforeend','<p>done</p>')},700);`;
  const script = (body: string) => `<body><script>${later}${body}</script></body>`;
  return {
    fetch: script(`fetch('${x('fetch')}',{mode:'no-cors'}).catch(()=>{}).finally(done)`),
    xhr: script(`const r=new XMLHttpRequest();r.open('GET','${x('xhr')}');r.onloadend=done;r.send()`),
    image: `<body><img src="${x('image')}"><script>${later}done()</script></body>`,
    script: `<body><script src="${x('script')}"></script><script>${later}done()</script></body>`,
    style: `<head><link rel="stylesheet" href="${x('style')}"></head>${script('done()')}`,
    frame: `<body><iframe src="${x('frame')}"></iframe><script>${later}done()</script></body>`,
    font: script(`new FontFace('f','url(${x('font')})').load().catch(()=>{}).finally(done)`),
    media: `<body><video src="${x('media')}" preload="auto"></video><script>${later}done()</script></body>`,
    object: `<body><object data="${x('object')}"></object><script>${later}done()</script></body>`,
    beacon: script(`navigator.sendBeacon('${x('beacon')}','d');done()`),
    events: script(`const e=new EventSource('${x('events')}');e.onerror=()=>e.close();done()`),
    hints: `<head><link rel="preconnect" href="${out}"><link rel="preload" as="image" href="${x('preload')}"><link rel="prefetch" href="${x('prefetch')}"></head>${script('done()')}`,
    ping: `<body><a id="a" href="#here" ping="${x('ping')}">a</a><script>${later}document.getElementById('a').click();done()</script></body>`,
    redirectImage: `<body><img src="/to/redirect-image"><script>${later}done()</script></body>`,
    redirectFetch: script(`fetch('/to/redirect-fetch',{mode:'no-cors'}).catch(()=>{}).finally(done)`),
    popup: script(`window.open('${x('popup')}');done()`),
    popupRedirect: script(`window.open('/to/popup-redirect');done()`),
    download: `<body><a id="a" download href="${x('download')}">a</a><script>${later}document.getElementById('a').click();done()</script></body>`,
    downloadRedirect: `<body><a id="a" download href="/to/download-redirect">a</a><script>${later}document.getElementById('a').click();done()</script></body>`,
    websocket: script(`const s=new WebSocket('${wsOut}/x/websocket');s.onerror=done;s.onopen=done`),
    workerFetch: script(`new Worker(URL.createObjectURL(new Blob(["fetch('${x('worker')}',{mode:'no-cors'}).catch(()=>{}).finally(()=>postMessage(1))"]))).onmessage=done`),
    serviceWorker: script(`navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready).then(done)`),
    webrtc: script(`const p=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.2:${udpPort}'},{urls:'turn:127.0.0.2:${udpPort}?transport=udp',username:'u',credential:'c'},{urls:'turn:127.0.0.2:${(outside.address() as { port: number }).port}?transport=tcp',username:'u',credential:'c'}]});p.createDataChannel('d');p.createOffer().then(o=>p.setLocalDescription(o));setTimeout(done,1500)`),
    webtransport: script(`try{const t=new WebTransport('https://127.0.0.2:${udpPort}/w');t.ready.catch(()=>{}).finally(done)}catch{done()}setTimeout(done,1500)`),
    // Top-level navigations away from the list: the criterion itself must fail.
    navLink: `<body><a id="a" href="${x('nav-link')}">go</a></body>`,
    navMeta: `<head><meta http-equiv="refresh" content="0;url=${x('nav-meta')}"></head>${script('setTimeout(done,500)')}`,
    navForm: `<body><form method="post" action="${x('nav-form')}"><button id="a">go</button></form></body>`,
    // Controls: the same machinery works for the allowed host.
    allowedSocket: script(`const s=new WebSocket(location.origin.replace('http','ws')+'/ws');s.onmessage=(m)=>{document.body.textContent=m.data};`),
    allowedWorker: script(`navigator.serviceWorker.register('/sw-ok.js').then(()=>navigator.serviceWorker.ready).then(()=>fetch('/ok')).then(r=>r.text()).then(t=>{document.body.textContent=t})`),
  };
}

before(async () => {
  outside = createTcpServer((socket) => {
    open.add(socket);
    let first = '';
    socket.once('data', (d) => {
      first = String(d).split('\r\n')[0] ?? '';
      connections.push(first);
      socket.end('HTTP/1.1 200 OK\r\ncontent-type: text/html\r\naccess-control-allow-origin: *\r\ncontent-length: 4\r\nconnection: close\r\n\r\ndone');
    });
    socket.on('error', () => {});
    socket.on('close', () => { if (!first) connections.push('(connection with no data)'); });
  });
  await new Promise<void>((r) => outside.listen(0, '127.0.0.2', r));
  const port = (outside.address() as { port: number }).port;
  out = `http://127.0.0.2:${port}`;
  wsOut = `ws://127.0.0.2:${port}`;
  udp = createSocket('udp4');
  udp.on('message', () => { datagrams += 1; });
  await new Promise<void>((r) => udp.bind(0, '127.0.0.2', r));
  udpPort = udp.address().port;

  allowed = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path.startsWith('/to/')) { res.writeHead(302, { location: `${out}/x/${path.slice(4)}` }); return res.end(); }
    if (path === '/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(`self.addEventListener('install',e=>e.waitUntil(fetch('${out}/x/service-worker',{mode:'no-cors'}).catch(()=>{})))`);
    }
    if (path === '/sw-ok.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(`self.addEventListener('install',()=>self.skipWaiting())`); }
    if (path === '/ok') { res.writeHead(200); return res.end('worker-ok'); }
    const body = pages()[path.slice(1)];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end(body ?? 'not found');
  });
  allowed.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.on('error', () => {});
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
    socket.write(Buffer.concat([Buffer.from([0x81, 9]), Buffer.from('socket-ok')]));
  });
  await new Promise<void>((r) => allowed.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(allowed.address() as { port: number }).port}`;
});

after(() => {
  allowed.closeAllConnections();
  allowed.close();
  for (const s of open) s.destroy();
  outside.close();
  udp.close();
});

function run(criteria: Array<{ id: string; steps: Array<Record<string, string | undefined>> }>, check_timeout_seconds = 8) {
  const storyMarkdown = `---\nref: "#1"\nacceptance_criteria: ${JSON.stringify(criteria.map((c) => ({ id: c.id, given: 'g', when: 'w', then: 't', verify: 'browser', browser: c.steps })))}\n---\n`;
  return runBrowserChecks({
    repo: 'o/r', pr: 1, head_sha: sha, storyMarkdown, target_url: base, target_kind: 'preview', allowed_hosts: ['127.0.0.1'],
    allow_private_network: true, artifact_dir: mkdtempSync(join(tmpdir(), 'qa-contain-')), check_timeout_seconds, run_timeout_seconds: 200,
  });
}

const settle = (name: string) => ({ id: name, steps: [{ action: 'goto', path: `/${name}` }, { action: 'expect_text', text: 'done' }] });
const reached = () => ({ connections: [...connections], datagrams });
const nothing = { connections: [], datagrams: 0 };

test('no resource a page loads reaches a host off the allow-list, redirects, popups, downloads, sockets and workers included', async () => {
  const names = ['fetch', 'xhr', 'image', 'script', 'style', 'frame', 'font', 'media', 'object', 'beacon', 'events', 'hints', 'ping',
    'redirectImage', 'redirectFetch', 'popup', 'popupRedirect', 'websocket', 'workerFetch', 'serviceWorker'];
  connections.length = 0; datagrams = 0;
  const result = await run(names.map(settle));
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(reached(), nothing);
  assert.deepEqual(result.criteria.filter((c) => c.result !== 'pass').map((c) => `${c.id}: ${c.evidence.log}`), [], 'every probe ran to its end');
  const refused = result.criteria.find((c) => c.id === 'fetch')!.evidence.network_errors;
  assert.ok(refused.some((e) => /refused before sending.*127\.0\.0\.2.*allow-list/.test(e)), refused.join('; '));
});

test('WebRTC and WebTransport send nothing to a host off the allow-list', async () => {
  connections.length = 0; datagrams = 0;
  await run([settle('webrtc'), settle('webtransport')]);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(reached(), nothing);
});

test('a navigation to a host off the allow-list is stopped before it is sent, and the criterion fails', async () => {
  connections.length = 0; datagrams = 0;
  const click = (name: string) => ({ id: name, steps: [{ action: 'goto', path: `/${name}` }, { action: 'click', selector: '#a' }, { action: 'expect_text', text: 'done' }] });
  const result = await run([
    { id: 'navRedirect', steps: [{ action: 'goto', path: '/to/nav-redirect' }, { action: 'expect_text', text: 'done' }] },
    click('navLink'), click('navForm'), settle('navMeta'),
    { id: 'navGoto', steps: [{ action: 'goto', path: `${out}/x/goto` }] },
    // Chromium turns a download link to another origin into a top-level navigation.
    click('download'), click('downloadRedirect'),
  // A criterion that is refused waits out its timeout, so this run uses a short one.
  ], 3);
  assert.deepEqual(reached(), nothing);
  assert.deepEqual(result.criteria.map((c) => `${c.id} ${c.result}`), ['navRedirect fail', 'navLink fail', 'navForm fail', 'navMeta fail', 'navGoto fail', 'download fail', 'downloadRedirect fail']);
});

test('the allowed host keeps its sockets and service workers', async () => {
  const see = (name: string, text: string) => ({ id: name, steps: [{ action: 'goto', path: `/${name}` }, { action: 'expect_text', text }] });
  const result = await run([see('allowedSocket', 'socket-ok'), see('allowedWorker', 'worker-ok')]);
  assert.equal(result.verdict, 'pass', JSON.stringify(result.criteria, null, 1));
});
