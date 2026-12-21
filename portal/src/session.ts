// Harness-neutral portal session. The person is verified by the factory sign-in (factory-signin.ts); this store keeps the signed-in
// principal on the server and hands the browser only an opaque cookie. Session ids are never logged.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const SESSION_COOKIE = 'portal_session';

/**
 * The signed-in person's own factory authorization, kept on the server for the life of the portal session
 * (docs/flow-handoff.md). Used to start Flow in the factory as that person. Never sent to the browser, never
 * written to disk, never logged.
 */
export interface FactoryGrant {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms when the access token expires, when the factory said. */
  expiresAt?: number;
  clientId: string;
  tokenEndpoint: string;
  resource: string;
}

export interface PortalSession {
  id: string;
  principal: string;
  createdAt: string;
  factoryGrant?: FactoryGrant;
}

export interface SessionStore {
  create(principal: string, factoryGrant?: FactoryGrant): PortalSession;
  get(id: string): PortalSession | null;
  delete(id: string): void;
}

export class MemorySessionStore implements SessionStore {
  private sessions = new Map<string, PortalSession>();

  create(principal: string, factoryGrant?: FactoryGrant): PortalSession {
    const session: PortalSession = { id: randomUUID(), principal, createdAt: new Date().toISOString(), ...(factoryGrant ? { factoryGrant } : {}) };
    this.sessions.set(session.id, session);
    return session;
  }

  get(id: string): PortalSession | null {
    return this.sessions.get(id) ?? null;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }
}

export function cookieValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) {
      // A cookie value that is not valid percent-encoding was never set by the portal: treat it as no cookie,
      // not a server error (docs/guided-setup.md, "A cookie or path segment with malformed percent-encoding gets a normal answer, not a server error").
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function sessionFromRequest(store: SessionStore, req: IncomingMessage): PortalSession | null {
  const id = cookieValue(req, SESSION_COOKIE);
  if (!id) return null;
  return store.get(id);
}

export function sessionCookie(id: string, secure = false): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(id)}; HttpOnly; SameSite=Lax; Path=/${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}
