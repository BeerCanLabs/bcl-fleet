// Local install record and sign-in. Files are 0600. Secrets never go in the install record.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertNoSecrets } from './secrets.ts';
import { factoryHost } from './url.ts';
import type { FleetDefinition, InstallRecord } from './types.ts';

export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BCL_FLEET_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'bcl-fleet');
}

export function fleetDir(factoryUrl: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), 'fleet', factoryHost(factoryUrl));
}

function writeJson(file: string, value: unknown): void {
  assertNoSecrets(value);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export interface SessionRecord {
  factory: string;
  method: 'factory-login' | 'oauth-pkce' | 'device-code' | 'factory-cli';
  /** Access token or factory key. Held only in this 0600 file, never printed. */
  token: string;
}

export function sessionPath(factoryUrl: string, env?: NodeJS.ProcessEnv): string {
  return join(fleetDir(factoryUrl, env), 'session.json');
}

export function loadSession(factoryUrl: string, env?: NodeJS.ProcessEnv): SessionRecord | null {
  return readJson<SessionRecord>(sessionPath(factoryUrl, env));
}

export function saveSession(session: SessionRecord, env?: NodeJS.ProcessEnv): void {
  const file = sessionPath(session.factory, env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function recordPath(factoryUrl: string, env?: NodeJS.ProcessEnv): string {
  return join(fleetDir(factoryUrl, env), 'record.json');
}

export function loadRecord(factoryUrl: string, env?: NodeJS.ProcessEnv): InstallRecord | null {
  return readJson<InstallRecord>(recordPath(factoryUrl, env));
}

export function saveRecord(factoryUrl: string, record: InstallRecord, env?: NodeJS.ProcessEnv): void {
  writeJson(recordPath(factoryUrl, env), record);
}

export function saveDefinition(factoryUrl: string, def: FleetDefinition, env?: NodeJS.ProcessEnv): void {
  writeJson(join(fleetDir(factoryUrl, env), 'definitions', `${def.version}.json`), def);
}

export function loadSavedDefinition(factoryUrl: string, version: string, env?: NodeJS.ProcessEnv): FleetDefinition | null {
  return readJson<FleetDefinition>(join(fleetDir(factoryUrl, env), 'definitions', `${version}.json`));
}

export function saveSnapshot(factoryUrl: string, snapshot: unknown, env?: NodeJS.ProcessEnv): void {
  const id = (snapshot as { id?: string }).id ?? 'snapshot';
  writeJson(join(fleetDir(factoryUrl, env), 'snapshots', `${id}.json`), snapshot);
}

/** What was approved from this machine, in whose words: one line before the first call, one with how it ended. */
export function recordApproval(factoryUrl: string, entry: Record<string, unknown>, env?: NodeJS.ProcessEnv): void {
  assertNoSecrets(entry);
  const file = join(fleetDir(factoryUrl, env), 'approvals.jsonl');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}
