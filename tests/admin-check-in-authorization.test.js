import assert from 'node:assert/strict';
import test from 'node:test';
import handler from '../api/admin-check-in.js';
import waiverHandler from '../api/admin-check-in-waiver.js';
import publicHandler from '../api/check-in.js';
import { createRaceAdminBridge, RACE_ADMIN_COOKIE_NAME } from '../api/admin-auth.js';

function response() {
  return { code: 200, body: null, headers: {}, setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }, end() { return this; } };
}

test('check-in endpoints reject unauthenticated requests before any source access', async () => {
  for (const [endpoint, method] of [[handler, 'GET'], [handler, 'PATCH'], [waiverHandler, 'PATCH']]) {
    const res = response();
    await endpoint({ method, headers: {}, body: { raceId: 'miami-2026-12-20' } }, res);
    assert.equal(res.code, 401);
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
});

test('check-in and waiver writes reject cross-origin requests even with a valid shared admin', async () => {
  const previous = process.env.ADMIN_SSO_SECRET;
  process.env.ADMIN_SSO_SECRET = 'synthetic-shared-secret-long-enough-for-tests';
  try {
    const cookie = `${RACE_ADMIN_COOKIE_NAME}=${createRaceAdminBridge()}`;
    for (const endpoint of [handler, waiverHandler]) {
      const res = response();
      await endpoint({ method: 'PATCH', headers: { cookie, host: 'athletes.urbaniron.co', origin: 'https://attacker.example' },
        body: { raceId: 'miami-2026-12-20', participantKey: 'forged', desiredCheckedIn: true } }, res);
      assert.equal(res.code, 403);
      assert.match(res.body.error, /origin/);
    }
  } finally {
    if (previous === undefined) delete process.env.ADMIN_SSO_SECRET;
    else process.env.ADMIN_SSO_SECRET = previous;
  }
});

test('legacy public race token can never write Miami staff check-in', async () => {
  const res = response();
  await publicHandler({ method: 'POST', body: { raceId: 'miami-2026-12-20', accessToken: 'public-session', first: 'Sample', last: 'Runner', bib: '001' } }, res);
  assert.equal(res.code, 403);
  assert.match(res.body.error, /check-in team/);
});
