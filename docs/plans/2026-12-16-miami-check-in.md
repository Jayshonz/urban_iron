# Miami staff check-in pilot

## Scope and accepted decisions

Extend Jayshonz/urban_iron at ee6d9bcba72c850abac0b9a90b0368f26e980635. Preserve the dirty legacy local checkout. The photo application is not the feature target. All nonblank Miami Raw Data registrations are eligible; assignment/contact problems are visible exceptions, not eligibility exclusions. Staff manually open/close check-in (Sat Dec19 ~08:00-16:00 EST; Sun Dec20 ~06:00-10:00 EST). Pass emails scheduled Sat08:00 EST and Sun06:00 EST with fresh eligibility. Any authenticated admin may approve launch; test destination jake@urbaniron.co. A checked-in athlete's details are locked, undo unlocks. Eight approved waiver exceptions must be uniquely reconciled; The placeholder guest's identity remains unknown, never inferred from a purchaser. Actual waiver values remain in private operator configuration; the public repository contains no individual waiver exception names.

## Architecture decision

1. Reuse existing Race Admin tabs/auth, canonical registry, OIDC Google Sheets client and race scopes. No separate app or athlete login.
2. Materialize check-in identity/details at stable keyed worksheet rows in a reviewed initialization migration, preserving A manual/J portal inputs, effective I OR formula and K note. Existing flags must match unique identities; refuse ambiguous data. Save a source backup and dry-run fingerprint before applying. Do not run migration against production during implementation.
3. Google Sheets remains authoritative for effective check-in. Separate keyed worksheet keeps waiver provenance and identity mapping. Verify identity before writes; read effective status after writes. Checked-in details immutable until undo; changed unchecked details synchronize in the same stable row. Unknown outcomes require readback/reconciliation.
4. Durable coordinator: PostgreSQL dedicated private runtime-state table, session advisory lock per race, immediately persisted intents/audit/campaign claims. No participant database. Use direct/session-pooled DB connection ONLY, bounded app pool; transactional poolers are incompatible with session advisory locks. Missing DB configuration fails closed for writes and mail. Migration not run automatically. Live mail provider: Resend adapter with sender verification and idempotency; credentials are not inherited from the photo app.
5. All live writes/email initially disabled. Add admin preview/status and meaningful configuration gaps. Scheduler config requires supported plan and explicit deployment/configuration review; production campaigns remain unarmed until successful test + admin approval.

## Work plan

- [x] Inspect latest repository, preserve local work, inspect deployment env names (no secret decryption).
- [x] Implement stable roster, sheet migration dry-run, check-in/undo, waiver import and state enforcement.
- [x] Implement scoped admin dashboard and read-only legacy pass.
- [x] Implement email renderer, sender, campaign controls, durable dedupe and authenticated job handler.
- [x] Implement coordinator migration, configuration gates and operations documentation.
- [x] Run regression/focused tests, syntax/build checks, browser desktop/mobile checks using synthetic preview data.
- [x] Prepare reviewable branch/PR, readiness report, migration/backup and rollback steps.

## Observed infrastructure

Vercel project urban-iron (prj_KUY8JBwh5oF5yiRIP563xsuDWAmC) in team_26dSFKkmg3kAx7sNDCnOFOEs. Existing env metadata contains Google Sheets/OIDC and admin auth only: no mail/DB/cron credentials. No credentials decrypted, no production mutations or real messages during implementation. Unblocked/Superpowers tools are not available; use actual repository reads and tests. No Linear tool/project is connected for this independent Urban Iron project; do not create unrelated beehiiv tickets.

## Release dependencies

Admin-only: durable DB session endpoint/schema/application credentials, working preview OIDC/admin config, approved keyed worksheet migration and backup, ambiguous/duplicate registration reconciliation, exact waiver match review and staging two-device check-in/undo. Email separately: verified sender/domain, supported scheduler precision/runtime, observed test delivery and explicit campaign arm. DNS SPF/DKIM/DMARC and inbox Gmail/iOS dark-mode verification are email operational acceptance, not inferred from mock tests.

## Review artifact

Draft PR #26: https://github.com/Jayshonz/urban_iron/pull/26. Implementation/local verification complete; live staging and launch dependencies above remain outstanding.

## Admin-first rollout update

User prioritized the staff table, manual check-in and undo ahead of email. Mail/provider/DNS/scheduler readiness is not a prerequisite for the admin-only release. Private staging copies are isolated from production. A free Neon database has been provisioned; the reviewed private schema and restricted application role were applied. Two independent database clients proved race-lock contention, RLS isolation, durable writes and recovery after session disconnect; synthetic proof rows were removed. Real Sheets initialization and browser workflow verification remain required before production changes.


## Scheduled pass versions

The admin email-version selector previews and tests distinct Saturday and Sunday instructions. Each campaign requires an accepted test for its exact provider, sender, template, content and schedule fingerprint before launch. Portal access details come from a private, race-scoped deployment map and are never embedded in source.

A protected Vercel scheduler invokes the existing durable processor once per minute on the event dates (December 19–20 UTC). The campaign send windows use explicit 2026 UTC timestamps, so a future annual cron occurrence cannot send an expired race campaign. Each invocation processes at most five recipients across campaigns, with fresh check-in exclusion before each send and retained provider outcomes. Delivery starts at the scheduled time and continues in batches. Draft and not-yet-due campaigns avoid Sheets source reads. Keep the scheduler runtime flags off until the registered job's authorization is verified; then approve each tested campaign in admin.

Background email status reads occur about every thirty seconds and do not also poll the separate roster endpoint. Returning to the athlete view refreshes its roster before check-in is enabled.
