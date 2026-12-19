/* Race-scoped staff workflow. This controller shares the existing admin session and API. */
(() => {
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const normalize = (value) => String(value || '').toLocaleLowerCase().trim().replace(/\s+/g, ' ');
  const nameOf = (person) => person.name || `${person.first || ''} ${person.last || ''}`.trim() || 'Unnamed registration';
  const signed = (person) => person.waiverStatus === 'signed';
  const numeric = (a, b) => {
    if (a === '' || a == null) return b === '' || b == null ? 0 : 1;
    if (b === '' || b == null) return -1;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  };
  const filtered = (participants, query, filter, sort) => participants.filter((p) => {
    const haystack = normalize(`${nameOf(p)} ${p.bib || ''}`);
    return haystack.includes(normalize(query)) && (filter === 'all' || filter === 'pending' && !p.checkedIn || filter === 'done' && p.checkedIn || filter === 'waiver' && !signed(p) || filter === 'contact' && p.emergencyContactMissing);
  }).sort((a, b) => (sort === 'name' ? nameOf(a).localeCompare(nameOf(b)) : sort === 'heat' ? numeric(a.heatNumber, b.heatNumber) || numeric(a.bib, b.bib) : numeric(a.bib, b.bib)) || nameOf(a).localeCompare(nameOf(b)));
  const dateTime = (value) => value ? new Date(value).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : '';
  window.createCheckInAdmin = ({ request: sendRequest, raceAdminApi, showLogin }) => {
    // Bound both fetch and response parsing. A lost connection must release the
    // UI's loading flags; a timed-out write is reconciled, never blindly resent.
    async function request(path, options = {}) {
      const controller = new AbortController();
      let deadline;
      const readOnly = !options.method || options.method === 'GET';
      const send = async () => {
        for (let attempt = 0; ; attempt += 1) {
          try { return await sendRequest(path, { ...options, signal: controller.signal }); }
          catch (error) {
            // A rejected lock has done no source work. Let another staff device
            // finish before retrying a read; mutations are submitted only once.
            if (!readOnly || error.code !== 'RACE_BUSY' || attempt >= 2 || controller.signal.aborted) throw error;
            await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
            if (controller.signal.aborted) throw error;
          }
        }
      };
      try {
        return await Promise.race([
          send(),
          new Promise((_, reject) => {
            deadline = setTimeout(() => {
              reject(Object.assign(new Error(options.method && options.method !== 'GET'
                ? 'The save response timed out. Checking current status before allowing another change.'
                : 'The refresh timed out. Retry to load current race data.'), { code: 'REQUEST_TIMEOUT' }));
              controller.abort();
            }, options.method && options.method !== 'GET' ? 35000 : 20000);
          }),
        ]);
      } finally { clearTimeout(deadline); }
    }
    const $ = (id) => document.getElementById(id);
    let race = null, active = false, subtab = 'athletes', epoch = 0, timer = null, loading = false, emailLoading = false;
    let roster = null, emailData = null, stale = true, pending = null, busyKey = '', emailBusy = false, previewSequence = 0;
    let setupReview = null, setupBusy = false, setupRevision = 0, rosterRevision = 0, emailError = '', emailLastSync = null, emailNextRefreshAt = 0;
    const SETUP_REVIEW_MAX_AGE_MS = 5 * 60 * 1000;
    const EMAIL_REFRESH_MS = 30000;
    let rosterFailures = 0, emailFailures = 0, rosterRetryAt = 0, emailRetryAt = 0;
    const message = (text, error = false) => { $('ciMessage').textContent = text; $('ciMessage').className = `admin-message${error ? ' error-text' : ''}`; };
    const current = (id, generation) => active && race?.id === id && generation === epoch;
    const canWrite = () => !stale && roster?.writeReady === true;
    const rows = () => roster?.participants || [];
    const operation = () => crypto.randomUUID();
    const focusPerson = (key, action) => {
      const container = window.matchMedia('(max-width: 680px)').matches ? $('ciMobileCards') : $('ciRows');
      Array.from(container.querySelectorAll('button')).find((b) => b.dataset.person === key && b.dataset.ciAction === action)?.focus({ preventScroll: true });
    };
    function fail(error) {
      if (error.status === 401) return showLogin('Your admin session expired. Sign in again.');
      message(error.message || 'Unable to load check-in data.', true);
      $('ciRetry').hidden = false;
    }
    function status() {
      $('ciOpenStatus').textContent = roster ? (roster.checkInOpen ? 'Check-in open' : 'Check-in closed') : 'Checking status…';
      $('ciOpenStatus').className = `ci-pill${roster?.checkInOpen ? ' open' : ''}`;
      const emailView = subtab === 'emails';
      const viewStale = emailView ? !emailData || Boolean(emailError) : stale;
      $('ciSync').classList.toggle('stale', viewStale);
      $('ciSync').textContent = emailView
        ? (viewStale ? emailError || 'Loading email configuration…' : `Last synced ${dateTime(emailLastSync) || 'just now'} · Email status updates about every 30 seconds`)
        : stale ? (roster ? 'Data may be stale. Actions are disabled until refresh succeeds.' : 'Loading race data…') : `Last synced ${dateTime(roster.lastSync) || 'just now'} · Updates every 8 seconds`;
    }
    function preserveFocus(render) {
      const focused = document.activeElement;
      const key = focused?.dataset?.person;
      const action = focused?.dataset?.ciAction;
      const mobile = focused?.closest('.ci-mobile-cards') != null;
      render();
      if (key && action) {
        const container = mobile ? $('ciMobileCards') : $('ciRows');
        Array.from(container.querySelectorAll('button')).find((b) => b.dataset.person === key && (b.dataset.ciAction === action || ['check', 'undo'].includes(action) && ['check', 'undo'].includes(b.dataset.ciAction)))?.focus({ preventScroll: true });
      }
    }
    function confirmation(person) {
      if (pending?.key !== person.participantKey) return '';
      if (pending.action === 'emergency-contact') return `<div class="ci-confirm" role="group" aria-label="Emergency contact for ${escape(nameOf(person))}"><h4>Emergency contact</h4><p>${escape(nameOf(person))} · Bib ${escape(person.bib || 'Not assigned')}</p><p class="ci-muted">Ask the athlete to write the contact’s name and phone number on the back of their bib.</p><label>Contact name<input type="text" data-ci-contact="name" value="${escape(pending.contact.name)}" required maxlength="120" autocomplete="off"></label><label>Contact phone number<input type="tel" inputmode="tel" data-ci-contact="phone" value="${escape(pending.contact.phone)}" required maxlength="40" autocomplete="off"></label><div class="ci-actions"><button class="ci-button ci-ghost" data-ci-action="cancel" data-person="${escape(person.participantKey)}" type="button">Cancel</button><button class="ci-button" data-ci-action="confirm" data-person="${escape(person.participantKey)}" type="button" ${!canWrite() || busyKey ? 'disabled' : ''}>Save emergency contact</button></div></div>`;
      const title = pending.action === 'refresh-details' ? 'Refresh registration details from the race workbook?' : pending.action === 'undo' ? 'Are you sure you want to remove check-in status?' : pending.action === 'waiver-signed' ? 'Confirm physical waiver received' : 'Mark waiver as required?';
      return `<div class="ci-confirm" role="group" aria-label="${escape(title)}"><h4>${escape(title)}</h4><p>${escape(nameOf(person))} · Bib ${escape(person.bib || 'Not assigned')}</p>${pending.action === 'refresh-details' ? registrationChanges(person) : ''}${pending.action === 'waiver-signed' ? '<p class="ci-muted">Record receipt only after collecting their signed physical waiver.</p>' : ''}<div class="ci-actions"><button class="ci-button ci-ghost" data-ci-action="cancel" data-person="${escape(person.participantKey)}" type="button">Cancel</button><button class="ci-button" data-ci-action="confirm" data-person="${escape(person.participantKey)}" type="button" ${!canWrite() || busyKey ? 'disabled' : ''}>${pending.action === 'undo' ? 'Remove check-in' : 'Confirm'}</button></div></div>`;
    }
    function registrationChanges(person) {
      const change = person.registrationChange;
      if (!change) return '<p class="ci-red">Refresh the roster to review the changed values.</p>';
      const fields = [['name', 'Athlete'], ['bib', 'Bib'], ['heatName', 'Heat'], ['start', 'Start'], ['division', 'Division'], ['shirtSize', 'Shirt']];
      return `<dl class="ci-change-list">${fields.filter(([key]) => String(change.from?.[key] || '') !== String(change.to?.[key] || '')).map(([key, label]) => `<div><dt>${label}</dt><dd>${escape(change.from?.[key] || 'Not provided')} → <strong>${escape(change.to?.[key] || 'Not provided')}</strong></dd></div>`).join('')}</dl><p class="ci-muted">Copies current registration and heat data into this athlete’s existing keyed check-in row. No registration is edited here.</p>`;
    }
    const uninitializedRoster = () => (roster?.warnings || []).some((warning) => warning === 'Stable keyed check-in rows have not been initialized and reviewed.');
    const displayedIssues = (person) => (person.issues || []).filter((issue) => !uninitializedRoster() || ![
      'Athlete has no verified keyed check-in row',
      'Registration or assignment changed; refresh this athlete’s keyed row before check-in.',
    ].includes(issue));
    function operationalWarnings() {
      const warnings = roster?.warnings || [];
      if (!uninitializedRoster()) return warnings.join(' ');
      const distinct = warnings.filter((warning) => warning !== 'Stable keyed check-in rows have not been initialized and reviewed.' && !/^Unmapped check-in row \d+; reconciliation is required\.$/.test(warning));
      return `Check-in setup is required. Review and initialize keyed rows under Advanced check-in setup and reconciliation. ${distinct.join(' ')}`;
    }
    function refreshButton(person) {
      return person.registrationChange && !person.checkedIn && !uninitializedRoster() ? `<button type="button" class="ci-button ci-ghost ci-refresh-details" data-ci-action="refresh-details" data-person="${escape(person.participantKey)}" ${!canWrite() || busyKey ? 'disabled' : ''}>Review updated details</button>` : '';
    }
    function buttons(person) {
      const key = escape(person.participantKey);
      const disabled = !canWrite() || Boolean(busyKey);
      const waiver = `<button type="button" class="ci-button ${signed(person) ? 'ci-signed' : 'ci-danger'}" data-ci-action="${signed(person) ? 'waiver-required' : 'waiver-signed'}" data-person="${key}" ${disabled || person.checkedIn ? 'disabled' : ''} aria-label="${signed(person) ? 'Signed waiver. Mark waiver required' : 'Waiver required. Confirm physical waiver received'} for ${escape(nameOf(person))}">${signed(person) ? '✓ Signed' : person.waiverStatus === 'unknown' ? 'Unverified' : 'Required'}</button>`;
      const blockingIssue = (person.issues || []).length > 0;
      const action = `<button type="button" class="ci-button ${person.checkedIn ? 'ci-done' : ''}" data-ci-action="${person.checkedIn ? 'undo' : 'check'}" data-person="${key}" ${disabled || !roster?.checkInOpen || !person.checkedIn && (!signed(person) || blockingIssue || person.emergencyContactMissing) ? 'disabled' : ''} aria-label="${person.checkedIn ? 'Checked in. Remove check-in status' : 'Check in'} for ${escape(nameOf(person))}, bib ${escape(person.bib || 'not assigned')}">${busyKey === person.participantKey ? 'Saving…' : person.checkedIn ? '✓ Done' : 'Check in'}</button>${person.checkedIn ? `<span class="ci-check-detail">${escape(dateTime(person.checkedInAt) || 'Checked in (time unavailable)')}${person.source ? ` · ${escape(person.source)}` : ''}</span>` : ''}`;
      const contact = `<button type="button" class="ci-button ci-contact ${person.emergencyContactMissing ? 'ci-danger' : 'ci-signed'}" data-ci-action="emergency-contact" data-person="${key}" ${disabled ? 'disabled' : ''} aria-label="${person.emergencyContactMissing ? 'Emergency contact required' : 'Review emergency contact'} for ${escape(nameOf(person))}">${person.emergencyContactMissing ? 'Contact required' : '✓ Contact'}</button>${person.emergencyContact?.name ? `<small class="ci-contact-details">${escape(person.emergencyContact.name)}</small>` : ''}${person.emergencyContact?.phone ? `<small class="ci-contact-details">${escape(person.emergencyContact.phone)}</small>` : ''}`;
      return { waiver, action, contact };
    }
    function renderRoster() {
      status(); setupButtonState();
      const warnings = roster?.warnings || [];
      $('ciSourceWarnings').hidden = !warnings.length;
      $('ciSourceWarningsTitle').textContent = `${warnings.length} detailed source check(s)`;
      $('ciSourceWarningsList').innerHTML = `<ul>${warnings.map((warning) => `<li>${escape(warning)}</li>`).join('')}</ul>`;
      const summary = roster?.summary;
      const metrics = [['Total registered', summary?.total, ''], ['Checked in', summary?.checkedIn, 'ci-green'], ['Remaining', summary?.remaining, ''], ['Missing waivers', summary?.missingWaivers, 'ci-red'], ['Missing contacts', summary?.missingEmergencyContacts, 'ci-red']];
      $('ciMetrics').innerHTML = metrics.map(([label, value, tone]) => `<div class="ci-metric"><span>${label}</span><strong class="${tone}">${value ?? '—'}</strong></div>`).join('');
      const percent = summary?.total ? Math.round(100 * summary.checkedIn / summary.total) : 0;
      $('ciProgressFill').style.width = `${percent}%`;
      $('ciProgress').setAttribute('aria-valuenow', String(percent));
      $('ciProgressCaption').textContent = roster ? `${percent}% of athletes checked in` : 'Waiting for race totals';
      const visible = filtered(rows(), $('ciSearch').value, $('ciFilter').value, $('ciSort').value);
      preserveFocus(() => {
        $('ciRows').innerHTML = visible.map((person) => {
          const { waiver, action, contact } = buttons(person);
          return `<tr><td><strong>${escape(nameOf(person))}</strong><small>${escape(person.division || 'Division not provided')}</small>${displayedIssues(person).map((issue) => `<small class="ci-row-issues">${escape(issue)}</small>`).join('')}${refreshButton(person)}${person.emergencyContactMissing ? '<small class="ci-row-issues">Emergency contact needed before check-in. Collect the name and phone; write them on the back of the bib.</small>' : ''}</td><td class="ci-bib">${escape(person.bib || 'Not assigned')}</td><td>${escape(person.heatName || (person.heatNumber ? `Heat ${person.heatNumber}` : 'Not assigned'))}<small>${escape(person.start || person.startTime || 'Start not assigned')}</small></td><td>${escape(person.shirtSize || 'Not provided')}</td><td>${waiver}</td><td>${contact}</td><td>${action}</td></tr>${pending?.key === person.participantKey ? `<tr><td colspan="7">${confirmation(person)}</td></tr>` : ''}`;
        }).join('') || `<tr><td colspan="7" class="ci-empty">${roster ? 'No matching athletes.' : 'Loading athletes…'}</td></tr>`;
        $('ciMobileCards').innerHTML = visible.map((person) => {
          const { waiver, action, contact } = buttons(person);
          return `<article class="ci-mobile-card"><div class="ci-mobile-head"><div><strong>${escape(nameOf(person))}</strong><small>${escape(person.division || 'Division not provided')}</small></div><strong>Bib ${escape(person.bib || '—')}</strong></div><div class="ci-mobile-detail"><span>${escape(person.heatName || (person.heatNumber ? `Heat ${person.heatNumber}` : 'Heat not assigned'))} · ${escape(person.start || person.startTime || 'Start not assigned')}</span><span>Shirt ${escape(person.shirtSize || 'Not provided')}</span></div>${displayedIssues(person).map((issue) => `<small class="ci-row-issues">${escape(issue)}</small>`).join('')}${refreshButton(person)}${person.emergencyContactMissing ? '<small class="ci-row-issues">Emergency contact needed before check-in. Collect the name and phone; write them on the back of the bib.</small>' : ''}<div class="ci-mobile-foot"><div>${waiver}${contact}</div><div>${action}</div></div>${confirmation(person)}</article>`;
        }).join('') || `<p class="ci-empty">${roster ? 'No matching athletes.' : 'Loading athletes…'}</p>`;
      });
      $('ciFoot').textContent = roster ? `Showing ${visible.length} of ${rows().length} athletes` : '';
    }
    async function loadRoster() {
      if (!active || !race || loading || emailLoading || emailBusy || busyKey) return;
      const id = race.id, generation = epoch, revision = rosterRevision;
      loading = true; emailButtonState();
      try {
        const data = await request(`${raceAdminApi('admin-check-in')}?raceId=${encodeURIComponent(id)}`);
        if (!current(id, generation) || revision !== rosterRevision) return;
        if (data.raceId !== id) throw new Error('Race mismatch. Refresh before using check-in.');
        if (setupReview && roster?.snapshotVersion && data.snapshotVersion !== roster.snapshotVersion) clearSetupReview('Race data changed. Review the current setup again before applying.');
        roster = data; stale = false; rosterFailures = 0; rosterRetryAt = 0;
        if (pending && rows().find((p) => p.participantKey === pending.key)?.version !== pending.version) {
          pending = null; message('This athlete changed on another device. Review the latest status before confirming again.', true);
        } else if (!busyKey) message(operationalWarnings());
        $('ciRetry').hidden = true;
        renderRoster(); renderAthleteOptions();
      } catch (error) {
        if (!current(id, generation) || revision !== rosterRevision) return;
        stale = true; rosterFailures += 1; rosterRetryAt = Date.now() + Math.min(60000, 8000 * 2 ** (rosterFailures - 1)); fail(error); renderRoster(); emailButtonState();
      } finally {
        if (generation === epoch) {
          loading = false; emailButtonState();
          if (current(id, generation) && subtab === 'emails' && !emailBusy && Date.now() >= emailRetryAt && (!emailData || Date.now() >= emailNextRefreshAt)) loadEmails();
        }
      }
    }
    async function mutate(person, action) {
      if (!canWrite() || busyKey) return;
      const id = race.id, generation = epoch;
      const expectedVersion = pending?.key === person.participantKey ? pending.version : person.version;
      const contact = pending?.contact ? { ...pending.contact } : null;
      rosterRevision += 1; busyKey = person.participantKey; renderRoster();
      message(action === 'check' ? `Saving check-in for ${nameOf(person)}…` : 'Saving change…');
      try {
        const waiver = action.startsWith('waiver-');
        const data = await request(raceAdminApi(waiver ? 'admin-check-in-waiver' : 'admin-check-in'), { method: 'PATCH', body: JSON.stringify({ raceId: id, participantKey: person.participantKey, expectedVersion, operationId: operation(), ...(action === 'emergency-contact' ? { action: 'save-emergency-contact', emergencyContact: contact, confirmation: true } : action === 'refresh-details' ? { action, confirmation: true } : waiver ? { desiredWaiverStatus: action === 'waiver-signed' ? 'signed' : 'required', confirmation: true } : { desiredCheckedIn: action === 'check', confirmation: action === 'undo' }) }) });
        if (!current(id, generation)) return;
        if (data.raceId !== id) throw new Error('Race mismatch. Reload check-in before continuing.');
        pending = null; if (setupReview && roster?.snapshotVersion && data.snapshotVersion !== roster.snapshotVersion) clearSetupReview('Race data changed. Review the current setup again before applying.');
        roster = data; stale = false; rosterFailures = 0; rosterRetryAt = 0;
        message(action === 'emergency-contact' ? `Emergency contact saved for ${nameOf(person)}. Ask them to write it on the back of their bib.` : action === 'refresh-details' ? `Registration details refreshed for ${nameOf(person)}.` : action === 'check' ? `${nameOf(person)} checked in.` : action === 'undo' ? `Check-in removed for ${nameOf(person)}. Their registration details are unlocked.` : `Waiver status saved for ${nameOf(person)}.`);
      } catch (error) {
        if (!current(id, generation)) return;
        pending = null; stale = true; fail(error);
        if (error.status === 409) message('This athlete changed on another device. Refreshing; review their status and try again.', true);
      } finally {
        if (current(id, generation)) { busyKey = ''; renderRoster(); if (stale) await loadRoster(); if (document.activeElement === document.body) focusPerson(person.participantKey, action === 'emergency-contact' ? 'emergency-contact' : person.checkedIn && action === 'undo' ? 'check' : action === 'check' ? 'undo' : action === 'waiver-signed' || action === 'refresh-details' ? 'check' : 'waiver-signed'); }
      }
    }
    function rowAction(event) {
      const button = event.target.closest('[data-ci-action]');
      if (!button || button.disabled) return;
      const person = rows().find((p) => p.participantKey === button.dataset.person);
      if (!person) return;
      const action = button.dataset.ciAction;
      if (action === 'cancel') { const original = pending?.action; pending = null; renderRoster(); focusPerson(person.participantKey, original); return; }
      if (action === 'confirm') {
        if (pending?.action === 'emergency-contact') {
          const form = button.closest('.ci-confirm');
          const inputs = Array.from(form.querySelectorAll('[data-ci-contact]'));
          if (inputs.some(input => !input.reportValidity())) return;
          const phone = form.querySelector('[data-ci-contact="phone"]');
          const digits = phone.value.replace(/\D/g, '');
          if (digits.length < 7 || digits.length > 15 || !/^[+\d() .-]+$/.test(phone.value.trim().replace(/\s+/g, ' ').replace(/[\u2010-\u2015\u2212]/g, '-'))) { phone.setCustomValidity('Enter a phone number with 7–15 digits, including the country code when needed.'); phone.reportValidity(); return; }
        }
        if (pending) mutate(person, pending.action); return;
      }
      if (action === 'check') { mutate(person, action); return; }
      pending = { key: person.participantKey, action, version: person.version, ...(action === 'emergency-contact' ? { contact: { name: person.emergencyContact?.name || '', phone: person.emergencyContact?.phone || '' } } : {}) };
      const mobile = button.closest('.ci-mobile-cards') != null;
      renderRoster();
      const container = mobile ? $('ciMobileCards') : $('ciRows');
      container.querySelector(action === 'emergency-contact' ? '[data-ci-contact="name"]' : '[data-ci-action="confirm"]')?.focus({ preventScroll: true });
    }
    function renderAthleteOptions() {
      const selected = $('ciEmailAthlete').value;
      const candidates = emailData?.participants || rows();
      const list = filtered(candidates, $('ciEmailSearch').value, 'all', 'name');
      $('ciEmailAthlete').innerHTML = '<option value="">Choose an athlete</option>' + list.map((p) => `<option value="${escape(p.participantKey)}">${escape(nameOf(p))} — Bib ${escape(p.bib || 'not assigned')}</option>`).join('');
      if (list.some((p) => p.participantKey === selected)) $('ciEmailAthlete').value = selected;
      emailButtonState();
    }
    const emailReady = () => !emailError && emailData?.configuration?.configured === true && emailData?.configuration?.enabled === true;
    const testReady = () => emailReady() && emailData?.configuration?.testReady === true;
    const productionReady = () => emailReady() && !(emailData?.configuration?.blockingReasons || []).length;
    function emailButtonState() {
      const selected = Boolean($('ciEmailAthlete').value) && Boolean($('ciEmailVersion').value);
      const busy = emailBusy || emailLoading || loading;
      const launched = (emailData?.campaigns || []).some((campaign) => campaign.armed);
      $('ciPreview').disabled = !selected || busy;
      $('ciTest').disabled = !selected || busy || !testReady();
      $('ciResend').disabled = !selected || busy || !productionReady() || !launched;
      const reason = emailBusy ? 'Processing email request…'
        : emailLoading || loading ? 'Refreshing current race data…'
        : emailError || (!emailData ? 'Load email configuration before sending.'
          : !selected ? 'Choose an email version and an athlete to enable preview and test sending.'
            : !testReady() ? (emailData.configuration?.testBlockingReasons || []).join(' ') || 'Email test sending is not ready.'
              : 'Ready to preview or send a test to the address below.');
      $('ciEmailActionStatus').textContent = reason;
      $('ciPreview').title = $('ciTest').title = reason;
      document.querySelectorAll('[data-email-action]').forEach((button) => {
        const action = button.dataset.emailAction;
        const campaign = emailData?.campaigns?.find((item) => item.campaignId === button.dataset.campaign);
        button.disabled = busy || !emailData || (!['pause', 'cancel'].includes(action) && (!productionReady() || ['send-now', 'retry', 'resume'].includes(action) && !campaign?.armed));
      });
    }
    function renderEmails() {
      const config = emailData?.configuration;
      const previousVersion = $('ciEmailVersion').value;
      const versions = emailData?.campaigns || [];
      $('ciEmailVersion').innerHTML = versions.map((version) => `<option value="${escape(version.campaignId)}">${escape(version.name || version.campaignId)}</option>`).join('') || '<option value="">Select an email version</option>';
      $('ciEmailVersion').value = versions.some((version) => version.campaignId === previousVersion) ? previousVersion : versions[0]?.campaignId || '';
      $('ciEmailConfig').textContent = config ? `${config.provider ? `Delivery: ${config.provider}. ` : ''}${config.from ? `From: ${config.from}. ` : ''}${config.replyTo ? `Reply-To: ${config.replyTo}. ` : ''}` + (config.blockingReasons?.length ? config.blockingReasons.join(' ') : `${config.enabled ? 'Email sending enabled.' : 'Email sending is disabled.'}`) : emailError || 'Loading email configuration…';
      $('ciCampaigns').innerHTML = (emailData?.campaigns || []).map((campaign) => `<article class="ci-job"><div class="ci-job-heading"><h5>${escape(campaign.name || campaign.campaignId)}</h5><span class="ci-pill">${escape(campaign.state || 'Draft')}</span></div><p>${escape(campaign.scheduledLabel || dateTime(campaign.scheduledAt))}</p><p class="ci-muted">Unchecked-in athletes only · Audience evaluated at send time</p><p>${campaign.eligibleCount ?? '—'} currently eligible · ${campaign.invalidCount ?? '—'} need attention</p><p class="ci-muted">${campaign.armed ? 'Approved for scheduled sending' : 'Launch approval required'} · ${campaign.testVerified ? 'Version test verified' : 'Version test required'}</p><p class="ci-muted">${campaign.counts?.accepted ?? 0} accepted · ${campaign.counts?.failed ?? 0} failed · ${campaign.counts?.unknown ?? 0} unknown · ${campaign.counts?.skipped ?? 0} skipped</p><div class="ci-actions">${!['completed', 'completed with errors', 'cancelled'].includes(String(campaign.state).toLowerCase()) ? `${String(campaign.state).toLowerCase() !== 'sending' ? `<button type="button" class="ci-button ci-ghost" data-email-action="send-now" data-campaign="${escape(campaign.campaignId)}">Send now</button>` : ''}<button type="button" class="ci-button ci-ghost" data-email-action="${String(campaign.state).toLowerCase() === 'paused' ? 'resume' : 'pause'}" data-campaign="${escape(campaign.campaignId)}">${String(campaign.state).toLowerCase() === 'paused' ? 'Resume' : 'Pause'}</button><button type="button" class="ci-button ci-ghost" data-email-action="cancel" data-campaign="${escape(campaign.campaignId)}">Cancel</button>${!campaign.armed && String(campaign.state).toLowerCase() !== 'sending' ? `<button type="button" class="ci-button" data-email-action="arm" data-campaign="${escape(campaign.campaignId)}">Approve launch</button>` : ''}` : ''}</div></article>`).join('') || '<p class="ci-empty">No campaigns configured for this race.</p>';
      const log = emailData?.log || [];
      $('ciEmailLog').innerHTML = log.length ? `<table><thead><tr><th>Time (ET)</th><th>Campaign / athlete</th><th>Outcome</th><th>Details</th></tr></thead><tbody>${log.map((entry) => `<tr><td>${escape(dateTime(entry.at))}</td><td>${escape(entry.campaignId || 'Individual')}${entry.provider ? ` · ${escape(entry.provider)}` : ''}<br>${entry.contentCampaignName ? `${escape(entry.contentCampaignName)}<br>` : ''}${escape(entry.name || entry.bib || '')}${entry.testRecipient ? `<br>${escape(entry.testRecipient)}` : ''}</td><td>${escape(entry.status)}</td><td>${escape(entry.reason || '')}${entry.canRetry ? `<button type="button" class="ci-button ci-ghost" data-email-action="retry" data-campaign="${escape(entry.campaignId)}" data-participant="${escape(entry.participantKey)}">Retry confirmed failure</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="ci-muted">No delivery attempts recorded.</p>';
      renderAthleteOptions(); emailButtonState(); status();
    }
    async function loadEmails() {
      if (!active || !race || subtab !== 'emails' || emailLoading || loading || emailBusy || busyKey) return;
      const id = race.id, generation = epoch; emailLoading = true; emailButtonState();
      try {
        const data = await request(`${raceAdminApi('admin-check-in-email')}?raceId=${encodeURIComponent(id)}`);
        if (!current(id, generation)) return;
        if (data.raceId !== id) throw new Error('Email race mismatch. Refresh before sending.');
        emailData = data; emailError = ''; emailLastSync = new Date().toISOString(); emailNextRefreshAt = Date.now() + EMAIL_REFRESH_MS; emailFailures = 0; emailRetryAt = 0; $('ciRetry').hidden = true; renderEmails();
      } catch (error) { if (current(id, generation)) { emailData = null; emailError = error.message || 'Unable to load email configuration. Retry after refreshing.'; emailFailures += 1; emailRetryAt = Date.now() + Math.min(60000, 8000 * 2 ** (emailFailures - 1)); renderEmails(); fail(error); } }
      finally { if (generation === epoch) { emailLoading = false; emailButtonState(); if (current(id, generation) && subtab === 'athletes' && stale) loadRoster(); } }
    }
    async function emailAction(action, extra = {}) {
      if (!active || !race || emailBusy) return;
      const id = race.id, generation = epoch, sequence = ++previewSequence;
      emailBusy = true; emailButtonState();
      try {
        const data = await request(raceAdminApi('admin-check-in-email'), { method: 'POST', body: JSON.stringify({ raceId: id, action, participantKey: $('ciEmailAthlete').value || undefined, campaignId: $('ciEmailVersion').value || undefined, ...extra, operationId: operation() }) });
        if (!current(id, generation) || sequence !== previewSequence) return;
        if (action === 'preview') {
          const preview = data.preview;
          if (!preview?.html) throw new Error('The email preview is unavailable.');
          if (subtab !== 'emails') return;
          // A fresh browsing context avoids retaining a zero-size viewport from a
          // previous hidden preview. Keep the exact renderer and full sandbox.
          const previousFrame = $('ciPreviewFrame');
          const frame = document.createElement('iframe');
          frame.id = previousFrame.id;
          frame.title = previousFrame.title;
          frame.setAttribute('sandbox', '');
          frame.referrerPolicy = 'no-referrer';
          frame.hidden = false;
          frame.srcdoc = preview.html;
          previousFrame.replaceWith(frame);
          $('ciPreviewEmpty').hidden = true;
          $('ciPreviewSubject').textContent = preview.subject || '';
          message(preview.issues?.length ? `Preview needs attention: ${preview.issues.join(' ')}` : 'Exact email preview loaded.');
          return preview;
        } else { message(data.outcome ? `Provider outcome: ${data.outcome.status}. ${data.message || data.outcome.reason || 'Review the delivery log.'}` : data.message || 'Email action recorded. Review campaign state and delivery outcomes below.', data.outcome && data.outcome.status !== 'accepted'); if (data.raceId === id) { emailData = data; emailError = ''; emailLastSync = new Date().toISOString(); emailNextRefreshAt = Date.now() + EMAIL_REFRESH_MS; renderEmails(); } else await loadEmails(); }
      } catch (error) {
        if (current(id, generation)) {
          if (action !== 'preview') { emailData = null; emailError = error.message || 'Reload delivery status before sending again.'; }
          fail(error);
        }
      }
      finally {
        if (current(id, generation)) {
          emailBusy = false; emailButtonState();
          if (subtab === 'emails' && !emailData) loadEmails();
          else if (subtab === 'athletes' && stale) loadRoster();
        }
      }
    }
    async function askEmailAction(action, campaignId = '', explicitParticipantKey = '') {
      const id = race?.id, generation = epoch;
      const participantKey = explicitParticipantKey || $('ciEmailAthlete').value;
      const selected = rows().find((p) => p.participantKey === participantKey) || emailData?.participants?.find((p) => p.participantKey === participantKey);
      let preview = null;
      if (action === 'resend') {
        campaignId = $('ciEmailVersion').value || campaignId;
        preview = await emailAction('preview', { participantKey });
        if (!preview?.to || !preview.valid || !current(id, generation)) return;
      }
      if (['send-now', 'arm', 'resume', 'retry'].includes(action)) {
        try {
          const fresh = await request(`${raceAdminApi('admin-check-in-email')}?raceId=${encodeURIComponent(id)}`);
          if (!current(id, generation)) return;
          if (fresh.raceId !== id) throw new Error('Email race mismatch. Refresh before sending.');
          emailData = fresh; renderEmails();
        } catch (error) { if (current(id, generation)) fail(error); return; }
      }
      const campaign = emailData?.campaigns?.find((item) => item.campaignId === campaignId);
      const title = { 'send-now': 'Send this campaign now?', arm: 'Approve this campaign for scheduled sending?', pause: 'Pause this campaign?', resume: 'Resume this campaign?', cancel: 'Cancel this campaign?', resend: 'Resend a fresh pass to this athlete?', retry: 'Retry this confirmed failed recipient?' }[action];
      const checked = action === 'resend' && selected?.checkedIn;
      const box = $('ciEmailConfirmation');
      box.hidden = false;
      box.innerHTML = `<h4>${escape(title)}</h4><p><strong>${escape(race.name)}</strong></p><p>${escape(campaign?.name || (selected ? `${nameOf(selected)} · Bib ${selected.bib || 'not assigned'}` : campaignId))}</p>${preview ? `<p>Recipient: <strong>${escape(preview.to)}</strong></p>` : ''}${campaign ? `<p>${campaign.eligibleCount ?? '—'} currently eligible · ${campaign.invalidCount ?? '—'} invalid rows need attention and will be skipped.</p>` : ''}${checked ? '<label class="ci-override"><input type="checkbox" id="ciOverrideCheckedIn">I confirm this athlete is already checked in and want to send another pass.</label>' : ''}<p class="ci-muted">${action === 'arm' ? 'Any authenticated admin may approve. A successful test and all server readiness checks are required.' : 'The server rechecks current race data before processing.'}</p><div class="ci-actions"><button type="button" class="ci-button ci-ghost" id="ciEmailCancelConfirm">Cancel</button><button type="button" class="ci-button" id="ciEmailConfirm" ${checked ? 'disabled' : ''}>Confirm</button></div>`;
      if (checked) $('ciOverrideCheckedIn').onchange = () => { $('ciEmailConfirm').disabled = !$('ciOverrideCheckedIn').checked; };
      $('ciEmailCancelConfirm').onclick = () => { box.hidden = true; };
      $('ciEmailConfirm').onclick = () => { if (checked && !$('ciOverrideCheckedIn').checked) return; box.hidden = true; emailAction(action, { campaignId: campaignId || undefined, participantKey: participantKey || undefined, confirmation: true, ...(checked ? { overrideCheckedIn: true } : {}) }); };
      (checked ? $('ciOverrideCheckedIn') : $('ciEmailConfirm')).focus({ preventScroll: true }); box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    function clearSetupReview(note = '') {
      setupReview = null; setupRevision += 1;
      $('ciSetupApproval').hidden = true; $('ciSetupConfirm').checked = false;
      $('ciApplySetup').disabled = true;
      $('ciReadinessResult').textContent = note;
    }
    function setupReviewCurrent() {
      return setupReview && current(setupReview.raceId, setupReview.epoch)
        && setupReview.revision === setupRevision
        && setupReview.mappingsText === $('ciIdentityMappings').value
        && Date.now() - setupReview.reviewedAt <= SETUP_REVIEW_MAX_AGE_MS
        && !stale && Boolean(roster);
    }
    function setupButtonState() {
      $('ciReviewRows').disabled = setupBusy;
      $('ciReviewWaivers').disabled = setupBusy;
      $('ciIdentityMappings').disabled = setupBusy;
      $('ciApplySetup').disabled = setupBusy || !setupReviewCurrent() || !$('ciSetupConfirm').checked;
      $('ciSetupConfirm').disabled = setupBusy;
      $('ciCancelSetup').disabled = setupBusy;
    }
    function readIdentityMappings() {
      const text = $('ciIdentityMappings').value.trim();
      const mappings = text ? JSON.parse(text) : [];
      if (!Array.isArray(mappings) || mappings.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
        throw new Error('Identity mappings must be a JSON array of reviewed mapping objects.');
      }
      return mappings;
    }
    function setupError(error, fallback) {
      const status = Number(error.status);
      return Number.isInteger(status) && status >= 400 && status <= 599
        ? `${fallback} (HTTP ${status}): ${error.message || 'Request rejected'}. Refresh and review again before applying.`
        : `${fallback}. Refresh and review again before applying.`;
    }
    async function reviewReadiness(kind) {
      if (!active || !race || setupBusy) return;
      clearSetupReview();
      let mappings;
      try { mappings = readIdentityMappings(); }
      catch { $('ciReadinessResult').textContent = 'Enter a valid JSON array of reviewed mapping objects, or leave the field blank.'; return; }
      const id = race.id, generation = epoch, revision = setupRevision;
      const mappingsText = $('ciIdentityMappings').value;
      setupBusy = true; setupButtonState();
      $('ciReadinessResult').textContent = 'Reviewing current race data…';
      try {
        const data = await request(raceAdminApi(kind === 'rows' ? 'admin-check-in' : 'admin-check-in-waiver'), { method: 'PATCH', body: JSON.stringify({ raceId: id, action: kind === 'rows' ? 'initialize' : 'import', apply: false, ...(kind === 'rows' ? { identityMappings: mappings } : {}) }) });
        if (!current(id, generation) || revision !== setupRevision) return;
        if (data.raceId !== id || !data.planVersion || data.dryRun !== true) throw new Error('Setup review could not be verified for the selected race.');
        const issues = kind === 'rows' ? data.blockers : data.unresolved;
        if (!Array.isArray(issues)) throw new Error('Setup review did not include its reconciliation result.');
        const summary = kind === 'rows' ? `${data.totalEligible ?? '—'} eligible registrations · ${data.totalProjection ?? '—'} projected check-in rows · ${data.unassigned ?? '—'} unassigned. Keyed rows will preserve check-in inputs and protect identity mapping.` : `${data.required?.length ?? 0} required-waiver matches · ${data.signedCount ?? '—'} other athletes in the proposed signed baseline. Individually recorded waiver receipts remain unchanged.`;
        const identityReview = kind === 'rows' && Array.isArray(data.identityReview) ? data.identityReview : [];
        // Escape authenticated review details; omit emails and identity fingerprints.
        $('ciReadinessResult').innerHTML = `<p>${escape(summary)}</p><p>${issues.length ? `${issues.length} reconciliation blocker(s). Resolve canonical workbook identity/schema issues and review again.` : 'No reconciliation blockers reported.'}</p>${issues.length ? `<ul>${issues.map((issue) => `<li>${escape(issue)}</li>`).join('')}</ul>` : ''}${kind === 'waivers' && Array.isArray(data.required) && data.required.length ? `<p>Required-waiver matches:</p><ul>${data.required.map((person) => `<li>${escape(nameOf(person))} · Bib ${escape(person.bib || 'not assigned')}</li>`).join('')}</ul>` : ''}${identityReview.length ? `<details><summary>${identityReview.length} identity record(s) require review</summary><ul>${identityReview.map((entry) => `<li>Registration row ${escape(entry.rawRow ?? '—')} · assignment row ${escape(entry.assignmentRow ?? '—')} · check-in row ${escape(entry.checkInRow ?? '—')} · ${Array.isArray(entry.issues) ? entry.issues.length : 0} issue(s)</li>`).join('')}</ul></details>` : ''}`;
        if (!issues.length) {
          setupReview = { kind, raceId: id, epoch: generation, revision, planVersion: data.planVersion, mappings, mappingsText, reviewedAt: Date.now() };
          $('ciSetupApprovalText').textContent = `${race.name}: ${kind === 'rows' ? 'initialize the reviewed keyed sheet rows' : 'approve and import the reviewed waiver exception baseline'}. Review expires after five minutes. This does not send emails.`;
          $('ciApplySetup').textContent = kind === 'rows' ? 'Apply reviewed row setup' : 'Approve and apply waiver baseline';
          $('ciSetupApproval').hidden = false;
        }
      } catch (error) {
        if (current(id, generation) && revision === setupRevision) {
          clearSetupReview(setupError(error, 'Setup review failed'));
          // clearSetupReview writes curated HTTP errors with textContent, never HTML.
          if (error.status === 401) showLogin('Your admin session expired. Sign in again.');
        }
      } finally { if (current(id, generation)) { setupBusy = false; setupButtonState(); } }
    }
    async function applyReviewedSetup() {
      if (setupBusy) return;
      if (!setupReviewCurrent() || !$('ciSetupConfirm').checked) {
        clearSetupReview('A fresh review and explicit approval are required before applying setup.'); return;
      }
      const reviewed = setupReview, id = race.id, generation = epoch;
      setupBusy = true; setupButtonState();
      $('ciReadinessResult').textContent = 'Applying the reviewed setup. Wait for verified completion…';
      try {
        const data = await request(raceAdminApi(reviewed.kind === 'rows' ? 'admin-check-in' : 'admin-check-in-waiver'), { method: 'PATCH', body: JSON.stringify({ raceId: id, action: reviewed.kind === 'rows' ? 'initialize' : 'import', apply: true, confirmation: true, expectedPlanVersion: reviewed.planVersion, ...(reviewed.kind === 'rows' ? { identityMappings: reviewed.mappings } : { baselineApproved: true }) }) });
        if (!current(id, generation)) return;
        if (data.raceId !== id || data.dryRun !== false) throw new Error('Unverified setup outcome');
        clearSetupReview('Reviewed setup applied and verified. Run a new review before any further setup changes.');
        stale = true; await loadRoster();
      } catch (error) {
        if (current(id, generation)) {
          clearSetupReview(setupError(error, 'Setup could not be verified'));
          if (error.status === 401) showLogin('Your admin session expired. Sign in again.');
        }
      } finally { if (current(id, generation)) { setupBusy = false; setupButtonState(); } }
    }
    $('ciIdentityMappings').addEventListener('input', () => { clearSetupReview('Mappings changed. Review the updated plan before applying.'); setupButtonState(); });
    $('ciSetupConfirm').onchange = setupButtonState;
    $('ciApplySetup').onclick = applyReviewedSetup;
    $('ciCancelSetup').onclick = () => { clearSetupReview('Setup review discarded.'); setupButtonState(); };
    $('ciReviewRows').onclick = () => reviewReadiness('rows');
    $('ciReviewWaivers').onclick = () => reviewReadiness('waivers');
    function selectSubtab(value, focus = false) {
      subtab = value;
      ['athletes', 'emails'].forEach((key) => {
        const button = $(key === 'athletes' ? 'ciAthleteTab' : 'ciEmailTab');
        const selected = key === value; button.classList.toggle('selected', selected); button.setAttribute('aria-selected', String(selected)); button.tabIndex = selected ? 0 : -1;
        $(key === 'athletes' ? 'ciAthletePanel' : 'ciEmailPanel').hidden = !selected;
        if (selected && focus) button.focus();
      });
      if (value === 'emails') { status(); loadEmails(); }
      else { stale = true; renderRoster(); loadRoster(); }
    }
    ['ciAthleteTab', 'ciEmailTab'].forEach((id, index) => {
      $(id).onclick = () => selectSubtab(index ? 'emails' : 'athletes');
      $(id).onkeydown = (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); selectSubtab(event.key === 'Home' ? 'athletes' : event.key === 'End' ? 'emails' : index ? 'athletes' : 'emails', true);
      };
    });
    ['ciSearch', 'ciFilter', 'ciSort'].forEach((id) => $(id).addEventListener(id === 'ciSearch' ? 'input' : 'change', renderRoster));
    $('ciRows').onclick = rowAction; $('ciMobileCards').onclick = rowAction;
    const contactInput = event => { const field = event.target.dataset.ciContact; if (pending?.action === 'emergency-contact' && ['name', 'phone'].includes(field)) { pending.contact[field] = event.target.value; event.target.setCustomValidity(''); } };
    $('ciRows').oninput = contactInput; $('ciMobileCards').oninput = contactInput;
    $('ciRetry').onclick = () => refreshCurrentView(true);
    $('ciEmailSearch').oninput = renderAthleteOptions;
    $('ciEmailAthlete').onchange = () => { ++previewSequence; $('ciPreviewFrame').hidden = true; $('ciPreviewFrame').srcdoc = ''; $('ciPreviewEmpty').hidden = false; $('ciPreviewSubject').textContent = ''; $('ciEmailConfirmation').hidden = true; emailButtonState(); };
    $('ciEmailVersion').onchange = () => $('ciEmailAthlete').onchange();
    $('ciPreview').onclick = () => emailAction('preview');
    $('ciTest').onclick = () => { if ($('ciTestTo').reportValidity()) emailAction('test', { testTo: $('ciTestTo').value.trim() }); };
    $('ciResend').onclick = () => askEmailAction('resend');
    const campaignClick = (event) => { const button = event.target.closest('[data-email-action]'); if (button && !button.disabled) askEmailAction(button.dataset.emailAction, button.dataset.campaign, button.dataset.participant); };
    $('ciCampaigns').onclick = campaignClick; $('ciEmailLog').onclick = campaignClick;
    function backgroundRefreshAllowed() {
      if (setupBusy || busyKey || emailBusy || emailLoading || pending?.action === 'emergency-contact') return false;
      if (setupReview && Date.now() - setupReview.reviewedAt > SETUP_REVIEW_MAX_AGE_MS) {
        clearSetupReview('Setup review expired. Run a fresh review before applying.');
        setupButtonState();
      }
      return active && !document.hidden && !setupReview;
    }
    function refreshCurrentView(force = false) {
      if (!backgroundRefreshAllowed()) return;
      // The email endpoint already reads the live roster. A second roster request
      // on every tick spends the same per-user Sheets quota twice.
      if (subtab === 'emails') {
        if (force || Date.now() >= Math.max(emailRetryAt, emailNextRefreshAt)) loadEmails();
      } else if (force || Date.now() >= rosterRetryAt) loadRoster();
    }
    document.addEventListener('visibilitychange', () => refreshCurrentView());
    window.addEventListener('focus', () => refreshCurrentView());
    return {
      setContext(nextRace, nextActive) {
        const changed = nextRace?.id !== race?.id;
        document.body.classList.toggle('check-in-active', Boolean(nextActive && nextRace));
        if (!changed && active === nextActive) return;
        ++epoch; clearSetupReview(); setupBusy = false; setupButtonState(); stale = true; clearInterval(timer); timer = null; loading = false; emailLoading = false; rosterFailures = 0; emailFailures = 0; rosterRetryAt = 0; emailRetryAt = 0; busyKey = ''; emailBusy = false; emailError = ''; emailLastSync = null; emailNextRefreshAt = 0; pending = null; active = nextActive; race = nextRace;
        if (changed) { roster = null; emailData = null; stale = true; subtab = 'athletes'; $('ciSearch').value = ''; $('ciFilter').value = 'all'; $('ciSort').value = 'bib'; $('ciEmailSearch').value = ''; $('ciPreviewFrame').srcdoc = ''; $('ciPreviewFrame').hidden = true; $('ciPreviewEmpty').hidden = false; $('ciPreviewSubject').textContent = ''; $('ciEmailConfirmation').hidden = true; $('ciReadinessResult').textContent = ''; $('ciReadiness').open = false; $('ciIdentityMappings').value = '';  $('ciReviewRows').disabled = false; $('ciReviewWaivers').disabled = false; }
        if (!active || !race) return;
        $('ciRaceName').textContent = race.name;
        $('ciRaceDates').textContent = race.id === 'miami-2026-12-20' ? 'December 19–20 · Saturday ~8 AM–4 PM · Sunday ~6–10 AM ET · Open/close in Overview' : `${race.date} · Check-in management · Open/close in Overview`;
        message(''); renderRoster(); selectSubtab(subtab); loadRoster();
        timer = setInterval(() => refreshCurrentView(), 8000);
      },
      refresh() { refreshCurrentView(true); },
    };
  };
})();
