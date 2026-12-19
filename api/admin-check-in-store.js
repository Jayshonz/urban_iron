import crypto from 'node:crypto';
import {
  CHECK_IN_KEYS_TAB, CHECK_IN_TAB, checkInWritesEnabled,
  staffCheckInRace, waiverImportConfiguration,
} from './check-in-config.js';

const KEY_HEADERS = ['Participant Key', 'Race ID', 'Email', 'Sheet Row', 'Identity JSON',
  'Registration Fingerprint', 'Assignment Signature', 'Identity Confirmed', 'Assignment Details JSON',
  'Registration Name', 'Registration Timestamp', 'Assignment Timestamp'];
const readCache = new Map();
const norm = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const text = (value) => String(value ?? '').trim();
const yes = (value) => ['true', 'yes', '1', 'checked'].includes(norm(value));
const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const emailValid = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const nowDate = (now) => now instanceof Date ? now : new Date(now || Date.now());

export function checkInError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function fail(status, code, message) { throw checkInError(status, code, message); }

function index(headers, ...aliases) {
  return headers.findIndex((header) => aliases.includes(norm(header)));
}

function cell(row, column) { return column < 0 ? '' : text(row[column]); }

function columns(values) {
  const headers = values[0] || [];
  return {
    first: index(headers, 'first', 'first name'), last: index(headers, 'last', 'last name'),
    name: index(headers, 'name', 'participant name', 'participant'),
    email: index(headers, 'email', 'email address'),
    bib: index(headers, 'bib', 'bib number', 'bib #', 'bib#'),
    heatNumber: index(headers, 'heat', 'heat number'), heatName: index(headers, 'heat name'),
    start: index(headers, 'start time', 'estimated start time'), division: index(headers, 'division'),
    shirtSize: index(headers, 'shirt size'), timestamp: index(headers, 'timestamp', 'registration timestamp'),
    manual: index(headers, 'manual check-in', 'manual check in'),
    portal: index(headers, 'portal check-in', 'portal check in'),
    effective: index(headers, 'checked in', 'checked-in'),
    sourceRow: index(headers, 'source row'),
    emergencyName: index(headers, 'emergency contact name'),
    emergencyPhone: index(headers, 'emergency contact number', 'emergency contact phone', 'emergency contact phone number'),
  };
}

function nameParts(row, c) {
  if (c.first >= 0) return { first: cell(row, c.first), last: cell(row, c.last) };
  const words = cell(row, c.name).split(/\s+/).filter(Boolean);
  return { first: words.shift() || '', last: words.join(' ') };
}

function identity(person) {
  return [person.first, person.last, person.bib, person.heatName, person.start, person.email, person.shirtSize].map(text);
}

function fingerprint(person) { return hash(identity(person)); }

function frozenBackupRows(values) {
  return values.map((row, index) => ({ values: Array.from({ length: 11 }, (_, column) => {
    const value = row[column];
    // Preserve operational checkbox semantics; everything else uses its captured displayed value.
    if (index > 0 && [0, 8, 9].includes(column) && text(value)) return { userEnteredValue: { boolValue: yes(value) } };
    if (typeof value === 'boolean') return { userEnteredValue: { boolValue: value } };
    if (typeof value === 'number') return { userEnteredValue: { numberValue: value } };
    return { userEnteredValue: { stringValue: value == null ? '' : String(value) } };
  }) }));
}
function sourceLockDescription(race, participantKey) { return `Urban Iron checked-in ${race.id} ${participantKey}`; }

function sourceLockRequests(sources, race, person, desired) {
  const description = sourceLockDescription(race, person.participantKey);
  const existing = sources.tabs.flatMap((tab) => tab.protectedRanges || []).filter((range) => range.description === description);
  if (!desired) return existing.map((range) => ({ deleteProtectedRange: { protectedRangeId: range.protectedRangeId } }));
  const editor = norm(process.env.CHECK_IN_SHEET_EDITOR_EMAIL);
  if (!emailValid(editor)) fail(503, 'PROTECTION_NOT_CONFIGURED', 'Configure the authorized sheet editor before locking athlete details.');
  if (!person.rawRow || !person.assignmentRow) fail(409, 'ATHLETE_INVALID', 'Verified raw registration and assignment rows are required.');
  return [[race.rawTab, person.rawRow], [race.heatAssignmentTab, person.assignmentRow]].flatMap(([title, row]) => {
    const sheet = sources.tabs.find((tab) => tab.properties.title === title);
    if (!sheet) fail(409, 'SCHEMA_ERROR', 'Source row protection could not resolve the canonical worksheet.');
    if (existing.some((range) => range.range?.sheetId === sheet.properties.sheetId && range.range?.startRowIndex === row - 1)) return [];
    return [{ addProtectedRange: { protectedRange: { description, range: { sheetId: sheet.properties.sheetId, startRowIndex: row - 1, endRowIndex: row },
      warningOnly: false, editors: { users: [editor] } } } }];
  });
}

function keyed(raceId, email) { return `${raceId}:${hash(norm(email)).slice(0, 32)}`; }
function registrationFingerprint(person) { return hash([norm(`${person.first} ${person.last}`), person.email, person.timestamp || '']); }
function assignmentSignature(person) { return hash([norm(`${person.first} ${person.last}`), person.email, person.timestamp || '']); }

function boundedRange(tabs, title, maxColumns) {
  const grid = tabs.find((tab) => tab.properties.title === title)?.properties.gridProperties;
  const count = Math.min(maxColumns, Number(grid?.columnCount) || maxColumns);
  let column = count, letters = '';
  while (column > 0) { column--; letters = String.fromCharCode(65 + column % 26) + letters; column = Math.floor(column / 26); }
  const rows = Math.max(1, Number(grid?.rowCount) || 1000);
  return `${quote(title)}!A1:${letters}${rows}`;
}

async function getValues(sheets, spreadsheetId, range, valueRenderOption = 'FORMATTED_VALUE') {
  const response = await sheets.spreadsheets.values.get({ spreadsheetId, range, valueRenderOption }, { timeout: 10000 });
  return response.data.values || [];
}

export async function readCheckInSources({ sheets, race }) {
  if (!race?.id || !race.raceSheetId || !race.rawTab || !race.heatAssignmentTab) {
    fail(503, 'RACE_NOT_CONFIGURED', 'Race source tabs are not configured in the canonical registry.');
  }
  const metadata = (await sheets.spreadsheets.get({
    spreadsheetId: race.raceSheetId,
    fields: 'sheets(properties(sheetId,title,gridProperties),protectedRanges)',
  }, { timeout: 10000 })).data;
  const tabs = metadata.sheets || [];
  for (const required of [race.rawTab, race.heatAssignmentTab, CHECK_IN_TAB]) {
    if (!tabs.some((sheet) => sheet.properties.title === required)) fail(503, 'SCHEMA_ERROR', `Required worksheet is missing: ${required}.`);
  }
  const ranges = [[race.rawTab, 52], [race.heatAssignmentTab, 52], [CHECK_IN_TAB, 11]]
    .map(([tab, maxColumns]) => boundedRange(tabs, tab, maxColumns));
  const hasKeys = tabs.some((sheet) => sheet.properties.title === CHECK_IN_KEYS_TAB);
  if (hasKeys) ranges.push(boundedRange(tabs, CHECK_IN_KEYS_TAB, 12));
  // Formula rendering is request-wide, so two batch reads preserve both authoritative I values and formula validation.
  const formatted = sheets.spreadsheets.values.batchGet
    ? sheets.spreadsheets.values.batchGet({ spreadsheetId: race.raceSheetId, ranges, valueRenderOption: 'FORMATTED_VALUE' }, { timeout: 10000 })
      .then((result) => (result.data.valueRanges || []).map((entry) => entry.values || []))
    : Promise.all(ranges.map((range) => getValues(sheets, race.raceSheetId, range)));
  const [values, formulas] = await Promise.all([formatted,
    getValues(sheets, race.raceSheetId, boundedRange(tabs, CHECK_IN_TAB, 11), 'FORMULA')]);
  const [raw = [], assignments = [], checkIn = [], keys = []] = values;
  return { raw, assignments, checkIn, formulas, keys, tabs };
}

function parseProjection(values) {
  const c = columns(values);
  const expected = ['Manual Check-in', 'First Name', 'Last Name', 'Bib Number', 'Heat Name',
    'Estimated Start Time', 'Email Address', 'Shirt Size', 'Checked In', 'Portal Check-in', 'Check-in Note'];
  const schemaValid = expected.every((header, i) => norm(values[0]?.[i]) === norm(header));
  const people = values.slice(1).map((row, offset) => ({
    ...nameParts(row, c), email: norm(cell(row, c.email)), bib: cell(row, c.bib),
    heatName: cell(row, c.heatName), start: cell(row, c.start), shirtSize: cell(row, c.shirtSize),
    manual: yes(row[c.manual]), portal: yes(row[c.portal]), checkedIn: yes(row[c.effective]),
    sheetRow: offset + 2,
    hasIdentity: [c.first, c.last, c.email, c.bib].some((column) => cell(row, column)),
  })).filter((person) => person.hasIdentity || person.manual || person.portal || person.checkedIn);
  return { people, schemaValid };
}

function duplicateValues(people, field) {
  const counts = new Map();
  for (const person of people) if (person[field]) counts.set(person[field], (counts.get(person[field]) || 0) + 1);
  return new Set([...counts].filter(([, count]) => count > 1).map(([value]) => value));
}

export function parseCheckInRoster(race, sources, identityMappings = []) {
  const rawColumns = columns(sources.raw);
  const assignmentColumns = columns(sources.assignments);
  if (rawColumns.email < 0 || (rawColumns.name < 0 && rawColumns.first < 0)) {
    fail(503, 'SCHEMA_ERROR', 'Raw registration sheet needs Name (or First Name) and Email Address headers.');
  }
  if (assignmentColumns.email < 0 || assignmentColumns.first < 0 || assignmentColumns.bib < 0) {
    fail(503, 'SCHEMA_ERROR', 'Heat assignment headers are not supported.');
  }
  // Payment, Registered?, Status?, discount and price never filter a Raw Data athlete.
  const rawPeople = sources.raw.slice(1).flatMap((row, offset) => {
    const names = nameParts(row, rawColumns);
    const email = norm(cell(row, rawColumns.email));
    // Formula-filled empty rows render as empty strings. A nonempty malformed row is still eligible and visible for review.
    if (!row.some((value) => text(value))) return [];
    const person = { ...names, email, rawRow: offset + 2, timestamp: cell(row, rawColumns.timestamp), shirtSize: cell(row, rawColumns.shirtSize),
      emergencyContact: { name: cell(row, rawColumns.emergencyName), phone: cell(row, rawColumns.emergencyPhone) } };
    return [{ ...person, registrationFingerprint: registrationFingerprint(person) }];
  });
  const assigned = sources.assignments.slice(1).map((row, offset) => ({
    ...nameParts(row, assignmentColumns), email: norm(cell(row, assignmentColumns.email)),
    bib: cell(row, assignmentColumns.bib), heatNumber: cell(row, assignmentColumns.heatNumber),
    heatName: cell(row, assignmentColumns.heatName), start: cell(row, assignmentColumns.start),
    division: cell(row, assignmentColumns.division), shirtSize: cell(row, assignmentColumns.shirtSize), assignmentRow: offset + 2,
    emergencyContact: assignmentColumns.emergencyName >= 0 && assignmentColumns.emergencyPhone >= 0
      ? { name: cell(row, assignmentColumns.emergencyName), phone: cell(row, assignmentColumns.emergencyPhone) } : undefined,
    sourceRow: Number(cell(row, assignmentColumns.sourceRow)), timestamp: cell(row, assignmentColumns.timestamp),
  })).filter((person) => person.first || person.email || person.bib);
  const duplicateEmails = duplicateValues(rawPeople, 'email');
  const duplicateRegistrations = duplicateValues(rawPeople, 'registrationFingerprint');
  const duplicateAssignments = duplicateValues(assigned, 'email');
  const duplicateBibs = duplicateValues(assigned, 'bib');
  const projection = parseProjection(sources.checkIn);
  const projectionDuplicates = duplicateValues(projection.people, 'email');
  const reviewedKeys = parsedKeys(sources, race.id);
  const participants = rawPeople.map((raw) => {
    const issues = [];
    if (!emailValid(raw.email)) issues.push('Missing or invalid individual email');
    const persistedMapping = reviewedKeys.find((key) => key.registrationFingerprint === raw.registrationFingerprint);
    const proposedMapping = identityMappings.find((mapping) => mapping.registrationFingerprint === raw.registrationFingerprint);
    const reviewed = persistedMapping || proposedMapping;
    const reviewedUnassigned = persistedMapping ? !persistedMapping.assignmentSignature
      : proposedMapping?.assignmentRow === null && proposedMapping?.checkInRow === null;
    const sourceAssignments = assigned.filter((person) => person.sourceRow === raw.rawRow);
    const unassignedBindingValid = !reviewedUnassigned || sourceAssignments.length === 0;
    const individuallyMapped = Boolean(reviewed && !duplicateRegistrations.has(raw.registrationFingerprint) && unassignedBindingValid);
    if (reviewedUnassigned && !unassignedBindingValid) issues.push('Reviewed unassigned registration has a conflicting source assignment; reconcile its individual identity');
    if (duplicateEmails.has(raw.email) && !individuallyMapped) issues.push('Duplicate registration email; resolve individual identities');
    if (duplicateAssignments.has(raw.email) && !individuallyMapped) issues.push('Duplicate heat assignment email');
    if (duplicateRegistrations.has(raw.registrationFingerprint)) issues.push('Identical registration identity and timestamp; immutable registration IDs are required');
    const matches = assigned.filter((person) => person.email && person.email === raw.email);
    const reviewedMatches = matches.filter((person) => persistedMapping
      ? assignmentSignature(person) === persistedMapping.assignmentSignature
      : proposedMapping && person.assignmentRow === Number(proposedMapping.assignmentRow) && person.sourceRow === raw.rawRow);
    const uniqueEmailAssignment = !duplicateEmails.has(raw.email) && matches.length === 1
      && (!matches[0].sourceRow || matches[0].sourceRow === raw.rawRow) ? matches[0] : null;
    const assignedPerson = individuallyMapped ? (!reviewedUnassigned && reviewedMatches.length === 1 ? reviewedMatches[0] : null) : uniqueEmailAssignment;
    if (individuallyMapped && !reviewedUnassigned && reviewedMatches.length !== 1) issues.push('Reviewed individual assignment mapping no longer resolves uniquely');
    if (assignedPerson && norm(`${raw.first} ${raw.last}`) !== norm(`${assignedPerson.first} ${assignedPerson.last}`)) {
      if (!individuallyMapped) issues.push('Registration and heat assignment names disagree');
      else if (reviewed.identityConfirmed !== true) issues.push('Guest identity is unconfirmed; confirm individual name at check-in');
    }
    const person = { ...raw, ...assignedPerson, emergencyContact: assignedPerson?.emergencyContact || raw.emergencyContact,
      registrationEmergencyContact: raw.emergencyContact };
    if (reviewed && reviewed.identityConfirmed !== true) {
      // Preserve the registered placeholder rather than presenting an unverified assigned name as confirmed.
      person.first = raw.first; person.last = raw.last;
      if (!issues.some((issue) => /Guest identity/.test(issue))) issues.push('Individual identity is unconfirmed; confirm name at check-in');
    }
    if (!person.first) issues.push('Missing athlete name');
    if (!person.bib || !person.heatNumber || !person.heatName || !person.start) issues.push('Missing bib, heat or start assignment');
    if (person.bib && duplicateBibs.has(person.bib)) issues.push('Duplicate assigned bib');
    if (projectionDuplicates.has(raw.email) && !individuallyMapped) issues.push('Duplicate check-in sheet email');
    const projected = projection.people.filter((entry) => entry.email && entry.email === raw.email);
    const match = individuallyMapped
      ? projection.people.find((entry) => entry.sheetRow === Number(reviewed.sheetRow || reviewed.checkInRow) && entry.email === raw.email) || null
      : projected.length === 1 ? projected[0] : null;
    const invalidKey = !emailValid(raw.email) || duplicateRegistrations.has(raw.registrationFingerprint)
      || !unassignedBindingValid || (duplicateEmails.has(raw.email) && !individuallyMapped);
    return {
      ...person, registrationName: `${raw.first} ${raw.last}`.trim(), registrationTimestamp: raw.timestamp,
      assignmentTimestamp: assignedPerson?.timestamp || '', registrationFingerprint: raw.registrationFingerprint,
      assignmentSignature: assignedPerson ? assignmentSignature(assignedPerson) : '',
      identityConfirmed: reviewed ? reviewed.identityConfirmed === true : true,
      participantKey: invalidKey ? `${race.id}:unresolved:${hash(raw).slice(0, 24)}`
        : persistedMapping?.participantKey || (individuallyMapped && duplicateEmails.has(raw.email)
          ? `${race.id}:registration:${raw.registrationFingerprint.slice(0, 32)}` : keyed(race.id, raw.email)),
      startTime: person.start || '', checkedIn: match?.checkedIn || false,
      manual: match?.manual || false, portal: match?.portal || false, sheetRow: match?.sheetRow || null,
      projected: match, invalidKey, issues,
    };
  });
  return { participants, projection, assigned };
}

function parsedKeys(sources, raceId) {
  if (!KEY_HEADERS.every((header, i) => sources.keys[0]?.[i] === header)) return [];
  return sources.keys.slice(1).filter((row) => row[0]).map((row) => {
    let expectedIdentity, assignmentDetails;
    try { expectedIdentity = JSON.parse(row[4]); } catch { expectedIdentity = null; }
    try { assignmentDetails = JSON.parse(row[8]); } catch { assignmentDetails = null; }
    return { participantKey: text(row[0]), raceId: text(row[1]), email: norm(row[2]), sheetRow: Number(row[3]), expectedIdentity,
      registrationFingerprint: text(row[5]), assignmentSignature: text(row[6]), identityConfirmed: yes(row[7]), assignmentDetails,
      registrationName: text(row[9]), registrationTimestamp: text(row[10]), assignmentTimestamp: text(row[11]) };
  }).filter((key) => key.raceId === raceId);
}

function formulaValid(sources, row) {
  const formula = text(sources.formulas[row - 1]?.[8]).replaceAll('$', '').replaceAll(' ', '').toUpperCase();
  return formula === `=OR(A${row},J${row})`;
}

function mappingIntegrity(sources, race, roster) {
  const issues = [];
  const keys = parsedKeys(sources, race.id);
  if (!roster.projection.schemaValid) issues.push('Unsupported Check-in Morning headers; mutations are disabled.');
  if (!keys.length) issues.push('Stable keyed check-in rows have not been initialized and reviewed.');
  const duplicateKeys = duplicateValues(keys, 'participantKey');
  const duplicateRows = duplicateValues(keys, 'sheetRow');
  if (duplicateKeys.size || duplicateRows.size) issues.push('Key mapping contains duplicate identities or sheet rows.');
  const actualRows = new Map(roster.projection.people.map((person) => [person.sheetRow, person]));
  for (const key of keys) {
    const actual = actualRows.get(key.sheetRow);
    if (!actual || !key.expectedIdentity || hash(identity(actual)) !== hash(key.expectedIdentity)
      || actual.email !== key.email || !key.participantKey.startsWith(`${race.id}:`)) {
      issues.push(`Check-in row integrity changed at row ${key.sheetRow}; reconciliation is required.`);
    }
    if (!formulaValid(sources, key.sheetRow)) issues.push(`Effective check-in formula is invalid at row ${key.sheetRow}.`);
    // B:H must be plain materialized values; a remaining SORT/FILTER can move input flags.
    if ((sources.formulas[key.sheetRow - 1] || []).slice(1, 8).some((value) => text(value).startsWith('='))) {
      issues.push(`Moving identity formula remains at row ${key.sheetRow}.`);
    }
  }
  for (const actual of roster.projection.people) {
    if (!keys.some((key) => key.sheetRow === actual.sheetRow)) issues.push(`Unmapped check-in row ${actual.sheetRow}; reconciliation is required.`);
    if (actual.checkedIn !== (actual.manual || actual.portal)) issues.push(`Effective status disagrees with manual/portal inputs at row ${actual.sheetRow}.`);
  }
  return { keys, issues: [...new Set(issues)] };
}

async function buildState(options) {
  const sources = await readCheckInSources(options);
  return buildStateFromSources({ ...options, sources });
}

// Reuse the authoritative post-write Sheets snapshot when only coordinator records changed.
async function buildStateFromSources({ race, runtime, now, sources }) {
  const roster = parseCheckInRoster(race, sources);
  const integrity = mappingIntegrity(sources, race, roster);
  const [waivers, audits, operations] = runtime ? await Promise.all([runtime.list('waivers'), runtime.list('check-in-state'), runtime.list('operations')]) : [[], [], []];
  const waiverMap = new Map(waivers.map(({ key, value }) => [key, value]));
  const auditMap = new Map(audits.map(({ key, value }) => [key, value]));
  const warnings = [...integrity.issues];
  if (!staffCheckInRace(race.id)) warnings.push('Staff check-in pilot is not enabled for this race.');
  if (!runtime) warnings.push('Durable check-in coordinator is not configured; read-only mode.');
  if (!checkInWritesEnabled()) warnings.push('Check-in writes are disabled by deployment configuration.');
  const sourceProtectionConfigured = emailValid(norm(process.env.CHECK_IN_SHEET_EDITOR_EMAIL));
  if (!sourceProtectionConfigured) warnings.push('Authorized source-row protection editor is not configured.');
  const participants = roster.participants.map((person) => {
    const mapping = integrity.keys.filter((key) => key.participantKey === person.participantKey);
    const waiver = waiverMap.get(person.participantKey);
    const audit = auditMap.get(person.participantKey);
    const issues = [...person.issues];
    const pendingMutation = operations.find(({ value }) => value.status === 'intent' && value.participantKey === person.participantKey);
    if (pendingMutation) {
      issues.push('A previous mutation has an unresolved outcome; refresh and reconcile before acting or sending a pass.');
    }
    if (mapping.length !== 1 || mapping[0].sheetRow !== person.sheetRow) issues.push('Athlete has no verified keyed check-in row');
    const storedDetails = mapping[0]?.assignmentDetails;
    const projectionChanged = person.projected && (fingerprint(person) !== fingerprint(person.projected)
      || !storedDetails || storedDetails.heatNumber !== person.heatNumber || storedDetails.division !== person.division);
    if (projectionChanged) issues.push(person.checkedIn
      ? 'Checked-in details are locked; source details changed. Undo check-in before refreshing details.'
      : 'Registration or assignment changed; refresh this athlete’s keyed row before check-in.');
    const display = person.checkedIn && person.projected ? { ...person, ...person.projected, ...storedDetails } : person;
    const waiverStatus = ['signed', 'required'].includes(waiver?.status) ? waiver.status : 'unknown';
    const emergencyContactMissing = !validEmergencyContact(person.emergencyContact);
    const version = hash([race.id, person.participantKey, identity(person), person.heatNumber, person.division,
      person.projected ? identity(person.projected) : null, storedDetails,
      person.manual, person.portal, person.checkedIn, waiverStatus, waiver?.updatedAt || '', audit?.operationId || '', person.emergencyContact, person.registrationEmergencyContact]);
    return { ...display, startTime: display.start || '', waiverStatus, version, issues, emergencyContactMissing,
      checkedInAt: person.checkedIn && person.portal && !person.manual && audit?.checkedIn
        && audit?.fingerprint === fingerprint(person.projected) ? audit.checkedInAt : null,
      source: person.checkedIn ? (person.manual ? 'manual sheet' : audit?.source || 'legacy / time unavailable') : null,
      detailsLocked: person.checkedIn,
      pendingMutation: pendingMutation ? { operationId: pendingMutation.key, kind: pendingMutation.value.kind,
        desired: pendingMutation.value.desired, createdAt: pendingMutation.value.createdAt } : null,
      registrationChange: projectionChanged && !person.checkedIn && person.identityConfirmed ? {
        from: { name: `${person.projected.first} ${person.projected.last}`.trim(), bib: person.projected.bib,
          heatName: person.projected.heatName, heatNumber: storedDetails?.heatNumber || '', start: person.projected.start,
          division: storedDetails?.division || '', shirtSize: person.projected.shirtSize },
        to: { name: `${person.first} ${person.last}`.trim(), bib: person.bib, heatName: person.heatName,
          heatNumber: person.heatNumber || '', start: person.start, division: person.division || '', shirtSize: person.shirtSize },
      } : null,
    };
  });
  const checkedIn = participants.filter((person) => person.checkedIn).length;
  const missingWaivers = participants.filter((person) => person.waiverStatus !== 'signed').length;
  const missingEmergencyContacts = participants.filter((person) => person.emergencyContactMissing).length;
  const state = {
    raceId: race.id, raceName: race.name, checkInOpen: Boolean(race.checkInEnabled), heatsReleased: Boolean(race.heatsReleased),
    participants, summary: { total: participants.length, checkedIn, remaining: participants.length - checkedIn, missingWaivers, missingEmergencyContacts,
      percent: participants.length ? Math.round(checkedIn / participants.length * 100) : 0 },
    warnings, writeReady: Boolean(runtime && checkInWritesEnabled() && sourceProtectionConfigured && staffCheckInRace(race.id) && !integrity.issues.length),
    lastSync: nowDate(now).toISOString(), snapshotVersion: hash(participants.map((person) => [person.participantKey, person.version])),
  };
  return { state, sources, roster, integrity };
}

function clearReadCache(race) {
  for (const key of readCache.keys()) if (key.startsWith(`${race.id}:${race.raceSheetId}:`)) readCache.delete(key);
}

export async function loadAdminCheckIn(options) {
  // Only admin GET opts into this optimization. Mutations and every mail eligibility read are fresh.
  if (!options.cacheRead) return (await buildState(options)).state;
  const key = `${options.race.id}:${options.race.raceSheetId}:${options.race.checkInEnabled}:${options.race.heatsReleased}`;
  const cached = readCache.get(key);
  if (cached && cached.expires > Date.now()) return structuredClone(await cached.promise);
  const promise = buildState(options).then((loaded) => loaded.state);
  readCache.set(key, { expires: Date.now() + 5000, promise });
  try { return structuredClone(await promise); }
  catch (error) { readCache.delete(key); throw error; }
}

export function publicCheckInState(state) {
  const clean = (person) => {
    const { email, manual, portal, sheetRow, projected, invalidKey, rawRow, assignmentRow, hasIdentity,
      registrationFingerprint, assignmentSignature, timestamp, sourceRow, registrationTimestamp, assignmentTimestamp, registrationEmergencyContact, ...safe } = person;
    return safe;
  };
  return { ...state, participants: state.participants.map(clean), ...(state.participant ? { participant: clean(state.participant) } : {}) };
}

function requireWrites(race, runtime) {
  if (!staffCheckInRace(race?.id)) fail(403, 'RACE_DISABLED', 'Staff check-in is not enabled for this race.');
  if (!runtime || !checkInWritesEnabled()) fail(503, 'WRITES_DISABLED', 'Check-in writes require the durable coordinator and explicit deployment enablement.');
}

function operationInput(input, kind) {
  if (!input || !/^[a-zA-Z0-9_-]{8,100}$/.test(String(input.operationId || ''))) fail(400, 'INVALID_OPERATION', 'A unique operation ID is required.');
  if (!input.participantKey || !input.expectedVersion) fail(400, 'INVALID_OPERATION', 'Choose an athlete and refresh their current version.');
  if (kind === 'check-in' && typeof input.desiredCheckedIn !== 'boolean') fail(400, 'INVALID_OPERATION', 'Provide the desired check-in state.');
  if (kind === 'waiver' && !['signed', 'required'].includes(input.desiredWaiverStatus)) fail(400, 'INVALID_OPERATION', 'Choose signed or required waiver status.');
  if ((kind === 'waiver' || kind === 'emergency-contact' || input.desiredCheckedIn === false) && input.confirmation !== true) fail(400, 'CONFIRMATION_REQUIRED', 'Confirm this athlete’s change explicitly.');
}

function operationSignature(raceId, kind, input) {
  return hash([raceId, kind, input.participantKey, kind === 'emergency-contact' ? cleanEmergencyContact(input.emergencyContact) : kind === 'waiver' ? input.desiredWaiverStatus : input.desiredCheckedIn]);
}

function cleanEmergencyContact(value) { return { name: text(value?.name), phone: text(value?.phone).replace(/\s+/g, ' ').replace(/[\u2010-\u2015\u2212]/g, '-') }; }
function validEmergencyContact(value) {
  const { name, phone } = cleanEmergencyContact(value);
  const digits = phone.replace(/\D/g, '');
  return Boolean(name && name.length <= 120 && !/^(n\/?a|none|unknown|not provided|-+)$/i.test(name)
    && !/[\u0000-\u001f\u007f]/.test(name) && phone.length <= 40 && /^[+\d() .-]+$/.test(phone)
    && digits.length >= 7 && digits.length <= 15);
}

async function emergencyContactRequests({ sheets, race, sources, person, contact }) {
  const c = columns(sources.raw);
  if (c.emergencyName < 0 || c.emergencyPhone < 0) fail(503, 'CONTACT_SCHEMA', 'Emergency contact columns are missing from the registration worksheet.');
  const sheetId = sources.tabs.find((tab) => tab.properties.title === race.rawTab)?.properties.sheetId;
  if (sheetId == null || !person.rawRow || !person.identityConfirmed || person.invalidKey) fail(409, 'IDENTITY_REQUIRED', 'Confirm this athlete’s individual identity before saving a contact.');
  const assignment = columns(sources.assignments);
  const targets = [[sheetId, race.rawTab, person.rawRow, c.emergencyName, contact.name, false], [sheetId, race.rawTab, person.rawRow, c.emergencyPhone, contact.phone, false]];
  if (person.assignmentRow) {
    const assignmentId = sources.tabs.find((tab) => tab.properties.title === race.heatAssignmentTab)?.properties.sheetId;
    if (assignment.emergencyName < 0 || assignment.emergencyPhone < 0 || assignmentId == null) fail(503, 'CONTACT_SCHEMA', 'Emergency contact columns are missing from Heat Assignments.');
    targets.push([assignmentId, race.heatAssignmentTab, person.assignmentRow, assignment.emergencyName, contact.name, true], [assignmentId, race.heatAssignmentTab, person.assignmentRow, assignment.emergencyPhone, contact.phone, true]);
  }
  const letter = (column) => { let result = ''; for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + (n - 1) % 26) + result; return result; };
  const metadata = (await sheets.spreadsheets.get({ spreadsheetId: race.raceSheetId,
    ranges: targets.map(([, title, row, column]) => `${quote(title)}!${letter(column)}${row}`), includeGridData: true,
    fields: 'sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue,dataValidation))))',
  }, { timeout: 10000 })).data;
  const requests = targets.flatMap(([targetId, , row, columnIndex, value, preserveFormula]) => {
    const tab = metadata.sheets?.find((entry) => entry.properties.sheetId === targetId);
    if (!tab) fail(409, 'CONTACT_SOURCE_CHANGED', 'The contact source changed. Refresh and review again.');
    const existing = tab.data?.map((grid) => {
      const r = row - 1 - (grid.startRow || 0), c = columnIndex - (grid.startColumn || 0);
      return r >= 0 && c >= 0 ? grid.rowData?.[r]?.values?.[c] : undefined;
    }).find(Boolean);
    if (existing?.userEnteredValue?.formulaValue) {
      if (preserveFormula) return [];
      fail(409, 'CONTACT_FORMULA', 'The registration contact cell contains a formula. Review the source before editing.');
    }
    if (existing?.dataValidation) fail(409, 'CONTACT_VALIDATION', 'The source contact cell has validation. Review the worksheet before editing.');
    return [{ updateCells: { start: { sheetId: targetId, rowIndex: row - 1, columnIndex },
      rows: [{ values: [{ userEnteredValue: { stringValue: value } }] }], fields: 'userEnteredValue' } }];
  });
  // Explicit string cells preserve + prefixes and leading zeros without executing formulas.
  // Preserve assignment formulas; synchronize blank/manually entered assignment contact cells too.
  return requests;
}

async function finishResult(options, participantKey, extra = {}, verifiedSources) {
  const state = verifiedSources
    ? (await buildStateFromSources({ ...options, sources: verifiedSources })).state
    : await loadAdminCheckIn(options);
  return { ...state, participant: state.participants.find((person) => person.participantKey === participantKey), ...extra };
}

export async function mutateAdminCheckIn(options) {
  return mutateState(options, 'check-in');
}

export async function mutateAdminCheckInWaiver(options) {
  return mutateState(options, 'waiver');
}

export async function saveAdminEmergencyContact(options) {
  if (typeof options.input?.emergencyContact?.name !== 'string' || typeof options.input?.emergencyContact?.phone !== 'string' || !validEmergencyContact(options.input?.emergencyContact)) fail(400, 'INVALID_CONTACT', 'Enter an emergency contact name and a phone number with 7–15 digits, including the country code when needed.');
  return mutateState(options, 'emergency-contact');
}

async function mutateState({ sheets, race, runtime, input, now }, kind) {
  requireWrites(race, runtime);
  clearReadCache(race);
  operationInput(input, kind);
  const options = { sheets, race, runtime, now };
  const signature = operationSignature(race.id, kind, input);
  const previousOperation = await runtime.get('operations', input.operationId);
  if (previousOperation && previousOperation.signature !== signature) fail(409, 'OPERATION_REUSED', 'Operation ID belongs to another action.');
  const pendingOther = (await runtime.list('operations')).find(({ key, value }) => value.status === 'intent'
    && value.participantKey === input.participantKey && key !== input.operationId);
  if (pendingOther) fail(409, 'OUTCOME_UNKNOWN', 'An earlier mutation for this athlete has an unresolved outcome. Reconcile it before starting another operation.');
  const loaded = await buildState(options);
  if (!loaded.state.writeReady) fail(409, 'ROW_INTEGRITY', loaded.integrity.issues.join(' ') || 'Check-in is read-only.');
  const person = loaded.state.participants.find((candidate) => candidate.participantKey === input.participantKey);
  if (!person) fail(404, 'ATHLETE_NOT_FOUND', 'Athlete does not belong to this race.');
  if (previousOperation?.status === 'complete') return finishResult(options, person.participantKey, { idempotent: true });
  const contactHash = (person) => hash([cleanEmergencyContact(person.emergencyContact), cleanEmergencyContact(person.registrationEmergencyContact)]);
  const desired = kind === 'emergency-contact' ? hash([cleanEmergencyContact(input.emergencyContact), cleanEmergencyContact(input.emergencyContact)]) : kind === 'waiver' ? input.desiredWaiverStatus : input.desiredCheckedIn;
  const current = kind === 'emergency-contact' ? contactHash(person) : kind === 'waiver' ? person.waiverStatus : person.checkedIn;
  if (previousOperation?.status === 'intent') {
    // A crash may occur after Sheets accepts the request, before the coordinator stores completion.
    if (current === desired) {
      await runtime.set('operations', input.operationId, { ...previousOperation, status: 'complete', outcome: 'recovered by authoritative readback' });
      return finishResult(options, person.participantKey, { recovered: true, idempotent: true });
    }
    fail(409, 'OUTCOME_UNKNOWN', 'A previous write has an unresolved outcome. Refresh and reconcile before using a new operation.');
  }
  if (input.expectedVersion !== person.version) fail(409, 'STALE_VERSION', 'This athlete changed. Refresh before confirming again.');
  if (kind === 'check-in' && !race.checkInEnabled) fail(409, 'CHECK_IN_CLOSED', 'Staff check-in is currently closed.');
  if (current === desired) return finishResult(options, person.participantKey, { idempotent: true });
  if (kind === 'check-in' && desired && person.waiverStatus !== 'signed') fail(409, 'WAIVER_REQUIRED', 'Confirm physical waiver receipt before check-in.');
  if (kind === 'check-in' && desired && person.issues.length) fail(409, 'ATHLETE_INVALID', person.issues.join(' '));
  if (kind === 'check-in' && desired && person.emergencyContactMissing) fail(409, 'EMERGENCY_CONTACT_REQUIRED', 'Save an emergency contact name and phone number before check-in. Ask the athlete to write the contact on the back of their bib.');
  if (kind === 'waiver' && desired === 'required' && person.checkedIn) fail(409, 'UNDO_REQUIRED', 'Reverse check-in before marking a waiver required.');
  const contactRequests = kind === 'emergency-contact'
    ? await emergencyContactRequests({ sheets, race, sources: loaded.sources, person, contact: cleanEmergencyContact(input.emergencyContact) }) : null;
  const timestamp = nowDate(now).toISOString();
  const intent = { signature, raceId: race.id, participantKey: person.participantKey, kind,
    previous: current, desired, status: 'intent', createdAt: timestamp, source: 'shared admin', operationId: input.operationId };
  await runtime.set('operations', input.operationId, intent);
  if (kind === 'emergency-contact') {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: race.raceSheetId, requestBody: { requests: contactRequests } }, { timeout: 10000 });
  } else if (kind === 'waiver') {
    await runtime.set('waivers', person.participantKey, { status: desired, updatedAt: timestamp,
      source: desired === 'signed' ? 'physical receipt confirmed by staff' : 'staff marked required', operationId: input.operationId });
  } else {
    const row = person.sheetRow;
    const sheetId = loaded.sources.tabs.find((tab) => tab.properties.title === CHECK_IN_TAB).properties.sheetId;
    const updates = (desired ? [9] : [0, 9]).map((columnIndex) => ({ updateCells: {
      start: { sheetId, rowIndex: row - 1, columnIndex },
      rows: [{ values: [{ userEnteredValue: { boolValue: desired } }] }], fields: 'userEnteredValue',
    } }));
    // Source-detail locks and checkbox changes share one atomic Sheets batch. Undo releases only this athlete's locks.
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: race.raceSheetId,
      requestBody: { requests: [...sourceLockRequests(loaded.sources, race, person, desired), ...updates] } }, { timeout: 10000 });
  }
  const verified = await buildState(options);
  const actual = verified.state.participants.find((candidate) => candidate.participantKey === person.participantKey);
  if (!verified.state.writeReady || !actual || (kind === 'emergency-contact' ? contactHash(actual) : kind === 'waiver' ? actual.waiverStatus : actual.checkedIn) !== desired) {
    fail(409, 'READBACK_FAILED', 'The write outcome could not be verified. Refresh and reconcile before retrying.');
  }
  if (kind === 'check-in') {
    await runtime.set('check-in-state', person.participantKey, {
      checkedIn: desired, checkedInAt: desired ? timestamp : null, source: 'shared admin',
      fingerprint: fingerprint(actual.projected), operationId: input.operationId,
    });
  }
  await runtime.set('operations', input.operationId, { ...intent, status: 'complete', completedAt: timestamp });
  return finishResult(options, person.participantKey, {}, verified.sources);
}

function initializationPlan(race, sources, identityMappings = []) {
  const roster = parseCheckInRoster(race, sources, identityMappings);
  const blockers = [];
  if (sources.keys.length && !KEY_HEADERS.every((header, i) => sources.keys[0]?.[i] === header)) {
    blockers.push('An existing Check-in Keys worksheet has incompatible headers. Review an explicit schema migration; do not overwrite existing mapping records.');
  }
  if (!roster.projection.schemaValid) blockers.push('Check-in Morning headers must match the reviewed Miami schema.');
  for (const person of roster.participants) {
    if (person.invalidKey || person.issues.some((issue) => /duplicate|disagree|missing athlete name/i.test(issue))) {
      blockers.push(`${person.first} ${person.last}: ${person.issues.join('; ')}`);
    }
  }
  const existingEmails = duplicateValues(roster.projection.people, 'email');
  if ([...existingEmails].some((email) => roster.projection.people.filter((person) => person.email === email)
    .some((person) => !roster.participants.some((candidate) => !candidate.invalidKey && candidate.sheetRow === person.sheetRow)))) {
    blockers.push('Existing check-in rows have duplicate emails without fully reviewed individual mappings.');
  }
  const people = roster.projection.people.map((person) => {
    const eligible = roster.participants.find((candidate) => candidate.sheetRow === person.sheetRow && !candidate.invalidKey);
    return { ...person, participantKey: eligible?.participantKey || keyed(race.id, person.email),
      registrationFingerprint: eligible?.registrationFingerprint || '', assignmentSignature: eligible?.assignmentSignature || '',
      identityConfirmed: eligible?.identityConfirmed ?? false,
      assignmentDetails: { heatNumber: eligible?.heatNumber || '', division: eligible?.division || '' },
      registrationName: eligible?.registrationName || '', registrationTimestamp: eligible?.registrationTimestamp || '',
      assignmentTimestamp: eligible?.assignmentTimestamp || '',
      rawRow: eligible?.rawRow, assignmentRow: eligible?.assignmentRow };
  });
  for (const person of people) {
    if (!emailValid(person.email)) blockers.push(`Check-in row ${person.sheetRow} has no valid individual email.`);
    if (person.checkedIn !== (person.manual || person.portal) || !formulaValid(sources, person.sheetRow)) {
      blockers.push(`Check-in row ${person.sheetRow} has an invalid effective-status formula.`);
    }
    const eligible = roster.participants.find((candidate) => candidate.sheetRow === person.sheetRow && !candidate.invalidKey);
    if (eligible && eligible.identityConfirmed && fingerprint(eligible) !== fingerprint(person)) blockers.push(`Registration/assignment and check-in details disagree at row ${person.sheetRow}.`);
  }
  let nextRow = Math.max(1, sources.checkIn.length, ...people.map((person) => person.sheetRow)) + 1;
  for (const person of roster.participants) {
    if (!people.some((candidate) => candidate.participantKey === person.participantKey)) people.push({ ...person, sheetRow: nextRow++ });
  }
  const projection = people.map((person) => ({ participantKey: person.participantKey, email: person.email,
    sheetRow: person.sheetRow, identity: identity(person), manual: Boolean(person.manual), portal: Boolean(person.portal),
    registrationFingerprint: person.registrationFingerprint, assignmentSignature: person.assignmentSignature,
    identityConfirmed: person.identityConfirmed,
    assignmentDetails: person.assignmentDetails || { heatNumber: person.heatNumber || '', division: person.division || '' },
    registrationName: person.registrationName || '', registrationTimestamp: person.registrationTimestamp || '', assignmentTimestamp: person.assignmentTimestamp || '',
    rawRow: person.rawRow, assignmentRow: person.assignmentRow }));
  return {
    raceId: race.id, planVersion: hash([race.id, sources.raw, sources.assignments, sources.checkIn, sources.formulas, sources.keys, identityMappings]),
    totalEligible: roster.participants.length, totalProjection: projection.length,
    unassigned: roster.participants.filter((person) => person.issues.some((issue) => /missing bib/i.test(issue))).length,
    blockers: [...new Set(blockers)], projection,
    identityReview: roster.participants.filter((person) => person.invalidKey || person.identityConfirmed === false).map((person) => ({
      rawRow: person.rawRow, first: person.first, last: person.last, registrationFingerprint: person.registrationFingerprint,
      assignmentRow: person.assignmentRow || null, checkInRow: person.sheetRow, issues: person.issues,
    })),
    changes: 'Materialize Check-in Morning B:H into fixed keyed rows; preserve A/J inputs and I/K formulas; protect B:H and key mapping. No Raw Data values are changed.',
  };
}

/** Idempotent reviewed migration. GET/dry-run never writes; apply requires a fresh plan hash. */
export async function initializeCheckInRows({ sheets, race, runtime, input = {}, now }) {
  if (!staffCheckInRace(race?.id)) fail(403, 'RACE_DISABLED', 'The migration is limited to the reviewed Miami pilot.');
  const sources = await readCheckInSources({ sheets, race });
  const plan = initializationPlan(race, sources, Array.isArray(input.identityMappings) ? input.identityMappings : []);
  plan.backupName = `Check-in Backup ${race.id} ${plan.planVersion.slice(0, 12)}`;
  const review = { ...plan, projection: plan.projection.map(({ email, identity: projected, ...person }) => ({ ...person,
    identity: projected.map((value, i) => i === 5 ? '[email withheld]' : value) })), dryRun: input.apply !== true };
  if (input.apply !== true) return review;
  requireWrites(race, runtime);
  clearReadCache(race);
  const priorMigration = await runtime.get('migration', 'initialization');
  const existingKeys = parsedKeys(sources, race.id);
  const recoverPrevious = priorMigration?.status === 'intent' && priorMigration.planVersion === input.expectedPlanVersion && existingKeys.length;
  if (input.confirmation !== true || (input.expectedPlanVersion !== plan.planVersion && !recoverPrevious)) fail(409, 'PLAN_REVIEW_REQUIRED', 'Review a fresh migration dry-run and explicitly confirm its plan version.');
  if (plan.blockers.length) fail(409, 'MIGRATION_BLOCKED', plan.blockers.join(' '));
  if (existingKeys.length) {
    const integrity = mappingIntegrity(sources, race, parseCheckInRoster(race, sources));
    if (integrity.issues.length) fail(409, 'ROW_INTEGRITY', integrity.issues.join(' '));
    const hasNewIdentities = plan.projection.some((person) => !existingKeys.some((key) => key.participantKey === person.participantKey));
    if (priorMigration?.status === 'intent' && priorMigration.backupName && sources.tabs.some((tab) => tab.properties.title === priorMigration.backupName)) {
      await runtime.set('migration', 'initialization', { ...priorMigration, status: 'complete', recoveredAt: nowDate(now).toISOString() });
      return { ...review, dryRun: false, alreadyInitialized: true, recovered: true,
        backupName: priorMigration.backupName, backupSheetId: priorMigration.backupSheetId };
    }
    if (!hasNewIdentities) return { ...review, dryRun: false, alreadyInitialized: true,
      backupName: priorMigration?.backupName || null, backupSheetId: priorMigration?.backupSheetId ?? null };
  }
  const editor = norm(process.env.CHECK_IN_SHEET_EDITOR_EMAIL);
  if (!emailValid(editor)) fail(503, 'PROTECTION_NOT_CONFIGURED', 'Configure the authorized service-account sheet editor before applying protected stable rows.');
  const checkInTab = sources.tabs.find((tab) => tab.properties.title === CHECK_IN_TAB);
  const keyTab = sources.tabs.find((tab) => tab.properties.title === CHECK_IN_KEYS_TAB);
  if (priorMigration?.status === 'intent') fail(409, 'MIGRATION_OUTCOME_UNKNOWN', 'A prior migration outcome needs reconciliation before another backup or migration can run.');
  const backupSheetId = Math.max(0, ...sources.tabs.map((tab) => tab.properties.sheetId)) + 1;
  const keySheetId = keyTab?.properties.sheetId ?? backupSheetId + 1;
  const requests = [
    { duplicateSheet: { sourceSheetId: checkInTab.properties.sheetId, newSheetId: backupSheetId, newSheetName: plan.backupName } },
    // A duplicate containing SORT/FILTER/OR formulas would change with the live roster. Freeze the captured
    // displayed identity/status values before changing the operational projection, in this same atomic batch.
    { updateCells: { range: { sheetId: backupSheetId, startRowIndex: 0, endRowIndex: Math.max(1, sources.checkIn.length), startColumnIndex: 0, endColumnIndex: 11 },
      rows: frozenBackupRows(sources.checkIn), fields: 'userEnteredValue' } },
  ];
  if (!keyTab) requests.push({ addSheet: { properties: { title: CHECK_IN_KEYS_TAB, sheetId: keySheetId, gridProperties: { rowCount: Math.max(plan.projection.length + 1, 100), columnCount: 12 } } } });
  const endRow = Math.max(2, ...plan.projection.map((person) => person.sheetRow));
  if (endRow > (checkInTab.properties.gridProperties?.rowCount || 1000)) {
    requests.push({ appendDimension: { sheetId: checkInTab.properties.sheetId, dimension: 'ROWS', length: endRow - checkInTab.properties.gridProperties.rowCount } });
  }
  const materialized = new Map(plan.projection.map((person) => [person.sheetRow, person.identity]));
  requests.push({ updateCells: {
    range: { sheetId: checkInTab.properties.sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 1, endColumnIndex: 8 },
    rows: Array.from({ length: endRow - 1 }, (_, offset) => ({ values: (materialized.get(offset + 2) || Array(7).fill('')).map((stringValue) => ({ userEnteredValue: { stringValue } })) })),
    fields: 'userEnteredValue',
  } });
  const keyValues = [KEY_HEADERS, ...plan.projection.map((person) => [person.participantKey, race.id, person.email, String(person.sheetRow), JSON.stringify(person.identity),
    person.registrationFingerprint || '', person.assignmentSignature || '', String(person.identityConfirmed === true), JSON.stringify(person.assignmentDetails),
    person.registrationName, person.registrationTimestamp, person.assignmentTimestamp])];
  if (keyTab && keyValues.length > keyTab.properties.gridProperties.rowCount) {
    requests.push({ appendDimension: { sheetId: keySheetId, dimension: 'ROWS', length: keyValues.length - keyTab.properties.gridProperties.rowCount } });
  }
  requests.push({ updateCells: { start: { sheetId: keySheetId, rowIndex: 0, columnIndex: 0 },
    rows: keyValues.map((row) => ({ values: row.map((stringValue) => ({ userEnteredValue: { stringValue } })) })), fields: 'userEnteredValue' } });
  for (const person of plan.projection) {
    if (!formulaValid(sources, person.sheetRow)) {
      requests.push({ updateCells: { start: { sheetId: checkInTab.properties.sheetId, rowIndex: person.sheetRow - 1, columnIndex: 8 },
        rows: [{ values: [{ userEnteredValue: { formulaValue: `=OR($A${person.sheetRow},$J${person.sheetRow})` } }] }], fields: 'userEnteredValue' } });
      requests.push({ updateCells: { start: { sheetId: checkInTab.properties.sheetId, rowIndex: person.sheetRow - 1, columnIndex: 10 },
        rows: [{ values: [{ userEnteredValue: { formulaValue: `=IF($B${person.sheetRow}="","",IF($I${person.sheetRow},"Checked in",""))` } }] }], fields: 'userEnteredValue' } });
    }
  }
  const protection = (range, description) => ({ addProtectedRange: { protectedRange: { range, description, warningOnly: false, editors: { users: [editor] } } } });
  const protectOnce = (range, description) => {
    const existing = sources.tabs.flatMap((tab) => tab.protectedRanges || []).some((entry) => entry.description === description
      && entry.range?.sheetId === range.sheetId
      && ['startRowIndex', 'endRowIndex', 'startColumnIndex', 'endColumnIndex'].every((key) => entry.range[key] === range[key]));
    if (!existing) requests.push(protection(range, description));
  };
  protectOnce({ sheetId: checkInTab.properties.sheetId, startColumnIndex: 1, endColumnIndex: 8 }, `Urban Iron stable check-in identities ${race.id}`);
  protectOnce({ sheetId: keySheetId }, `Urban Iron check-in key mapping ${race.id}`);
  for (const person of plan.projection.filter((candidate) => candidate.manual || candidate.portal)) {
    // Existing manual check-ins retain their flags and receive the same per-athlete source protection.
    if (person.rawRow && person.assignmentRow) requests.push(...sourceLockRequests(sources, race, person, true));
  }
  await runtime.set('migration', 'initialization', { status: 'intent', planVersion: plan.planVersion, backupName: plan.backupName, backupSheetId, createdAt: nowDate(now).toISOString() });
  try {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: race.raceSheetId, requestBody: { requests } }, { timeout: 10000 });
  } catch (error) {
    // Sheets validates the entire batch before applying any subrequest. Only an
    // explicit INVALID_ARGUMENT response proves no writes occurred; timeouts and
    // other uncertain outcomes keep the durable intent for reconciliation.
    if (error.response?.status === 400 && error.response?.data?.error?.status === 'INVALID_ARGUMENT') {
      await runtime.set('migration-history', `rejected:${plan.planVersion}`, { status: 'rejected', backupName: plan.backupName, rejectedAt: nowDate(now).toISOString(), reason: 'Sheets rejected batch validation before applying any changes' });
      await runtime.set('migration', 'initialization', priorMigration || { status: 'rejected', planVersion: plan.planVersion });
      fail(400, 'MIGRATION_REJECTED', 'Google Sheets rejected the setup update before making changes. Review the source and retry a fresh setup plan.');
    }
    throw error;
  }
  const verified = await buildState({ sheets, race, runtime, now });
  if (verified.integrity.issues.length) fail(409, 'MIGRATION_READBACK_FAILED', 'Stable row initialization needs reconciliation; no check-in writes are enabled.');
  const backupVerified = verified.sources.tabs.some((tab) => tab.properties.sheetId === backupSheetId && tab.properties.title === plan.backupName);
  if (!backupVerified) fail(409, 'BACKUP_READBACK_FAILED', 'The migration backup could not be verified; reconcile before accepting check-ins.');
  await runtime.set('migration', 'initialization', { status: 'complete', planVersion: plan.planVersion, backupName: plan.backupName, backupSheetId, completedAt: nowDate(now).toISOString() });
  await runtime.set('migration-history', plan.planVersion, { status: 'complete', backupName: plan.backupName, backupSheetId, completedAt: nowDate(now).toISOString() });
  return { ...review, dryRun: false, initialized: true, backupSheetId };
}

/** A staff-reviewed baseline is explicit, versioned and conservative about the unnamed guest. */
export async function importCheckInWaivers({ sheets, race, runtime, input = {}, now }) {
  if (!staffCheckInRace(race?.id)) fail(403, 'RACE_DISABLED', 'Waiver import is limited to the reviewed Miami pilot.');
  const approved = waiverImportConfiguration();
  if (!approved || approved.raceId !== race.id) fail(503, 'WAIVER_BASELINE_NOT_CONFIGURED', 'The private approved waiver exception configuration is unavailable for this race.');
  const state = await loadAdminCheckIn({ sheets, race, runtime, now });
  const matches = approved.exceptions.map((name) => ({ name, candidates: state.participants.filter((person) => norm(`${person.first} ${person.last}`) === norm(name) && !person.invalidKey) }));
  const unresolved = matches.filter(({ candidates }) => candidates.length !== 1).map(({ name }) => name);
  const guestKeys = Array.isArray(input.guestParticipantKeys) ? [...new Set(input.guestParticipantKeys.map(String))] : [];
  // The raw registration explicitly labels this second-ticket record; its assigned name is not confirmed.
  // This exact label is an exception identity, never evidence that the assigned name is correct.
  for (const candidate of state.participants.filter((person) => approved.pendingGuestRegistrationNames.some((name) => norm(person.registrationName) === norm(name)) && !person.invalidKey)) {
    if (!guestKeys.includes(candidate.participantKey)) guestKeys.push(candidate.participantKey);
  }
  for (const key of guestKeys) if (!state.participants.some((person) => person.participantKey === key && !person.invalidKey)) unresolved.push('The guest candidate must be a verified eligible race identity');
  // It is unsafe to guess the unnamed guest or mark every other athlete signed while that identity is unresolved.
  if (!guestKeys.length) unresolved.push('An approved pending guest identity requires reconciliation.');
  const requiredKeys = new Set([...matches.flatMap(({ candidates }) => candidates.length === 1 ? [candidates[0].participantKey] : []), ...guestKeys]);
  const planVersion = hash([state.snapshotVersion, [...requiredKeys].sort()]);
  const result = { dryRun: input.apply !== true, raceId: race.id, planVersion,
    required: state.participants.filter((person) => requiredKeys.has(person.participantKey)).map((person) => ({ participantKey: person.participantKey, first: person.first, last: person.last, bib: person.bib })),
    signedCount: state.participants.filter((person) => !requiredKeys.has(person.participantKey) && !person.invalidKey).length,
    unresolved, baselineApproved: false };
  if (input.apply !== true) return result;
  requireWrites(race, runtime);
  clearReadCache(race);
  if (!state.writeReady || unresolved.length || state.participants.some((person) => person.invalidKey)) fail(409, 'WAIVER_IMPORT_BLOCKED', 'Reconcile every waiver exception and stable identity before approving the signed baseline.');
  if (input.confirmation !== true || input.baselineApproved !== true || input.expectedPlanVersion !== planVersion) fail(409, 'BASELINE_REVIEW_REQUIRED', 'Explicitly approve the complete signed baseline and reviewed plan version.');
  const timestamp = nowDate(now).toISOString();
  // Only fill unset records: never overwrite an individually recorded physical receipt/reflag.
  for (const person of state.participants) {
    if (await runtime.get('waivers', person.participantKey)) continue;
    await runtime.set('waivers', person.participantKey, { status: requiredKeys.has(person.participantKey) ? 'required' : 'signed',
      source: 'ops-approved exception baseline', updatedAt: timestamp, planVersion });
  }
  await runtime.set('waiver-imports', planVersion, { status: 'complete', createdAt: timestamp, requiredCount: requiredKeys.size,
    total: state.participants.length, source: 'shared admin', unresolvedGuestCandidateKeys: guestKeys });
  return { ...result, dryRun: false, baselineApproved: true };
}

/** Refresh one unchecked person's materialized details without ever moving another person's A/J flags. */
export async function refreshCheckInDetails({ sheets, race, runtime, input = {}, now }) {
  requireWrites(race, runtime);
  clearReadCache(race);
  if (input.confirmation !== true || !input.participantKey || !input.expectedVersion) fail(400, 'CONFIRMATION_REQUIRED', 'Confirm an athlete and their current version before refreshing details.');
  const loaded = await buildState({ sheets, race, runtime, now });
  if (!loaded.state.writeReady) fail(409, 'ROW_INTEGRITY', 'Resolve keyed row integrity before refreshing details.');
  const person = loaded.state.participants.find((candidate) => candidate.participantKey === input.participantKey);
  if (!person) fail(404, 'ATHLETE_NOT_FOUND', 'Athlete does not belong to this race.');
  if (person.version !== input.expectedVersion) fail(409, 'STALE_VERSION', 'This athlete changed. Refresh and review again.');
  if (person.checkedIn) fail(409, 'DETAILS_LOCKED', 'Reverse check-in before refreshing registration or assignment details.');
  if (!person.identityConfirmed) fail(409, 'IDENTITY_REVIEW_REQUIRED', 'Use reviewed identity reconciliation after confirming the individual’s name in the canonical workbook.');
  if (person.invalidKey || !person.sheetRow) fail(409, 'ATHLETE_INVALID', 'Resolve this athlete’s identity and initialization first.');
  const keyIndex = loaded.sources.keys.findIndex((row) => row[0] === person.participantKey && row[1] === race.id);
  if (keyIndex < 1) fail(409, 'ROW_INTEGRITY', 'The athlete’s key mapping is missing.');
  const canonical = loaded.roster.participants.find((candidate) => candidate.participantKey === person.participantKey);
  if (canonical.issues.some((issue) => /duplicate|disagree|missing athlete name/i.test(issue))) fail(409, 'ATHLETE_INVALID', canonical.issues.join(' '));
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: race.raceSheetId, requestBody: { valueInputOption: 'RAW', data: [
    { range: `${quote(CHECK_IN_TAB)}!B${person.sheetRow}:H${person.sheetRow}`, values: [identity(canonical)] },
    { range: `${quote(CHECK_IN_KEYS_TAB)}!E${keyIndex + 1}:L${keyIndex + 1}`, values: [[JSON.stringify(identity(canonical)), canonical.registrationFingerprint,
      canonical.assignmentSignature, String(canonical.identityConfirmed === true), JSON.stringify({ heatNumber: canonical.heatNumber || '', division: canonical.division || '' }),
      canonical.registrationName, canonical.registrationTimestamp, canonical.assignmentTimestamp]] },
  ] } }, { timeout: 10000 });
  const verified = await buildState({ sheets, race, runtime, now });
  if (!verified.state.writeReady) fail(409, 'READBACK_FAILED', 'Refreshed details could not be verified.');
  await runtime.set('detail-refreshes', `${person.participantKey}:${nowDate(now).toISOString()}`, { source: 'shared admin',
    previousFingerprint: fingerprint(person.projected), newFingerprint: fingerprint(canonical), createdAt: nowDate(now).toISOString() });
  return finishResult({ sheets, race, runtime, now }, person.participantKey);
}

/**
 * Reconcile an explicitly selected, unchecked guest after staff correct both canonical source names.
 * This is an operational review tool, not an athlete editing screen. Stable participantKey and A/J survive.
 */
export async function reconcileCheckInIdentity({ sheets, race, runtime, input = {}, now }) {
  if (!staffCheckInRace(race?.id)) fail(403, 'RACE_DISABLED', 'Identity reconciliation is limited to the reviewed Miami pilot.');
  const sources = await readCheckInSources({ sheets, race });
  const roster = parseCheckInRoster(race, sources);
  const keys = parsedKeys(sources, race.id);
  const key = keys.find((entry) => entry.participantKey === input.participantKey);
  if (!key) fail(404, 'ATHLETE_NOT_FOUND', 'Choose an existing race-scoped stable participant key.');
  const actual = roster.projection.people.find((person) => person.sheetRow === key.sheetRow);
  const rawRow = Number(input.rawRow), assignmentRow = Number(input.assignmentRow);
  const rawColumns = columns(sources.raw);
  const rawValues = Number.isSafeInteger(rawRow) && rawRow >= 2 ? sources.raw[rawRow - 1] : null;
  const assigned = roster.assigned.find((person) => person.assignmentRow === assignmentRow);
  const raw = rawValues ? { ...nameParts(rawValues, rawColumns), email: norm(cell(rawValues, rawColumns.email)),
    timestamp: cell(rawValues, rawColumns.timestamp), rawRow } : null;
  const blockers = [...mappingIntegrity(sources, race, roster).issues];
  if (!actual || actual.checkedIn || actual.manual || actual.portal) blockers.push('Reverse this athlete’s check-in before reconciling identity.');
  if (key.identityConfirmed) blockers.push('This operation is limited to an unconfirmed individual identity.');
  if (!raw || !assigned) blockers.push('Explicitly select the canonical raw registration and assignment rows for review.');
  if (raw && assigned) {
    if (raw.email !== key.email || assigned.email !== key.email) blockers.push('Both source emails must corroborate the existing stable identity.');
    if (!key.registrationTimestamp || !key.assignmentTimestamp
      || raw.timestamp !== key.registrationTimestamp || assigned.timestamp !== key.assignmentTimestamp) {
      blockers.push('Immutable registration and assignment timestamps must corroborate the reviewed original records.');
    }
    if (assigned.sourceRow !== rawRow) blockers.push('The assignment Source Row must corroborate this exact raw registration.');
    const name = norm(`${raw.first} ${raw.last}`);
    if (!raw.first || name !== norm(`${assigned.first} ${assigned.last}`)) blockers.push('Confirm the same individual’s full name in both canonical source records first.');
    if (/\b(guest|unknown|unconfirmed|tbd)\b/.test(name)) blockers.push('Replace the placeholder with the individual’s confirmed name in the canonical workbook.');
    const nextRegistration = registrationFingerprint(raw);
    const nextAssignment = assignmentSignature(assigned);
    if (keys.some((other) => other.participantKey !== key.participantKey
      && (other.registrationFingerprint === nextRegistration || other.assignmentSignature === nextAssignment))) {
      blockers.push('The reviewed identity would collide with another stable registration.');
    }
    if (roster.participants.filter((person) => person.registrationFingerprint === nextRegistration).length !== 1) {
      blockers.push('The selected raw registration does not resolve uniquely; obtain an immutable registration ID.');
    }
  }
  const planVersion = hash([race.id, key, raw, assigned, actual && identity(actual), actual?.manual, actual?.portal, sources.keys]);
  const review = { dryRun: input.apply !== true, raceId: race.id, participantKey: key.participantKey,
    planVersion, rawRow: raw?.rawRow || null, assignmentRow: assigned?.assignmentRow || null,
    from: { name: key.registrationName || 'Unconfirmed individual', bib: actual?.bib || '' },
    to: raw && assigned ? { name: `${raw.first} ${raw.last}`.trim(), bib: assigned.bib, heatNumber: assigned.heatNumber,
      heatName: assigned.heatName, start: assigned.start, division: assigned.division, shirtSize: assigned.shirtSize } : null,
    blockers: [...new Set(blockers)],
    changes: 'Confirm the corrected individual identity against reviewed source records, preserving the immutable participant key and all check-in flags. Raw Data and Heat Assignments are not edited by this operation.' };
  if (input.apply !== true) return review;
  requireWrites(race, runtime);
  clearReadCache(race);
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(String(input.operationId || ''))) fail(400, 'INVALID_OPERATION', 'A unique operation ID is required for reviewed identity reconciliation.');
  const operation = await runtime.get('operations', input.operationId);
  const expectedSignature = hash([race.id, 'identity-reconciliation', key.participantKey, input.expectedPlanVersion]);
  if (operation && operation.signature !== expectedSignature) fail(409, 'OPERATION_REUSED', 'This operation ID belongs to another action.');
  if (operation?.status === 'complete') return finishResult({ sheets, race, runtime, now }, key.participantKey, { idempotent: true });
  const otherPending = (await runtime.list('operations')).find(({ key: operationId, value }) => operationId !== input.operationId
    && value.participantKey === key.participantKey && value.status === 'intent');
  if (otherPending) fail(409, 'OUTCOME_UNKNOWN', 'Reconcile the earlier mutation outcome before changing this identity.');
  if (operation?.status === 'intent') {
    if (key.identityConfirmed && operation.desiredRegistrationFingerprint === key.registrationFingerprint && !actual?.checkedIn) {
      await runtime.set('operations', input.operationId, { ...operation, status: 'complete', recoveredAt: nowDate(now).toISOString() });
      return finishResult({ sheets, race, runtime, now }, key.participantKey, { idempotent: true, recovered: true });
    }
    fail(409, 'OUTCOME_UNKNOWN', 'The earlier identity reconciliation requires authoritative review before retrying.');
  }
  if (input.confirmation !== true || input.expectedPlanVersion !== planVersion) fail(409, 'PLAN_REVIEW_REQUIRED', 'Review a fresh identity reconciliation and explicitly confirm the plan version.');
  if (review.blockers.length) fail(409, 'IDENTITY_RECONCILIATION_BLOCKED', review.blockers.join(' '));
  const canonical = { ...assigned, registrationName: `${raw.first} ${raw.last}`.trim(), registrationTimestamp: raw.timestamp,
    assignmentTimestamp: assigned.timestamp, registrationFingerprint: registrationFingerprint(raw), assignmentSignature: assignmentSignature(assigned) };
  const timestamp = nowDate(now).toISOString();
  const intent = { status: 'intent', signature: expectedSignature, raceId: race.id, participantKey: key.participantKey,
    kind: 'identity-reconciliation', desiredRegistrationFingerprint: canonical.registrationFingerprint,
    createdAt: timestamp, source: 'shared admin', operationId: input.operationId };
  await runtime.set('operations', input.operationId, intent);
  const keyRow = sources.keys.findIndex((row) => row[0] === key.participantKey && row[1] === race.id) + 1;
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: race.raceSheetId, requestBody: { valueInputOption: 'RAW', data: [
    { range: `${quote(CHECK_IN_TAB)}!B${key.sheetRow}:H${key.sheetRow}`, values: [identity(canonical)] },
    { range: `${quote(CHECK_IN_KEYS_TAB)}!E${keyRow}:L${keyRow}`, values: [[JSON.stringify(identity(canonical)),
      canonical.registrationFingerprint, canonical.assignmentSignature, 'true',
      JSON.stringify({ heatNumber: canonical.heatNumber, division: canonical.division }), canonical.registrationName,
      canonical.registrationTimestamp, canonical.assignmentTimestamp]] },
  ] } }, { timeout: 10000 });
  const verified = await buildState({ sheets, race, runtime, now });
  const confirmed = verified.state.participants.find((person) => person.participantKey === key.participantKey);
  if (!verified.state.writeReady || !confirmed || !confirmed.identityConfirmed || confirmed.checkedIn || fingerprint(confirmed) !== fingerprint(canonical)) {
    fail(409, 'READBACK_FAILED', 'The reconciled identity could not be verified; refresh and review before another action.');
  }
  await runtime.set('operations', input.operationId, { ...intent, status: 'complete', completedAt: timestamp });
  return finishResult({ sheets, race, runtime, now }, key.participantKey);
}
