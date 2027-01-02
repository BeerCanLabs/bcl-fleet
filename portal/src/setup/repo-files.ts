// What the factory writes into a repo it creates for a product (docs/github-repo-setup.md, "What a new repo gets"): the rules for
// its default branch, and its first files. Flo reads them and changes no rule (skills/onboard-product/onboard_product.py).

import { agentWorkflow, WORKFLOWS } from '../../../thanos/src/agent-workflows.ts';

/** One of GitHub's ruleset rules, as the factory passes it on. */
export interface RepoRule { type: string; parameters?: Record<string, unknown> }
export interface RepoRuleset { name: string; adminBypass: boolean; rules: RepoRule[] }
export interface RepoFile { path: string; content: string }

/** The check that has to pass before a pull request can merge. */
const REQUIRED_CHECK = 'test';

/** A pull request with one approval that new commits dismiss, the test check, no force push and no deletion. The repo's admins can get around it. */
export const REPO_RULESET: RepoRuleset = {
  name: 'fleet-default-branch',
  adminBypass: true,
  rules: [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: false,
        require_last_push_approval: false, required_review_thread_resolution: false,
      },
    },
    { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: REQUIRED_CHECK }] } },
  ],
};

/** The same text as Flo's starter workflow; a test keeps the two alike. */
export function starterWorkflow(branch: string): string {
  return `# Starter workflow, added when the fleet created this repo. It reports the check \`${REQUIRED_CHECK}\`, which a pull request must
# pass before it can merge. Replace the last step with the product's own tests and keep the job name.
# The tests get an empty PostgreSQL in DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD. It is there only during this job.
name: ${REQUIRED_CHECK}
on:
  pull_request:
  push:
    branches: [${JSON.stringify(branch)}]
permissions:
  contents: read
jobs:
  ${REQUIRED_CHECK}:
    name: ${REQUIRED_CHECK}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      DB_HOST: 127.0.0.1
      DB_PORT: "5432"
      DB_NAME: app_test
      DB_USER: app_test
      DB_PASSWORD: only-for-this-job
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
      - name: Start the database for the tests
        run: |
          # GitHub's runner has PostgreSQL installed and stopped. Without it, only tests that need a database fail.
          if ! { sudo systemctl start postgresql.service &&
            timeout 60 sh -c "until pg_isready -q -h $DB_HOST -p $DB_PORT; do sleep 1; done" &&
            sudo -u postgres psql -q -v ON_ERROR_STOP=1 -c "CREATE ROLE $DB_USER LOGIN CREATEDB PASSWORD '$DB_PASSWORD'" -c "CREATE DATABASE $DB_NAME OWNER $DB_USER"; }; then
            echo "::warning::This runner started no PostgreSQL, so tests that need a database cannot pass here."
          fi
      - name: Run the tests
        run: |
          if [ -f package.json ]; then
            if [ -f package-lock.json ]; then npm ci; else npm install; fi
            npm test --if-present
          else
            echo "::warning::This repo has no tests yet. Replace this step with the product's tests."
          fi
`;
}

/**
 * The first files of a new repo. A repo made from a template brings its own workflows, so it gets no starter one. The factory never
 * replaces a file that is there with other content.
 */
export function repoFiles(plan: { sdlcYaml: string; baseBranch: string; template: string | null }): RepoFile[] {
  return [
    { path: 'sdlc.yaml', content: plan.sdlcYaml.endsWith('\n') ? plan.sdlcYaml : `${plan.sdlcYaml}\n` },
    ...(plan.template ? [] : [{ path: '.github/workflows/test.yml', content: starterWorkflow(plan.baseBranch || 'main') }]),
    ...(['tessa', 'thanos'] as const).map((which) => ({ path: WORKFLOWS[which], content: agentWorkflow(which) })),
  ];
}
