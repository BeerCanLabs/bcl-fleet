// What a fleet on a factory cannot do yet, said the same way by the setup page and the installer. Every fleet agent runs in
// the factory's shared runtime, which gives it the tools of its skills and nothing else: no git, no shell, no general GitHub
// tool (agent-factory runtimes/agent-runtime, GAP-549 and GAP-550, read at ab22cdb). A line goes when its tool is there.

const CANNOT = [
  'Cody cannot build, test or push code',
  'Tessa cannot run browser or load checks',
  'Thanos can deploy only through a CI/CD job',
  'Flo, Archie and Rev have no tool yet to comment, set labels, move cards, approve or merge on GitHub',
];

export const AGENT_WORK_LABEL = 'Agents do all of their work on the factory';
export const AGENT_WORK_DETAIL = `Not ready, and nothing you can set up changes it yet: ${CANNOT.join('; ')}. `
  + 'Building, testing and deploying wait for two factory features, a workspace for coding agents and a connector for CI jobs. The GitHub work waits for tools in the fleet. Until then people do these steps.';

/** Chat a factory can have and the fleet cannot use: nothing in the fleet or the shared runtime reads or answers there. */
const CHAT_NOT_YET: Record<string, string> = { slack: 'Slack', teams: 'Microsoft Teams' };
export const chatAvailable = (surface: string): boolean => !Object.hasOwn(CHAT_NOT_YET, surface);

/** For the chosen chats that do not work yet; '' when there is none. */
export function chatNotYetText(chosen: readonly string[]): string {
  const names = chosen.filter((c) => !chatAvailable(c)).map((c) => CHAT_NOT_YET[c]!);
  return names.length ? `${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} not available yet: no fleet agent reads or answers there` : '';
}
