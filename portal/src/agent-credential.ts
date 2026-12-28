// Service credentials for the fleet's agents (docs/portal-sign-in.md, "Agents"). Agents have no portal session, so an
// agent that calls the portal sends a credential the deploying team configured. It opens only the addresses marked
// `agents` in access-policy.ts. With nothing configured, no agent is let in. A credential is never logged or shown.

import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';

/**
 * The factory's front door removes the Authorization header from requests to an add-on service, so an agent that comes
 * through it uses this header instead.
 */
export const AGENT_HEADER = 'x-portal-agent-token';

export const MIN_AGENT_TOKEN_LENGTH = 32;
const NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;

export class AgentCredentialError extends Error {}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

export class AgentCredentials {
  private readonly entries: Array<{ name: string; digest: Buffer }>;

  /** `name=token` entries separated by commas or new lines. One name may be listed twice while its token is replaced. */
  constructor(text = '') {
    this.entries = text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean).map((entry, i) => {
      const at = entry.indexOf('=');
      const name = at > 0 ? entry.slice(0, at).trim() : '';
      const token = at > 0 ? entry.slice(at + 1).trim() : '';
      // The message names the entry's place, never what it holds.
      if (!NAME_RE.test(name)) throw new AgentCredentialError(`agent credential ${i + 1} must look like name=token, with a lowercase agent name`);
      if (token.length < MIN_AGENT_TOKEN_LENGTH || /\s/.test(token)) {
        throw new AgentCredentialError(`agent credential ${i + 1} (${name}) must have a token of at least ${MIN_AGENT_TOKEN_LENGTH} characters with no spaces`);
      }
      return { name, digest: digest(token) };
    });
    this.entries.forEach((a, i) => this.entries.slice(i + 1).forEach((b) => {
      if (a.name !== b.name && a.digest.equals(b.digest)) throw new AgentCredentialError(`agents ${a.name} and ${b.name} must not share a token`);
    }));
  }

  get configured(): boolean { return this.entries.length > 0; }

  /** The agent a request's credential belongs to, or null. Takes the same time whichever entry matches, or none. */
  agentFor(req: IncomingMessage): string | null {
    if (!this.entries.length) return null;
    const own = req.headers[AGENT_HEADER];
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const given = typeof own === 'string' && own ? own : bearer;
    if (!given) return null;
    const want = digest(given);
    let found: string | null = null;
    for (const entry of this.entries) if (timingSafeEqual(entry.digest, want)) found = entry.name;
    return found;
  }
}

/** PORTAL_AGENT_TOKENS, and the file PORTAL_AGENT_TOKENS_FILE names when the deployment mounts secrets as files. */
export function agentCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): AgentCredentials {
  const parts = [env.PORTAL_AGENT_TOKENS ?? ''];
  const file = env.PORTAL_AGENT_TOKENS_FILE?.trim();
  if (file) {
    try {
      parts.push(readFileSync(file, 'utf8'));
    } catch {
      throw new AgentCredentialError('the file PORTAL_AGENT_TOKENS_FILE names could not be read');
    }
  }
  return new AgentCredentials(parts.join('\n'));
}
