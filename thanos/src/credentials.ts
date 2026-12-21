// Resolve a credential reference into the environment of a cloud CLI child process (docs/thanos-environments.md section 1
// and "Credentials held in Keymaster"). References are names. Resolved values stay in memory and are never printed or recorded.

import type { Cloud } from './record.ts';
import { rememberSecretValue } from './secrets.ts';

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

function keymaster(cloud: Cloud, ref: string, env: NodeJS.ProcessEnv): ResolvedCredential {
  const fail = (reason: string, delivered: boolean): ResolvedCredential => ({ ok: false, reason, env: {}, args: [], describe: ref, via: 'keymaster', delivered });
  const vars = keymasterVariableNames(ref);
  const found = vars.find((v) => typeof env[v] === 'string' && env[v]!.trim() !== '');
  const names = vars.map((v) => v).join(' or ');
  if (!found) {
    return fail(`credential reference ${ref} is held in factory Keymaster, but the factory harness did not deliver it into the environment where Thanos runs (looked for ${names}); Thanos uses it only where the factory harness runs him`, false);
  }
  const value = env[found]!;
  rememberSecretValue(value);
  const unusable = (form: string) => fail(`credential reference ${ref} was delivered by the factory harness in ${found}, but its value is not ${form}; the value is not repeated`, true);
  if (cloud === 'aws') {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return unusable('AWS keys as a JSON object with aws_access_key_id and aws_secret_access_key'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unusable('AWS keys as a JSON object with aws_access_key_id and aws_secret_access_key');
    const o = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), v]));
    const id = o.aws_access_key_id ?? o.accesskeyid;
    const secret = o.aws_secret_access_key ?? o.secretaccesskey;
    const token = o.aws_session_token ?? o.sessiontoken;
    if (typeof id !== 'string' || typeof secret !== 'string' || !id || !secret) return unusable('AWS keys as a JSON object with aws_access_key_id and aws_secret_access_key');
    for (const v of [id, secret, token]) if (typeof v === 'string') rememberSecretValue(v);
    const out: Record<string, string> = { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret };
    if (typeof token === 'string' && token) out.AWS_SESSION_TOKEN = token;
    return { ok: true, env: out, args: [], describe: `the Keymaster credential ${ref} delivered by the factory harness`, via: 'keymaster', delivered: true };
  }
  // gcp: an access token, or a JSON object with access_token. Never written to a file.
  let token = value.trim();
  if (token.startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(token); } catch { return unusable('a Google access token or a JSON object with access_token'); }
    const o = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
    if (o.type === 'service_account') return unusable('a Google access token (a service account key file is not used, because gcloud and Terraform would need it written to a file)');
    if (typeof o.access_token !== 'string' || !o.access_token) return unusable('a Google access token or a JSON object with access_token');
    token = o.access_token;
    rememberSecretValue(token);
  }
  if (/\s/.test(token)) return unusable('a Google access token or a JSON object with access_token');
  return { ok: true, env: { CLOUDSDK_AUTH_ACCESS_TOKEN: token, GOOGLE_OAUTH_ACCESS_TOKEN: token }, args: [], describe: `the Keymaster credential ${ref} delivered by the factory harness`, via: 'keymaster', delivered: true };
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
