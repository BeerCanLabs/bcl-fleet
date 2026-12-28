// Writes the cloud templates Thanos generates to a folder, so scripts/ci/scan.sh can scan them.
// Usage: node scripts/ci/render-templates.ts <repository> <output folder>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EnvironmentRecord } from '../../thanos/src/record.ts';

const [repository, out] = process.argv.slice(2).map((p) => resolve(p)) as [string, string];
const load = (file: string) => import(pathToFileURL(join(repository, 'thanos', file)).href);
const { awsTemplate } = await load('templates/aws.ts') as typeof import('../../thanos/templates/aws.ts');
const { gcpTerraform } = await load('templates/gcp.ts') as typeof import('../../thanos/templates/gcp.ts');
const { previewEnv } = await load('src/previews.ts') as typeof import('../../thanos/src/previews.ts');

const common = { product: 'sample', environment: 'test', stack: 'database-website', updatedAt: '2026-01-01T00:00:00.000Z' } as const;
// "https" is a protected AWS environment with a domain: a load balancer and a certificate come with it.
for (const name of ['plain', 'protected', 'https']) {
  const protectData = name !== 'plain';
  const aws: EnvironmentRecord = { ...common, cloud: 'aws', account: '123456789012', region: 'us-east-1', credentialRef: 'aws-default', allowedFrom: ['203.0.113.0/24'], protectData,
    ...(name === 'https' ? { domain: 'sample.example.com', hostedZone: 'Z0123456789ABC' } : {}) };
  writeFileSync(join(out, `aws-${name}.json`), JSON.stringify(awsTemplate(aws), null, 2));
  if (name === 'https') continue;
  const gcp: EnvironmentRecord = { ...common, cloud: 'gcp', account: 'sample-project', region: 'us-central1', credentialRef: 'gcp-default', protectData };
  // A preview on Google Cloud has a template of its own; on AWS it is the plain one under another name.
  for (const [folder, env] of [[`gcp-${name}`, gcp], ...(name === 'plain' ? [['gcp-preview', previewEnv(gcp, 7)] as const] : [])] as const) {
    mkdirSync(join(out, folder));
    writeFileSync(join(out, folder, 'main.tf'), gcpTerraform(env));
  }
}
