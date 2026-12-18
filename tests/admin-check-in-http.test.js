import assert from 'node:assert/strict';
import test from 'node:test';
import { handleAdminCheckIn } from '../api/admin-check-in-http.js';
import { createRaceAdminBridge, RACE_ADMIN_COOKIE_NAME } from '../api/admin-auth.js';

const priorSecret = process.env.ADMIN_SSO_SECRET;
test.before(() => { process.env.ADMIN_SSO_SECRET = 'synthetic-http-lock-test-secret-long-enough'; });
test.after(() => {
  if (priorSecret === undefined) delete process.env.ADMIN_SSO_SECRET;
  else process.env.ADMIN_SSO_SECRET = priorSecret;
});

function request() {
  return { method: 'PATCH', headers: { host: 'example.test', origin: 'https://example.test',
    cookie: `${RACE_ADMIN_COOKIE_NAME}=${createRaceAdminBridge()}` }, body: { raceId: 'miami-2026-12-20', action: 'initialize', apply: true } };
}
function response(events) {
  return { code: 200, body: undefined, setHeader() {}, status(code) { this.code = code; return this; },
    json(body) { events.push('response'); this.body = body; return this; }, end() { return this; } };
}
function dependencies(withRaceLock, extra = {}) {
  return { sheetsClient: () => ({}), loadRace: async () => ({ id: 'miami-2026-12-20', raceSheetId: 'synthetic-sheet' }),
    runtimeConfigured: () => true, withRaceLock, ...extra };
}

test('success response waits for asynchronous cleanup and unlock after the callback returns', async () => {
  const events = [];
  let finishCleanup;
  const cleanup = new Promise((resolve) => { finishCleanup = resolve; });
  let callbackFinished;
  const callbackDone = new Promise((resolve) => { callbackFinished = resolve; });
  const deps = dependencies(async (_raceId, action) => {
    events.push('lock');
    try { return await action({}); }
    finally { events.push('cleanup'); callbackFinished(); await cleanup; events.push('unlock'); }
  });
  const res = response(events);
  const pending = handleAdminCheckIn(request(), res, ['PATCH'], async () => { events.push('callback'); return { initialized: true }; }, deps);
  await callbackDone;
  assert.deepEqual(events, ['lock', 'callback', 'cleanup']);
  assert.equal(res.body, undefined);
  finishCleanup();
  await pending;
  assert.deepEqual(events, ['lock', 'callback', 'cleanup', 'unlock', 'response']);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { initialized: true });
});

for (const [label, error, status, code] of [
  ['curated conflict', Object.assign(new Error('Review again'), { status: 409, code: 'PLAN_REVIEW_REQUIRED' }), 409, 'PLAN_REVIEW_REQUIRED'],
  ['unclassified failure', new Error('Private provider details'), 503, 'CHECK_IN_UNAVAILABLE'],
]) {
  test(`${label} retains its safe status and responds after cleanup`, async () => {
    const events = [], res = response(events);
    const deps = dependencies(async (_raceId, action) => {
      try { return await action({}); }
      finally { await Promise.resolve(); events.push('unlock'); }
    });
    await handleAdminCheckIn(request(), res, ['PATCH'], async () => { throw error; }, deps);
    assert.deepEqual(events, ['unlock', 'response']);
    assert.equal(res.code, status);
    assert.equal(res.body.code, code);
    if (!error.status) assert.doesNotMatch(res.body.error, /Private provider/);
  });
}

test('missing race becomes a curated 404 only after the race lock is released', async () => {
  const events = [], res = response(events);
  const deps = dependencies(async (_raceId, action) => {
    try { return await action({}); }
    finally { events.push('unlock'); }
  }, { loadRace: async () => null });
  await handleAdminCheckIn(request(), res, ['PATCH'], async () => assert.fail('No callback for a missing race'), deps);
  assert.deepEqual(events, ['unlock', 'response']);
  assert.equal(res.code, 404);
  assert.equal(res.body.code, 'RACE_NOT_FOUND');
});

test('lock contention preserves its curated 409 without invoking the mutation', async () => {
  const events = [], res = response(events);
  const deps = dependencies(async () => { throw Object.assign(new Error('Another operation is running'), { status: 409, code: 'RACE_BUSY' }); });
  await handleAdminCheckIn(request(), res, ['PATCH'], async () => assert.fail('No callback without the lock'), deps);
  assert.equal(res.code, 409);
  assert.equal(res.body.code, 'RACE_BUSY');
});
