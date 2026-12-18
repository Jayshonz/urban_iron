import { requestHasAdminSession, requestHasAdminWriteOrigin } from './admin-auth.js';
import { getAdminRace } from './admin-race-registry-store.js';
import { getSheetsClient } from './race-registry.js';
import { checkInRuntimeConfigured, withCheckInRaceLock } from './check-in-runtime.js';

export async function handleAdminCheckIn(req, res, methods, callback, dependencies = {}) {
  const {
    sheetsClient = getSheetsClient, loadRace = getAdminRace,
    runtimeConfigured = checkInRuntimeConfigured, withRaceLock = withCheckInRaceLock,
  } = dependencies;
  res.setHeader('Cache-Control', 'no-store');
  if (!methods.includes(req.method)) return res.status(405).end();
  if (!requestHasAdminSession(req)) return res.status(401).json({ error: 'Admin session expired' });
  if (req.method !== 'GET' && !requestHasAdminWriteOrigin(req)) return res.status(403).json({ error: 'Invalid request origin' });
  const raceId = String((req.method === 'GET' ? req.query?.raceId : req.body?.raceId) || '').trim();
  if (!raceId) return res.status(400).json({ error: 'Choose a race' });
  try {
    const sheets = sheetsClient();
    const run = async (runtime) => {
      // Re-resolve the selected race inside the durable lock; workbook IDs are never taken from requests.
      const race = await loadRace(sheets, raceId);
      if (!race || !race.raceSheetId) throw Object.assign(new Error('Race source not found'), { status: 404, code: 'RACE_NOT_FOUND' });
      return callback({ sheets, race, runtime, input: req.body || {} });
    };
    const dryRun = req.body?.apply !== true && ['initialize', 'import', 'reconcile-identity'].includes(req.body?.action);
    if (!runtimeConfigured()) {
      if (req.method !== 'GET' && !dryRun) return res.status(503).json({ error: 'Durable check-in coordination is not configured', code: 'COORDINATOR_UNAVAILABLE' });
      return res.status(200).json(await run(null));
    }
    // The response must follow the lock helper's finally/cleanup, not merely the Sheets callback.
    // A fast follow-up request may otherwise collide with this request's still-held session lock.
    const result = await withRaceLock(raceId, run);
    return res.status(200).json(result);
  } catch (error) {
    const status = Number(error.status) || 503;
    return res.status(status).json({ error: error.status ? error.message : 'Unable to synchronize check-in. Refresh before acting.', code: error.code || 'CHECK_IN_UNAVAILABLE' });
  }
}
