// What a fleet on a factory cannot do yet, said on the setup page and in docs/it/install-path.md. Every fleet agent runs in
// the factory's shared runtime. It has the tools of its skills and the runtime's own (memory, handoff and the like): no git,
// no shell, no general GitHub tool (agent-factory runtimes/agent-runtime, GAP-549 and GAP-550, read at ab22cdb). A line goes
// when its tool is there.

const CODY = 'Cody cannot build, test or push code, or open a pull request';
const CANNOT = [
  'Tessa cannot run browser or load checks',
  'Thanos cannot run the deploy commands or read a build log, so a person creates the CI/CD job that deploys',
  'Flo and Archie have no tool yet for epics, stories, phase issues or cards, Rev none for the report on an epic, and Tessa and Thanos none for comments, statuses or tickets on GitHub',
];

export const AGENT_WORK_LABEL = 'Agents do all of their work on the factory';
/** `codyBuilds`: Cody has a workspace on this factory. */
export const agentWorkDetail = (codyBuilds: boolean): string => `Not ready, and nothing you can set up changes it yet: ${[...(codyBuilds ? [] : [CODY]), ...CANNOT].join('; ')}. `
  + `${codyBuilds ? 'Browser checks and deploying wait for a factory feature, a connector for CI jobs.' : 'Building, testing and deploying wait for two factory features, a workspace for coding agents and a connector for CI jobs.'} The GitHub work waits for tools in the fleet. `
  + "Until then people do these steps. Rev reviews and approves and Flo merges with tools of their own, but nothing starts Flo when Rev is done, so a person does. Flo's merge check counts only Rev's own approval, not a person's.";

/** Chat a factory can have and the fleet cannot use: nothing in the fleet or the shared runtime reads or answers there. */
const CHAT_NOT_YET: Record<string, string> = { slack: 'Slack', teams: 'Microsoft Teams' };
export const chatAvailable = (surface: string): boolean => !Object.hasOwn(CHAT_NOT_YET, surface);

/** For the chosen chats that do not work yet; '' when there is none. */
export function chatNotYetText(chosen: readonly string[]): string {
  const names = chosen.filter((c) => !chatAvailable(c)).map((c) => CHAT_NOT_YET[c]!);
  return names.length ? `${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} not available yet: no fleet agent reads or answers there` : '';
}
