# Swappable check-in email delivery

Separate sender identity (verified From, Reply-To) from delivery infrastructure (selected provider and private credential). Keep the existing Resend path compatible and add a real SendGrid HTTP adapter behind the same message/outcome contract. Unknown provider settings fail closed; no automatic provider fallback or blind retry.

The durable campaign/athlete claim keys stay provider-independent so changing delivery systems cannot duplicate an already accepted pass. Provider and sender changes invalidate the successful test and campaign launch fingerprint. Record provider identity with each attempt so historical provider IDs remain interpretable. Show selected provider/From/Reply-To in admin readiness; secrets remain deployment settings, not browser controls.

Research beehiiv against current primary documentation. Do not pretend a subscriber/post automation is a drop-in transactional send API. Leave unsupported providers unavailable until per-recipient identity, timely cancellation, unsubscribe behavior and unknown-outcome reconciliation can meet the same contract.

Validation: mocked real REST request/response contract tests; sender/provider change invalidation; accepted/unknown claim persistence across switches; full regression and syntax checks; admin configuration display if changed. No live email, subscription changes or deployment configuration changes.

Unblocked/Superpowers/Urban Iron Linear tools remain unavailable; repository context and focused tests supply implementation evidence.

## Results

Resend and SendGrid adapters implemented with independent sender configuration. 116 tests pass, including separate old/new service-instance switch safety, accepted/unknown history preservation, fresh approval and already-started schedule resumption. All 40 JavaScript modules parse; diff whitespace check clean. Synthetic admin display reviewed. No live email, subscription/automation write or environment mutation.
