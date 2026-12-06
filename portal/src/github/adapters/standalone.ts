// Standalone adapter (any harness): uses the access layer's TokenBroker for the probe and an app-level client
// (app JWT signed in memory from the adopter's secret store) for the installation lookup.
// STUB: the AppClient implementation (JWT signing + GET /repos/{owner}/{repo}/installation) is left to the adopter
// adapter in access/adapters/standalone; this file only wires the portal to it.

import type { FleetIdentity, GitHubPermissions, TokenBroker } from '../../../../access/interface.ts';
import type { InstallationInfo, InstallationInspector } from '../validate.ts';

/** Calls GitHub as the App (JWT). Must hold the private key only in memory, read from the SecretStore per call. */
export interface AppClient {
  /** GET /repos/{owner}/{repo}/installation for this identity's app; null on 404. */
  repoInstallation(identity: FleetIdentity, repo: string): Promise<{ permissions: GitHubPermissions; suspended_at: string | null } | null>;
}

export type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; status: number }>;

export class StandaloneInstallationInspector implements InstallationInspector {
  private readonly app: AppClient;
  private readonly broker: TokenBroker;
  private readonly fetchFn: Fetch;
  private readonly apiBase: string;
  constructor(app: AppClient, broker: TokenBroker, fetchFn: Fetch, apiBase = 'https://api.github.com') {
    this.app = app; this.broker = broker; this.fetchFn = fetchFn; this.apiBase = apiBase;
  }

  async installation(identity: FleetIdentity, repo: string): Promise<InstallationInfo> {
    const inst = await this.app.repoInstallation(identity, repo);
    if (!inst) return { installed: false };
    return { installed: true, permissions: inst.permissions, suspended: inst.suspended_at !== null };
  }

  async probe(identity: FleetIdentity, repo: string) {
    // Minimal scope: metadata read on this one repo. The token never leaves this function.
    const scoped = await this.broker.tokenFor(identity, [repo], { metadata: 'read' });
    const res = await this.fetchFn(`${this.apiBase}/repos/${repo}`, {
      headers: { authorization: `Bearer ${scoped.token}`, accept: 'application/vnd.github+json' },
    });
    return res.ok ? { ok: true as const } : { ok: false as const, reason: `GET /repos/${repo} returned ${res.status}` };
  }
}
