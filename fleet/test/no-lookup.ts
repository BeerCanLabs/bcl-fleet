// Importing this turns off the lookup of the newest intent map on GitHub (fleet/intent-map-source.ts) for a test file, so
// its result and its time do not depend on GitHub. A test of the lookup itself passes BCL_INTENT_MAP_UPDATE: '' and a
// local BCL_INTENT_MAP_SOURCE. scripts/ci/no-network.mjs fails a test file that reaches the network all the same.
process.env.BCL_INTENT_MAP_UPDATE ??= 'off';

/** The environment for a command line that is to see only what the test gives it. */
export function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const guard = process.env.BCL_NO_NETWORK;
  return {
    PATH: process.env.PATH, BCL_INTENT_MAP_UPDATE: 'off', ...env,
    ...(guard ? { BCL_NO_NETWORK: guard, NODE_OPTIONS: [process.env.NODE_OPTIONS, env.NODE_OPTIONS].filter(Boolean).join(' ') } : {}),
  };
}
