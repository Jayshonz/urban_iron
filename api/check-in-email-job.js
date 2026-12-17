import { timingSafeEqual } from 'node:crypto';
import { getAdminRaces } from './admin-race-registry-store.js';
import { getSheetsClient } from './race-registry.js';
import { checkInRuntimeConfigured } from './check-in-runtime.js';
import { buildEmailService } from './admin-check-in-email.js';
import { configuredEmailCampaigns, EMAIL_BATCH_LIMIT, EMAIL_JOB_BUDGET_MS } from './check-in-email-service.js';

export function authorizedEmailJob(req, env = process.env) {
  const secret = String(env.CRON_SECRET || '');
  const received = String(req.headers?.authorization || '');
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(received);
  return Boolean(secret && actual.length === expected.length && timingSafeEqual(actual, expected));
}
export async function runEmailJob({ races, service, env = process.env, clock = () => Date.now(), deadlineMs = clock() + EMAIL_JOB_BUDGET_MS }) {
  const results = [];
  // Both limits apply across every race/campaign in this invocation.
  let remaining = EMAIL_BATCH_LIMIT;
  for (const race of races) {
    for (const campaign of configuredEmailCampaigns(race.id, env)) {
      if (remaining <= 0 || clock() >= deadlineMs) break;
      try {
        const result = await service.processCampaign(race.id, campaign.campaignId, { limit: remaining, deadlineMs });
        remaining -= result.processed;
        results.push({ raceId: race.id, campaignId: campaign.campaignId, ...result });
      } catch {
        results.push({ raceId: race.id, campaignId: campaign.campaignId, error: 'Campaign blocked; inspect authenticated admin dashboard' });
      }
    }
  }
  const blocked = results.some((result) => result.error)
    && results.every((result) => result.error || result.processed === 0);
  return { results, blocked, budgetExhausted: clock() >= deadlineMs };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).end();
  if (!authorizedEmailJob(req)) return res.status(401).json({ error: 'Unauthorized scheduler' });
  if (process.env.CHECK_IN_EMAIL_SCHEDULER_ENABLED !== 'true') return res.status(200).json({ disabled: true });
  if (!checkInRuntimeConfigured()) return res.status(503).json({ error: 'Durable check-in storage is not configured' });
  try {
    const deadlineMs = Date.now() + EMAIL_JOB_BUDGET_MS;
    const sheets = getSheetsClient();
    const races = await getAdminRaces(sheets);
    const service = buildEmailService(sheets);
    const result = await runEmailJob({ races, service, deadlineMs });
    return res.status(result.blocked ? 503 : 200).json(result);
  } catch {
    return res.status(503).json({ error: 'Scheduler data source unavailable; sends paused' });
  }
}
