// UX Designer rights for the live-agent demo. Merge needs contents:write. Deploy needs actions.
// The role is granted neither (process/ux-designer-live.md, portal/src/github/identities.ts).

import type { GitHubPermissions } from '../../../access/interface.ts';
import { REQUIRED_PERMISSIONS } from '../github/identities.ts';

export interface UxDesignerRights {
  identity: 'uxDesigner';
  permissions: GitHubPermissions;
  can_merge: boolean;
  can_deploy: boolean;
}

export function uxDesignerRights(permissions: GitHubPermissions = REQUIRED_PERMISSIONS.uxDesigner): UxDesignerRights {
  return {
    identity: 'uxDesigner',
    permissions: { ...permissions },
    can_merge: permissions.contents === 'write',
    can_deploy: permissions.actions === 'write',
  };
}

export function mergeOrDeployBlocked(rights: UxDesignerRights = uxDesignerRights()): boolean {
  return rights.can_merge === false && rights.can_deploy === false;
}
