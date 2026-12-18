import { createHash, randomUUID } from 'node:crypto';
import { CHECK_IN_EMAIL_TEMPLATE_VERSION, CHECK_IN_TIMEZONE, DEFAULT_TEST_RECIPIENT, passValidation, renderCheckInEmail, validEmail } from './check-in-email-template.js';
import { emailConfiguration, sendCheckInEmail } from './check-in-email-transport.js';

const CAMPAIGNS = 'email-campaigns';
const ATTEMPTS = 'email-attempts';
const OPS = 'email-operations';
const hash = (value) => createHash('sha256').update(String(value)).digest('hex');
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
export const EMAIL_BATCH_LIMIT = 10;
export const EMAIL_JOB_BUDGET_MS = 45_000;
// Event-level branding belongs to server configuration, not the presentation renderer.
const EMAIL_RACE_DEFAULTS = Object.freeze({ 'miami-2026-12-20': { checkInSponsor: 'Create', checkInArrivalInstructions: 'Plan to arrive at Legacy Little River 25 minutes before your heat start time' } });
export function emailRaceConfiguration(race, env = process.env) {
  let access = {};
  if (env.CHECK_IN_EMAIL_PORTAL_PASSWORDS_JSON) {
    try { access = JSON.parse(env.CHECK_IN_EMAIL_PORTAL_PASSWORDS_JSON); } catch { fail('Invalid private email portal access configuration', 503); }
    if (!access || typeof access !== 'object' || Array.isArray(access)
      || Object.values(access).some((value) => typeof value !== 'string' || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value))) fail('Invalid private email portal access configuration', 503);
  }
  return { ...(EMAIL_RACE_DEFAULTS[race.id] || {}), ...race,
    ...(Object.hasOwn(access, race.id) ? { checkInPortalPassword: access[race.id] } : {}) };
}

export function configuredEmailCampaigns(raceId, env = process.env) {
  let entries = [
    { raceId: 'miami-2026-12-20', campaignId: 'saturday-check-in', name: 'Saturday check-in reminder', scheduledAt: '2026-12-19T13:00:00.000Z', arrivalInstructions: 'Check in at Solei Beach Club.', expiresAt: '2026-12-19T22:00:00.000Z' },
    { raceId: 'miami-2026-12-20', campaignId: 'sunday-check-in', name: 'Sunday check-in reminder', scheduledAt: '2026-12-20T11:00:00.000Z', arrivalInstructions: "If you didn't check in at Solei Beach Club, you can check in at Legacy Little River. Just please arrive at least 25 minutes before your heat.", expiresAt: '2026-12-20T15:00:00.000Z' },
  ];
  if (env.CHECK_IN_EMAIL_CAMPAIGNS) {
    try { entries = JSON.parse(env.CHECK_IN_EMAIL_CAMPAIGNS); } catch { fail('Invalid email campaign configuration', 503); }
  }
  if (!Array.isArray(entries)) fail('Invalid email campaign configuration', 503);
  const selected = entries.filter((entry) => entry.raceId === raceId);
  if (selected.some((entry) => !/^[a-zA-Z0-9_-]{1,80}$/.test(entry.campaignId || '') || !entry.name || !Number.isFinite(Date.parse(entry.scheduledAt)) || !Number.isFinite(Date.parse(entry.expiresAt)) || Date.parse(entry.expiresAt) <= Date.parse(entry.scheduledAt)) || new Set(selected.map((entry) => entry.campaignId)).size !== selected.length) fail('Invalid email campaign configuration', 503);
  return selected.map((entry) => ({ ...entry, timezone: CHECK_IN_TIMEZONE, scheduledLabel: new Intl.DateTimeFormat('en-US', { timeZone: CHECK_IN_TIMEZONE, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(entry.scheduledAt)) }));
}
function contentCampaign(raceId, campaignId, env) {
  const campaigns = configuredEmailCampaigns(raceId, env);
  const campaign = campaignId ? campaigns.find((entry) => entry.campaignId === campaignId) : campaigns[0];
  if (!campaign) fail('Select an email version belonging to this race', 404);
  return campaign;
}
function campaignEmailRace(race, campaign) {
  return { ...race, ...(campaign.arrivalInstructions ? { checkInArrivalInstructions: campaign.arrivalInstructions } : {}) };
}
function configFingerprint(config, env) {
  const mail = emailConfiguration(env);
  return hash(JSON.stringify({ config, provider: mail.provider, from: mail.from, replyTo: mail.replyTo, template: CHECK_IN_EMAIL_TEMPLATE_VERSION, portalAccessVersion: hash(String(env.CHECK_IN_EMAIL_PORTAL_PASSWORDS_JSON || '')) }));
}
function senderFingerprint(env) {
  const mail = emailConfiguration(env);
  return hash(JSON.stringify([mail.provider, mail.from, mail.replyTo, CHECK_IN_EMAIL_TEMPLATE_VERSION, hash(String(env.CHECK_IN_EMAIL_PORTAL_PASSWORDS_JSON || ''))]));
}
function assertConfigured(env) {
  const reasons = emailConfiguration(env).blockingReasons;
  if (reasons.length) fail(reasons.join('. '), 503);
}
function assertSchedulerReady(env) {
  const reasons = emailConfiguration(env).schedulerBlockingReasons;
  if (reasons.length) fail(reasons.join('. '), 503);
}
function assertReady(snapshot) {
  if (!snapshot.writeReady) fail('Check-in identity mapping must be initialized and verified before email sends');
  if (!snapshot.heatsReleased) fail('Release heat assignments before sending pass emails');
}
function countsFor(records) {
  const counts = { accepted: 0, failed: 0, unknown: 0, skipped: 0, invalid: 0, attempted: 0 };
  for (const record of records) {
    const status = record.status === 'processing' ? 'unknown' : record.status;
    if (status in counts) counts[status] += 1;
    if (record.startedAt) counts.attempted += 1;
  }
  return counts;
}
function participantsFor(snapshot) { return snapshot.participants || []; }
function nameFor(participant) { return `${participant.first || ''} ${participant.last || ''}`.trim(); }
function resolveParticipant(snapshot, key) {
  const matches = participantsFor(snapshot).filter((participant) => participant.participantKey === key);
  if (matches.length !== 1) fail('Athlete identity is missing or ambiguous');
  return matches[0];
}
export async function emailDashboard({ race, runtime, snapshot, env = process.env }) {
  const attempts = runtime ? (await runtime.list(ATTEMPTS)).map(({ key, value }) => ({ ...value, attemptKey: key })) : [];
  const latestAttempts = new Map(runtime ? (await runtime.list('email-latest-attempts')).map(({ key, value }) => [key, value]) : []);
  const mail = emailConfiguration(env);
  const blockers = [...mail.blockingReasons, ...mail.schedulerBlockingReasons];
  const testBlockingReasons = [...mail.sendBlockingReasons];
  if (!runtime) {
    blockers.push('Durable check-in storage is not configured');
    testBlockingReasons.push('Durable check-in storage is not configured');
  }
  if (!snapshot.writeReady) blockers.push('Check-in identity mapping is not ready');
  if (!snapshot.heatsReleased) blockers.push('Heat assignments are not released');
  const campaigns = [];
  for (const config of configuredEmailCampaigns(race.id, env)) {
    const saved = runtime ? await runtime.get(CAMPAIGNS, config.campaignId) : null;
    const tested = runtime ? await runtime.get('email-readiness', `test:${config.campaignId}`) : null;
    const needsReapproval = Boolean(saved?.armed && saved.fingerprint !== configFingerprint(config, env) && !['Completed', 'Completed with errors', 'Cancelled'].includes(saved.state));
    campaigns.push({ ...config, ...saved, testVerified: tested?.fingerprint === configFingerprint(config, env), needsReapproval, counts: countsFor(attempts.filter((entry) => entry.campaignId === config.campaignId)), state: needsReapproval ? 'Review required' : saved?.state || 'Draft', armed: Boolean(saved?.armed && !needsReapproval), candidateCount: participantsFor(snapshot).length, eligibleCount: participantsFor(snapshot).filter((p) => !p.checkedIn && !passValidation(p).length).length, invalidCount: participantsFor(snapshot).filter((p) => passValidation(p).length).length });
  }
  return { raceId: race.id, campaigns, configuration: { ...mail, blockingReasons: [...new Set(blockers)], testReady: testBlockingReasons.length === 0, testBlockingReasons: [...new Set(testBlockingReasons)], testDefaultTo: DEFAULT_TEST_RECIPIENT, timezone: CHECK_IN_TIMEZONE }, participants: participantsFor(snapshot).map((p) => ({ participantKey: p.participantKey, name: nameFor(p), bib: p.bib })), log: attempts.map((entry) => ({ attemptKey: entry.attemptKey, canRetry: entry.status === 'failed' && !entry.test && entry.campaignId !== 'individual-resend' && (!latestAttempts.get(`${entry.campaignId}:${entry.participantKey}`) || latestAttempts.get(`${entry.campaignId}:${entry.participantKey}`).key === entry.attemptKey), campaignId: entry.campaignId, contentCampaignName: entry.contentCampaignName || null, testRecipient: entry.testRecipient || null, participantKey: entry.participantKey, name: entry.name, bib: entry.bib, status: entry.status === 'processing' ? 'unknown' : entry.status, reason: entry.status === 'processing' ? 'Interrupted send; provider reconciliation required' : entry.reason, at: entry.completedAt || entry.startedAt || entry.at, provider: entry.provider || null, from: entry.from || null, providerId: entry.providerId })) };
}
function requireOperation(body) {
  if (!/^[a-zA-Z0-9_-]{8,120}$/.test(body.operationId || '')) fail('A unique operation ID is required', 400);
}
async function saveAttempt({ runtime, key, record, message, transport, env, now }) {
  const previous = await runtime.get(ATTEMPTS, key);
  if (previous) {
    if (previous.status === 'processing') {
      const unknown = { ...previous, status: 'unknown', reason: 'Interrupted send; provider reconciliation required' };
      await runtime.set(ATTEMPTS, key, unknown);
      return { ...unknown, suppressed: true };
    }
    return { ...previous, suppressed: true };
  }
  // Intent is committed before touching the provider. A crash never silently retries it.
  const sender = emailConfiguration(env);
  const pending = { ...record, provider: sender.provider, from: sender.from, replyTo: sender.replyTo, attemptKey: key, status: 'processing', startedAt: now().toISOString() };
  await runtime.set(ATTEMPTS, key, pending);
  if (!record.test && record.campaignId !== 'individual-resend') await runtime.set('email-latest-attempts', `${record.campaignId}:${record.participantKey}`, { key, status: 'processing' });
  let outcome;
  try { outcome = await transport({ message, idempotencyKey: `ui-checkin/${hash(`${record.raceId}:${key}`)}`, env }); }
  catch { outcome = { status: 'unknown', reason: 'Send interrupted; provider reconciliation required' }; }
  if (!['accepted', 'failed', 'unknown'].includes(outcome?.status)) outcome = { status: 'unknown', reason: 'Unrecognized provider outcome; review required' };
  const result = { ...pending, ...outcome, completedAt: now().toISOString() };
  await runtime.set(ATTEMPTS, key, result);
  if (!record.test && record.campaignId !== 'individual-resend') await runtime.set('email-latest-attempts', `${record.campaignId}:${record.participantKey}`, { key, status: result.status });
  return result;
}

// Dependencies resolve the canonical race and live sheet again inside each race lock.
export function createEmailService({ withLock, loadRace, loadSnapshot, transport = sendCheckInEmail, env = process.env, now = () => new Date(), clock = () => Date.now() }) {
  async function context(raceId, runtime) {
    const race = await loadRace(raceId);
    if (!race || race.id !== raceId) fail('Race not found', 404);
    const emailRace = emailRaceConfiguration(race, env);
    if (race.id === 'miami-2026-12-20' && !emailRace.checkInPortalPassword) fail('Race portal email access details are not configured', 503);
    return { race: emailRace, snapshot: await loadSnapshot(race, runtime) };
  }
  async function dashboard(raceId) {
    return withLock(raceId, async (runtime) => {
      const { race, snapshot } = await context(raceId, runtime);
      return emailDashboard({ race, runtime, snapshot, env });
    });
  }
  async function action(raceId, body) {
    if (!raceId) fail('Select a race', 400);
    if (body.action === 'preview') {
      return withLock(raceId, async (runtime) => {
        const { race, snapshot } = await context(raceId, runtime);
        const campaign = contentCampaign(raceId, body.campaignId, env);
        return { preview: renderCheckInEmail({ race: campaignEmailRace(race, campaign), participant: resolveParticipant(snapshot, body.participantKey) }), campaignId: campaign.campaignId };
      });
    }
    requireOperation(body);
    const prepared = await withLock(raceId, async (runtime) => {
      const { race, snapshot } = await context(raceId, runtime);
      const signature = hash(JSON.stringify({ action: body.action, campaignId: body.campaignId, participantKey: body.participantKey, testTo: body.testTo, overrideCheckedIn: body.overrideCheckedIn, confirmation: body.confirmation }));
      const previous = await runtime.get(OPS, body.operationId);
      if (previous) {
        if (previous.signature !== signature) fail('Operation ID has already been used for another action');
        return previous.result;
      }
      let result;
      if (['test', 'resend'].includes(body.action)) {
        assertConfigured(env);
        const participant = resolveParticipant(snapshot, body.participantKey);
        const test = body.action === 'test';
        const version = contentCampaign(raceId, body.campaignId, env);
        if (!test) {
          assertReady(snapshot);
          const launch = await runtime.get('email-readiness', 'launch');
          const approved = await runtime.get(CAMPAIGNS, version.campaignId);
          if (!launch || launch.fingerprint !== senderFingerprint(env) || !approved?.armed || approved.fingerprint !== configFingerprint(version, env)) fail('Approve launch by arming this reviewed email version before individual resends');
          if (body.confirmation !== true) fail('Confirm this individual resend', 400);
          if (participant.checkedIn && body.overrideCheckedIn !== true) fail('Athlete is checked in; explicit override is required');
          if (passValidation(participant).length) fail(passValidation(participant).join('. '), 400);
          const priorAttempts = (await runtime.list(ATTEMPTS)).map(({ value }) => value);
          if (priorAttempts.some((attempt) => !attempt.test && attempt.participantKey === participant.participantKey && ['unknown', 'processing'].includes(attempt.status))) {
            fail('An earlier send has an unknown outcome. Reconcile it with the provider before resending');
          }
        }
        const allowedTests = String(env.CHECK_IN_EMAIL_TEST_RECIPIENTS || DEFAULT_TEST_RECIPIENT).split(',').map((address) => address.trim().toLowerCase());
        if (test && (!validEmail(body.testTo) || !allowedTests.includes(body.testTo.trim().toLowerCase()))) fail('Enter an authorized test inbox (jake@urbaniron.co)', 400);
        const message = renderCheckInEmail({ race: campaignEmailRace(race, version), participant, test });
        if (test) message.to = body.testTo.trim();
        const key = `${test ? 'test' : 'resend'}:${body.operationId}`;
        const outcome = await saveAttempt({ runtime, key, record: { raceId, campaignId: test ? 'test' : 'individual-resend', participantKey: participant.participantKey, name: nameFor(participant), bib: participant.bib, operationId: body.operationId, test, contentCampaignName: version.name, contentCampaignId: version.campaignId, ...(test ? { testRecipient: message.to } : {}) }, message, transport, env, now });
        if (test && outcome.status === 'accepted') await runtime.set('email-readiness', `test:${version.campaignId}`, { at: now().toISOString(), fingerprint: configFingerprint(version, env), providerId: outcome.providerId });
        result = { outcome: { status: outcome.status, reason: outcome.reason, providerId: outcome.providerId }, message: outcome.status === 'accepted' ? 'Accepted by provider; delivery not yet confirmed' : outcome.reason };
      } else {
        if (!['arm', 'send-now', 'pause', 'resume', 'cancel', 'retry'].includes(body.action)) fail('Invalid email action', 400);
        if (body.confirmation !== true) fail('Explicit confirmation is required', 400);
        const config = configuredEmailCampaigns(raceId, env).find((item) => item.campaignId === body.campaignId);
        if (!config) fail('Campaign not found for this race', 404);
        let campaign = await runtime.get(CAMPAIGNS, config.campaignId) || { campaignId: config.campaignId, state: 'Draft', armed: false };
        if (body.action === 'cancel') campaign = { ...campaign, state: 'Cancelled', armed: false };
        else if (body.action === 'pause') campaign = { ...campaign, state: 'Paused' };
        else {
          assertConfigured(env); assertReady(snapshot);
          if (now().getTime() >= Date.parse(config.expiresAt)) fail('Campaign send window has expired');
          if (campaign.state === 'Cancelled') fail('Cancelled campaigns cannot be resumed');
          const test = await runtime.get('email-readiness', `test:${config.campaignId}`);
          if (!test || test.fingerprint !== configFingerprint(config, env)) fail('A successful test with this provider, sender and template is required before arming');
          if (body.action === 'arm') {
            assertSchedulerReady(env);
            if (['Completed', 'Completed with errors'].includes(campaign.state) || campaign.state === 'Sending' && campaign.fingerprint === configFingerprint(config, env)) fail('An active or completed campaign cannot be re-armed');
            campaign = { ...campaign, armed: true, state: campaign.startedAt ? 'Sending' : 'Scheduled', fingerprint: configFingerprint(config, env), approvedAt: now().toISOString(), approvedBy: 'Authenticated admin' };
            await runtime.set('email-readiness', 'launch', { at: now().toISOString(), fingerprint: senderFingerprint(env), approvedBy: 'Authenticated admin' });
          }
          else {
            if (!campaign.armed || campaign.fingerprint !== configFingerprint(config, env)) fail('Review and arm this campaign before sending');
            if (body.action === 'resume') assertSchedulerReady(env);
            if (body.action === 'resume') campaign = { ...campaign, state: campaign.startedAt ? 'Sending' : 'Scheduled' };
            if (body.action === 'send-now') {
              if (campaign.state === 'Sending') fail('Campaign is already sending');
              if (['Completed', 'Completed with errors'].includes(campaign.state)) fail('Campaign has completed; use individual resend or confirmed failure retry');
              campaign = { ...campaign, state: 'Sending', startedAt: campaign.startedAt || now().toISOString(), runId: campaign.runId || randomUUID() };
            }
            if (body.action === 'retry') {
              if (!body.participantKey) fail('Choose one confirmed failed recipient', 400);
              const key = `${config.campaignId}:${body.participantKey}`;
              const latest = await runtime.get('email-latest-attempts', key);
              const attempt = await runtime.get(ATTEMPTS, latest?.key || key);
              if (attempt?.status !== 'failed') fail('Only confirmed failures may be retried; unknown and accepted outcomes need review');
              // A new reviewed attempt key retains the failed attempt and provider key.
              campaign = { ...campaign, state: 'Sending', retryKeys: [...new Set([...(campaign.retryKeys || []), body.participantKey])], retryOperations: { ...(campaign.retryOperations || {}), [body.participantKey]: body.operationId }, startedAt: campaign.startedAt || now().toISOString() };
            }
          }
        }
        await runtime.set(CAMPAIGNS, config.campaignId, campaign);
        result = { campaignId: config.campaignId, state: campaign.state, continue: ['send-now', 'retry'].includes(body.action) };
      }
      await runtime.set(OPS, body.operationId, { signature, result, at: now().toISOString() });
      return result;
    });
    if (prepared.continue) await processCampaign(raceId, prepared.campaignId, { manual: true });
    return { ...prepared, ...(await dashboard(raceId)) };
  }

  async function processCampaign(raceId, campaignId, { manual = false, limit = EMAIL_BATCH_LIMIT, deadlineMs = clock() + EMAIL_JOB_BUDGET_MS } = {}) {
    if (clock() >= deadlineMs) return { processed: 0, budgetExhausted: true };
    assertConfigured(env);
    if (!manual) assertSchedulerReady(env);
    const run = await withLock(raceId, async (runtime) => {
      const config = configuredEmailCampaigns(raceId, env).find((item) => item.campaignId === campaignId);
      const campaign = config && await runtime.get(CAMPAIGNS, campaignId);
      if (!config || !campaign?.armed || !['Scheduled', 'Sending'].includes(campaign.state) || campaign.fingerprint !== configFingerprint(config, env)) return null;
      const time = now().getTime();
      if (time >= Date.parse(config.expiresAt)) {
        await runtime.set(CAMPAIGNS, campaignId, { ...campaign, state: 'Paused', reason: 'Send window expired; review required' }); return null;
      }
      if (!manual && campaign.state === 'Scheduled' && time < Date.parse(config.scheduledAt)) return null;
      if (!manual && campaign.state === 'Scheduled' && time - Date.parse(config.scheduledAt) > 2 * 60 * 60 * 1000) {
        await runtime.set(CAMPAIGNS, campaignId, { ...campaign, state: 'Paused', reason: 'Scheduled start was missed; review and Send now required' }); return null;
      }
      const { snapshot } = await context(raceId, runtime); assertReady(snapshot);
      const next = { ...campaign, state: 'Sending', startedAt: campaign.startedAt || now().toISOString(), runId: campaign.runId || randomUUID() };
      await runtime.set(CAMPAIGNS, campaignId, next);
      const attempts = new Map((await runtime.list(ATTEMPTS)).map((entry) => [entry.key, entry.value]));
      const keys = participantsFor(snapshot).filter((p) => !attempts.has(`${campaignId}:${p.participantKey}`) || next.retryKeys?.includes(p.participantKey)).map((p) => p.participantKey).filter(Boolean);
      return { keys: [...new Set(keys)].slice(0, Math.min(EMAIL_BATCH_LIMIT, Math.max(1, limit))), config };
    });
    if (!run) return { processed: 0 };
    let processed = 0;
    for (const key of run.keys) {
      if (clock() >= deadlineMs) break;
      await withLock(raceId, async (runtime) => {
        // Fresh reads per athlete, serialized against admin check-in and cancellation.
        const campaign = await runtime.get(CAMPAIGNS, campaignId);
        if (!campaign?.armed || campaign.state !== 'Sending' || campaign.fingerprint !== configFingerprint(run.config, env) || now().getTime() >= Date.parse(run.config.expiresAt)) return;
        const { race, snapshot } = await context(raceId, runtime); assertReady(snapshot);
        if (clock() >= deadlineMs) return;
        const participant = resolveParticipant(snapshot, key);
        let attemptKey = `${campaignId}:${key}`;
        const retry = campaign.retryKeys?.includes(key);
        if (retry) {
          const latest = await runtime.get('email-latest-attempts', attemptKey);
          const previous = await runtime.get(ATTEMPTS, latest?.key || attemptKey);
          if (previous?.status !== 'failed') {
            await runtime.set(CAMPAIGNS, campaignId, { ...campaign, retryKeys: campaign.retryKeys.filter((item) => item !== key) });
            return;
          }
          attemptKey = `${campaignId}:${key}:retry:${campaign.retryOperations[key]}`;
        }
        if (await runtime.get(ATTEMPTS, attemptKey)) return;
        const record = { raceId, campaignId, participantKey: key, name: nameFor(participant), bib: participant.bib, at: now().toISOString() };
        const issues = passValidation(participant);
        if (participant.checkedIn || issues.length) await runtime.set(ATTEMPTS, attemptKey, { ...record, status: participant.checkedIn ? 'skipped' : 'invalid', reason: participant.checkedIn ? 'Already checked in' : issues.join('. ') });
        else await saveAttempt({ runtime, key: attemptKey, record, message: renderCheckInEmail({ race: campaignEmailRace(race, run.config), participant }), transport, env, now });
        if (retry) await runtime.set(CAMPAIGNS, campaignId, { ...campaign, retryKeys: campaign.retryKeys.filter((item) => item !== key) });
        processed += 1;
      });
    }
    if (clock() >= deadlineMs) return { processed, budgetExhausted: true };
    await withLock(raceId, async (runtime) => {
      const campaign = await runtime.get(CAMPAIGNS, campaignId);
      if (campaign?.state !== 'Sending') return;
      const { snapshot } = await context(raceId, runtime); assertReady(snapshot);
      const attempts = (await runtime.list(ATTEMPTS)).filter(({ value }) => value.campaignId === campaignId);
      const completed = new Set(attempts.filter(({ key }) => !key.includes(':retry:')).map(({ value }) => value.participantKey));
      if (participantsFor(snapshot).every((p) => p.participantKey && completed.has(p.participantKey)) && !campaign.retryKeys?.length) {
        const counts = countsFor(attempts.map(({ value }) => value));
        await runtime.set(CAMPAIGNS, campaignId, { ...campaign, counts, state: counts.failed || counts.unknown || counts.invalid ? 'Completed with errors' : 'Completed', completedAt: now().toISOString() });
      }
    });
    return { processed, budgetExhausted: clock() >= deadlineMs };
  }
  return { dashboard, action, processCampaign };
}
