import test from 'node:test';
import assert from 'node:assert/strict';
import { checkInRuntimeConfigured, createCheckInRuntime, checkInLockKey } from '../api/check-in-runtime.js';

function fakePool() {
  const locks = new Set();
  const records = new Map();
  const sessions = [];
  return {
    records, sessions,
    async connect() {
      const session = { queries: [], released: null, held: null, scope: '' };
      sessions.push(session);
      return {
        async query(sql, args = []) {
          session.queries.push({ sql, args });
          if (sql.includes('pg_try_advisory_lock')) {
            if (locks.has(args[0])) return { rows: [{ acquired: false }] };
            locks.add(args[0]); session.held = args[0]; return { rows: [{ acquired: true }] };
          }
          if (sql.includes('set_config')) { session.scope = args[0] ?? ''; return { rows: [] }; }
          if (sql.includes('pg_advisory_unlock')) {
            assert.equal(args[0], session.held); locks.delete(args[0]); session.held = null;
            return { rows: [{ released: true }] };
          }
          if (sql.startsWith('INSERT')) {
            assert.equal(args[0], session.scope);
            records.set(JSON.stringify(args.slice(0, 3)), JSON.parse(args[3])); return { rows: [] };
          }
          if (sql.startsWith('SELECT value')) {
            assert.equal(args[0], session.scope);
            const value = records.get(JSON.stringify(args)); return { rows: value ? [{ value }] : [] };
          }
          if (sql.includes('state_key AS key')) {
            return { rows: [...records].flatMap(([id, value]) => {
              const [race, namespace, key] = JSON.parse(id);
              return race === args[0] && namespace === args[1] ? [{ key, value }] : [];
            }) };
          }
          throw new Error('Unexpected query');
        },
        release(broken) { session.released = broken; if (broken && session.held) locks.delete(session.held); },
      };
    },
  };
}

test('requires explicit session/direct connection mode, never transaction pooling', () => {
  assert.equal(checkInRuntimeConfigured({ CHECK_IN_DATABASE_URL: 'postgres://local/db' }), false);
  assert.equal(checkInRuntimeConfigured({ CHECK_IN_DATABASE_URL: 'postgres://local/db', CHECK_IN_DATABASE_SESSION_MODE: 'transaction' }), false);
  assert.equal(checkInRuntimeConfigured({ CHECK_IN_DATABASE_URL: 'postgres://local/db', CHECK_IN_DATABASE_SESSION_MODE: 'session' }), true);
});

test('independent runtimes serialize the same race across sessions, but separate races can run', async () => {
  const pool = fakePool(); const a = createCheckInRuntime({ pool }); const b = createCheckInRuntime({ pool });
  await a.withRace('miami', async (state) => {
    await state.set('audit', 'operation-1', { status: 'intent' });
    await assert.rejects(b.withRace('miami', () => {}), { code: 'RACE_BUSY', status: 409 });
    await b.withRace('la', async (other) => {
      assert.equal(await other.get('audit', 'operation-1'), null);
      await other.set('audit', 'operation-1', { status: 'different race' });
    });
    assert.deepEqual(await state.get('audit', 'operation-1'), { status: 'intent' });
  });
  await b.withRace('miami', async (state) => assert.deepEqual(await state.list('audit'), [{ key: 'operation-1', value: { status: 'intent' } }]));
  assert.ok(pool.sessions.every(s => s.released === false && !s.held && s.scope === ''));
});

test('durable intent remains after crash/error and recovery uses a fresh locked session', async () => {
  const pool = fakePool(); const runtime = createCheckInRuntime({ pool }); let expired;
  await assert.rejects(runtime.withRace('miami', async (state) => {
    expired = state; await state.set('mutation', 'op-1', { status: 'pending', desired: true });
    throw new Error('Simulated termination after external write');
  }), { status: 503, code: 'COORDINATION_UNAVAILABLE' });
  await assert.rejects(expired.get('mutation', 'op-1'), { code: 'SESSION_ENDED' });
  await runtime.withRace('miami', async (state) => {
    assert.deepEqual(await state.get('mutation', 'op-1'), { status: 'pending', desired: true });
    await state.set('mutation', 'op-1', { status: 'reconciled', desired: true });
  });
  assert.equal(pool.sessions[0].released, true);
});

test('state SQL is parameterized, race scoped and rejects invalid/oversized records', async () => {
  const pool = fakePool(); const runtime = createCheckInRuntime({ pool });
  await assert.rejects(runtime.withRace('', () => {}), { status: 400 });
  await runtime.withRace('miami', async (state) => {
    await state.set('audit', "name' OR 1=1", { value: "'; DROP TABLE never;" });
    await assert.rejects(state.get('audit', '\0'), { status: 400 });
    await assert.rejects(state.set('audit', 'oversize', { text: 'x'.repeat(1024 * 1024) }), { status: 400 });
  });
  assert.ok(pool.sessions.flatMap(s => s.queries).every(q => !q.sql.includes('DROP TABLE never')));
  assert.notEqual(checkInLockKey('miami'), checkInLockKey('la'));
});
