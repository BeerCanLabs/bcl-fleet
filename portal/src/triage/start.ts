// Start check for ad hoc small work. Flo runs this before any small work starts.
// The check can only refuse or wait; it never grants a start the rest of the path would not allow.
// With no module registered, a sized one-story request is allowed. A module that refuses, fails to
// answer, or answers badly refuses the start (fail closed). A deploy freeze on the product waits.

import type { SmallWorkRequest, SmallWorkStatus } from './store.ts';

export const START_VERDICTS = ['allow', 'refuse', 'wait'] as const;
export type StartVerdict = (typeof START_VERDICTS)[number];

export const START_REASON_MAX = 500;

export interface StartCheckContext {
  id: string;
  repo: string;
  title: string;
  productId: string;
  status: SmallWorkStatus;
}

export interface StartCheckModule {
  name: string;
  check: (ctx: StartCheckContext) => unknown;
}

export interface StartCheck {
  checkedBy: 'flow';
  verdict: StartVerdict;
  reason: string;
  module?: string;
  checkedAt: string;
}

export interface ProductStartState {
  isDeployFrozen(productId: string): Promise<boolean> | boolean;
  /** Why no work may start for the product now, such as a spent phase budget, or null. */
  hold?(productId: string): Promise<string | null>;
}

const MODULE_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ONE_LINE = /^[^\r\n]*\S[^\r\n]*$/;

export function startContext(request: SmallWorkRequest): StartCheckContext {
  return {
    id: request.id,
    repo: request.repo,
    title: request.title,
    productId: request.productId,
    status: request.status,
  };
}

function recorded(verdict: StartVerdict, reason: string, module?: string): StartCheck {
  const check: StartCheck = {
    checkedBy: 'flow',
    verdict,
    reason,
    checkedAt: new Date().toISOString(),
  };
  if (module) check.module = module;
  return check;
}

function parseModuleAnswer(name: string, answer: unknown): { ok: true } | { ok: false; reason: string } {
  const keys = answer && typeof answer === 'object' && !Array.isArray(answer) ? Object.keys(answer) : null;
  const body = answer as { ok?: unknown; reason?: unknown };
  if (keys && body.ok === true && keys.length === 1) return { ok: true };
  const reason = body?.reason;
  if (
    keys && body.ok === false && keys.length === 2 && Object.hasOwn(body, 'reason')
    && typeof reason === 'string' && ONE_LINE.test(reason) && reason.length <= START_REASON_MAX
  ) {
    return { ok: false, reason: reason.trim() };
  }
  return {
    ok: false,
    reason: `module "${name}" start check must answer { ok: true } or { ok: false, reason } with a one-line reason of at most ${START_REASON_MAX} characters`,
  };
}

function preconditionRefusal(request: SmallWorkRequest): StartCheck | null {
  if (request.status === 'grooming' || request.sizeCheck?.fitsOneStory === false) {
    return recorded('refuse', 'request is too big for one story and stays in grooming');
  }
  if (request.status !== 'sized' && request.status !== 'waiting' && request.status !== 'refused') {
    return recorded('refuse', 'size check has not recorded a one-story request');
  }
  if (!request.sizeCheck?.fitsOneStory) {
    return recorded('refuse', 'size check has not recorded a one-story request');
  }
  return null;
}

/**
 * Run Flo's start check. Does not start the work; the caller starts only when verdict is allow.
 * A module may only refuse. With no module, a sized request is allowed unless the product is frozen.
 */
export async function runStartCheck(
  request: SmallWorkRequest,
  opts: {
    modules?: StartCheckModule[];
    productState?: ProductStartState;
  } = {},
): Promise<StartCheck> {
  const blocked = preconditionRefusal(request);
  if (blocked) return blocked;

  if (opts.productState && await opts.productState.isDeployFrozen(request.productId)) {
    return recorded('wait', 'product is in deploy freeze; small work waits');
  }

  const held = await opts.productState?.hold?.(request.productId);
  if (held) return recorded('wait', `${held}; small work waits`);

  const modules = opts.modules ?? [];
  const ctx = startContext(request);
  for (const mod of modules) {
    if (typeof mod?.name !== 'string' || !MODULE_NAME.test(mod.name) || typeof mod.check !== 'function') {
      return recorded('refuse', 'a start-check module is invalid');
    }
    let answer: unknown;
    try {
      answer = await mod.check(ctx);
    } catch {
      return recorded('refuse', `module "${mod.name}" start check failed to answer`, mod.name);
    }
    const parsed = parseModuleAnswer(mod.name, answer);
    if (!parsed.ok) return recorded('refuse', parsed.reason, mod.name);
  }

  return recorded('allow', modules.length ? 'every start-check module allowed the start' : 'no module refused the start');
}
