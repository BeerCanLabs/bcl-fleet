// Resolve a credential reference into the environment of a cloud CLI child process (docs/thanos-environments.md section 1
// and "Credentials held in Keymaster"). References are names. Resolved values stay in memory and are never printed or recorded.

import type { Cloud } from './record.ts';
import { runUnscrubbedStdout } from './exec.ts';
import { createSign, createPrivateKey } from 'node:crypto';
import { rememberSecretValue, rememberSecretPiece, scrub } from './secrets.ts';

export interface ResolvedCredential {
  ok: boolean;
  /** Why the reference could not be resolved. */
  reason?: string;
  /** Extra variables for the cloud CLI. Never logged. */
  env: Record<string, string>;
  /** Arguments that select the identity, for example --profile. */
  args: string[];
  /** Short description safe to show, for example "AWS profile thanos". */
  describe: string;
  /** How the reference is delivered. */
  via: 'local' | 'keymaster' | 'profile' | 'env' | 'default' | 'account';
  /** Keymaster only: true when the factory harness delivered the credential into this process environment. */
  delivered?: boolean;
  /**
   * GCP Keymaster service-account key: the key to mint a short-lived access token from. In memory only.
   * resolveCredentialAsync exchanges it for a token; until then ok is false, so a caller that does not wait never
   * runs a cloud CLI without the token.
   */
  gcpServiceAccount?: GcpServiceAccountKey;
  /** AWS Keymaster: the role to assume. resolveCredentialAsync does it; until then ok is false, as for a GCP key. */
  awsRole?: AwsRole;
  /** AWS Keymaster only: true when the child environment must not carry the machine's own AWS credentials. */
  isolateAws?: boolean;
  /** The variables the harness may deliver the value in. They are never passed on to a child process. */
  deliveredIn?: string[];
  /** GCP Keymaster only: true when the child environment must not carry the machine's own Google credentials. */
  isolateGcp?: boolean;
}

export interface AwsRole {
  roleArn: string;
  externalId?: string;
  /** Keys that may do nothing but assume the role. Without them the machine's own AWS identity assumes it. */
  keys?: Record<string, string>;
}

export interface GcpServiceAccountKey {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

const REF = /^(local|aws-default|gcp-default|(keymaster|aws-profile|gcp-account|env):[A-Za-z0-9_./:@-]{1,120})$/;

export function credentialRefValid(ref: string): boolean {
  return REF.test(ref);
}

/** Whether a reference form can be used for this cloud (docs/thanos-environments.md section 1). */
export function credentialRefFitsCloud(cloud: Cloud, ref: string): boolean {
  if (cloud === 'local') return ref === 'local';
  if (ref === 'local') return false;
  if (ref.startsWith('keymaster:') || ref.startsWith('env:')) return true;
  if (cloud === 'aws') return ref === 'aws-default' || ref.startsWith('aws-profile:');
  return ref === 'gcp-default' || ref.startsWith('gcp-account:');
}

/** The environment variable names a keymaster:<agent>/<name> credential can be delivered under. */
export function keymasterVariableNames(ref: string): string[] {
  const name = ref.slice('keymaster:'.length).split('/').slice(1).join('/');
  const upper = name.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
  return [...new Set([name, upper])].filter(Boolean);
}

const AWS_FORM = 'a JSON object with role_arn (and external_id when the role asks for one); aws_access_key_id and aws_secret_access_key may be added for keys that can only assume that role';
const ROLE_ARN = /^arn:aws(?:-cn|-us-gov)?:iam::[0-9]{12}:role\/[\w+=,.@/-]{1,576}$/;

function keymaster(cloud: Cloud, ref: string, env: NodeJS.ProcessEnv): ResolvedCredential {
  const vars = keymasterVariableNames(ref);
  const found = vars.find((v) => typeof env[v] === 'string' && env[v]!.trim() !== '');
  const fail = (reason: string, delivered: boolean): ResolvedCredential => ({ ok: false, reason, env: {}, args: [], describe: ref, via: 'keymaster', delivered, ...(cloud === 'gcp' ? { isolateGcp: true } : { isolateAws: true }), deliveredIn: vars });
  const names = vars.map((v) => v).join(' or ');
  if (!found) {
    return fail(`credential reference ${ref} is held in factory Keymaster, but the factory harness did not deliver it into the environment where Thanos runs (looked for ${names}); Thanos uses it only where the factory harness runs him`, false);
  }
  const value = env[found]!;
  rememberSecretValue(value);
  const unusable = (form: string) => fail(`credential reference ${ref} was delivered by the factory harness in ${found}, but its value is not ${form}; the value is not repeated`, true);
  if (cloud === 'aws') {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return unusable(AWS_FORM); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unusable(AWS_FORM);
    const o = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), v]));
    const id = o.aws_access_key_id ?? o.accesskeyid;
    const secret = o.aws_secret_access_key ?? o.secretaccesskey;
    const token = o.aws_session_token ?? o.sessiontoken;
    for (const v of [id, secret, token]) if (typeof v === 'string') rememberSecretValue(v);
    const hasKeys = typeof id === 'string' && typeof secret === 'string' && Boolean(id && secret);
    const keys: Record<string, string> = hasKeys ? { AWS_ACCESS_KEY_ID: id as string, AWS_SECRET_ACCESS_KEY: secret as string } : {};
    if (hasKeys && typeof token === 'string' && token) keys.AWS_SESSION_TOKEN = token;
    if (o.role_arn !== undefined) {
      if (typeof o.role_arn !== 'string' || !ROLE_ARN.test(o.role_arn)) return unusable('usable: its role_arn is not the ARN of an IAM role');
      if (o.external_id !== undefined && (typeof o.external_id !== 'string' || !/^[\w+=,.@:/-]{2,1224}$/.test(o.external_id))) return unusable('usable: its external_id is not one AWS accepts');
      if (!hasKeys && (id !== undefined || secret !== undefined)) return unusable(AWS_FORM);
      return { ...fail(`the role in credential reference ${ref} has not been assumed yet`, true), awsRole: { roleArn: o.role_arn, ...(typeof o.external_id === 'string' ? { externalId: o.external_id } : {}), ...(hasKeys ? { keys } : {}) } };
    }
    if (!hasKeys) return unusable(AWS_FORM);
    // Keys with a session token expire by themselves. Keys without one last until someone removes them.
    if (!keys.AWS_SESSION_TOKEN) return fail(`credential reference ${ref} holds AWS access keys that do not expire, and Thanos does not deploy with those. Store a role for him to assume instead, as ${AWS_FORM}`, true);
    return { ok: true, env: keys, args: [], describe: `the Keymaster credential ${ref} delivered by the factory harness (temporary keys)`, via: 'keymaster', delivered: true, isolateAws: true, deliveredIn: vars };
  }
  // gcp: an access token, a JSON object with access_token, or a service-account JSON key (docs/thanos-environments.md,
  // "GCP service-account keys in Keymaster, and partial secret echoes"). Never written to a file.
  let token = value.trim();
  if (token.startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(token); } catch { return unusable('a Google access token, a JSON object with access_token, or a Google service-account JSON key'); }
    const o = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
    if (o.type === 'service_account') {
      const bad = (why: string): ResolvedCredential => ({ ...unusable('a usable Google service-account key (' + why + ')'), isolateGcp: true });
      if (typeof o.client_email !== 'string' || !o.client_email.trim()) return bad('client_email is missing');
      if (typeof o.private_key !== 'string' || !o.private_key.trim()) return bad('private_key is missing');
      const pem = o.private_key.replace(/\\n/g, '\n');
      if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(pem)) return bad('private_key is not an RSA private key in PEM form');
      try { if (createPrivateKey(pem).asymmetricKeyType !== 'rsa') return bad('private_key is not an RSA private key'); } catch { return bad('private_key is not an RSA private key'); }
      if (o.token_uri !== undefined && typeof o.token_uri !== 'string') return bad('token_uri is not a string');
      const override = env.BCL_THANOS_GCP_TOKEN_ENDPOINT?.trim();
      const tokenUri = override || (typeof o.token_uri === 'string' && o.token_uri.trim() ? o.token_uri.trim() : GOOGLE_TOKEN_URI);
      if (!tokenEndpointAllowed(tokenUri)) return bad(override ? 'BCL_THANOS_GCP_TOKEN_ENDPOINT is not https://oauth2.googleapis.com/token or an address on this machine' : 'token_uri is not https://oauth2.googleapis.com/token or an address on this machine');
      rememberSecretPiece(pem);
      return {
        ok: false,
        reason: 'credential reference ' + ref + ' is a Google service-account key whose access token has not been minted yet',
        env: {}, args: [], describe: ref, via: 'keymaster', delivered: true, isolateGcp: true, deliveredIn: vars,
        gcpServiceAccount: { clientEmail: o.client_email.trim(), privateKey: pem, tokenUri },
      };
    }
    if (typeof o.access_token !== 'string' || !o.access_token) return { ...unusable('a Google access token, a JSON object with access_token, or a Google service-account JSON key'), isolateGcp: true };
    token = o.access_token;
    rememberSecretValue(token);
  }
  if (/\s/.test(token)) return { ...unusable('a Google access token, a JSON object with access_token, or a Google service-account JSON key'), isolateGcp: true };
  return { ok: true, env: { CLOUDSDK_AUTH_ACCESS_TOKEN: token, GOOGLE_OAUTH_ACCESS_TOKEN: token }, args: [], describe: 'the Keymaster credential ' + ref + ' delivered by the factory harness', via: 'keymaster', delivered: true, isolateGcp: true, deliveredIn: vars };
}

const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';

/** The signed assertion goes only to Google's token endpoint or to a stand-in on this machine. */
export function tokenEndpointAllowed(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:' && u.hostname === 'oauth2.googleapis.com' && u.pathname === '/token') return true;
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  return local && (u.protocol === 'http:' || u.protocol === 'https:');
}

function b64url(b: Buffer | string): string {
  return Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Minted tokens, per key and endpoint, reused within one Thanos command until shortly before they expire. */
const minted = new Map<string, { token: string; expiresAt: number }>();

async function mintGcpToken(ref: string, key: GcpServiceAccountKey): Promise<{ token?: string; reason?: string }> {
  const cacheKey = key.clientEmail + '\n' + key.tokenUri + '\n' + key.privateKey;
  const hit = minted.get(cacheKey);
  if (hit && hit.expiresAt - 60_000 > Date.now()) return { token: hit.token };
  const where = 'the Keymaster credential ' + ref + ' delivered by the factory harness';
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: key.clientEmail, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: key.tokenUri, iat: now, exp: now + 3600 }));
  let assertion: string;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(header + '.' + claims);
    assertion = header + '.' + claims + '.' + b64url(signer.sign(key.privateKey));
  } catch {
    return { reason: 'the private_key of the service-account key in ' + where + ' could not sign; the value is not repeated' };
  }
  rememberSecretPiece(assertion);
  let res: Response;
  try {
    res = await fetch(key.tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + encodeURIComponent(assertion),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    const code = (e as { cause?: { code?: string }; name?: string }).cause?.code ?? (e as Error).name;
    return { reason: 'GCP did not give an access token for the service-account key in ' + where + ': the token endpoint could not be reached (' + scrub(String(code)) + ')' };
  }
  let body: { access_token?: unknown; expires_in?: unknown } = {};
  try { body = (await res.json()) as typeof body; } catch { /* handled below */ }
  if (typeof body.access_token === 'string' && body.access_token) rememberSecretPiece(body.access_token);
  if (!res.ok) return { reason: 'GCP did not give an access token for the service-account key in ' + where + ': the token endpoint answered HTTP ' + res.status };
  if (typeof body.access_token !== 'string' || !body.access_token) return { reason: 'GCP did not give an access token for the service-account key in ' + where + ': the token endpoint answered without an access_token' };
  const ttl = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
  minted.set(cacheKey, { token: body.access_token, expiresAt: Date.now() + ttl * 1000 });
  return { token: body.access_token };
}

/** Assumed roles, reused within one Thanos command while half an hour is left: a deploy waits up to 20 minutes with one. */
const assumed = new Map<string, { env: Record<string, string>; expiresAt: number }>();

/** One hour: the longest every role allows. */
async function assumeRole(c: ResolvedCredential, base: NodeJS.ProcessEnv): Promise<{ env?: Record<string, string>; reason?: string }> {
  const role = c.awsRole!;
  const cacheKey = JSON.stringify(role);
  const hit = assumed.get(cacheKey);
  if (hit && hit.expiresAt - 1_800_000 > Date.now()) return { env: hit.env };
  // With keys, only those; without, the identity of the machine, which is allowed to assume the role.
  const childEnv = role.keys ? credentialChildEnv({ ...c, env: role.keys }, base) : { ...base };
  for (const name of c.deliveredIn ?? []) delete childEnv[name];
  const partition = role.roleArn.split(':')[1]!;
  const region = partition === 'aws-cn' ? 'cn-north-1' : partition === 'aws-us-gov' ? 'us-gov-west-1' : base.AWS_REGION || base.AWS_DEFAULT_REGION || 'us-east-1';
  const r = await runUnscrubbedStdout('aws', ['sts', 'assume-role', '--role-arn', role.roleArn, '--role-session-name', 'bcl-thanos', '--duration-seconds', '3600', ...(role.externalId ? ['--external-id', role.externalId] : []), '--region', region, '--output', 'json'], { env: childEnv, timeoutMs: 30_000 });
  const why = `the role in the Keymaster credential ${c.describe} could not be assumed`;
  if (r.missing) return { reason: why + ': the AWS CLI is not installed where Thanos runs' };
  if (r.code !== 0) return { reason: `AWS refused: ${why}: ${r.stderr.trim().split('\n').pop()?.slice(0, 300) ?? ''}` };
  let got: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string } | undefined;
  try { got = (JSON.parse(r.stdout) as { Credentials?: typeof got }).Credentials; } catch { /* handled below */ }
  if (!got?.AccessKeyId || !got.SecretAccessKey || !got.SessionToken) return { reason: why + ': AWS answered without temporary keys' };
  for (const v of [got.AccessKeyId, got.SecretAccessKey, got.SessionToken]) rememberSecretValue(v);
  const env = { AWS_ACCESS_KEY_ID: got.AccessKeyId, AWS_SECRET_ACCESS_KEY: got.SecretAccessKey, AWS_SESSION_TOKEN: got.SessionToken };
  assumed.set(cacheKey, { env, expiresAt: Date.parse(got.Expiration ?? '') || Date.now() + 3_600_000 });
  return { env };
}

/**
 * Resolve a credential reference, minting a short-lived access token when a GCP Keymaster credential is a
 * service-account key and assuming the role when an AWS one is a role. Every Thanos command that runs a cloud CLI uses this.
 */
export async function resolveCredentialAsync(cloud: Cloud, ref: string, env: NodeJS.ProcessEnv = process.env): Promise<ResolvedCredential> {
  const c = resolveCredential(cloud, ref, env);
  if (c.awsRole) {
    const { env: temporary, reason } = await assumeRole(c, env);
    const { awsRole: _done, reason: _pending, ...rest } = c;
    return temporary ? { ...rest, ok: true, env: temporary, describe: `the Keymaster credential ${ref} delivered by the factory harness (an assumed role)` } : { ...rest, ok: false, reason };
  }
  if (!c.gcpServiceAccount) return c;
  const key = c.gcpServiceAccount;
  const m = await mintGcpToken(ref, key);
  const base = { args: [], describe: 'the Keymaster credential ' + ref + ' delivered by the factory harness (a service-account key)', via: 'keymaster' as const, delivered: true, isolateGcp: true, deliveredIn: c.deliveredIn };
  if (!m.token) return { ...base, ok: false, reason: m.reason, env: {} };
  return { ...base, ok: true, env: { CLOUDSDK_AUTH_ACCESS_TOKEN: m.token, GOOGLE_OAUTH_ACCESS_TOKEN: m.token } };
}

/** The machine's own Google credential sources, removed for GCP keymaster: references so nothing falls back to them. */
const MACHINE_GCP_CREDENTIALS = ['GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', 'CLOUDSDK_AUTH_ACCESS_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT', 'GOOGLE_CREDENTIALS', 'GOOGLE_CLOUD_KEYFILE_JSON', 'GCLOUD_KEYFILE_JSON'];

/** The same for AWS: keys, profiles, and what the machine, its container or its pod signs in with. */
const MACHINE_AWS_CREDENTIALS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_CREDENTIAL_EXPIRATION', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_ROLE_ARN', 'AWS_ROLE_SESSION_NAME', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];

/** The environment for a cloud CLI child process: the base environment plus the resolved credential. */
export function credentialChildEnv(c: ResolvedCredential, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  if (c.isolateGcp) {
    for (const k of MACHINE_GCP_CREDENTIALS) delete out[k];
    out.GCE_METADATA_HOST = '127.0.0.1:9';
    out.GCE_METADATA_IP = '127.0.0.1';
  }
  if (c.isolateAws) {
    for (const k of MACHINE_AWS_CREDENTIALS) delete out[k];
    Object.assign(out, { AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_CONFIG_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true' });
  }
  for (const name of c.deliveredIn ?? []) delete out[name];
  return { ...out, ...c.env };
}

export function resolveCredential(cloud: Cloud, ref: string, env: NodeJS.ProcessEnv = process.env): ResolvedCredential {
  const fail = (reason: string): ResolvedCredential => ({ ok: false, reason, env: {}, args: [], describe: ref, via: 'default' });
  if (!credentialRefValid(ref)) return fail('credential reference is not a recognised reference form');
  if (cloud === 'local') return ref === 'local'
    ? { ok: true, env: {}, args: [], describe: 'local cloud fake (no credential)', via: 'local' }
    : fail('the local cloud uses credentialRef local');
  if (ref === 'local') return fail('credentialRef local is only for the local cloud');
  if (ref.startsWith('keymaster:')) return keymaster(cloud, ref, env);
  if (cloud === 'aws') {
    if (ref === 'aws-default') return { ok: true, env: {}, args: [], describe: 'default AWS credential chain', via: 'default' };
    if (ref.startsWith('aws-profile:')) {
      const p = ref.slice('aws-profile:'.length);
      return { ok: true, env: {}, args: ['--profile', p], describe: `AWS profile ${p}`, via: 'profile' };
    }
    if (ref.startsWith('env:')) {
      const prefix = ref.slice('env:'.length);
      const id = env[`${prefix}_AWS_ACCESS_KEY_ID`];
      const secret = env[`${prefix}_AWS_SECRET_ACCESS_KEY`];
      if (!id || !secret) return fail(`environment variables ${prefix}_AWS_ACCESS_KEY_ID and ${prefix}_AWS_SECRET_ACCESS_KEY are not set`);
      const out: Record<string, string> = { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret };
      if (env[`${prefix}_AWS_SESSION_TOKEN`]) out.AWS_SESSION_TOKEN = env[`${prefix}_AWS_SESSION_TOKEN`]!;
      return { ok: true, env: out, args: [], describe: `AWS keys from environment variables ${prefix}_AWS_*`, via: 'env' };
    }
    return fail(`credential reference ${ref} is not an AWS reference form`);
  }
  // gcp
  if (ref === 'gcp-default') return { ok: true, env: {}, args: [], describe: 'gcloud active account and Application Default Credentials', via: 'default' };
  if (ref.startsWith('gcp-account:')) {
    const a = ref.slice('gcp-account:'.length);
    return { ok: true, env: {}, args: ['--account', a], describe: `gcloud account ${a}`, via: 'account' };
  }
  if (ref.startsWith('env:')) {
    const prefix = ref.slice('env:'.length);
    const keyFile = env[`${prefix}_GOOGLE_APPLICATION_CREDENTIALS`];
    if (!keyFile) return fail(`environment variable ${prefix}_GOOGLE_APPLICATION_CREDENTIALS (service account key file path) is not set`);
    return { ok: true, env: { GOOGLE_APPLICATION_CREDENTIALS: keyFile, CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: keyFile }, args: [], describe: `GCP service account key file from ${prefix}_GOOGLE_APPLICATION_CREDENTIALS`, via: 'env' };
  }
  return fail(`credential reference ${ref} is not a GCP reference form`);
}
