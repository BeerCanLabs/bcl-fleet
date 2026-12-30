// What a fleet on a factory cannot do yet, said on the setup page and in docs/it/install-path.md. Every fleet agent runs in
// the factory's shared runtime. It has the tools of its skills and the runtime's own (memory, handoff and the like). Git and a
// shell come only with a workspace (agent-factory docs/design/workspaces.md, read at a4f35fb7), and there is no general GitHub
// tool. A line goes when its tool is there.

const CODY = 'Cody cannot build, test or push code, or open a pull request';
const CANNOT = [
  // Tessa's checks and Thanos's commands run as CI jobs of the product's repository (docs/agent-ci-jobs.md); an item of their own says when.
  'Tessa and Thanos have no tool yet for comments, statuses or tickets on GitHub',
];

export const AGENT_WORK_LABEL = 'Agents do all of their work on the factory';
/**
 * `codyBuilds`: the factory has workspaces, and an item of its own says what Cody still needs for one. 'no-repo': it has
 * them, and no product has a repo yet. 'unknown': the factory did not say.
 */
export const agentWorkDetail = (codyBuilds: boolean | 'no-repo' | 'unknown'): string => `Not ready, and nothing you can set up changes it yet: ${[...(codyBuilds ? [] : [CODY]), ...CANNOT].join('; ')}. `
  + `${codyBuilds === 'no-repo' ? 'Cody can build once a product has a repo. ' : codyBuilds ? '' : 'Building waits for a factory feature, a workspace for coding agents. '}The GitHub work waits for tools in the fleet. `
  + "Until then people do these steps. Rev reviews and approves and Flo merges with tools of their own. A comment of your team on GitHub starts no agent yet, so tell Flo. Her merge check counts only Rev's own approval, not a person's.";

/** Chat a factory can have and the fleet cannot use: nothing in the fleet or the shared runtime reads or answers there. */
const CHAT_NOT_YET: Record<string, string> = { slack: 'Slack', teams: 'Microsoft Teams' };
export const chatAvailable = (surface: string): boolean => !Object.hasOwn(CHAT_NOT_YET, surface);

/** For the chosen chats that do not work yet; '' when there is none. */
export function chatNotYetText(chosen: readonly string[]): string {
  const names = chosen.filter((c) => !chatAvailable(c)).map((c) => CHAT_NOT_YET[c]!);
  return names.length ? `${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} not available yet: no fleet agent reads or answers there` : '';
}
