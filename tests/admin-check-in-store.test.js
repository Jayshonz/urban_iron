import assert from 'node:assert/strict';
import test from 'node:test';
import {
  importCheckInWaivers, initializeCheckInRows, loadAdminCheckIn, mutateAdminCheckIn,
  mutateAdminCheckInWaiver, publicCheckInState, reconcileCheckInIdentity, refreshCheckInDetails,
  readCheckInSources, saveAdminEmergencyContact,
} from '../api/admin-check-in-store.js';

const race = { id: 'miami-2026-12-20', name: 'Synthetic Miami fixture', raceSheetId: 'fixture',
  rawTab: 'Raw', heatAssignmentTab: 'Assignments', checkInEnabled: true, heatsReleased: true };
const headers = ['Manual Check-in', 'First Name', 'Last Name', 'Bib Number', 'Heat Name',
  'Estimated Start Time', 'Email Address', 'Shirt Size', 'Checked In', 'Portal Check-in', 'Check-in Note'];

function fixture({ manual = false, portal = false, rawExtra = [], initialized = true, readbackFailure = false, identityFormula = false } = {}) {
  const tables = {
    Raw: [['Name', 'Email Address', 'Timestamp', 'Shirt Size', 'Status?', 'Price', 'Emergency Contact Name', 'Emergency Contact Number'],
      ['Sample Runner', 'runner@example.test', '2026-01-01', 'M', 'Refunded', 0, 'Fixture Contact', '+1 202-555-0199'], ...rawExtra.map(row => Array.from({length:8},(_,i)=>i<6?row[i]??'':row[i]??(i===6?'Fixture Contact':'+1 202-555-0199')))],
    Assignments: [['Heat', 'Start Time', 'Heat Name', 'Bib Number', 'Division', 'First Name', 'Last Name', 'Email', 'Shirt Size'],
      ['1', '7:00 AM', 'Open', '001', 'Open Female', 'Sample', 'Runner', 'runner@example.test', 'M']],
    'Check-in Morning': [headers,
      [manual, identityFormula ? '=SORT(FILTER(Assignments!F2:H501,Assignments!F2:F501<>""))' : 'Sample', 'Runner', '001', 'Open', '7:00 AM', 'runner@example.test', 'M', '=OR($A2,$J2)', portal, '=IF($I2,"Checked in","")']],
  };
  const data = new Map();
  const runtime = {
    async get(namespace, key) { return data.get(`${namespace}:${key}`) ?? null; },
    async set(namespace, key, value) { data.set(`${namespace}:${key}`, structuredClone(value)); },
    async list(namespace) { return [...data].filter(([key]) => key.startsWith(`${namespace}:`)).map(([key, value]) => ({ key: key.slice(namespace.length + 1), value })); },
  };
  const writes = [];
  let metadataReads = 0;
  const assignedSheetIds = new Map(Object.keys(tables).map((title, sheetId) => [title, sheetId]));
  let nextProtectionId = 1;
  const protections = [];
  const tabs = () => Object.keys(tables).map((title) => ({ properties: { title, sheetId: assignedSheetIds.get(title), gridProperties: { rowCount: 1000, columnCount: 52 } },
    protectedRanges: protections.filter((range) => range.range.sheetId === assignedSheetIds.get(title)) }));
  const sheets = { spreadsheets: {
    async get(params = {}) {
      metadataReads += 1;
      if (params.includeGridData) return { data: { sheets: tabs().map(tab => ({...tab,data:(params.ranges || []).flatMap(range => {
        const match=/^'([^']+)'!([A-Z]+)(\d+)$/.exec(range); if (!match || match[1] !== tab.properties.title) return [];
        const column=[...match[2]].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)-1, row=Number(match[3])-1, value=tables[match[1]][row]?.[column];
        return [{startRow:row,startColumn:column,rowData:[{values:[{userEnteredValue:String(value||'').startsWith('=')?{formulaValue:value}:{stringValue:value||''}}]}]}];
      })})) } };
      return { data: { sheets: tabs() } };
    },
    values: {
      async get({ range, valueRenderOption }) {
        const tab = /^'([^']+)'!/.exec(range)?.[1];
        const values = structuredClone(tables[tab] || []);
        if (tab === 'Assignments' && valueRenderOption !== 'FORMULA') for (const row of values.slice(1)) row.forEach((value,i)=>{
          const match=/^=INDEX\(Raw!([A-Z]+):[A-Z]+,(\d+)\)$/.exec(String(value));
          if(match){const column=[...match[1]].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)-1;row[i]=tables.Raw[Number(match[2])-1]?.[column]||'';}
        });
        if (tab === 'Check-in Morning' && valueRenderOption !== 'FORMULA') {
          if (String(values[1]?.[1] || '').startsWith('=SORT(')) {
            const assignment = tables.Assignments[1];
            values[1].splice(1, 7, assignment[5], assignment[6], assignment[3], assignment[2], assignment[1], assignment[7], assignment[8]);
          }
          values.slice(1).forEach((row) => {
            row[8] = readbackFailure ? false : Boolean(row[0] || row[9]);
            row[10] = row[8] ? 'Checked in' : '';
          });
        }
        return { data: { values } };
      },
      async batchUpdate({ requestBody }) {
        writes.push(structuredClone(requestBody));
        for (const item of requestBody.data) {
          const [, tab, letter, rowString] = /^'([^']+)'!([A-Z]+)(\d+)/.exec(item.range);
          const column = [...letter].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0) - 1;
          const row = Number(rowString) - 1;
          tables[tab][row] ||= [];
          item.values[0].forEach((value, offset) => { tables[tab][row][column + offset] = value; });
        }
        return { data: {} };
      },
    },
    async batchUpdate({ requestBody }) {
      const wholeSheet = range => range && ['startRowIndex','endRowIndex','startColumnIndex','endColumnIndex'].every(k=>range[k]===undefined);
      for (const req of requestBody.requests) if (req.addProtectedRange && wholeSheet(req.addProtectedRange.protectedRange.range)
        && protections.some(p=>p.range.sheetId===req.addProtectedRange.protectedRange.range.sheetId && wholeSheet(p.range))) {
        throw Object.assign(new Error('Sheet already has sheet protection'),{response:{status:400,data:{error:{status:'INVALID_ARGUMENT'}}}});
      }
      writes.push(requestBody);
      for (const request of requestBody.requests) {
        if (request.duplicateSheet) {
          const original = tabs().find((entry) => entry.properties.sheetId === request.duplicateSheet.sourceSheetId).properties.title;
          tables[request.duplicateSheet.newSheetName] = structuredClone(tables[original]);
          assignedSheetIds.set(request.duplicateSheet.newSheetName, request.duplicateSheet.newSheetId);
        }
        if (request.addSheet) {
          tables[request.addSheet.properties.title] = [];
          assignedSheetIds.set(request.addSheet.properties.title, request.addSheet.properties.sheetId);
        }
        if (request.addProtectedRange) protections.push({ ...request.addProtectedRange.protectedRange, protectedRangeId: nextProtectionId++ });
        if (request.deleteProtectedRange) {
          const found = protections.findIndex((range) => range.protectedRangeId === request.deleteProtectedRange.protectedRangeId);
          if (found >= 0) protections.splice(found, 1);
        }
        const update = request.updateCells;
        if (!update) continue;
        const position = update.start || { sheetId: update.range.sheetId, rowIndex: update.range.startRowIndex, columnIndex: update.range.startColumnIndex };
        const tab = tabs().find((entry) => entry.properties.sheetId === position.sheetId)?.properties.title;
        update.rows.forEach((row, r) => {
          tables[tab][position.rowIndex + r] ||= [];
          row.values.forEach((value, c) => { tables[tab][position.rowIndex + r][position.columnIndex + c] = value.userEnteredValue?.stringValue ?? value.userEnteredValue?.formulaValue ?? value.userEnteredValue?.boolValue ?? value.userEnteredValue?.numberValue ?? ''; });
        });
      }
      return { data: {} };
    },
  } };
  const options = { sheets, race, runtime };
  return { tables, runtime, writes, options, protections, get metadataReads() { return metadataReads; }, async initialize() {
    const preview = await initializeCheckInRows(options);
    assert.deepEqual(preview.blockers, []);
    if (initialized) {
      await initializeCheckInRows({ ...options, input: { apply: true, confirmation: true, expectedPlanVersion: preview.planVersion } });
      writes.length = 0;
    }
    return this;
  } };
}

async function person(f) { return (await loadAdminCheckIn(f.options)).participants[0]; }
const input = (athlete, overrides = {}) => ({ participantKey: athlete.participantKey,
  expectedVersion: athlete.version, operationId: 'operation_12345', desiredCheckedIn: true, ...overrides });

test.before(() => {
  process.env.CHECK_IN_WRITES_ENABLED = 'true';
  process.env.CHECK_IN_SHEET_EDITOR_EMAIL = 'service@example.test';
  process.env.CHECK_IN_WAIVER_EXCEPTIONS_JSON = JSON.stringify({ raceId: race.id, exceptions: ['Sample Runner'], pendingGuestRegistrationNames: ['Casey Example guest 1'] });
});
test.after(() => { delete process.env.CHECK_IN_WRITES_ENABLED; delete process.env.CHECK_IN_SHEET_EDITOR_EMAIL; delete process.env.CHECK_IN_WAIVER_EXCEPTIONS_JSON; });

test('all raw registrations count irrespective of refunded/payment status; valid unassigned rows remain visible', async () => {
  const f = await fixture({ rawExtra: [['Late Athlete', 'late@example.test', '2026-01-02', 'S', 'Cancelled', 0]] }).initialize();
  const state = await loadAdminCheckIn(f.options);
  assert.equal(state.summary.total, 2);
  assert.equal(state.participants[0].bib, '001');
  assert.match(state.participants[1].issues.join(' '), /Missing bib/);
  assert.equal('email' in publicCheckInState(state).participants[0], false);
});

test('initialization and waiver import are read-only unless explicit reviewed apply', async () => {
  const f = fixture({ initialized: false });
  const plan = await initializeCheckInRows(f.options);
  assert.equal(plan.dryRun, true);
  assert.equal(f.writes.length, 0);
  await assert.rejects(initializeCheckInRows({ ...f.options, input: { apply: true, confirmation: true, expectedPlanVersion: 'stale' } }), { code: 'PLAN_REVIEW_REQUIRED' });
  const waiverPlan = await importCheckInWaivers(f.options);
  assert.ok(waiverPlan.unresolved.length >= 1);
  assert.equal(f.writes.length, 0);
});

test('waiver baseline fails closed when its private approved configuration is absent or invalid', async () => {
  const f = fixture({ initialized: false });
  const approved = process.env.CHECK_IN_WAIVER_EXCEPTIONS_JSON;
  try {
    for (const input of ['', '{}', JSON.stringify({ raceId: 'other-race', exceptions: ['Example Person'], pendingGuestRegistrationNames: ['Example Guest'] })]) {
      process.env.CHECK_IN_WAIVER_EXCEPTIONS_JSON = input;
      await assert.rejects(importCheckInWaivers(f.options), { code: 'WAIVER_BASELINE_NOT_CONFIGURED' });
    }
    assert.equal(f.writes.length, 0);
  } finally { process.env.CHECK_IN_WAIVER_EXCEPTIONS_JSON = approved; }
});

test('signed physical waiver, check-in readback, operation replay, and stale version enforcement', async () => {
  const f = await fixture().initialize();
  let athlete = await person(f);
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: input(athlete) }), { code: 'WAIVER_REQUIRED' });
  await mutateAdminCheckInWaiver({ ...f.options, input: input(athlete, { operationId: 'waiver_1234567', desiredWaiverStatus: 'signed', confirmation: true }) });
  athlete = await person(f);
  const request = input(athlete);
  const completed = await mutateAdminCheckIn({ ...f.options, input: request });
  assert.equal(completed.participant.checkedIn, true);
  const accepted = f.writes.at(-1).requests;
  assert.equal(accepted.filter((request) => request.addProtectedRange).length, 2);
  assert.equal(accepted.filter((request) => request.updateCells).length, 1);
  assert.equal(accepted.at(-1).updateCells.start.columnIndex, 9);
  const writeCount = f.writes.length;
  const replay = await mutateAdminCheckIn({ ...f.options, input: request });
  assert.equal(replay.idempotent, true);
  assert.equal(f.writes.length, writeCount);
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: input(athlete, { operationId: 'stale_1234567', desiredCheckedIn: false, confirmation: true }) }), { code: 'STALE_VERSION' });
});

for (const [manual, portal] of [[false, false], [false, true], [true, false], [true, true]]) {
  test(`undo correctly handles ${Number(manual)}${Number(portal)} and preserves I/K formulas`, async () => {
    const f = await fixture({ manual, portal }).initialize();
    const athlete = await person(f);
    const formulas = [f.tables['Check-in Morning'][1][8], f.tables['Check-in Morning'][1][10]];
    const result = await mutateAdminCheckIn({ ...f.options, input: input(athlete, { desiredCheckedIn: false, confirmation: true }) });
    assert.equal(result.participant.checkedIn, false);
    assert.equal(f.tables['Check-in Morning'][1][0], false);
    assert.equal(f.tables['Check-in Morning'][1][9], false);
    assert.deepEqual([f.tables['Check-in Morning'][1][8], f.tables['Check-in Morning'][1][10]], formulas);
    if (manual || portal) {
      assert.equal(f.writes[0].requests.filter((request) => request.updateCells).length, 2);
      assert.equal(f.protections.filter((range) => range.description.startsWith('Urban Iron checked-in')).length, 0);
    }
  });
}

test('row identity edits and effective formula disagreement halt all mutations', async () => {
  const f = await fixture().initialize();
  const athlete = await person(f);
  f.tables['Check-in Morning'][1][1] = 'Wrong person';
  const state = await loadAdminCheckIn(f.options);
  assert.equal(state.writeReady, false);
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: input(athlete) }), { code: 'ROW_INTEGRITY' });
  assert.equal(f.writes.length, 0);
});

test('closed check-in, unsafe keys, foreign races, unknown waivers and checked-in waiver reversal fail closed', async () => {
  const f = await fixture({ manual: true }).initialize();
  const athlete = await person(f);
  await assert.rejects(mutateAdminCheckIn({ ...f.options, race: { ...race, checkInEnabled: false }, input: input(athlete, { desiredCheckedIn: false, confirmation: true }) }), { code: 'CHECK_IN_CLOSED' });
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: input(athlete, { participantKey: 'other-race:key' }) }), { code: 'ATHLETE_NOT_FOUND' });
  await assert.rejects(mutateAdminCheckIn({ ...f.options, race: { ...race, id: 'other-race' }, input: input(athlete) }), { code: 'RACE_DISABLED' });
  await assert.rejects(mutateAdminCheckInWaiver({ ...f.options, input: input(athlete, { desiredWaiverStatus: 'required', confirmation: true }) }), { code: 'UNDO_REQUIRED' });
});

test('crash after sheet acceptance recovers by authoritative readback without another sheet write', async () => {
  const f = await fixture().initialize();
  let athlete = await person(f);
  await mutateAdminCheckInWaiver({ ...f.options, input: input(athlete, { operationId: 'waiver_1234567', desiredWaiverStatus: 'signed', confirmation: true }) });
  athlete = await person(f);
  const originalSet = f.runtime.set;
  let interrupted = true;
  f.runtime.set = async (namespace, key, value) => {
    if (namespace === 'check-in-state' && interrupted) { interrupted = false; throw new Error('simulated worker restart'); }
    return originalSet(namespace, key, value);
  };
  const request = input(athlete);
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: request }), /worker restart/);
  const count = f.writes.length;
  const recovered = await mutateAdminCheckIn({ ...f.options, input: request });
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.participant.checkedIn, true);
  assert.equal(f.writes.length, count);
});

test('unchecked detail changes refresh within the same keyed row; checked details remain locked until undo', async () => {
  const f = await fixture().initialize();
  f.tables.Assignments[1][3] = '002';
  let athlete = await person(f);
  assert.match(athlete.issues.join(' '), /refresh this athlete/);
  const result = await refreshCheckInDetails({ ...f.options, input: { participantKey: athlete.participantKey, expectedVersion: athlete.version, confirmation: true } });
  assert.equal(result.participant.bib, '002');
  assert.equal(f.tables['Check-in Morning'][1][3], '002');
  f.tables['Check-in Morning'][1][0] = true;
  athlete = await person(f);
  f.tables.Assignments[1][3] = '003';
  await assert.rejects(refreshCheckInDetails({ ...f.options, input: { participantKey: athlete.participantKey, expectedVersion: athlete.version, confirmation: true } }), { code: 'STALE_VERSION' });
  athlete = await person(f);
  await assert.rejects(refreshCheckInDetails({ ...f.options, input: { participantKey: athlete.participantKey, expectedVersion: athlete.version, confirmation: true } }), { code: 'DETAILS_LOCKED' });
  assert.equal((await person(f)).bib, '002');
});

test('duplicate emails never pick first-match and migration stays blocked pending individual identities', async () => {
  const f = fixture({ rawExtra: [['Second Person', 'runner@example.test', '2026-01-02', 'S']], initialized: false });
  const state = await loadAdminCheckIn(f.options);
  assert.equal(state.participants.length, 2);
  assert.notEqual(state.participants[0].participantKey, state.participants[1].participantKey);
  assert.ok(state.participants.every((athlete) => athlete.issues.some((issue) => /Duplicate registration email/.test(issue))));
  const plan = await initializeCheckInRows(f.options);
  assert.ok(plan.blockers.length > 0);
  assert.equal(f.writes.length, 0);
});

test('explicit reviewed individual mappings keep shared-email registrations separate without moving their flags', async () => {
  const f = fixture({ rawExtra: [['Second Runner', 'runner@example.test', '2026-01-02', 'S']], initialized: false, manual: true });
  f.tables.Assignments[0].push('Source Row', 'Registration Timestamp');
  f.tables.Assignments[1].push(2, '2026-01-01');
  f.tables.Assignments.push(['2', '8:00 AM', 'Open', '002', 'Open Male', 'Second', 'Runner', 'runner@example.test', 'S', 3, '2026-01-02']);
  f.tables['Check-in Morning'].push([false, 'Second', 'Runner', '002', 'Open', '8:00 AM', 'runner@example.test', 'S', '=OR($A3,$J3)', false, '=IF($I3,"Checked in","")']);
  const firstReview = await initializeCheckInRows(f.options);
  const identityMappings = firstReview.identityReview.map((person, i) => ({ registrationFingerprint: person.registrationFingerprint,
    assignmentRow: i + 2, checkInRow: i + 2, identityConfirmed: true }));
  const plan = await initializeCheckInRows({ ...f.options, input: { identityMappings } });
  assert.deepEqual(plan.blockers, []);
  await initializeCheckInRows({ ...f.options, input: { identityMappings, apply: true, confirmation: true, expectedPlanVersion: plan.planVersion } });
  const state = await loadAdminCheckIn(f.options);
  assert.equal(state.writeReady, true);
  assert.equal(state.participants.length, 2);
  assert.notEqual(state.participants[0].participantKey, state.participants[1].participantKey);
  assert.equal(state.participants[0].checkedIn, true);
  assert.equal(state.participants[1].checkedIn, false);
  assert.deepEqual(state.participants.map((person) => person.issues), [[], []]);
});

test('unconfirmed guest mapping preserves raw placeholder and requires waiver without guessing the assigned identity', async () => {
  const f = fixture({ rawExtra: [['Casey Example guest 1', 'runner@example.test', '2026-01-02', 'S']], initialized: false });
  f.tables.Assignments[0].push('Source Row', 'Registration Timestamp');
  f.tables.Assignments[1].push(2, '2026-01-01');
  f.tables.Assignments.push(['2', '8:00 AM', 'Open', '002', 'Open Female', 'Unconfirmed', 'Name', 'runner@example.test', 'S', 3, '2026-01-02']);
  f.tables['Check-in Morning'].push([false, 'Unconfirmed', 'Name', '002', 'Open', '8:00 AM', 'runner@example.test', 'S', '=OR($A3,$J3)', false, '=IF($I3,"Checked in","")']);
  const firstReview = await initializeCheckInRows(f.options);
  const identityMappings = firstReview.identityReview.map((person, i) => ({ registrationFingerprint: person.registrationFingerprint,
    assignmentRow: i + 2, checkInRow: i + 2, identityConfirmed: i === 0 }));
  const plan = await initializeCheckInRows({ ...f.options, input: { identityMappings } });
  assert.deepEqual(plan.blockers, []);
  await initializeCheckInRows({ ...f.options, input: { identityMappings, apply: true, confirmation: true, expectedPlanVersion: plan.planVersion } });
  const state = await loadAdminCheckIn(f.options);
  const guest = state.participants[1];
  assert.equal(guest.first, 'Casey');
  assert.equal(guest.last, 'Example guest 1');
  assert.equal(guest.identityConfirmed, false);
  assert.equal(guest.waiverStatus, 'unknown');
  assert.match(guest.issues.join(' '), /unconfirmed/);
  const waiverPlan = await importCheckInWaivers(f.options);
  assert.ok(waiverPlan.required.some((person) => person.participantKey === guest.participantKey));
});

test('persisted sheet write without effective readback never reports success', async () => {
  const f = await fixture({ readbackFailure: true }).initialize();
  let athlete = await person(f);
  await mutateAdminCheckInWaiver({ ...f.options, input: input(athlete, { operationId: 'waiver_1234567', desiredWaiverStatus: 'signed', confirmation: true }) });
  athlete = await person(f);
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: input(athlete) }), { code: 'READBACK_FAILED' });
  assert.equal((await f.runtime.get('operations', 'operation_12345')).status, 'intent');
  const count = f.writes.length;
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: input(athlete, { operationId: 'different_12345' }) }), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.writes.length, count);
  assert.match((await person(f)).issues.join(' '), /unresolved outcome/);
});

test('initialization duplicates the original sheet before materializing and verifies the backup', async () => {
  const f = fixture({ manual: true, initialized: false });
  const original = (await f.options.sheets.spreadsheets.values.get({ range: "'Check-in Morning'!A1:K", valueRenderOption: 'FORMATTED_VALUE' })).data.values;
  const preview = await initializeCheckInRows(f.options);
  const applied = await initializeCheckInRows({ ...f.options, input: { apply: true, confirmation: true, expectedPlanVersion: preview.planVersion } });
  assert.deepEqual(f.tables[applied.backupName], original);
  assert.ok(f.writes[0].requests[0].duplicateSheet);
  assert.equal(f.writes[0].requests[1].updateCells.range.sheetId, applied.backupSheetId);
  assert.equal((await f.runtime.get('migration', 'initialization')).status, 'complete');
});

test('backup freezes SORT/FILTER identity and OR status as captured values before the live projection changes', async () => {
  const f = fixture({ identityFormula: true, manual: true, initialized: false });
  assert.match(f.tables['Check-in Morning'][1][1], /^=SORT\(FILTER/);
  const preview = await initializeCheckInRows(f.options);
  const applied = await initializeCheckInRows({ ...f.options, input: { apply: true, confirmation: true, expectedPlanVersion: preview.planVersion } });
  const snapshot = structuredClone(f.tables[applied.backupName]);
  assert.equal(snapshot[1][1], 'Sample');
  assert.equal(snapshot[1][3], '001');
  assert.equal(snapshot[1][0], true);
  assert.equal(snapshot[1][8], true);
  assert.equal(snapshot[1][9], false);
  assert.equal(snapshot[1][10], 'Checked in');
  assert.equal(snapshot.flat().some((value) => typeof value === 'string' && value.startsWith('=')), false);
  const requests = f.writes[0].requests;
  const duplicated = requests[0].duplicateSheet;
  assert.equal(duplicated.newSheetId, applied.backupSheetId);
  assert.equal(requests[1].updateCells.range.sheetId, duplicated.newSheetId);
  const liveUpdateIndex = requests.findIndex((request) => request.updateCells?.range?.sheetId === duplicated.sourceSheetId);
  assert.ok(liveUpdateIndex > 1);
  f.tables.Raw[1][0] = 'Edited Registration';
  f.tables.Assignments[1][5] = 'Later';
  f.tables.Assignments[1][3] = '999';
  f.tables['Check-in Morning'][1][0] = false;
  f.tables['Check-in Morning'][1][9] = true;
  assert.deepEqual(f.tables[applied.backupName], snapshot);
});

test('a nonblank malformed raw registration remains in the eligible total and is flagged', async () => {
  const f = fixture({ rawExtra: [['', '', '', '', 'Needs review', 25]], initialized: false });
  const state = await loadAdminCheckIn(f.options);
  assert.equal(state.summary.total, 2);
  assert.match(state.participants[1].issues.join(' '), /Missing athlete name/);
});

test('a reviewed late registration appends a keyed row without moving existing checked-in flags', async () => {
  const f = await fixture({ manual: true }).initialize();
  const originalKey = (await person(f)).participantKey;
  f.tables.Raw.push(['Late Athlete', 'late@example.test', '2026-01-02', 'S']);
  f.tables.Assignments.push(['2', '8:00 AM', 'Open', '002', 'Open Male', 'Late', 'Athlete', 'late@example.test', 'S']);
  const preview = await initializeCheckInRows(f.options);
  assert.deepEqual(preview.blockers, []);
  await initializeCheckInRows({ ...f.options, input: { apply: true, confirmation: true, expectedPlanVersion: preview.planVersion } });
  const state = await loadAdminCheckIn(f.options);
  assert.equal(state.participants[0].participantKey, originalKey);
  assert.equal(state.participants[0].checkedIn, true);
  assert.equal(state.participants[1].checkedIn, false);
  assert.deepEqual(state.participants[1].issues, []);
  assert.equal(f.tables['Check-in Morning'][1][0], true);
});

test('a migration interrupted after the atomic batch recovers without another backup', async () => {
  const f = fixture({ initialized: false });
  const preview = await initializeCheckInRows(f.options);
  const input = { apply: true, confirmation: true, expectedPlanVersion: preview.planVersion };
  const originalSet = f.runtime.set;
  let interrupted = true;
  f.runtime.set = async (namespace, key, value) => {
    if (namespace === 'migration' && value.status === 'complete' && interrupted) { interrupted = false; throw new Error('simulated interruption'); }
    return originalSet(namespace, key, value);
  };
  await assert.rejects(initializeCheckInRows({ ...f.options, input }), /simulated interruption/);
  const count = f.writes.length;
  const result = await initializeCheckInRows({ ...f.options, input });
  assert.equal(result.recovered, true);
  assert.equal(f.writes.length, count);
  assert.equal(Object.keys(f.tables).filter((name) => name.startsWith('Check-in Backup')).length, 1);
});

test('reviewed guest name confirmation preserves immutable key and flags, then permits physical waiver and check-in', async () => {
  const f = fixture({ rawExtra: [['Casey Example guest 1', 'runner@example.test', '2026-01-02', 'S']], initialized: false });
  f.tables.Assignments[0].push('Source Row', 'Registration Timestamp');
  f.tables.Assignments[1].push(2, '2026-01-01');
  f.tables.Assignments.push(['2', '8:00 AM', 'Open', '002', 'Open Female', 'Unconfirmed', 'Name', 'runner@example.test', 'S', 3, '2026-01-02']);
  f.tables['Check-in Morning'].push([false, 'Unconfirmed', 'Name', '002', 'Open', '8:00 AM', 'runner@example.test', 'S', '=OR($A3,$J3)', false, '=IF($I3,"Checked in","")']);
  const initialReview = await initializeCheckInRows(f.options);
  const identityMappings = initialReview.identityReview.map((person, i) => ({ registrationFingerprint: person.registrationFingerprint,
    assignmentRow: i + 2, checkInRow: i + 2, identityConfirmed: i === 0 }));
  const migration = await initializeCheckInRows({ ...f.options, input: { identityMappings } });
  await initializeCheckInRows({ ...f.options, input: { identityMappings, apply: true, confirmation: true, expectedPlanVersion: migration.planVersion } });
  const originalKey = (await loadAdminCheckIn(f.options)).participants[1].participantKey;
  f.tables.Raw[2][0] = 'Confirmed Athlete';
  f.tables.Assignments[2][5] = 'Confirmed'; f.tables.Assignments[2][6] = 'Athlete';
  const query = { participantKey: originalKey, rawRow: 3, assignmentRow: 3 };
  const review = await reconcileCheckInIdentity({ ...f.options, input: query });
  assert.deepEqual(review.blockers, []);
  assert.equal(review.from.name, 'Casey Example guest 1');
  assert.equal(review.to.name, 'Confirmed Athlete');
  const writesBefore = f.writes.length;
  const bad = await reconcileCheckInIdentity({ ...f.options, input: { ...query, rawRow: 2 } });
  assert.ok(bad.blockers.length > 0);
  assert.equal(f.writes.length, writesBefore);
  const result = await reconcileCheckInIdentity({ ...f.options, input: { ...query, operationId: 'identity_12345', apply: true,
    confirmation: true, expectedPlanVersion: review.planVersion } });
  assert.equal(result.participant.participantKey, originalKey);
  assert.equal(result.participant.identityConfirmed, true);
  assert.equal(result.participant.first, 'Confirmed');
  assert.equal(result.participant.checkedIn, false);
  assert.deepEqual(result.participant.issues, []);
  const signed = await mutateAdminCheckInWaiver({ ...f.options, input: input(result.participant,
    { operationId: 'waiver_1234567', desiredWaiverStatus: 'signed', confirmation: true }) });
  const checked = await mutateAdminCheckIn({ ...f.options, input: input(signed.participant) });
  assert.equal(checked.participant.checkedIn, true);
  assert.equal(f.tables['Check-in Morning'][1][0], false);
  assert.equal(f.tables['Check-in Morning'][1][9], false);
});

test('production batchGet path clips every range to actual grid bounds and applies read timeouts', async () => {
  const metadata = [
    ['Raw', 26, 801], ['Assignments', 25, 502], ['Check-in Morning', 11, 501], ['Check-in Keys', 12, 127],
  ].map(([title, columnCount, rowCount], sheetId) => ({ properties: { title, sheetId, gridProperties: { columnCount, rowCount } } }));
  const calls = [];
  const sheets = { spreadsheets: {
    async get(params, options) {
      calls.push({ kind: 'metadata', params, options });
      return { data: { sheets: metadata } };
    },
    values: {
      async batchGet(params, options) {
        calls.push({ kind: 'batch', params, options });
        return { data: { valueRanges: params.ranges.map((range, i) => ({ range, values: [[`source ${i}`]] })) } };
      },
      async get(params, options) {
        calls.push({ kind: 'formula', params, options });
        return { data: { values: [['formula source']] } };
      },
    },
  } };
  const sources = await readCheckInSources({ sheets, race });
  assert.deepEqual(calls.find((call) => call.kind === 'batch').params.ranges, [
    "'Raw'!A1:Z801", "'Assignments'!A1:Y502", "'Check-in Morning'!A1:K501", "'Check-in Keys'!A1:L127",
  ]);
  assert.equal(calls.find((call) => call.kind === 'formula').params.range, "'Check-in Morning'!A1:K501");
  assert.equal(calls.find((call) => call.kind === 'formula').params.valueRenderOption, 'FORMULA');
  assert.equal(calls.find((call) => call.kind === 'batch').params.valueRenderOption, 'FORMATTED_VALUE');
  assert.ok(calls.every((call) => call.options.timeout === 10000));
  assert.deepEqual(sources.raw, [['source 0']]);
  assert.deepEqual(sources.assignments, [['source 1']]);
  assert.deepEqual(sources.checkIn, [['source 2']]);
  assert.deepEqual(sources.keys, [['source 3']]);
  assert.deepEqual(sources.formulas, [['formula source']]);
});

test('reviewed unassigned shared-email registration keeps its own key and never borrows the assigned registration bib', async () => {
  const f = fixture({ rawExtra: [['Sample Runner', 'runner@example.test', '2026-01-02', 'S']], initialized: false });
  f.tables.Assignments[0].push('Source Row', 'Registration Timestamp');
  f.tables.Assignments[1].push(2, '2026-01-01');
  const before = await loadAdminCheckIn(f.options);
  assert.equal(before.participants[1].bib || '', '');
  assert.equal(before.participants[1].heatNumber || '', '');
  const review = await initializeCheckInRows(f.options);
  const identityMappings = review.identityReview.map((person) => ({ registrationFingerprint: person.registrationFingerprint,
    assignmentRow: person.rawRow === 2 ? 2 : null, checkInRow: person.rawRow === 2 ? 2 : null, identityConfirmed: person.rawRow === 2 }));
  const plan = await initializeCheckInRows({ ...f.options, input: { identityMappings } });
  assert.deepEqual(plan.blockers, []);
  await initializeCheckInRows({ ...f.options, input: { identityMappings, apply: true, confirmation: true, expectedPlanVersion: plan.planVersion } });
  const state = await loadAdminCheckIn(f.options);
  assert.equal(state.summary.total, 2);
  assert.notEqual(state.participants[0].participantKey, state.participants[1].participantKey);
  assert.equal(state.participants[0].bib, '001');
  const unassigned = state.participants[1];
  assert.equal(unassigned.bib || '', '');
  assert.equal(unassigned.heatNumber || '', '');
  assert.equal(unassigned.identityConfirmed, false);
  assert.match(unassigned.issues.join(' '), /Missing bib/);
  assert.equal(unassigned.issues.some((issue) => /duplicate|verified keyed/i.test(issue)), false);
  const signed = await mutateAdminCheckInWaiver({ ...f.options, input: input(unassigned, { operationId: 'waiver_unassigned', desiredWaiverStatus: 'signed', confirmation: true }) });
  await assert.rejects(mutateAdminCheckIn({ ...f.options, input: input(signed.participant) }), { code: 'ATHLETE_INVALID' });
});

test('an explicit unassigned review cannot hide a conflicting assignment Source Row', async () => {
  const f = fixture({ initialized: false });
  f.tables.Assignments[0].push('Source Row'); f.tables.Assignments[1].push(2);
  const state = await loadAdminCheckIn(f.options);
  const sources = await readCheckInSources(f.options);
  const roster = (await import('../api/admin-check-in-store.js')).parseCheckInRoster(race, sources);
  const identityMappings = [{ registrationFingerprint: roster.participants[0].registrationFingerprint, assignmentRow: null, checkInRow: null, identityConfirmed: false }];
  const plan = await initializeCheckInRows({ ...f.options, input: { identityMappings } });
  assert.ok(plan.blockers.length > 0);
  assert.equal(state.summary.total, 1);
  assert.equal(f.writes.length, 0);
});


test('successful check-in returns verified status and committed audit with only two Sheets snapshots', async () => {
  const f = await fixture().initialize();
  const athlete = await person(f);
  await f.runtime.set('waivers', athlete.participantKey, { status: 'signed' });
  const ready = await person(f);
  const before = f.metadataReads;
  const result = await mutateAdminCheckIn({ ...f.options, input: input(ready) });
  assert.equal(f.metadataReads - before, 2, 'fresh precondition and authoritative post-write verification, no redundant third read');
  assert.equal(result.participant.checkedIn, true);
  assert.equal(result.participant.source, 'shared admin');
  assert.ok(result.participant.checkedInAt);
  assert.equal(result.participant.pendingMutation, null);
  assert.doesNotMatch(result.participant.issues.join(' '), /unresolved outcome/);
  assert.notEqual(result.participant.version, ready.version);
});


function contactAssignments(f, name='', phone='') {
 f.tables.Assignments[0].push('Emergency Contact Name','Emergency Contact Number');
 f.tables.Assignments[1].push(name,phone);
 return f;
}
const contactInput = (p, overrides={}) => ({participantKey:p.participantKey,expectedVersion:p.version,operationId:'contact_operation_123',confirmation:true,emergencyContact:{name:'Fixture Contact',phone:'+44 20 7946 0958'},...overrides});

test('missing emergency contact blocks check-in at the server until a verified contact is saved', async () => {
 const f=contactAssignments(await fixture().initialize()); f.tables.Raw[1][6]='';f.tables.Raw[1][7]='';
 let p=await person(f); await f.runtime.set('waivers',p.participantKey,{status:'signed'});p=await person(f);
 assert.equal(p.emergencyContactMissing,true);assert.equal((await loadAdminCheckIn(f.options)).summary.missingEmergencyContacts,1);
 await assert.rejects(mutateAdminCheckIn({...f.options,input:input(p)}),{code:'EMERGENCY_CONTACT_REQUIRED'});
 const before=structuredClone(f.tables);
 const saved=await saveAdminEmergencyContact({...f.options,input:contactInput(p)});
 assert.equal(saved.participant.emergencyContactMissing,false);
 assert.deepEqual(f.tables.Raw[1].slice(6),['Fixture Contact','+44 20 7946 0958']);
 assert.deepEqual(f.tables.Assignments[1].slice(9),['Fixture Contact','+44 20 7946 0958']);
 assert.deepEqual(f.tables.Raw[1].slice(0,6),before.Raw[1].slice(0,6));
 assert.deepEqual(f.tables['Check-in Morning'],before['Check-in Morning']);
 assert.deepEqual(f.tables['Check-in Keys'],before['Check-in Keys']);
 assert.equal((await mutateAdminCheckIn({...f.options,input:input(saved.participant)})).participant.checkedIn,true);
});

test('contact save preserves assignment formulas, phone prefixes and all check-in flags', async () => {
 const f=contactAssignments(await fixture().initialize(),'=INDEX(Raw!G:G,2)','=INDEX(Raw!H:H,2)');
 const p=await person(f), form=f.tables.Assignments[1].slice(9), checked=structuredClone(f.tables['Check-in Morning']);
 const result=await saveAdminEmergencyContact({...f.options,input:contactInput(p,{emergencyContact:{name:'Contact Example',phone:'020 7946 0958'}})});
 assert.equal(result.participant.emergencyContact.phone,'020 7946 0958');assert.deepEqual(f.tables.Assignments[1].slice(9),form);
 assert.deepEqual(f.tables['Check-in Morning'],checked);
 assert.equal(f.writes.at(-1).requests.length,2,'only raw contact inputs are written when assignment lookups exist');
 const writes=f.writes.length;
 await saveAdminEmergencyContact({...f.options,input:contactInput(p,{emergencyContact:{name:'Contact Example',phone:'020 7946 0958'}})});
 assert.equal(f.writes.length,writes,'same operation is idempotent');
 assert.doesNotMatch(JSON.stringify(await f.runtime.list('operations')),/Contact Example|020 7946/,'audit stores hashes instead of contact details');
});

test('invalid, stale, foreign-race and unconfirmed contact edits fail without writes', async () => {
 const f=contactAssignments(await fixture().initialize());const p=await person(f),count=f.writes.length;
 for(const contact of [{name:'',phone:'2025550199'},{name:'None',phone:'2025550199'},{name:'Sample',phone:'123'},{name:'Sample',phone:'=123456789'},{name:'Sample',phone:2025550199}])
  await assert.rejects(saveAdminEmergencyContact({...f.options,input:contactInput(p,{emergencyContact:contact})}),{code:'INVALID_CONTACT'});
 await assert.rejects(saveAdminEmergencyContact({...f.options,input:contactInput(p,{expectedVersion:'old'})}),{code:'STALE_VERSION'});
 await assert.rejects(saveAdminEmergencyContact({...f.options,input:contactInput(p,{participantKey:'other-race:forged'})}),{code:'ATHLETE_NOT_FOUND'});
 await assert.rejects(saveAdminEmergencyContact({...f.options,input:contactInput(p,{confirmation:false})}),{code:'CONFIRMATION_REQUIRED'});
 assert.equal(f.writes.length,count);assert.deepEqual(await f.runtime.list('operations'),[]);
});

test('contact input formula or missing columns is rejected before creating a pending intent', async () => {
 const f=contactAssignments(await fixture().initialize());f.tables.Raw[1][6]='=UPPER("contact")';
 const p=await person(f);await assert.rejects(saveAdminEmergencyContact({...f.options,input:contactInput(p)}),{code:'CONTACT_FORMULA'});
 assert.deepEqual(await f.runtime.list('operations'),[]);
 f.tables.Raw[0][6]='Unexpected header';
 await assert.rejects(saveAdminEmergencyContact({...f.options,input:contactInput(await person(f))}),{code:'CONTACT_SCHEMA'});
 assert.deepEqual(await f.runtime.list('operations'),[]);
});

test('an interrupted contact write is reconciled by the same operation without a second write', async () => {
 const f=contactAssignments(await fixture().initialize());const p=await person(f),cmd=contactInput(p);
 const original=f.options.sheets.spreadsheets.batchUpdate;let writes=0;
 f.options.sheets.spreadsheets.batchUpdate=async (...args)=>{writes++;await original(...args);throw new Error('Connection lost after commit');};
 await assert.rejects(saveAdminEmergencyContact({...f.options,input:cmd}));
 assert.equal((await f.runtime.get('operations',cmd.operationId)).status,'intent');
 const result=await saveAdminEmergencyContact({...f.options,input:cmd});
 assert.equal(result.recovered,true);assert.equal(result.participant.emergencyContactMissing,false);assert.equal(writes,1);
});


test('ordinary pasted phone spacing and dash variants do not falsely block a complete contact', async () => {
 const f=contactAssignments(await fixture().initialize(),'Fixture Contact','(202)\u00a0555\u20110199');
 const p=await person(f);assert.equal(p.emergencyContactMissing,false);
 const saved=await saveAdminEmergencyContact({...f.options,input:contactInput(p,{emergencyContact:{name:'Fixture Contact',phone:'(202)\u00a0555\u20110199'}})});
 assert.equal(saved.participant.emergencyContactMissing,false);assert.equal(f.tables.Raw[1][7],'(202) 555-0199');
});


function addLateRegistration(f) {
 f.tables.Raw.push(['Late Runner','late@example.test','2026-12-19 15:00:00','XL','','','Fixture Contact','2025550199']);
 f.tables.Assignments.push(['2','8:00 AM','Open 2','002','Vibes','Late','Runner','late@example.test','XL']);
}

test('adding a late registration reuses sheet protection and preserves existing check-ins and identities', async () => {
 const f=await fixture({manual:true}).initialize();
 const before=structuredClone(f.tables['Check-in Morning'][1]);
 const keyBefore=structuredClone(f.tables['Check-in Keys'][1]);
 const protectionsBefore=structuredClone(f.protections);
 addLateRegistration(f);
 const plan=await initializeCheckInRows(f.options);assert.deepEqual(plan.blockers,[]);
 const result=await initializeCheckInRows({...f.options,input:{apply:true,confirmation:true,expectedPlanVersion:plan.planVersion}});
 assert.equal(result.initialized,true);assert.deepEqual(f.tables['Check-in Morning'][1],before);assert.deepEqual(f.tables['Check-in Keys'][1],keyBefore);
 assert.deepEqual(f.protections,protectionsBefore,'existing protections are neither duplicated nor removed');
 const state=await loadAdminCheckIn(f.options);assert.equal(state.participants.length,2);
 const late=state.participants.find(p=>p.email==='late@example.test');assert.deepEqual(late.issues,[]);assert.equal(late.checkedIn,false);assert.equal(late.waiverStatus,'unknown');
});

test('an explicit Sheets validation rejection restores the prior migration, while uncertain failures retain their intent', async () => {
 for (const definite of [true,false]) {
  const f=await fixture().initialize();const prior=await f.runtime.get('migration','initialization');addLateRegistration(f);
  const original=f.options.sheets.spreadsheets.batchUpdate;
  f.options.sheets.spreadsheets.batchUpdate=async()=>{throw definite?Object.assign(new Error('Invalid batch'),{response:{status:400,data:{error:{status:'INVALID_ARGUMENT'}}}}):new Error('Connection lost');};
  const review=await initializeCheckInRows(f.options);
  await assert.rejects(initializeCheckInRows({...f.options,input:{apply:true,confirmation:true,expectedPlanVersion:review.planVersion}}));
  const current=await f.runtime.get('migration','initialization');
  if(definite){assert.deepEqual(current,prior);f.options.sheets.spreadsheets.batchUpdate=original;const next=await initializeCheckInRows(f.options);await initializeCheckInRows({...f.options,input:{apply:true,confirmation:true,expectedPlanVersion:next.planVersion}});}
  else assert.equal(current.status,'intent');
 }
});
