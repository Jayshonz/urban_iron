import { validEmail } from './check-in-email-template.js';
import { sendWithResend } from '../server/email/resend.js';
import { sendWithSendGrid } from '../server/email/sendgrid.js';

const PROVIDERS = Object.freeze({
  resend: { keyName: 'CHECK_IN_RESEND_API_KEY', send: sendWithResend, capabilities: { providerIdempotency: true, idempotencyRetentionHours: 24, automaticFallback: false, deliveryFeedback: 'provider-dashboard' } },
  sendgrid: { keyName: 'CHECK_IN_SENDGRID_API_KEY', send: sendWithSendGrid, capabilities: { providerIdempotency: false, idempotencyRetentionHours: null, automaticFallback: false, deliveryFeedback: 'provider-dashboard' } },
});

function selectedProvider(env) {
  const requested = env.CHECK_IN_EMAIL_PROVIDER === undefined ? 'resend' : String(env.CHECK_IN_EMAIL_PROVIDER).trim().toLowerCase();
  return Object.hasOwn(PROVIDERS, requested) ? requested : 'unsupported';
}
function validTransportAddress(value) {
  return validEmail(value) && !/[\u0000-\u001f\u007f]/.test(String(value));
}
function senderAddress(value) {
  const input = String(value || '').trim();
  if (/[\u0000-\u001f\u007f]/.test(input)) return null;
  if (validTransportAddress(input)) return { email: input };
  const match = /^([^<>]+?)\s*<([^<>]+)>$/.exec(input);
  if (!match || !validTransportAddress(match[2])) return null;
  const name = match[1].trim().replace(/^"(.*)"$/, '$1');
  return name ? { email: match[2], name } : null;
}

export function emailConfiguration(env = process.env) {
  const provider = selectedProvider(env);
  const adapter = PROVIDERS[provider];
  const keyConfigured = Boolean(adapter && String(env[adapter.keyName] || '').trim());
  const from = String(env.CHECK_IN_EMAIL_FROM || '').trim();
  const replyTo = String(env.CHECK_IN_EMAIL_REPLY_TO || '').trim();
  const sender = senderAddress(from);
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
  if (!adapter) blockingReasons.push('Unsupported email provider; select resend or sendgrid');
  else if (!keyConfigured) blockingReasons.push('Selected email provider is not configured');
  if (!sender) blockingReasons.push('Verified From address is required');
  if (!fromVerified) blockingReasons.push('Sender domain verification requires launch attestation');
  if (!validTransportAddress(replyTo)) blockingReasons.push('Reply-To address is required');
  if (env.CHECK_IN_EMAIL_ENABLED !== 'true') blockingReasons.push('Email sending is disabled');
  return { provider, providerCapabilities: adapter ? { ...adapter.capabilities } : null,
    configured: Boolean(adapter && keyConfigured && sender && validTransportAddress(replyTo)), enabled: env.CHECK_IN_EMAIL_ENABLED === 'true',
    from, replyTo, fromVerified, schedulerEnabled, schedulerVerified, schedulerSecretConfigured, schedulerReady,
    schedulerBlockingReasons, sendBlockingReasons: [...blockingReasons], blockingReasons };
}

// No automatic retries or provider fallback. An uncertain request remains unknown
// in the provider-independent durable ledger even if operators change providers.
export async function sendCheckInEmail({ message, idempotencyKey, env = process.env, fetchImpl = fetch }) {
  const config = emailConfiguration(env);
  if (config.blockingReasons.length) throw Object.assign(new Error(config.blockingReasons.join('. ')), { status: 503 });
  if (!validTransportAddress(message.to)) throw Object.assign(new Error('Invalid destination'), { status: 400 });
  const adapter = PROVIDERS[config.provider];
  const outcome = await adapter.send({ message, from: config.from, sender: senderAddress(config.from), replyTo: config.replyTo,
    apiKey: env[adapter.keyName], idempotencyKey, fetchImpl });
  return { ...outcome, provider: config.provider };
}
