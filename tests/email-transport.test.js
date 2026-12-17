import test from 'node:test';
import assert from 'node:assert/strict';
import { emailConfiguration, sendCheckInEmail } from '../api/check-in-email-transport.js';

const baseEnv = {
  CHECK_IN_EMAIL_ENABLED: 'true', CHECK_IN_EMAIL_FROM_VERIFIED: 'true',
  CHECK_IN_EMAIL_FROM: 'Urban Iron <passes@example.test>', CHECK_IN_EMAIL_REPLY_TO: 'jake@example.test',
  CHECK_IN_RESEND_API_KEY: 'synthetic-resend-key', CHECK_IN_SENDGRID_API_KEY: 'synthetic-sendgrid-key',
};
const message = { to: 'athlete@example.test', subject: 'Your check-in pass | Bib 001', html: '<p>Pass 001</p>', text: 'Pass 001' };
const options = (provider) => ({ message, idempotencyKey: 'ui-checkin/synthetic-attempt-hash', env: { ...baseEnv, CHECK_IN_EMAIL_PROVIDER: provider } });
const response = (status, { providerId = 'synthetic-sendgrid-id', body = {} } = {}) => ({ status, ok: status >= 200 && status < 300, headers: new Headers(providerId ? { 'X-Message-ID': providerId } : {}), json: async () => body });

test('missing selector defaults to Resend; supported provider is selected explicitly', () => {
  assert.equal(emailConfiguration(baseEnv).provider, 'resend');
  assert.equal(emailConfiguration({ ...baseEnv, CHECK_IN_EMAIL_PROVIDER: 'sendgrid' }).provider, 'sendgrid');
  assert.equal(emailConfiguration({ ...baseEnv, CHECK_IN_EMAIL_PROVIDER: ' SENDGRID ' }).provider, 'sendgrid');
});
test('only the selected provider key configures transport; alternate keys never cause implicit fallback', async () => {
  const env = { ...baseEnv, CHECK_IN_EMAIL_PROVIDER: 'sendgrid', CHECK_IN_SENDGRID_API_KEY: '' };
  assert.equal(emailConfiguration(env).configured, false);
  await assert.rejects(sendCheckInEmail({ ...options('sendgrid'), env, fetchImpl: () => assert.fail('Must not call Resend or SendGrid without selected credentials') }), /Selected email provider is not configured/);
});
test('unsupported and explicitly empty provider selectors fail closed without leaking invalid configuration', async () => {
  for (const provider of ['smtp', '', 'secret-misconfigured-as-provider']) {
    const args = options(provider);
    const config = emailConfiguration(args.env);
    assert.equal(config.provider, 'unsupported'); assert.equal(config.configured, false); assert.equal(config.providerCapabilities, null);
    assert.equal(JSON.stringify(config).includes('secret-misconfigured-as-provider'), false);
    await assert.rejects(sendCheckInEmail({ ...args, fetchImpl: () => assert.fail('Unsupported provider must never send') }), /Unsupported email provider/);
  }
});
test('provider capabilities and readiness expose no credentials and make SendGrid idempotency limits explicit', () => {
  const resend = emailConfiguration(baseEnv);
  const sendgrid = emailConfiguration(options('sendgrid').env);
  assert.deepEqual(resend.providerCapabilities, { providerIdempotency: true, idempotencyRetentionHours: 24, automaticFallback: false, deliveryFeedback: 'provider-dashboard' });
  assert.deepEqual(sendgrid.providerCapabilities, { providerIdempotency: false, idempotencyRetentionHours: null, automaticFallback: false, deliveryFeedback: 'provider-dashboard' });
  assert.equal(JSON.stringify([resend, sendgrid]).includes('synthetic-resend-key'), false);
  assert.equal(JSON.stringify([resend, sendgrid]).includes('synthetic-sendgrid-key'), false);
});
test('SendGrid uses documented REST envelope with exactly one recipient, shared content and independent From/Reply-To', async () => {
  let called;
  const outcome = await sendCheckInEmail({ ...options('sendgrid'), fetchImpl: async (url, init) => { called = { url, init, payload: JSON.parse(init.body) }; return response(202); } });
  assert.deepEqual(outcome, { status: 'accepted', providerId: 'synthetic-sendgrid-id', provider: 'sendgrid' });
  assert.equal(called.url, 'https://api.sendgrid.com/v3/mail/send'); assert.equal(called.init.method, 'POST');
  assert.equal(called.init.headers.Authorization, 'Bearer synthetic-sendgrid-key'); assert.equal(called.init.headers['Idempotency-Key'], undefined);
  assert.deepEqual(called.payload.personalizations, [{ to: [{ email: message.to }] }]);
  assert.deepEqual(called.payload.from, { email: 'passes@example.test', name: 'Urban Iron' });
  assert.deepEqual(called.payload.reply_to, { email: 'jake@example.test' });
  assert.deepEqual(called.payload.content, [{ type: 'text/plain', value: message.text }, { type: 'text/html', value: message.html }]);
  assert.deepEqual(called.payload.custom_args, { urban_iron_attempt: 'ui-checkin/synthetic-attempt-hash' });
  assert.equal(called.payload.subject, message.subject);
  for (const field of ['cc', 'bcc', 'send_at', 'batch_id', 'template_id']) assert.equal(called.payload[field], undefined);
});
test('plain From address is valid and SendGrid does not invent a display name', async () => {
  let payload;
  const env = { ...options('sendgrid').env, CHECK_IN_EMAIL_FROM: 'passes@example.test' };
  await sendCheckInEmail({ ...options('sendgrid'), env, fetchImpl: async (url, init) => { payload = JSON.parse(init.body); return response(202); } });
  assert.deepEqual(payload.from, { email: 'passes@example.test' });
});
test('202 acceptance with missing tracking ID stays accepted and never parses the empty response as JSON', async () => {
  const outcome = await sendCheckInEmail({ ...options('sendgrid'), fetchImpl: async () => ({ status: 202, headers: new Headers(), json: () => assert.fail('202 response body is empty') }) });
  assert.equal(outcome.status, 'accepted'); assert.equal(outcome.providerId, undefined); assert.match(outcome.reason, /message ID was not returned/);
});
test('known SendGrid rejection statuses are confirmed failures with no raw provider error payload exposure', async () => {
  for (const status of [400, 401, 403, 404, 405, 413, 422, 429]) {
    let calls = 0;
    const outcome = await sendCheckInEmail({ ...options('sendgrid'), fetchImpl: async () => { calls += 1; return response(status, { body: { errors: [{ message: 'recipient/address/private details' }] } }); } });
    assert.equal(calls, 1); assert.equal(outcome.status, 'failed'); assert.equal(outcome.provider, 'sendgrid');
    assert.equal(JSON.stringify(outcome).includes('private details'), false);
  }
});
test('SendGrid 5xx, timeout and unexpected responses stay unknown with no retry or provider fallback', async () => {
  const cases = [async () => response(500), async () => response(503), async () => response(200), async () => response(408), async () => { throw new Error('timeout containing synthetic-secret'); }];
  for (const result of cases) {
    let calls = 0;
    const outcome = await sendCheckInEmail({ ...options('sendgrid'), fetchImpl: async (url) => { calls += 1; assert.equal(url, 'https://api.sendgrid.com/v3/mail/send'); return result(); } });
    assert.equal(outcome.status, 'unknown'); assert.equal(calls, 1); assert.equal(JSON.stringify(outcome).includes('synthetic-secret'), false);
  }
});
test('Resend preserves HTTP payload, provider idempotency header and normalized acceptance', async () => {
  let called;
  const outcome = await sendCheckInEmail({ ...options('resend'), fetchImpl: async (url, init) => { called = { url, init, payload: JSON.parse(init.body) }; return response(200, { body: { id: 'synthetic-resend-id' } }); } });
  assert.deepEqual(outcome, { status: 'accepted', providerId: 'synthetic-resend-id', provider: 'resend' });
  assert.equal(called.url, 'https://api.resend.com/emails');
  assert.equal(called.init.headers['Idempotency-Key'], 'ui-checkin/synthetic-attempt-hash');
  assert.equal(called.init.headers.Authorization, 'Bearer synthetic-resend-key');
  assert.deepEqual(called.payload, { from: baseEnv.CHECK_IN_EMAIL_FROM, reply_to: baseEnv.CHECK_IN_EMAIL_REPLY_TO, to: [message.to], subject: message.subject, html: message.html, text: message.text });
});
test('Resend still marks missing IDs and ambiguous responses unknown, known rejection failed, and never falls back', async () => {
  for (const [status, body, expected] of [[200, {}, 'unknown'], [503, {}, 'unknown'], [429, {}, 'failed']]) {
    let calls = 0;
    const outcome = await sendCheckInEmail({ ...options('resend'), fetchImpl: async (url) => { calls += 1; assert.equal(url, 'https://api.resend.com/emails'); return response(status, { body }); } });
    assert.equal(outcome.status, expected); assert.equal(calls, 1);
  }
});
test('both providers enforce sender verification, independent valid reply-to and a single valid destination', async () => {
  for (const provider of ['resend', 'sendgrid']) {
    const args = options(provider);
    for (const envPatch of [{ CHECK_IN_EMAIL_FROM_VERIFIED: 'false' }, { CHECK_IN_EMAIL_REPLY_TO: '' }, { CHECK_IN_EMAIL_REPLY_TO: 'staff\0@example.test' }, { CHECK_IN_EMAIL_FROM: 'Urban Iron <passes@example.test>\r\nBcc: other@example.test' }]) {
      await assert.rejects(sendCheckInEmail({ ...args, env: { ...args.env, ...envPatch }, fetchImpl: () => assert.fail('Invalid sender configuration must not send') }), { status: 503 });
    }
    await assert.rejects(sendCheckInEmail({ ...args, message: { ...message, to: 'one@example.test,two@example.test' }, fetchImpl: () => assert.fail('Multiple destinations must not send') }), { status: 400 });
    await assert.rejects(sendCheckInEmail({ ...args, message: { ...message, to: 'athlete\0@example.test' }, fetchImpl: () => assert.fail('Control characters must not reach provider') }), { status: 400 });
  }
});
