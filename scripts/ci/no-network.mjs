// Loaded into the Node processes of a test file by scripts/ci/test.mjs. A connection to anything but this machine is
// refused at once and written down, and the test file then fails with the address, even when the code under test carries on
// without an answer. scripts/ci/no-network-git does the same for git. Not covered, because they do not take these settings:
// Python, browsers, npm in Thanos's sandbox, and a program started with an environment that leaves NODE_OPTIONS out.
import dns from 'node:dns';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d+){3}|0\.0\.0\.0|::1?|(0+:){7}0*1|::ffff:127(\.\d+){3})$/i;
/** The addresses this machine has itself. */
const OWN = new Set(Object.values(networkInterfaces()).flatMap((all) => all?.map((a) => a.address) ?? []));
/** Addresses kept for documentation (RFC 5737): a test uses one for a server that never answers. */
const NEVER_ANSWERS = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/;
/** Names kept for tests and examples (RFC 2606). Tests use them for "some address", so they are refused without failing the file. */
const NO_SUCH_NAME = /(^|\.)(test|invalid|example|example\.(com|net|org))$/i;

const done = Symbol.for('bcl.no-network');
if (!globalThis[done]) {
  globalThis[done] = true;

  /** The error for an address outside, or undefined when it may be reached. */
  const refuse = (host, port) => {
    const name = String(host || 'localhost').replace(/^\[|\]$/g, '').replace(/\.$/, '').replace(/%.*$/, '');
    if (LOOPBACK.test(name) || OWN.has(name) || NEVER_ANSWERS.test(name)) return undefined;
    if (!NO_SUCH_NAME.test(name) && process.env.BCL_NO_NETWORK) {
      // The folder is gone when a program outlives its test file.
      try { appendFileSync(process.env.BCL_NO_NETWORK, `${name}${port ? `:${port}` : ''}\n`); } catch { /* nobody reads it any more */ }
    }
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
  dns.lookup = Object.defineProperties((host, options, callback) => {
    const err = host && refuse(host);
    if (!err) return lookup(host, options, callback);
    process.nextTick(typeof options === 'function' ? options : callback, err);
    return {};
  }, Object.getOwnPropertyDescriptors(lookup));
  const lookupLater = dns.promises.lookup;
  dns.promises.lookup = async (host, options) => {
    const err = host && refuse(host);
    if (err) throw err;
    return lookupLater(host, options);
  };
  // util.promisify(dns.lookup) answers { address, family } through this.
  Object.defineProperty(dns.lookup, promisify.custom, { value: dns.promises.lookup });
  // Every other question to a name server leaves this machine.
  for (const api of [dns, dns.Resolver.prototype, dns.promises, dns.promises.Resolver.prototype]) {
    const later = api === dns.promises || api === dns.promises.Resolver.prototype;
    for (const name of Object.getOwnPropertyNames(api).filter((n) => /^(resolve|reverse)/.test(n))) {
      const ask = api[name];
      api[name] = function (host, ...rest) {
        const err = refuse(host);
        if (!err) return ask.call(this, host, ...rest);
        if (later) return Promise.reject(err);
        process.nextTick(rest.at(-1), err);
        return {};
      };
    }
  }
  syncBuiltinESMExports();
}
