// Which repository and pull request a CI/CD deploy is for (docs/thanos-environments.md section 4b).
// The generated build specs pass what the CI system knows; names only, never a credential.

export interface CiContext {
  /** Running inside a CI/CD job (CodeBuild or Cloud Build). */
  ci: boolean;
  system?: 'codebuild' | 'cloud-build';
  repo?: string;
  pr?: number;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** owner/repo from a GitHub URL such as https://github.com/owner/repo.git or git@github.com:owner/repo.git. */
export function repoFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = url.trim().match(/github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  const repo = m ? m[1] + '/' + m[2] : url.trim();
  return REPO.test(repo) ? repo : undefined;
}

function prNumber(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const m = v.trim().match(/^(?:pr\/)?(\d+)$/);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export function ciContext(env: NodeJS.ProcessEnv = process.env): CiContext {
  if (env.CODEBUILD_BUILD_ID) {
    return { ci: true, system: 'codebuild', repo: repoFromUrl(env.CODEBUILD_SOURCE_REPO_URL), pr: prNumber(env.CODEBUILD_WEBHOOK_TRIGGER) ?? prNumber(env.CODEBUILD_SOURCE_VERSION) };
  }
  // The generated cloudbuild.yaml sets BCL_CI_REPO on the deploy step (empty when no repository is known).
  if ('BCL_CI_REPO' in env || env.BCL_CI_PR_NUMBER) return { ci: true, system: 'cloud-build', repo: repoFromUrl(env.BCL_CI_REPO), pr: prNumber(env.BCL_CI_PR_NUMBER) };
  return { ci: false };
}
