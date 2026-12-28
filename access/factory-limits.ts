// What a fleet on a factory cannot do yet, said the same way by the setup page and the installer. The factory's shared
// runtime, in which every fleet agent runs, starts no program: it has no git and no shell (agent-factory GAP-549, GAP-550,
// read at ab22cdb). When the factory has a workspace for coding agents and a connector for CI jobs, this goes.

const CANNOT = [
  ['Cody', 'cannot build, test or push code'],
  ['Tessa', 'cannot run browser or load checks'],
  ['Thanos', 'can deploy only through a CI/CD job'],
] as const;

export const AGENT_WORK_LABEL = 'Agents build, test and deploy on the factory';
export const AGENT_WORK_DETAIL = `Not ready, and nothing you can set up changes it yet: ${CANNOT.map(([who, what]) => `${who} ${what}`).join(', ')}. `
  + 'The factory starts no programs for agents. This waits for two factory features: a workspace for coding agents and a connector for CI jobs. '
  + 'What needs neither goes on: grooming, maps, reviews, the board and merges.';

/** Chat a factory can have and the fleet cannot use: nothing in the fleet or the shared runtime reads or answers there. */
const CHAT_NOT_YET: Record<string, string> = { slack: 'Slack', teams: 'Microsoft Teams' };
export const chatAvailable = (surface: string): boolean => !Object.hasOwn(CHAT_NOT_YET, surface);

/** For the chosen chats that do not work yet; '' when there is none. */
export function chatNotYetText(chosen: readonly string[]): string {
  const names = chosen.filter((c) => !chatAvailable(c)).map((c) => CHAT_NOT_YET[c]!);
  return names.length ? `${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} not available yet: no fleet agent reads or answers there` : '';
}
