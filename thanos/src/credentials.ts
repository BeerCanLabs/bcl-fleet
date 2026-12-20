// Resolve a credential reference into the environment of a cloud CLI child process (docs/thanos-environments.md section 1).
// References are names. Resolved values stay in memory and are never printed or recorded.

import type { Cloud } from './record.ts';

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

export function resolveCredential(cloud: Cloud, ref: string, env: NodeJS.ProcessEnv = process.env): ResolvedCredential {
  const fail = (reason: string): ResolvedCredential => ({ ok: false, reason, env: {}, args: [], describe: ref, via: 'default' });
  if (!credentialRefValid(ref)) return fail('credential reference is not a recognised reference form');
  if (cloud === 'local') return ref === 'local'
    ? { ok: true, env: {}, args: [], describe: 'local cloud fake (no credential)', via: 'local' }
    : fail('the local cloud uses credentialRef local');
  if (ref === 'local') return fail('credentialRef local is only for the local cloud');
  if (ref.startsWith('keymaster:')) {
    return { ...fail(`credential reference ${ref} is held in factory Keymaster; it is injected into Thanos at run time by the factory harness, which this command cannot read`), via: 'keymaster' };
  }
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
