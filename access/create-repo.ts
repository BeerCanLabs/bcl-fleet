// Create a brand-new product repo through the instance's gatekeeper. The standalone broker has no token that can.

import { AccessLayerError } from './errors.ts';
import type { CreateOrgRepoInput, CreatedRepo, FleetIdentity, RepoCreator } from './interface.ts';

/** Factory path: the gatekeeper holds the app keys and creates the repo. The portal never sees a token. */
export interface GatekeeperRepoClient {
  createOrgRepo(identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo>;
}

export class FactoryRepoCreator implements RepoCreator {
  private readonly gk: GatekeeperRepoClient;
  constructor(gk: GatekeeperRepoClient) { this.gk = gk; }
  createOrgRepo(identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo> {
    return this.gk.createOrgRepo(identity, input);
  }
}

export const unconfiguredRepoCreator: RepoCreator = {
  async createOrgRepo() {
    throw new AccessLayerError('creation_unavailable', 'no access adapter configured to create a repo', 503);
  },
};
