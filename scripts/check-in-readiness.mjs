import { waiverImportConfiguration } from '../api/check-in-config.js';
import { checkInRuntimeConfigured } from '../api/check-in-runtime.js';
import { emailConfiguration } from '../api/check-in-email-transport.js';
import { configuredEmailCampaigns } from '../api/check-in-email-service.js';

// Configuration inspection only. Never connects, migrates, updates Sheets or sends email.
const raceId = process.argv[2] || 'miami-2026-12-20';
const env = process.env;
const mail = emailConfiguration(env);
const checks = {
  privateWaiverBaselineConfigured: waiverImportConfiguration(env)?.raceId === raceId,
  durableCoordinator: checkInRuntimeConfigured(env),
  writesExplicitlyEnabled: env.CHECK_IN_WRITES_ENABLED === 'true',
  protectedSheetEditorConfigured: Boolean(env.CHECK_IN_SHEET_EDITOR_EMAIL),
  providerConfigured: mail.configured,
  senderVerifiedByOps: env.CHECK_IN_EMAIL_FROM_VERIFIED === 'true',
  emailExplicitlyEnabled: env.CHECK_IN_EMAIL_ENABLED === 'true',
  schedulerAuthenticated: Boolean(env.CRON_SECRET),
  schedulerExplicitlyEnabled: env.CHECK_IN_EMAIL_SCHEDULER_ENABLED === 'true',
  schedulerVerifiedByOps: env.CHECK_IN_EMAIL_SCHEDULER_VERIFIED === 'true',
};
console.log(JSON.stringify({ raceId, readOnlyInspection: true, provider: mail.provider, from: mail.from, replyTo: mail.replyTo, checks,
  campaigns: configuredEmailCampaigns(raceId, env).map(({ campaignId, scheduledAt, scheduledLabel, expiresAt, timezone }) => ({ campaignId, scheduledAt, scheduledLabel, expiresAt, timezone })),
  blockers: Object.entries(checks).filter(([, ready]) => !ready).map(([key]) => key),
  requiresLiveReview: ['database migration and session pooling', 'keyed worksheet migration and backup',
    'all raw registrations and shared/duplicate identities', 'approved waiver exception baseline',
    'provider verified domain and SPF/DKIM/DMARC', 'successful test email in Gmail and iOS Mail',
    'scheduler precision, end-to-end latency, Sheets quotas', 'two-device staging check-in/undo', 'explicit admin campaign approval'],
}, null, 2));
