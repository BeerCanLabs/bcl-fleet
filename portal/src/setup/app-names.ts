// What the fleet's GitHub Apps are called when the adopting company chose a prefix (docs/guided-setup.md, "Guided setup
// creates each fleet agent's GitHub App"). Without one, the factory names them.

/** The name people call a fleet agent by. */
export const appName = (role: string): string => (role === 'flow' ? 'Flo' : role[0]!.toUpperCase() + role.slice(1));

/** Letters, digits and hyphens, and short enough that `<prefix>-registration` fits the factory's 34 characters. */
export const APP_PREFIX = /^[A-Za-z0-9][A-Za-z0-9-]{0,20}$/;

/** The `name` that goes with a start, such as fl-flo; nothing without a prefix, so the factory names the app as before. */
export const appNameField = (prefix: string, what: string): { name?: string } => (prefix ? { name: `${prefix}-${what}` } : {});
