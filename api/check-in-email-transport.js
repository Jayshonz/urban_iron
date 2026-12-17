import { validEmail } from './check-in-email-template.js';

export function emailConfiguration(env = process.env) {
  const from = String(env.CHECK_IN_EMAIL_FROM || '').trim();
  const replyTo = String(env.CHECK_IN_EMAIL_REPLY_TO || '').trim();
  const fromAddress = from.match(/<([^<>]+)>$/)?.[1] || from;
  const fromVerified = env.CHECK_IN_EMAIL_FROM_VERIFIED === 'true';
  // These are explicit launch attestations entered after operational verification,
  // not claims that this process inspected DNS or provisioned a scheduler.
  const schedulerEnabled = env.CHECK_IN_EMAIL_SCHEDULER_ENABLED === 'true';
  const schedulerVerified = env.CHECK_IN_EMAIL_SCHEDULER_VERIFIED === 'true';
  const schedulerSecretConfigured = Boolean(String(env.CRON_SECRET || '').trim());
  const schedulerReady = schedulerEnabled && schedulerVerified && schedulerSecretConfigured;
  const schedulerBlockingReasons = [];
  if (!schedulerEnabled) schedulerBlockingReasons.push('Scheduler is not enabled');
  if (!schedulerVerified) schedulerBlockingReasons.push('Scheduler plan, timing, quota and authenticated invocation require launch attestation');
  if (!schedulerSecretConfigured) schedulerBlockingReasons.push('Scheduler authentication is not configured');
  const blockingReasons = [];
  if (!env.CHECK_IN_RESEND_API_KEY) blockingReasons.push('Email provider is not configured');
  if (!validEmail(fromAddress)) blockingReasons.push('Verified From address is required');
  if (!fromVerified) blockingReasons.push('Sender domain verification requires launch attestation');
  if (!validEmail(replyTo)) blockingReasons.push('Reply-To address is required');
  if (env.CHECK_IN_EMAIL_ENABLED !== 'true') blockingReasons.push('Email sending is disabled');
  return { configured: Boolean(env.CHECK_IN_RESEND_API_KEY && validEmail(fromAddress) && validEmail(replyTo)), enabled: env.CHECK_IN_EMAIL_ENABLED === 'true', from, replyTo, fromVerified, schedulerEnabled, schedulerVerified, schedulerSecretConfigured, schedulerReady, schedulerBlockingReasons, sendBlockingReasons: [...blockingReasons], blockingReasons };
}

// Never retry an ambiguous response automatically. Provider idempotency expires after 24h;
// the permanent campaign ledger is the source of deduplication beyond that window.
export async function sendCheckInEmail({ message, idempotencyKey, env = process.env, fetchImpl = fetch }) {
  const config = emailConfiguration(env);
  if (config.blockingReasons.length) throw Object.assign(new Error(config.blockingReasons.join('. ')), { status: 503 });
  if (!validEmail(message.to)) throw Object.assign(new Error('Invalid destination'), { status: 400 });
  let response;
  try {
    response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${env.CHECK_IN_RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ from: config.from, reply_to: config.replyTo, to: [message.to], subject: message.subject, html: message.html, text: message.text }),
    });
  } catch {
    return { status: 'unknown', reason: 'Provider outcome unknown; review before any resend' };
  }
  let data;
  try { data = await response.json(); } catch { data = {}; }
  if (response.ok && typeof data.id === 'string') return { status: 'accepted', providerId: data.id };
  if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
    return { status: 'failed', reason: response.status === 429 ? 'Provider rate limit; explicit retry required' : `Provider rejected request (${response.status})` };
  }
  return { status: 'unknown', reason: 'Provider acceptance could not be confirmed; review required' };
}
