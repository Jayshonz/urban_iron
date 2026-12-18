import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmailService, configuredEmailCampaigns, emailDashboard, emailRaceConfiguration, EMAIL_BATCH_LIMIT, EMAIL_JOB_BUDGET_MS } from '../api/check-in-email-service.js';
import { renderCheckInEmail, passValidation } from '../api/check-in-email-template.js';
import { sendCheckInEmail } from '../api/check-in-email-transport.js';

const race = { id: 'miami-2026-12-20', name: 'Urban Iron Miami', date: '2026-12-20' };
const athlete = (key = 'a') => ({ participantKey: key, first: 'Alex', last: `Athlete ${key}`, email: `${key}@example.test`, bib: '001', heatNumber: '2', heatName: 'Open', start: '7:15 AM', division: 'Open', shirtSize: 'M', checkedIn: false, waiverStatus: 'required', issues: [] });
const env = { CHECK_IN_EMAIL_PORTAL_PASSWORDS_JSON: JSON.stringify({[race.id]:'fixture-access'}), CHECK_IN_EMAIL_ENABLED: 'true', CHECK_IN_EMAIL_FROM_VERIFIED: 'true', CHECK_IN_EMAIL_SCHEDULER_ENABLED: 'true', CHECK_IN_EMAIL_SCHEDULER_VERIFIED: 'true', CRON_SECRET: 'synthetic-cron-secret', CHECK_IN_RESEND_API_KEY: 'synthetic-key', CHECK_IN_EMAIL_FROM: 'Urban Iron <passes@example.test>', CHECK_IN_EMAIL_REPLY_TO: 'staff@example.test' };
function fixture({ participants = [athlete()], transport, ready = true, released = true, date = '2026-12-19T13:00:00Z', clock, envOverrides = {} } = {}) {
  const activeEnv = { ...env, ...envOverrides };
  const storage = new Map();
  const sent = [];
  let tail = Promise.resolve();
  const runtime = {
    get: async (space, key) => structuredClone(storage.get(`${space}/${key}`) ?? null),
    set: async (space, key, value) => { storage.set(`${space}/${key}`, structuredClone(value)); },
    list: async (space) => [...storage].filter(([key]) => key.startsWith(`${space}/`)).map(([key, value]) => ({ key: key.slice(space.length + 1), value: structuredClone(value) })),
  };
  const withLock = async (raceId, work) => { const before = tail; let release; tail = new Promise((resolve) => { release = resolve; }); await before; try { return await work(runtime); } finally { release(); } };
  const dependencies = { withLock, loadRace: async (id) => id === race.id ? race : null, loadSnapshot: async () => ({ writeReady: ready, heatsReleased: released, participants }), transport: transport || (async (input) => { sent.push(input); return { status: 'accepted', providerId: `synthetic-${sent.length}` }; }), env: activeEnv, now: () => new Date(date), ...(clock ? { clock } : {}) };
  const service = createEmailService(dependencies);
  let op = 0;
  const action = (body) => service.action(race.id, { confirmation: true, operationId: `operation_${++op}`, ...body });
  const arm = async () => { await action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' }); return action({ action: 'arm', campaignId: 'saturday-check-in' }); };
  return { service, runtime, storage, sent, participants, action, arm, withLock, env: activeEnv, withEnv: (nextEnv) => createEmailService({ ...dependencies, env: nextEnv }) };
}

test('template escapes input, preserves leading zeros, text mirrors pass and contains no waiver/recipient details', () => {
  const participant = { ...athlete(), first: '<script>alert(1)</script>' };
  const message = renderCheckInEmail({ race, participant });
  assert.match(message.html, /&lt;script&gt;/); assert.doesNotMatch(message.html, /<script>/);
  assert.match(message.text, /BIB NUMBER: 001/); assert.match(message.text, /7:15 AM EST/);
  assert.doesNotMatch(message.html, /a@example.test|waiver/);
  assert.equal(passValidation(participant).length, 0, 'missing waiver does not suppress an email');
});
test('all nonblank raw records are candidates independent of payment/status; missing assignments invalidate', async () => {
  const f = fixture({ participants: [{ ...athlete(), paymentStatus: 'refunded', status: 'cancelled' }, { ...athlete('b'), heatNumber: '' }] });
  const data = await f.service.dashboard(race.id);
  assert.equal(data.campaigns[0].candidateCount, 2); assert.equal(data.campaigns[0].eligibleCount, 1); assert.equal(data.campaigns[0].invalidCount, 1);
});
test('schedules use exact Miami EST UTC instants and are race scoped', () => {
  const configs = configuredEmailCampaigns(race.id, {});
  assert.deepEqual(configs.map((c) => c.scheduledAt), ['2026-12-19T13:00:00.000Z', '2026-12-20T11:00:00.000Z']);
  assert.equal(configuredEmailCampaigns('other-race', {}).length, 0);
});
test('test destination must be explicitly entered and only that address receives labeled test', async () => {
  const f = fixture();
  await assert.rejects(f.action({ action: 'test', participantKey: 'a' }), /authorized test inbox/);
  await assert.rejects(f.action({ action: 'test', participantKey: 'a', testTo: 'athlete@example.test' }), /authorized test inbox/);
  await f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].message.to, 'jake@urbaniron.co'); assert.match(f.sent[0].message.subject, /^\[TEST\]/);
});
test('launch requires successful test and verified released source', async () => {
  const f = fixture();
  await assert.rejects(f.action({ action: 'arm', campaignId: 'saturday-check-in' }), /successful test/);
  const blocked = fixture({ released: false });
  await blocked.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  await assert.rejects(blocked.action({ action: 'arm', campaignId: 'saturday-check-in' }), /Release heat/);
  assert.equal(blocked.sent.length, 1);
});
test('manual send and cron share durable campaign identity across concurrent invocations', async () => {
  const f = fixture({ participants: [athlete(), athlete('b')] }); await f.arm();
  await Promise.all([f.service.processCampaign(race.id, 'saturday-check-in'), f.service.processCampaign(race.id, 'saturday-check-in')]);
  await f.service.processCampaign(race.id, 'saturday-check-in');
  assert.equal(f.sent.filter((entry) => !entry.message.subject.startsWith('[TEST]')).length, 2);
  assert.equal(new Set(f.sent.map((entry) => entry.idempotencyKey)).size, 3);
});
test('fresh per-athlete check-in changes suppress later recipients; missing waiver stays eligible', async () => {
  const participants = [athlete(), athlete('b')]; const accepted = [];
  const f = fixture({ participants, transport: async (input) => { accepted.push(input); if (!input.message.subject.startsWith('[TEST]')) participants[1].checkedIn = true; return { status: 'accepted', providerId: 'synthetic' }; } });
  await f.arm(); await f.service.processCampaign(race.id, 'saturday-check-in');
  assert.equal(accepted.filter((entry) => !entry.message.subject.startsWith('[TEST]')).length, 1);
  const dashboard = await f.service.dashboard(race.id);
  assert.equal(dashboard.campaigns[0].counts.skipped, 1);
});
test('Sunday re-reads effective sheet state independently and reversal requalifies future campaign', async () => {
  const participants = [athlete(), { ...athlete('b'), checkedIn: true }];
  const f = fixture({ participants, date: '2026-12-20T11:00:00Z' });
  await f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  await f.action({ action: 'test', campaignId: 'sunday-check-in', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  await f.action({ action: 'arm', campaignId: 'sunday-check-in' });
  participants[0].checkedIn = true; participants[1].checkedIn = false;
  await f.service.processCampaign(race.id, 'sunday-check-in');
  assert.deepEqual(f.sent.filter((entry) => !entry.message.subject.startsWith('[TEST]')).map((entry) => entry.message.to), ['b@example.test']);
});
test('unknown and interrupted send claims never retry, even after another invocation', async () => {
  const f = fixture(); await f.arm();
  await f.runtime.set('email-attempts', 'saturday-check-in:a', { campaignId: 'saturday-check-in', participantKey: 'a', status: 'processing', startedAt: '2026-12-19T12:00:00Z' });
  await f.service.processCampaign(race.id, 'saturday-check-in');
  assert.equal(f.sent.length, 1);
  await assert.rejects(f.action({ action: 'retry', campaignId: 'saturday-check-in', participantKey: 'a' }), /Only confirmed failures/);
  assert.equal((await f.service.dashboard(race.id)).campaigns[0].counts.unknown, 1);
});
test('pause/cancel stop subsequent work and cancellation cannot be resumed', async () => {
  const f = fixture(); await f.arm();
  await f.action({ action: 'pause', campaignId: 'saturday-check-in' });
  await f.service.processCampaign(race.id, 'saturday-check-in'); assert.equal(f.sent.length, 1);
  await f.action({ action: 'cancel', campaignId: 'saturday-check-in' });
  await assert.rejects(f.action({ action: 'resume', campaignId: 'saturday-check-in' }), /Cancelled/);
});
test('provider timeout/5xx ambiguous; 429 confirmed failure; payload cannot add CC/BCC', async () => {
  const message = renderCheckInEmail({ race, participant: athlete() });
  const args = { message, idempotencyKey: 'synthetic-key', env };
  assert.equal((await sendCheckInEmail({ ...args, fetchImpl: async () => { throw Error('timeout'); } })).status, 'unknown');
  assert.equal((await sendCheckInEmail({ ...args, fetchImpl: async () => ({ status: 503, ok: false, json: async () => ({}) }) })).status, 'unknown');
  assert.equal((await sendCheckInEmail({ ...args, fetchImpl: async () => ({ status: 429, ok: false, json: async () => ({}) }) })).status, 'failed');
  let payload;
  const outcome = await sendCheckInEmail({ ...args, fetchImpl: async (url, init) => { payload = JSON.parse(init.body); return { ok: true, json: async () => ({ id: 'synthetic' }) }; } });
  assert.equal(outcome.status, 'accepted'); assert.deepEqual(payload.to, ['a@example.test']); assert.equal(payload.cc, undefined); assert.equal(payload.bcc, undefined);
});
test('expired or missed automatic campaigns are paused rather than sending old passes', async () => {
  const f = fixture({ date: '2026-12-19T15:01:00Z' }); await f.arm();
  await f.service.processCampaign(race.id, 'saturday-check-in'); assert.equal(f.sent.length, 1);
  assert.equal((await f.service.dashboard(race.id)).campaigns[0].state, 'Paused');
  const expired = fixture({ date: '2026-12-20T16:00:00Z' });
  await expired.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  await assert.rejects(expired.action({ action: 'arm', campaignId: 'sunday-check-in' }), /expired/);
});
test('reused operation with another recipient is rejected and exact duplicate test suppressed', async () => {
  const f = fixture({ participants: [athlete(), athlete('b')] });
  const body = { action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co', operationId: 'same_operation' };
  await f.action(body); await f.action(body); assert.equal(f.sent.length, 1);
  await assert.rejects(f.action({ ...body, participantKey: 'b' }), /already been used/);
});

test('Send now uses the scheduled identity and later cron cannot duplicate recipients', async () => {
  const f = fixture({ date: '2026-12-19T11:00:00Z' }); await f.arm();
  await f.action({ action: 'send-now', campaignId: 'saturday-check-in' });
  await f.service.processCampaign(race.id, 'saturday-check-in');
  assert.equal(f.sent.filter((entry) => !entry.message.subject.startsWith('[TEST]')).length, 1);
  assert.equal((await f.service.dashboard(race.id)).campaigns[0].state, 'Completed');
});
test('each invocation sends at most five current recipients and resumes remaining work durably', async () => {
  const f = fixture({ participants: [athlete(), ...Array.from({ length: EMAIL_BATCH_LIMIT }, (_, i) => athlete(`person${i}`))] }); await f.arm();
  assert.equal((await f.service.processCampaign(race.id, 'saturday-check-in', { limit: 100 })).processed, EMAIL_BATCH_LIMIT);
  assert.equal((await f.service.dashboard(race.id)).campaigns[0].state, 'Sending');
  assert.equal((await f.service.processCampaign(race.id, 'saturday-check-in')).processed, 1);
  assert.equal(f.sent.length, EMAIL_BATCH_LIMIT + 2);
});
test('confirmed failure retries have distinct durable intent keys and accepted retry cannot be retried again', async () => {
  let attempt = 0;
  const f = fixture({ transport: async ({ message }) => message.subject.startsWith('[TEST]') ? { status: 'accepted', providerId: 'test' } : ++attempt <= 2 ? { status: 'failed', reason: 'Provider rejected' } : { status: 'accepted', providerId: 'real' } });
  await f.arm(); await f.service.processCampaign(race.id, 'saturday-check-in');
  await f.action({ action: 'retry', campaignId: 'saturday-check-in', participantKey: 'a' });
  await f.action({ action: 'retry', campaignId: 'saturday-check-in', participantKey: 'a' });
  assert.equal(attempt, 3);
  const records = await f.runtime.list('email-attempts');
  assert.equal(records.filter(({ value }) => value.campaignId === 'saturday-check-in').length, 3);
  assert.equal((await f.service.dashboard(race.id)).log.filter((entry) => entry.canRetry).length, 0);
  await assert.rejects(f.action({ action: 'retry', campaignId: 'saturday-check-in', participantKey: 'a' }), /Only confirmed failures/);
});
test('replaying interrupted individual operation returns Unknown and never calls provider', async () => {
  const f = fixture();
  await f.runtime.set('email-attempts', 'test:pending_operation', { campaignId: 'test', participantKey: 'a', test: true, status: 'processing' });
  const response = await f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co', operationId: 'pending_operation' });
  assert.equal(response.outcome.status, 'unknown'); assert.equal(f.sent.length, 0);
});
test('race cannot request a campaign configured for another race', async () => {
  const f = fixture();
  await assert.rejects(f.action({ action: 'arm', campaignId: 'los-angeles-check-in' }), /Campaign not found/);
  await assert.rejects(f.service.action('other-race', { action: 'preview', participantKey: 'a' }), /Race not found/);
  assert.equal(f.sent.length, 0);
});
test('individual resend uses current pass, explicit checked-in override and operation dedupe', async () => {
  const f = fixture(); await f.arm(); f.participants[0].checkedIn = true;
  await assert.rejects(f.action({ action: 'resend', participantKey: 'a' }), /explicit override/);
  f.participants[0].bib = '009';
  const body = { action: 'resend', participantKey: 'a', overrideCheckedIn: true, operationId: 'resend_operation' };
  await f.action(body); await f.action(body);
  assert.equal(f.sent.length, 2); assert.match(f.sent[1].message.text, /BIB NUMBER: 009/);
});
test('scheduler auth compares byte lengths safely with malformed Unicode and empty secrets', async () => {
  const { authorizedEmailJob } = await import('../api/check-in-email-job.js');
  assert.equal(authorizedEmailJob({ headers: { authorization: 'Bearer synthetic' } }, { CRON_SECRET: 'synthetic' }), true);
  assert.equal(authorizedEmailJob({ headers: { authorization: 'Bearer sünthétic' } }, { CRON_SECRET: 'synthetic' }), false);
  assert.equal(authorizedEmailJob({ headers: { authorization: 'Bearer ' } }, {}), false);
});

test('individual resend cannot bypass an unknown campaign outcome', async () => {
  const f = fixture(); await f.arm();
  await f.runtime.set('email-attempts', 'saturday-check-in:a', { participantKey: 'a', campaignId: 'saturday-check-in', status: 'unknown' });
  await assert.rejects(f.action({ action: 'resend', participantKey: 'a' }), /unknown outcome/);
  assert.equal(f.sent.length, 1);
});

test('soft real-clock budget stops new sends and next invocation resumes without duplicate claims', async () => {
  let elapsed = 0;
  let deliveries = 0;
  const f = fixture({ participants: [athlete(), athlete('b'), athlete('c')], clock: () => elapsed, transport: async ({ message }) => {
    if (!message.subject.startsWith('[TEST]')) { elapsed += 25_000; deliveries += 1; }
    return { status: 'accepted', providerId: `synthetic-${deliveries}` };
  } });
  await f.arm();
  const first = await f.service.processCampaign(race.id, 'saturday-check-in');
  assert.equal(EMAIL_JOB_BUDGET_MS, 45_000);
  assert.equal(first.processed, 2); assert.equal(first.budgetExhausted, true);
  assert.equal((await f.service.dashboard(race.id)).campaigns[0].state, 'Sending');
  const second = await f.service.processCampaign(race.id, 'saturday-check-in');
  assert.equal(second.processed, 1); assert.equal(deliveries, 3);
  assert.equal((await f.service.dashboard(race.id)).campaigns[0].state, 'Completed');
  assert.equal((await f.service.processCampaign(race.id, 'saturday-check-in')).processed, 0);
});
test('already exhausted job budget performs no source or provider work', async () => {
  const service = createEmailService({ withLock: () => assert.fail('Must not acquire lock after deadline'), loadRace: () => assert.fail('Must not read after deadline'), loadSnapshot: () => {}, env, clock: () => 100 });
  assert.deepEqual(await service.processCampaign(race.id, 'saturday-check-in', { deadlineMs: 100 }), { processed: 0, budgetExhausted: true });
});
test('scheduler shares the five-recipient and clock budget across campaigns', async () => {
  const { runEmailJob } = await import('../api/check-in-email-job.js');
  const received = [];
  const result = await runEmailJob({ races: [race], env: {}, clock: () => 0, service: { processCampaign: async (raceId, campaignId, options) => { received.push(options); return { processed: Math.min(options.limit, 3) }; } } });
  assert.deepEqual(received.map((item) => item.limit), [5, 2]);
  assert.deepEqual(received.map((item) => item.deadlineMs), [45_000, 45_000]);
  assert.equal(result.results.reduce((sum, item) => sum + item.processed, 0), 5);
  let elapsed = 0; let invoked = 0;
  const budget = await runEmailJob({ races: [race], env: {}, clock: () => elapsed, service: { processCampaign: async () => { invoked += 1; elapsed += 50_000; return { processed: 1 }; } } });
  assert.equal(invoked, 1); assert.equal(budget.budgetExhausted, true);
});
test('scheduler exposes all-source failures as blocked while partial progress remains visible', async () => {
  const { runEmailJob } = await import('../api/check-in-email-job.js');
  const result = await runEmailJob({ races: [race], env: {}, service: { processCampaign: async () => { throw Error('source unavailable'); } } });
  assert.equal(result.blocked, true); assert.equal(result.results.length, 2);
  const partial = await runEmailJob({ races: [race], env: {}, service: { processCampaign: async (id, campaign) => { if (campaign === 'saturday-check-in') throw Error('source unavailable'); return { processed: 1 }; } } });
  assert.equal(partial.blocked, false); assert.equal(partial.results[0].error.includes('blocked'), true);
});

test('arming requires enabled, attested and authenticated scheduler; tests may precede scheduler setup', async () => {
  for (const envOverrides of [{ CHECK_IN_EMAIL_SCHEDULER_ENABLED: 'false' }, { CHECK_IN_EMAIL_SCHEDULER_VERIFIED: 'false' }, { CRON_SECRET: '' }]) {
    const f = fixture({ envOverrides });
    await f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
    await assert.rejects(f.action({ action: 'arm', campaignId: 'saturday-check-in' }), /Scheduler/);
    const configuration = (await f.service.dashboard(race.id)).configuration;
    assert.equal(configuration.schedulerReady, false);
    assert.equal(configuration.blockingReasons.some((reason) => /Scheduler/.test(reason)), true);
    assert.equal(f.sent.length, 1);
  }
});
test('sender launch attestation is mandatory and configuration never exposes scheduler secret', async () => {
  const f = fixture({ envOverrides: { CHECK_IN_EMAIL_FROM_VERIFIED: 'false' } });
  await assert.rejects(f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' }), /Sender domain verification requires launch attestation/);
  const dashboard = await f.service.dashboard(race.id);
  assert.equal(dashboard.configuration.fromVerified, false);
  assert.equal(dashboard.configuration.schedulerSecretConfigured, true);
  assert.equal(JSON.stringify(dashboard).includes(env.CRON_SECRET), false);
  assert.equal(f.sent.length, 0);
  await assert.rejects(sendCheckInEmail({ env: f.env, message: renderCheckInEmail({ race, participant: athlete() }), idempotencyKey: 'synthetic', fetchImpl: () => assert.fail('Unattested sender must not reach provider') }), /Sender domain verification/);
});
test('removing scheduler attestation stops automated work; reviewed manual send remains available for an already armed campaign', async () => {
  const f = fixture(); await f.arm();
  f.env.CHECK_IN_EMAIL_SCHEDULER_VERIFIED = 'false';
  await assert.rejects(f.service.processCampaign(race.id, 'saturday-check-in'), /Scheduler/);
  assert.equal(f.sent.length, 1);
  await f.action({ action: 'send-now', campaignId: 'saturday-check-in' });
  assert.equal(f.sent.length, 2);
  assert.equal((await f.service.dashboard(race.id)).campaigns[0].state, 'Completed');
});

test('valid mononym registrations receive passes without fabricated last names', () => {
  for (const first of ['Dylan', 'Tashon']) {
    const participant = { ...athlete(), first, last: '' };
    assert.equal(passValidation(participant).length, 0);
    const message = renderCheckInEmail({ race, participant });
    assert.equal(message.valid, true); assert.match(message.text, new RegExp(`\\n${first}\\nBIB NUMBER`));
  }
  assert.equal(passValidation({ ...athlete(), first: '', last: '' }).includes('Missing athlete name'), true);
});
test('event calendar date derives EST after November DST transition and EDT in July', () => {
  assert.match(renderCheckInEmail({ race: { ...race, date: '2026-11-01' }, participant: athlete() }).text, /Estimated start: 7:15 AM EST/);
  assert.match(renderCheckInEmail({ race: { ...race, date: '2026-07-01' }, participant: athlete() }).text, /Estimated start: 7:15 AM EDT/);
});
test('email renderer only shows sponsor supplied by server event configuration', () => {
  assert.doesNotMatch(renderCheckInEmail({ race, participant: athlete() }).text, /Presented by Create/);
  assert.match(renderCheckInEmail({ race: emailRaceConfiguration(race), participant: athlete() }).text, /Presented by Create/);
  assert.doesNotMatch(renderCheckInEmail({ race: emailRaceConfiguration({ ...race, checkInSponsor: '' }), participant: athlete() }).text, /Presented by Create/);
  assert.match(renderCheckInEmail({ race: { ...race, id: 'other-race', checkInSponsor: 'Create' }, participant: athlete() }).text, /Presented by Create/);
});

test('shared pass places wordmark and check-in instruction inside dark card while keeping introduction above it', () => {
  const message = renderCheckInEmail({ race: emailRaceConfiguration(race), participant: athlete() });
  const cardStart = message.html.indexOf('background:#171717;color:#fff;padding:24px');
  const wordmark = message.html.indexOf('>URBAN IRON</div>');
  const greeting = message.html.indexOf('Hey Alex!');
  const instruction = message.html.indexOf('Show this email to the Urban Iron team at check-in. No login required.');
  const sponsor = message.html.indexOf('Presented by Create');
  assert.ok(greeting < cardStart && cardStart < wordmark && wordmark < instruction && instruction < sponsor);
  assert.match(message.text, /URBAN IRON\nUrban Iron Miami — CHECK-IN PASS/);
  assert.match(message.text, /Show this email to the Urban Iron team at check-in\. No login required\./);
  assert.match(message.text, /receive your bib/);
});

test('test readiness requires verified sender and durable coordinator but not launch-only source/scheduler gates', async () => {
  const f = fixture({ ready: false, released: false, envOverrides: { CHECK_IN_EMAIL_SCHEDULER_ENABLED: 'false', CHECK_IN_EMAIL_SCHEDULER_VERIFIED: 'false', CRON_SECRET: '' } });
  const configuration = (await f.service.dashboard(race.id)).configuration;
  assert.equal(configuration.testReady, true);
  assert.deepEqual(configuration.testBlockingReasons, []);
  assert.equal(configuration.schedulerReady, false);
  await f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  assert.equal(f.sent.length, 1);
  const noSender = fixture({ envOverrides: { CHECK_IN_EMAIL_FROM_VERIFIED: 'false' } });
  assert.equal((await noSender.service.dashboard(race.id)).configuration.testReady, false);
  const noCoordinator = await emailDashboard({ race, snapshot: { participants: [athlete()], writeReady: false, heatsReleased: false }, env });
  assert.equal(noCoordinator.configuration.testReady, false);
  assert.match(noCoordinator.configuration.testBlockingReasons.join('. '), /Durable check-in storage/);
});

test('campaign reports historical attempts separately from live audience and omits unmeasured duplicate count', async () => {
  const f = fixture(); await f.arm(); await f.service.processCampaign(race.id, 'saturday-check-in');
  let campaign = (await f.service.dashboard(race.id)).campaigns[0];
  assert.equal(campaign.counts.accepted, 1); assert.equal(campaign.eligibleCount, 1);
  assert.equal(Object.hasOwn(campaign.counts, 'suppressedDuplicates'), false);
  f.participants[0].checkedIn = true;
  campaign = (await f.service.dashboard(race.id)).campaigns[0];
  assert.equal(campaign.eligibleCount, 0); assert.equal(campaign.counts.accepted, 1);
});

test('sender, reply-to and provider changes require a fresh test before campaign approval', async () => {
  for (const changes of [
    { CHECK_IN_EMAIL_FROM: 'Urban Iron <race-desk@example.test>' },
    { CHECK_IN_EMAIL_REPLY_TO: 'race-team@example.test' },
    { CHECK_IN_EMAIL_PROVIDER: 'sendgrid', CHECK_IN_SENDGRID_API_KEY: 'synthetic-sendgrid-key' },
  ]) {
    const f = fixture(); await f.arm();
    Object.assign(f.env, changes);
    assert.equal((await f.service.processCampaign(race.id, 'saturday-check-in')).processed, 0);
    assert.equal((await f.service.dashboard(race.id)).campaigns[0].needsReapproval, true);
    assert.equal((await f.service.dashboard(race.id)).campaigns[0].armed, false);
    await assert.rejects(f.action({ action: 'arm', campaignId: 'saturday-check-in' }), /successful test/);
    await f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
    await f.action({ action: 'arm', campaignId: 'saturday-check-in' });
    assert.equal((await f.service.dashboard(race.id)).campaigns[0].armed, true);
  }
});
test('provider switch resumes only remaining recipients and retains historical provider attribution', async () => {
  const f = fixture({ participants: [athlete(), athlete('b')] }); await f.arm();
  await f.service.processCampaign(race.id, 'saturday-check-in', { limit: 1 });
  Object.assign(f.env, { CHECK_IN_EMAIL_PROVIDER: 'sendgrid', CHECK_IN_SENDGRID_API_KEY: 'synthetic-sendgrid-key' });
  assert.equal((await f.service.processCampaign(race.id, 'saturday-check-in')).processed, 0);
  const review = (await f.service.dashboard(race.id)).campaigns[0];
  assert.equal(review.state, 'Review required'); assert.equal(review.armed, false);
  await f.action({ action: 'test', participantKey: 'b', testTo: 'jake@urbaniron.co' });
  await f.action({ action: 'arm', campaignId: 'saturday-check-in' });
  await f.service.processCampaign(race.id, 'saturday-check-in');
  assert.deepEqual(f.sent.filter((entry) => !entry.message.subject.startsWith('[TEST]')).map((entry) => entry.message.to), ['a@example.test', 'b@example.test']);
  const log = (await f.service.dashboard(race.id)).log.filter((entry) => entry.campaignId === 'saturday-check-in');
  assert.equal(log.find((entry) => entry.participantKey === 'a').provider, 'resend');
  assert.equal(log.find((entry) => entry.participantKey === 'b').provider, 'sendgrid');
  assert.equal(log.every((entry) => entry.from === env.CHECK_IN_EMAIL_FROM), true);
});
test('switching provider does not bypass unknown-outcome protection or replay a completed campaign', async () => {
  const f = fixture({ transport: async ({ message }) => message.subject.startsWith('[TEST]') ? { status: 'accepted', providerId: 'test' } : { status: 'unknown', reason: 'Timeout' } });
  await f.arm(); await f.service.processCampaign(race.id, 'saturday-check-in');
  Object.assign(f.env, { CHECK_IN_EMAIL_PROVIDER: 'sendgrid', CHECK_IN_SENDGRID_API_KEY: 'synthetic-sendgrid-key' });
  await f.action({ action: 'test', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  await assert.rejects(f.action({ action: 'arm', campaignId: 'saturday-check-in' }), /completed/);
  await f.action({ action: 'test', campaignId: 'sunday-check-in', participantKey: 'a', testTo: 'jake@urbaniron.co' });
  await f.action({ action: 'arm', campaignId: 'sunday-check-in' });
  await assert.rejects(f.action({ action: 'resend', campaignId: 'sunday-check-in', participantKey: 'a' }), /unknown outcome/);
  assert.equal((await f.runtime.get('email-attempts', 'saturday-check-in:a')).provider, 'resend');
});

test('a new provider deployment resumes an already-started campaign without treating the original schedule as missed', async () => {
  const f = fixture({ participants: [athlete(), athlete('b')], date: '2026-12-19T15:00:00Z' });
  await f.arm(); await f.service.processCampaign(race.id, 'saturday-check-in', { manual: true, limit: 1 });
  const next = f.withEnv({ ...f.env, CHECK_IN_EMAIL_PROVIDER: 'sendgrid', CHECK_IN_SENDGRID_API_KEY: 'synthetic-sendgrid-key' });
  await next.action(race.id, { action: 'test', participantKey: 'b', testTo: 'jake@urbaniron.co', operationId: 'new_provider_test' });
  await next.action(race.id, { action: 'arm', campaignId: 'saturday-check-in', confirmation: true, operationId: 'new_provider_approval' });
  assert.equal((await next.dashboard(race.id)).campaigns[0].state, 'Sending');
  assert.equal((await f.service.processCampaign(race.id, 'saturday-check-in')).processed, 0, 'old deployment cannot continue after new provider approval');
  assert.equal((await next.processCampaign(race.id, 'saturday-check-in')).processed, 1);
  assert.deepEqual(f.sent.filter((entry) => !entry.message.subject.startsWith('[TEST]')).map((entry) => entry.message.to), ['a@example.test', 'b@example.test']);
  assert.equal((await next.dashboard(race.id)).campaigns[0].state, 'Completed');
});


test('Miami pass uses the requested subject, greeting, portal link and arrival copy in HTML and text', () => {
 const configured = emailRaceConfiguration({...race,name:'Urban Iron Miami 12.20.26'},env);
 const message = renderCheckInEmail({race:configured,participant:athlete()});
 assert.equal(message.subject,'Urban Iron Miami 12.20.26 check-in pass');
 for (const content of [message.html,message.text]) {
   assert.match(content,/Hey Alex!/);
   assert.match(content,/Show this email to the check-in team to receive your bib\. For all race information, go to/);
   assert.match(content,/athletes\.urbaniron\.co/); assert.match(content,/pw: fixture-access/);
   assert.match(content,/Plan to arrive at Legacy Little River 25 minutes before your heat start time/);
   assert.doesNotMatch(content,/Can't find your email|See you on the concrete|Here's your/);
 }
 assert.match(message.html,/href="https:\/\/athletes\.urbaniron\.co"/);
 assert.match(message.html,/athletes\.urbaniron\.co<\/a> \(pw: fixture-access\)/);
 assert.match(message.text,/athletes\.urbaniron\.co \(pw: fixture-access\)/);
 assert.equal(emailRaceConfiguration({...race,id:'other-race'},env).checkInPortalPassword,undefined);
 assert.doesNotMatch(JSON.stringify(configuredEmailCampaigns(race.id,env)),/fixture-access/);
});

test('missing private portal configuration blocks a Miami send and never reaches the provider', async () => {
 const f=fixture({envOverrides:{CHECK_IN_EMAIL_PORTAL_PASSWORDS_JSON:''}});
 await assert.rejects(f.action({action:'test',participantKey:'a',testTo:'jake@urbaniron.co'}),/portal email access details/);
 assert.equal(f.sent.length,0);
});

test('changing portal access details invalidates prior test and launch approval', async () => {
 const f=fixture(); await f.arm();
 const changed=f.withEnv({...f.env,CHECK_IN_EMAIL_PORTAL_PASSWORDS_JSON:JSON.stringify({[race.id]:'fixture-updated'})});
 const dashboard=await changed.dashboard(race.id);
 assert.equal(dashboard.campaigns[0].needsReapproval,true); assert.equal(dashboard.campaigns[0].armed,false);
 assert.doesNotMatch(JSON.stringify(dashboard),/fixture-access|fixture-updated/);
 await assert.rejects(changed.action(race.id,{action:'arm',campaignId:'saturday-check-in',confirmation:true,operationId:'new_access_approval'}),/successful test/);
});


test('Saturday and Sunday versions use distinct venue instructions and require independent tests', async () => {
 const f=fixture();
 const saturday=await f.action({action:'preview',campaignId:'saturday-check-in',participantKey:'a'});
 const sunday=await f.action({action:'preview',campaignId:'sunday-check-in',participantKey:'a'});
 assert.match(saturday.preview.text,/Check in at Solei Beach Club\./);
 assert.doesNotMatch(saturday.preview.text,/If you didn't/);
 assert.match(sunday.preview.text,/If you didn't check in at Solei Beach Club, you can check in at Legacy Little River\. Just please arrive at least 25 minutes before your heat\./);
 assert.doesNotMatch(sunday.preview.text,/Miami Beach/);
 await f.arm();
 await assert.rejects(f.action({action:'arm',campaignId:'sunday-check-in'}),/successful test/);
 await f.action({action:'test',campaignId:'sunday-check-in',participantKey:'a',testTo:'jake@urbaniron.co'});
 await f.action({action:'arm',campaignId:'sunday-check-in'});
 assert.equal((await f.service.dashboard(race.id)).campaigns.every(c=>c.testVerified&&c.armed),true);
 await assert.rejects(f.action({action:'test',campaignId:'foreign-campaign',participantKey:'a',testTo:'jake@urbaniron.co'}),/belonging to this race/);
});

test('draft and not-yet-due campaigns do not read Sheets during scheduler ticks', async () => {
 const f=fixture({date:'2026-12-18T12:00:00Z'});
 let reads=0; const quiet=createEmailService({withLock:f.withLock,loadRace:async()=>{reads++;throw Error('Sheets must remain idle');},loadSnapshot:async()=>{reads++;throw Error('Sheets must remain idle');},env:f.env,now:()=>new Date('2026-12-18T12:00:00Z')});
 assert.equal((await quiet.processCampaign(race.id,'saturday-check-in')).processed,0);
 await f.arm();
 assert.equal((await quiet.processCampaign(race.id,'saturday-check-in')).processed,0);
 assert.equal(reads,0);
});
