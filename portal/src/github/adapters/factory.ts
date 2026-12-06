// Factory-style adapter: the agent platform's gatekeeper holds the app keys and calls GitHub; the portal only
// asks it questions. No platform host names or ids here: the instance supplies a GatekeeperClient.
// STUB: GatekeeperClient is implemented by the harness (see access/adapters/factory).

import type { FleetIdentity, GitHubPermissions } from '../../../../access/interface.ts';
import type { InstallationInfo, InstallationInspector } from '../validate.ts';

export interface GatekeeperClient {
  installationFor(identity: FleetIdentity, repo: string): Promise<{ permissions: GitHubPermissions; suspended: boolean } | null>;
  /** Gatekeeper mints a metadata:read token internally and performs GET /repos/{repo}; returns only the status. */
  probeRepo(identity: FleetIdentity, repo: string): Promise<{ status: number }>;
}

export class FactoryInstallationInspector implements InstallationInspector {
  private readonly gk: GatekeeperClient;
  constructor(gk: GatekeeperClient) { this.gk = gk; }

  async installation(identity: FleetIdentity, repo: string): Promise<InstallationInfo> {
    const i = await this.gk.installationFor(identity, repo);
    return i ? { installed: true, permissions: i.permissions, suspended: i.suspended } : { installed: false };
  }

  async probe(identity: FleetIdentity, repo: string) {
    const { status } = await this.gk.probeRepo(identity, repo);
    return status === 200 ? { ok: true as const } : { ok: false as const, reason: `gatekeeper probe returned ${status}` };
  }
}
