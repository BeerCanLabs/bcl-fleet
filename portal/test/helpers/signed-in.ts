// A fetch for tests that act as one signed-in person throughout. A request that already carries a cookie or an agent
// credential is sent as it is; any other request is sent with a session for `principal`, made with the development
// sign-in the first time it is needed on a portal. Use globalThis.fetch for a request from someone not signed in.

export async function sessionCookieFor(base: string, principal: string): Promise<string> {
  const res = await globalThis.fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  if (!cookie) throw new Error(`could not sign in ${principal}: ${res.status}`);
  return cookie;
}

export function signedInAs(principal: string): (input: string, init?: RequestInit) => Promise<Response> {
  const cookies = new Map<string, Promise<string>>();
  return async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    if (!url.pathname.startsWith('/auth/') && !headers.has('cookie') && !headers.has('authorization') && !headers.has('x-portal-agent-token')) {
      if (!cookies.has(url.origin)) cookies.set(url.origin, sessionCookieFor(url.origin, principal));
      headers.set('cookie', await cookies.get(url.origin)!);
    }
    return globalThis.fetch(input, { ...init, headers });
  };
}
