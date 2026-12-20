// GitHub App JWT (RS256), signed in memory. The private key is never written, logged or returned.

import { createSign } from 'node:crypto';

function b64url(data: Buffer | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  return buf.toString('base64url');
}

/** App JWT: issuer is the app id, lifetime under 10 minutes. */
export function signAppJwt(appId: string, privateKeyPem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const sig = createSign('RSA-SHA256').update(data).sign(privateKeyPem);
  return `${data}.${b64url(sig)}`;
}
