// Access layer interface. Implementations mint short-lived installation tokens; this layer never holds a credential.

export type FleetIdentity = 'flow' | 'cody' | 'rev' | 'archie' | 'uxDesigner' | (string & {});

export type GitHubPermissionLevel = 'read' | 'write';
export type GitHubPermissions = Partial<Record<
  | 'contents' | 'pull_requests' | 'issues' | 'checks' | 'statuses' | 'metadata'
  | 'organization_projects' | 'actions' | 'administration',
  GitHubPermissionLevel
>>;

export interface ScopedToken {
  /** Short-lived installation token. Hold in memory only; never write, log, return to a model or store. */
  token: string;
  expiresAt: string;          // ISO 8601
  repos: string[];            // exactly the repos granted
  permissions: GitHubPermissions;
}

/** Org-wide installation token used to create a repo that does not exist yet. Same hold-in-memory rule. */
export interface OrgScopedToken {
  token: string;
  expiresAt: string;
  org: string;
  permissions: GitHubPermissions;
}

export type AccessError =
  | { code: 'repo_not_registered'; repo: string }
  | { code: 'identity_unknown'; identity: string }
  | { code: 'permission_exceeds_grant'; permission: string }
  | { code: 'secret_store_unavailable' }
  | { code: 'installation_not_found'; org: string };

export interface TokenBroker {
  tokenFor(identity: FleetIdentity, repos: string[], permissions: GitHubPermissions): Promise<ScopedToken>;
  /**
   * Installation token for org-level actions (creating a repo). The repo is not registered yet, so this
   * does not go through `tokenFor`. The token is installation-wide for that org and never a pasted key.
   */
  tokenForOrg(identity: FleetIdentity, org: string, permissions: GitHubPermissions): Promise<OrgScopedToken>;
}

export type RepoVisibility = 'private' | 'internal' | 'public';

export interface CreateOrgRepoInput {
  org: string;
  name: string;
  visibility: RepoVisibility;
  description?: string;
  /** Optional template repo `owner/name`. Empty: create a blank repo. */
  template?: string;
}

export interface CreatedRepo {
  fullName: string;
  htmlUrl: string;
  defaultBranch: string;
  private: boolean;
}

/** Creates a repo in an org through an app installation token. Callers never see the token. */
export interface RepoCreator {
  createOrgRepo(identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo>;
}

/** Reads a named secret at runtime. Implementations must never cache to disk or log values. */
export interface SecretStore {
  get(name: string): Promise<string>;
}

/** Product registry lookup used to refuse tokens for repos no registered product claims. */
export interface ProductRegistry {
  productForRepo(repo: string): Promise<{ productId: string } | null>;
}

/**
 * Settings for one repo, read when an event names that repo.
 * Implementations look up the product that claims the repo and resolve that product's configuration.
 * They must not load a fleet-wide config blob, and adding a repo must not require redeploying agents.
 */
export interface RepoSettings {
  repo: string;
  productId: string;
  configVersion: number;
}

export interface RepoSettingsReader {
  settingsForRepo(repo: string): Promise<RepoSettings | null>;
}
