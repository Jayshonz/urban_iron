import { createHash } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
let sharedPool;

export function checkInRuntimeConfigured(env = process.env) {
  return Boolean(env.CHECK_IN_DATABASE_URL
    && ['direct', 'session'].includes(env.CHECK_IN_DATABASE_SESSION_MODE));
}

export function runtimeError(message, status = 503, code = 'CHECK_IN_NOT_CONFIGURED') {
  return Object.assign(new Error(message), { status, code });
}

function validate(value, label, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw runtimeError(`Invalid ${label}`, 400, 'INVALID_STATE_KEY');
  }
  return value;
}

export function checkInLockKey(raceId) {
  return createHash('sha256').update(`urban-iron-check-in:${raceId}`).digest().readBigInt64BE().toString();
}

function configuredPool() {
  if (!checkInRuntimeConfigured()) {
    throw runtimeError('Check-in coordination is not configured. A direct or session-mode database connection is required.');
  }
  if (!sharedPool) {
    sharedPool = new Pool({
      connectionString: process.env.CHECK_IN_DATABASE_URL,
      max: 2,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 10000,
      statement_timeout: 10000,
      application_name: 'urban-iron-check-in',
      // Keep certificate validation enabled. Supply a valid provider TLS URL/CA.
    });
    sharedPool.on('error', () => { /* Do not log connection strings or credentials. */ });
  }
  return sharedPool;
}

/** One pinned DB session; no process-local lock or expiring lease. Intents survive crashes. */
export function createCheckInRuntime({ pool }) {
  return {
    async withRace(raceId, action) {
      validate(raceId, 'race ID', 200);
      let client;
      try { client = await pool.connect(); }
      catch { throw runtimeError('Check-in coordination is unavailable. Refresh before retrying.', 503, 'COORDINATION_UNAVAILABLE'); }
      const lockKey = checkInLockKey(raceId);
      let acquired = false;
      let broken = false;
      let active = true;
      const ensureActive = () => {
        if (!active) throw runtimeError('This coordination session has ended.', 409, 'SESSION_ENDED');
      };
      const state = {
        raceId,
        async get(namespace, key) {
          ensureActive(); validate(namespace, 'namespace', 100); validate(key, 'state key');
          const result = await client.query(
            'SELECT value FROM urban_iron_checkin.runtime_state WHERE race_id = $1 AND namespace = $2 AND state_key = $3',
            [raceId, namespace, key],
          );
          return result.rows[0]?.value ?? null;
        },
        async set(namespace, key, value) {
          ensureActive(); validate(namespace, 'namespace', 100); validate(key, 'state key');
          const serialized = JSON.stringify(value);
          if (!serialized || Buffer.byteLength(serialized) > 1024 * 1024) {
            throw runtimeError('Coordination record is too large or invalid.', 400, 'INVALID_STATE_VALUE');
          }
          await client.query(
            `INSERT INTO urban_iron_checkin.runtime_state (race_id, namespace, state_key, value)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (race_id, namespace, state_key)
             DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
            [raceId, namespace, key, serialized],
          );
          return value;
        },
        async list(namespace) {
          ensureActive(); validate(namespace, 'namespace', 100);
          const result = await client.query(
            `SELECT state_key AS key, value FROM urban_iron_checkin.runtime_state
             WHERE race_id = $1 AND namespace = $2 ORDER BY state_key`,
            [raceId, namespace],
          );
          return result.rows;
        },
      };
      try {
        const result = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [lockKey]);
        acquired = result.rows[0]?.acquired === true;
        if (!acquired) throw runtimeError('Another operation is running for this race. Refresh and try again.', 409, 'RACE_BUSY');
        await client.query("SELECT set_config('urban_iron_checkin.race_id', $1, false)", [raceId]);
        // Autocommit each intent/claim, then mutate external Sheets/provider state, then persist outcome.
        return await action(state);
      } catch (error) {
        if (error.status) throw error;
        broken = true;
        throw runtimeError('Check-in coordination is unavailable. Refresh before retrying.', 503, 'COORDINATION_UNAVAILABLE');
      } finally {
        active = false;
        if (acquired) {
          try {
            await client.query("SELECT set_config('urban_iron_checkin.race_id', '', false)");
            const result = await client.query('SELECT pg_advisory_unlock($1::bigint) AS released', [lockKey]);
            if (!result.rows[0]?.released) broken = true;
          } catch { broken = true; }
        }
        // A session that failed cleanup must never return to a reusable pool with a held lock.
        client.release(broken);
      }
    },
  };
}

export async function withCheckInRaceLock(raceId, action) {
  return createCheckInRuntime({ pool: configuredPool() }).withRace(raceId, action);
}
