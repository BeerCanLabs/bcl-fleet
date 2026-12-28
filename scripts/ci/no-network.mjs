// Loaded into the Node processes of a test file by scripts/ci/test.mjs. A connection to anything but this machine is
// refused at once and written down, and the test file then fails with the address, even when the code under test carries on
// without an answer. scripts/ci/no-network-git does the same for git. Python, browsers and npm in Thanos's sandbox are not
// covered: they do not take these settings.
import dns from 'node:dns';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d+){3}|0\.0\.0\.0|::1?|::ffff:127(\.\d+){3})$/i;
/** Addresses kept for documentation (RFC 5737): a test uses one for a server that never answers. */
const NEVER_ANSWERS = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/;
/** Names kept for tests and examples (RFC 2606). They do not exist, so nothing asks for them outside. */
const NO_SUCH_NAME = /(^|\.)(test|invalid|example|example\.(com|net|org))$/i;

const done = Symbol.for('bcl.no-network');
if (!globalThis[done]) {
  globalThis[done] = true;

  /** The error for an address outside, or undefined when it may be reached. */
  const refuse = (host, port) => {
    const name = String(host ?? 'localhost').replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (LOOPBACK.test(name) || NEVER_ANSWERS.test(name)) return undefined;
    if (!NO_SUCH_NAME.test(name) && process.env.BCL_NO_NETWORK) appendFileSync(process.env.BCL_NO_NETWORK, `${name}${port ? `:${port}` : ''}\n`);
    return Object.assign(new Error(`getaddrinfo ENOTFOUND ${name} (tests do not reach the network)`), { code: 'ENOTFOUND', errno: -3008, syscall: 'getaddrinfo', hostname: name });
  };

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const [first, second] = Array.isArray(args[0]) ? args[0] : args;
    const to = first && typeof first === 'object' ? first : typeof first === 'string' && !/^\d+$/.test(first) ? { path: first } : { port: first, host: typeof second === 'string' ? second : undefined };
    const err = to.path ? undefined : refuse(to.host, to.port);
    if (!err) return connect.apply(this, args);
    process.nextTick(() => this.destroy(err));
    return this;
  };

  const { lookup } = dns;
  dns.lookup = Object.assign((host, options, callback) => {
    const err = host && refuse(host);
    if (!err) return lookup(host, options, callback);
    process.nextTick(typeof options === 'function' ? options : callback, err);
    return {};
  }, lookup);
  const lookupLater = dns.promises.lookup;
  dns.promises.lookup = async (host, options) => {
    const err = host && refuse(host);
    if (err) throw err;
    return lookupLater(host, options);
  };
  syncBuiltinESMExports();
}
