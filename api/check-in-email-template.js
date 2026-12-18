export const CHECK_IN_EMAIL_TEMPLATE_VERSION = 'miami-pass-v6';
export const CHECK_IN_TIMEZONE = 'America/New_York';
export const DEFAULT_TEST_RECIPIENT = 'jake@urbaniron.co';

const clean = (value) => String(value ?? '').trim();
export function validEmail(value) {
  return /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(clean(value)) && clean(value).length <= 254;
}
function escape(value) {
  return clean(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
export function passValidation(participant) {
  const issues = [...(participant.issues || [])];
  if (!participant.participantKey) issues.push('Missing stable athlete identity');
  if (!validEmail(participant.email)) issues.push('Missing or invalid email');
  if (!clean(`${participant.first || ''} ${participant.last || ''}`)) issues.push('Missing athlete name');
  if (!clean(participant.bib)) issues.push('Missing bib');
  if (!clean(participant.heatNumber) || !clean(participant.heatName)) issues.push('Missing heat assignment');
  if (!clean(participant.startTime || participant.start)) issues.push('Missing start time');
  return [...new Set(issues)];
}
export function renderCheckInEmail({ race, participant, test = false }) {
  const name = clean(`${participant.first || ''} ${participant.last || ''}`);
  const raceName = clean(race.name || race.raceName || 'Urban Iron');
  const bib = clean(participant.bib) || 'Not assigned yet';
  const heat = [clean(participant.heatNumber), clean(participant.heatName)].filter(Boolean).join(' · ') || 'Not assigned yet';
  const start = clean(participant.startTime || participant.start) || 'Not assigned yet';
  // Registry dates are calendar dates. Noon UTC preserves the event's calendar
  // date across US DST transitions; midnight UTC can select the prior local day.
  const eventDate = new Date(race.date || '');
  const eventNoon = Number.isFinite(eventDate.getTime())
    ? new Date(Date.UTC(eventDate.getUTCFullYear(), eventDate.getUTCMonth(), eventDate.getUTCDate(), 12)) : null;
  const zone = eventNoon ? new Intl.DateTimeFormat('en-US', { timeZone: CHECK_IN_TIMEZONE, timeZoneName: 'short' }).formatToParts(eventNoon).find((part) => part.type === 'timeZoneName')?.value : 'ET';
  const time = `${start} ${['EST', 'EDT'].includes(zone) ? zone : 'ET'}`;
  const division = clean(participant.division) || 'Not provided';
  const shirt = clean(participant.shirtSize) || 'Not provided';
  const subject = `${test ? '[TEST] ' : ''}${raceName} check-in pass`;
  const intro = `Hey ${clean(participant.first) || 'athlete'}!`;
  const portalPassword = clean(race.checkInPortalPassword);
  const instructions = 'Show this email to the check-in team to receive your bib. For all race information, go to';
  const portalAccess = portalPassword ? ` (pw: ${portalPassword})` : '';
  const closing = clean(race.checkInArrivalInstructions) || 'Plan to arrive 25 minutes before your heat start time';
  const cell = (label, value) => `<td width="50%" style="padding:12px 0;vertical-align:top"><div style="font-size:11px;letter-spacing:1px;color:#bbbbbb;text-transform:uppercase">${escape(label)}</div><div style="font-size:16px;color:#ffffff;padding-top:5px">${escape(value)}</div></td>`;
  const sponsor = race.checkInSponsor === 'Create' ? '<p style="color:#bbbbbb;font-size:12px">Presented by Create</p>' : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escape(subject)}</title></head><body style="margin:0;background:#f6f6f3;color:#171717;font-family:Arial,Helvetica,sans-serif"><div style="display:none;max-height:0;overflow:hidden">Show this email at athlete check-in. No portal login required.</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:20px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td>${test ? '<p><strong>TEST EMAIL — sample pass</strong></p>' : ''}<p style="font-size:16px;line-height:1.6">${escape(intro)}</p><p style="font-size:16px;line-height:1.6">${escape(instructions)} <a href="https://athletes.urbaniron.co" style="color:#171717">athletes.urbaniron.co</a>${portalAccess ? ` ${escape(portalAccess)}` : ''}</p></td></tr><tr><td style="background:#171717;color:#fff;padding:24px;border-radius:12px"><div style="font-size:24px;font-weight:bold;letter-spacing:1px;margin-bottom:18px">URBAN IRON</div><div style="font-size:12px;letter-spacing:1px;color:#bbb">${escape(raceName)} · CHECK-IN PASS</div><h2 style="font-size:25px;overflow-wrap:anywhere">${escape(name)}</h2><div style="font-size:11px;letter-spacing:1px;color:#bbb">BIB NUMBER</div><div style="font-size:64px;line-height:1.15;font-weight:bold;overflow-wrap:anywhere">${escape(bib)}</div><table role="presentation" width="100%" style="margin-top:18px;border-top:1px solid #555"><tr>${cell('Heat', heat)}${cell('Estimated start', time)}</tr><tr>${cell('Division', division)}${cell('Shirt size', shirt)}</tr></table><div style="border-top:1px solid #555;padding-top:16px;margin-top:12px;color:#cccccc;font-size:13px;line-height:1.5">Show this email to the Urban Iron team at check-in. No login required.</div>${sponsor}</td></tr><tr><td><p style="font-size:16px;line-height:1.6">${escape(closing)}</p></td></tr></table></td></tr></table></body></html>`;
  const text = `${test ? 'TEST EMAIL — sample pass\n\n' : ''}${intro}\n\n${instructions} athletes.urbaniron.co${portalAccess}\n\nURBAN IRON\n${raceName} — CHECK-IN PASS\n${name}\nBIB NUMBER: ${bib}\nHeat: ${heat}\nEstimated start: ${time}\nDivision: ${division}\nShirt size: ${shirt}\nShow this email to the Urban Iron team at check-in. No login required.\n${sponsor ? 'Presented by Create\n' : ''}\n${closing}`;
  return { subject, html, text, to: clean(participant.email), valid: passValidation(participant).length === 0, issues: passValidation(participant), templateVersion: CHECK_IN_EMAIL_TEMPLATE_VERSION };
}
