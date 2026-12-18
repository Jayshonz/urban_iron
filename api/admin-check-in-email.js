import { requestHasAdminSession, requestHasAdminWriteOrigin } from './admin-auth.js';
import { getAdminRace } from './admin-race-registry-store.js';
import { getSheetsClient } from './race-registry.js';
import { loadAdminCheckIn } from './admin-check-in-store.js';
import { checkInRuntimeConfigured, withCheckInRaceLock } from './check-in-runtime.js';
import { createEmailService, emailDashboard, emailRaceConfiguration } from './check-in-email-service.js';
import { renderCheckInEmail } from './check-in-email-template.js';

export function buildEmailService(sheets = getSheetsClient()) {
  return createEmailService({
    withLock: withCheckInRaceLock,
    loadRace: (raceId) => getAdminRace(sheets, raceId),
    loadSnapshot: (race, runtime) => loadAdminCheckIn({ sheets, race, runtime }),
  });
}
function requestedRaceId(req) {
  if (req.method === 'POST') return String(req.body?.raceId || '');
  return String(req.query?.raceId || new URL(req.url, 'https://athletes.urbaniron.co').searchParams.get('raceId') || '');
}
export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).end();
  res.setHeader('Cache-Control', 'no-store');
  if (!requestHasAdminSession(req)) return res.status(401).json({ error: 'Admin session expired' });
  if (req.method === 'POST' && !requestHasAdminWriteOrigin(req)) return res.status(403).json({ error: 'Invalid request origin' });
  try {
    const raceId = requestedRaceId(req);
    if (!raceId) return res.status(400).json({ error: 'Select a race' });
    const sheets = getSheetsClient();
    const race = await getAdminRace(sheets, raceId);
    if (!race) return res.status(404).json({ error: 'Race not found' });
    if (!checkInRuntimeConfigured()) {
      if (req.method === 'POST' && req.body?.action !== 'preview') return res.status(503).json({ error: 'Durable check-in storage is required for email operations' });
      const snapshot = await loadAdminCheckIn({ sheets, race });
      if (req.method === 'POST') {
        const matches = snapshot.participants.filter((p) => p.participantKey === req.body.participantKey);
        if (matches.length !== 1) return res.status(409).json({ error: 'Athlete identity is missing or ambiguous' });
        return res.status(200).json({ preview: renderCheckInEmail({ race: emailRaceConfiguration(race), participant: matches[0] }) });
      }
      return res.status(200).json(await emailDashboard({ race, snapshot }));
    }
    const service = buildEmailService(sheets);
    return res.status(200).json(req.method === 'GET' ? await service.dashboard(raceId) : await service.action(raceId, req.body || {}));
  } catch (error) {
    return res.status(error.status || 503).json({ error: error.status ? error.message : 'Check-in email service unavailable; no unconfirmed send will be retried automatically' });
  }
}
