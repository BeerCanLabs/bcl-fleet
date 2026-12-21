// GA gap 7: a factory that does not report the house staff mark (no agent carries houseStaff: true),
// like the deployed factory checked read-only on December 20, 2026.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFinley } from '../src/setup-checks.ts';

const t = (rows: unknown, status = 200) => ({ request: async () => ({ status, body: rows }) });
const treasurer = { state: 'sleeping', building: 'treasury', presence: 'stationary', station: { role: 'Treasurer', desk: 'treasury-desk' } };

test('finley named Chuck Finley is available when no agent carries the house staff mark', async () => {
  const r = await checkFinley(t([
    { id: 'archie', name: 'Archie', state: 'SLEEPING' },
    { id: 'finley', name: 'Chuck Finley', state: 'SLEEPING', placement: treasurer },
  ]));
  assert.equal(r.status, 'available', r.detail);
});

test('finley with another name stays not available when no agent carries the house staff mark', async () => {
  const r = await checkFinley(t([{ id: 'finley', name: 'Finley (Fleet FinOps)', state: 'SLEEPING' }]));
  assert.equal(r.status, 'not-available');
  assert.match(r.detail, /not marked as factory house staff/);
  assert.equal((await checkFinley(t([{ id: 'finley' }]))).status, 'not-available');
});

test('finley marked houseStaff: false stays not available', async () => {
  assert.equal((await checkFinley(t([{ id: 'finley', name: 'Chuck Finley', houseStaff: false }]))).status, 'not-available');
});

test('when the factory reports the mark, finley must be marked house staff', async () => {
  const r = await checkFinley(t([
    { id: 'agent-builder', name: 'Agent Builder', houseStaff: true },
    { id: 'finley', name: 'Chuck Finley', state: 'SLEEPING' },
  ]));
  assert.equal(r.status, 'not-available');
  assert.match(r.detail, /not marked as factory house staff/);
});

test('state checks still apply when finley is recognised by id and name', async () => {
  for (const row of [
    { id: 'finley', name: 'Chuck Finley', state: 'ERROR' },
    { id: 'finley', name: 'Chuck Finley', state: 'RETIRED_PENDING_PURGE' },
    { id: 'finley', name: 'Chuck Finley', state: 'PAUSED' },
    { id: 'finley', name: 'Chuck Finley', state: 'ISOLATED' },
    { id: 'finley', name: 'Chuck Finley', state: 'IDLE', retiredAt: '2026-12-01T00:00:00Z' },
  ]) {
    assert.equal((await checkFinley(t([row]))).status, 'not-available', JSON.stringify(row));
  }
});

test('an earlier <company>-finops agent is not taken for the house staff Chuck Finley', async () => {
  const r = await checkFinley(t([{ id: 'acme-finops', name: 'Chuck Finley', state: 'SLEEPING' }]));
  assert.equal(r.status, 'not-available');
  assert.match(r.detail, /is not registered/);
});

// Optional: the saved responses of the read-only check of the deployed factory.
