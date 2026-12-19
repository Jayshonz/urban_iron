import assert from 'node:assert/strict';
import vm from 'node:vm';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../public/check-in-admin.js', import.meta.url), 'utf8');
const settle = async () => { for(let i=0;i<4;i++) await new Promise(setImmediate); };
function harness({ blockers = [], unresolved = [], applyGate, reviewGate, writeReady = true, warnings = [], participants = [], applyError, mutationGate, mutationError, rosterGate, emailGate, emailError, campaigns = [], rosterErrors = [], emailSendGate } = {}) {
  const elements = new Map(), requests = [], timers = [], documentEvents = {}, windowEvents = {}, deadlines = new Map();
  let timeoutId = 0;
  let clock = Date.now();
  class ClockDate extends Date { static now() { return clock; } }
  const el = (id) => {
    if(!elements.has(id)) elements.set(id,{id,value:id==='ciFilter'?'all':id==='ciSort'?'bib':'',innerHTML:'',textContent:'',dataset:{},style:{},hidden:false,disabled:false,checked:false,events:{},classList:{toggle(){}},reportValidity(){return true;},setAttribute(){},addEventListener(name,fn){this.events[name]=fn;},querySelectorAll(){return [];},querySelector(){return null;}});
    return elements.get(id);
  };
  const document={getElementById:el,querySelectorAll:()=>[],activeElement:null,body:{classList:{toggle(){}}},hidden:false,addEventListener(name, callback){documentEvents[name]=callback;}};
  const window={addEventListener(name, callback){windowEvents[name]=callback;},matchMedia:()=>({matches:false})};
  vm.runInContext(source,vm.createContext({document,window,Date:ClockDate,AbortController,setTimeout:(callback,ms)=>{const id=++timeoutId;deadlines.set(id,{callback,ms});return id;},clearTimeout:(id)=>deadlines.delete(id),setInterval:(callback)=>{timers.push(callback);return timers.length;},clearInterval(){},crypto:{randomUUID:()=> 'unique-operation'}}));
  const request=async(path,opts={})=>{
    const input=opts.body?JSON.parse(opts.body):null; requests.push({path,input});
    if (!input && path.startsWith('admin-check-in-email?')) {
      if (emailGate) await emailGate;
      if (emailError) throw emailError;
      return {raceId:new URL(`https://test/${path}`).searchParams.get('raceId'),participants,campaigns,log:[],configuration:{configured:true,enabled:true,testReady:true,blockingReasons:[]}};
    }
    if (!input && rosterErrors.length) throw rosterErrors.shift();
    if (!input && rosterGate) await rosterGate;
    if(!input) return {raceId: new URL(`https://test/${path}`).searchParams.get('raceId'),participants,summary:{total:participants.length},warnings,writeReady,checkInOpen:true,snapshotVersion:'snapshot-1'};
    if (input?.action === 'test' && emailSendGate) await emailSendGate;
    if(opts.method === 'PATCH' && input.participantKey) {
      if (mutationGate) await mutationGate;
      if (mutationError) throw mutationError;
      return { raceId: input.raceId, participants: participants.map(p => p.participantKey !== input.participantKey ? p : ({...p, ...(input.action === 'save-emergency-contact' ? {emergencyContact:input.emergencyContact,emergencyContactMissing:false} : {checkedIn:input.desiredCheckedIn}), version: 'saved-version'})), summary: {total:participants.length}, warnings, writeReady, checkInOpen:true, snapshotVersion:'snapshot-2' };
    }
    if(!input.apply && reviewGate) await reviewGate;
    if(input.apply && applyGate) await applyGate;
    if(input.apply && applyError) throw applyError;
    return {raceId:input.raceId,dryRun:!input.apply,planVersion:'reviewed-plan',totalEligible:12,totalProjection:12,unassigned:0,blockers,unresolved,required:[],signedCount:12,identityReview:[{rawRow:2,assignmentRow:3,checkInRow:4,first:'PRIVATE_NAME',email:'PRIVATE_EMAIL',issues:['PRIVATE_DETAIL']}]};
  };
  const controller=window.createCheckInAdmin({request,raceAdminApi:p=>p,showLogin(){throw new Error('unexpected login');}});
  return {el,requests,controller,timers,documentEvents,windowEvents,advance(ms){clock+=ms;},expireTimeout(ms){const entry=[...deadlines].find(([,v])=>v.ms===ms);assert.ok(entry,`pending ${ms}ms timeout`);deadlines.delete(entry[0]);entry[1].callback();}};
}
test('reviewed setup applies its exact mappings/version once and clears approval', async () => {
 let release; const h=harness({applyGate:new Promise(r=>release=r)}); h.controller.setContext({id:'r1',name:'Staging'},true);await settle();
 h.el('ciIdentityMappings').value='[{"registrationFingerprint":"opaque","assignmentRow":4}]';
 await h.el('ciReviewRows').onclick(); assert.equal(h.el('ciSetupApproval').hidden,false);
 assert.doesNotMatch(h.el('ciReadinessResult').innerHTML,/PRIVATE_/);
 h.el('ciSetupConfirm').checked=true;h.el('ciSetupConfirm').onchange();assert.equal(h.el('ciApplySetup').disabled,false);
 const first=h.el('ciApplySetup').onclick();const second=h.el('ciApplySetup').onclick();
 assert.equal(h.requests.filter(r=>r.input?.apply).length,1,'double submit rejected');
 const sent=h.requests.at(-1).input;assert.equal(sent.expectedPlanVersion,'reviewed-plan');assert.equal(sent.confirmation,true);assert.equal(sent.identityMappings[0].assignmentRow,4);
 release();await Promise.all([first,second]);assert.equal(h.el('ciSetupApproval').hidden,true);assert.equal(h.el('ciSetupConfirm').checked,false);
});
test('mapping edits and race changes invalidate setup approval', async () => {
 const h=harness();h.controller.setContext({id:'r1',name:'Staging'},true);await settle();await h.el('ciReviewRows').onclick();
 h.el('ciSetupConfirm').checked=true;h.el('ciIdentityMappings').value='[]';h.el('ciIdentityMappings').events.input();await h.el('ciApplySetup').onclick();assert.equal(h.requests.some(r=>r.input?.apply),false,'mapping edit invalidates approval');
 await h.el('ciReviewRows').onclick();h.el('ciSetupConfirm').checked=true;h.controller.setContext({id:'r2',name:'Other staging'},true);await settle();await h.el('ciApplySetup').onclick();assert.equal(h.requests.some(r=>r.input?.apply),false,'cross race review rejected');
});
test('reconciliation blockers prevent setup approval', async () => {
 const h=harness({blockers:['<unsafe blocker>'],unresolved:['<unsafe exception>']});h.controller.setContext({id:'r1',name:'Staging'},true);await settle();await h.el('ciReviewRows').onclick();assert.equal(h.el('ciSetupApproval').hidden,true);assert.doesNotMatch(h.el('ciReadinessResult').innerHTML,/<unsafe/);assert.match(h.el('ciReadinessResult').innerHTML,/&lt;unsafe blocker&gt;/);
 await h.el('ciReviewWaivers').onclick();assert.equal(h.el('ciSetupApproval').hidden,true);
});
test('waiver baseline application requires explicit baseline approval', async () => {
 const h=harness();h.controller.setContext({id:'r1',name:'Staging'},true);await settle();await h.el('ciReviewWaivers').onclick();h.el('ciSetupConfirm').checked=true;await h.el('ciApplySetup').onclick();assert.equal(h.requests.find(r=>r.input?.apply).input.baselineApproved,true);
});
test('late setup responses cannot approve a different race', async () => {
 let release;const h=harness({reviewGate:new Promise(r=>release=r)});h.controller.setContext({id:'r1',name:'Staging'},true);await settle();const pending=h.el('ciReviewRows').onclick();h.controller.setContext({id:'r2',name:'Other staging'},true);release();await pending;assert.equal(h.el('ciSetupApproval').hidden,true,'late cross race response discarded');
});


test('uninitialized read-only roster still permits reviewed row initialization', async () => {
  const h = harness({ writeReady: false });
  h.controller.setContext({ id: 'r1', name: 'Staging' }, true);
  await settle();
  await h.el('ciReviewRows').onclick();
  h.el('ciSetupConfirm').checked = true;
  h.el('ciSetupConfirm').onchange();
  assert.equal(h.el('ciApplySetup').disabled, false);
  await h.el('ciApplySetup').onclick();
  assert.equal(h.requests.filter((request) => request.input?.apply).length, 1);
});


test('setup pauses polling but successful apply still reloads authoritative roster', async () => {
  let release;
  const h = harness({ applyGate: new Promise((resolve) => { release = resolve; }) });
  h.controller.setContext({ id: 'r1', name: 'Staging' }, true);
  await settle(); await h.el('ciReviewRows').onclick();
  h.el('ciSetupConfirm').checked = true;
  const pending = h.el('ciApplySetup').onclick();
  const before = h.requests.length;
  h.timers.at(-1)(); await settle();
  assert.equal(h.requests.length, before, 'ordinary poll must not compete with setup lock');
  release(); await pending;
  assert.equal(h.requests.length, before + 1, 'successful apply loads a fresh roster');
});

test('curated setup HTTP failures remain actionable plain text and clear approval', async () => {
  const h = harness({ applyError: Object.assign(new Error('Source range <review> changed'), { status: 409 }) });
  h.controller.setContext({ id: 'r1', name: 'Staging' }, true);
  await settle(); await h.el('ciReviewRows').onclick();
  h.el('ciSetupConfirm').checked = true; await h.el('ciApplySetup').onclick();
  assert.match(h.el('ciReadinessResult').textContent, /HTTP 409.*Source range <review> changed/);
  assert.equal(h.el('ciSetupApproval').hidden, true);
});

test('only pre-initialization row noise is aggregated; post-init errors stay visible', async () => {
  const issues = ['Athlete has no verified keyed check-in row', 'Registration or assignment changed; refresh this athlete’s keyed row before check-in.', 'Missing bib, heat or start assignment'];
  const person = { participantKey: 'synthetic', first: 'Synthetic', last: 'Registration', bib: '', issues, registrationChange: { from: {}, to: {} } };
  const warnings = ['Stable keyed check-in rows have not been initialized and reviewed.', 'Unmapped check-in row 2; reconciliation is required.'];
  const h = harness({ warnings, participants: [person], writeReady: false });
  h.controller.setContext({ id: 'r1', name: 'Staging' }, true); await settle();
  assert.match(h.el('ciMessage').textContent, /Check-in setup is required/);
  assert.doesNotMatch(h.el('ciMessage').textContent, /Unmapped check-in row/);
  assert.match(h.el('ciSourceWarningsList').innerHTML, /Unmapped check-in row/);
  assert.doesNotMatch(h.el('ciRows').innerHTML, /no verified keyed|Registration or assignment changed|Review updated details/);
  assert.match(h.el('ciRows').innerHTML, /Missing bib, heat or start assignment/);
  const initialized = harness({ warnings: ['Check-in row integrity changed at row 2; reconciliation is required.'], participants: [person] });
  initialized.controller.setContext({ id: 'r1', name: 'Staging' }, true); await settle();
  assert.match(initialized.el('ciMessage').textContent, /integrity changed/);
  assert.match(initialized.el('ciRows').innerHTML, /no verified keyed|Registration or assignment changed/);
});


test('pending setup approval pauses all background refresh and discard resumes it', async () => {
  const h = harness();
  h.controller.setContext({ id: 'r1', name: 'Staging' }, true);
  await settle(); await h.el('ciReviewWaivers').onclick();
  const before = h.requests.length;
  h.timers.at(-1)(); h.windowEvents.focus(); h.documentEvents.visibilitychange(); h.controller.refresh();
  await settle();
  assert.equal(h.requests.length, before);
  h.el('ciCancelSetup').onclick(); h.timers.at(-1)(); await settle();
  assert.equal(h.requests.length, before + 1);
});

test('expired setup approval is cleared and polling resumes', async () => {
  const h = harness();
  h.controller.setContext({ id: 'r1', name: 'Staging' }, true);
  await settle(); await h.el('ciReviewRows').onclick();
  h.el('ciSetupConfirm').checked = true;
  const before = h.requests.length;
  h.advance(5 * 60 * 1000 + 1); h.timers.at(-1)(); await settle();
  assert.equal(h.requests.length, before + 1);
  assert.equal(h.el('ciSetupApproval').hidden, true);
  assert.equal(h.el('ciSetupConfirm').checked, false);
  assert.match(h.el('ciReadinessResult').textContent, /expired/);
});


test('check-in shows pending feedback immediately and uses confirmed PATCH without a redundant GET', async () => {
  let release;
  const participant = {participantKey:'synthetic-key',first:'Sample',last:'Runner',bib:'1',waiverStatus:'signed',version:'v1',issues:[]};
  const h = harness({participants:[participant],mutationGate:new Promise(resolve=>release=resolve)});
  h.controller.setContext({id:'r1',name:'Race'},true); await settle();
  const before = h.requests.length;
  const button = {disabled:false,dataset:{person:participant.participantKey,ciAction:'check'}};
  h.el('ciRows').onclick({target:{closest:()=>button}});
  assert.match(h.el('ciRows').innerHTML,/Saving…/);
  assert.doesNotMatch(h.el('ciRows').innerHTML,/✓ Done/);
  assert.match(h.el('ciMessage').textContent,/Saving check-in/);
  h.timers.at(-1)(); h.windowEvents.focus(); h.documentEvents.visibilitychange();
  await settle(); assert.equal(h.requests.length,before+1,'background refresh cannot compete with save');
  release(); await settle();
  assert.match(h.el('ciRows').innerHTML,/✓ Done/);
  assert.equal(h.requests.length,before+1,'PATCH already contains verified roster');
});

test('failed check-in still reloads authoritative status instead of claiming success', async () => {
  const participant = {participantKey:'synthetic-key',first:'Sample',last:'Runner',bib:'1',waiverStatus:'signed',version:'v1',issues:[]};
  const h = harness({participants:[participant],mutationError:new Error('Save interrupted')});
  h.controller.setContext({id:'r1',name:'Race'},true); await settle();
  const before=h.requests.length;
  h.el('ciRows').onclick({target:{closest:()=>({disabled:false,dataset:{person:participant.participantKey,ciAction:'check'}})}});
  await settle();
  assert.equal(h.requests.length,before+2);
  assert.doesNotMatch(h.el('ciRows').innerHTML,/✓ Done/);
});


test('email tab waits for the current roster refresh before requesting the same race lock', async () => {
 let release; const h=harness({rosterGate:new Promise(r=>release=r)});
 h.controller.setContext({id:'r1',name:'Race'},true); h.el('ciEmailTab').onclick(); await settle();
 assert.equal(h.requests.length,1); assert.equal(h.el('ciTest').disabled,true);
 release(); await settle();
 assert.equal(h.requests.length,2); assert.match(h.requests[1].path,/^admin-check-in-email\?/);
 assert.doesNotMatch(h.el('ciEmailConfig').textContent,/Loading/);
});

test('an email dashboard request prevents competing timer and focus roster refreshes', async () => {
 let release; const h=harness({emailGate:new Promise(r=>release=r)});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle(); h.el('ciEmailTab').onclick(); await settle();
 const before=h.requests.length; h.timers.at(-1)(); h.windowEvents.focus(); h.documentEvents.visibilitychange(); await settle();
 assert.equal(h.requests.length,before); assert.equal(h.el('ciPreview').disabled,true);
 release(); await settle();
});

test('email dashboard failure remains visible instead of an indefinite loading label', async () => {
 const h=harness({emailError:new Error('Another race operation is running. Refresh and try again.')});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle(); h.el('ciEmailTab').onclick(); await settle();
 assert.match(h.el('ciEmailConfig').textContent,/Another race operation/);
 assert.doesNotMatch(h.el('ciEmailConfig').textContent,/Loading/);
});


test('email view polls only email readiness every thirty seconds without duplicate roster reads', async () => {
 const h=harness(); h.controller.setContext({id:'r1',name:'Race'},true); await settle();
 h.el('ciEmailTab').onclick(); await settle();
 const before=h.requests.length;
 h.advance(8000); h.timers.at(-1)(); h.windowEvents.focus(); h.documentEvents.visibilitychange(); await settle();
 assert.equal(h.requests.length,before,'no duplicate read during email cooldown');
 h.advance(22001); h.timers.at(-1)(); await settle();
 assert.equal(h.requests.length,before+1); assert.match(h.requests.at(-1).path,/^admin-check-in-email\?/);
 assert.match(h.el('ciSync').textContent,/30 seconds/);
});

test('returning to athletes refreshes the roster before permitting check-in', async () => {
 const h=harness(); h.controller.setContext({id:'r1',name:'Race'},true); await settle();
 h.el('ciEmailTab').onclick(); await settle(); const before=h.requests.length;
 h.el('ciAthleteTab').onclick(); await settle();
 assert.equal(h.requests.length,before+1); assert.match(h.requests.at(-1).path,/^admin-check-in\?/);
});


test('test send uses the selected email version and version changes clear the old preview', async () => {
 const h=harness({campaigns:[{campaignId:'saturday-check-in',name:'Saturday'},{campaignId:'sunday-check-in',name:'Sunday'}]});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle(); h.el('ciEmailTab').onclick(); await settle();
 h.el('ciEmailAthlete').value='sample'; h.el('ciEmailVersion').value='sunday-check-in'; h.el('ciTestTo').value='jake@urbaniron.co';
 h.el('ciPreviewFrame').srcdoc='old preview'; h.el('ciPreviewFrame').hidden=false; h.el('ciEmailVersion').onchange();
 assert.equal(h.el('ciPreviewFrame').hidden,true); assert.equal(h.el('ciPreviewFrame').srcdoc,'');
 h.el('ciTest').onclick(); await settle();
 const sent=h.requests.find(r=>r.input?.action==='test').input;
 assert.equal(sent.campaignId,'sunday-check-in'); assert.equal(sent.participantKey,'sample'); assert.equal(sent.testTo,'jake@urbaniron.co');
});


test('a lost save response releases the table and reconciles without replaying the write', async () => {
 let release;
 const person={participantKey:'a',first:'Sample',last:'Runner',bib:'1',waiverStatus:'signed',version:'v1',issues:[]};
 const h=harness({participants:[person],mutationGate:new Promise(resolve=>release=resolve)});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle();
 const click=()=>h.el('ciRows').onclick({target:{closest:()=>({disabled:false,dataset:{person:'a',ciAction:'check'}})}});
 click(); await settle(); h.expireTimeout(35000); await settle();
 assert.equal(h.requests.filter(r=>r.input?.desiredCheckedIn).length,1,'unknown save is never replayed');
 assert.match(h.requests.at(-1).path,/admin-check-in\?/,'timeout reloads authoritative state');
 assert.doesNotMatch(h.el('ciRows').innerHTML,/Saving…|✓ Done/);
 release(); await settle();
 assert.doesNotMatch(h.el('ciRows').innerHTML,/✓ Done/,'late timed-out response cannot overwrite reconciliation');
 click(); await settle();
 assert.equal(h.requests.filter(r=>r.input?.desiredCheckedIn).length,2,'a new deliberate action works without a page reload');
});

test('a stalled roster refresh times out and Retry works without reloading the page', async () => {
 let release; const h=harness({rosterGate:new Promise(resolve=>release=resolve)});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle();
 h.expireTimeout(20000); await settle();
 assert.equal(h.el('ciRetry').hidden,false); assert.match(h.el('ciMessage').textContent,/refresh timed out/);
 release(); await settle();
 h.el('ciRetry').onclick(); await settle();
 assert.equal(h.requests.length,2); assert.equal(h.el('ciRetry').hidden,true);
 assert.match(h.el('ciSync').textContent,/Last synced/);
});

test('a stalled email read releases loading and explains athlete selection after Retry', async () => {
 let release; const h=harness({emailGate:new Promise(resolve=>release=resolve),campaigns:[{campaignId:'saturday-check-in',name:'Saturday'}]});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle();
 h.el('ciEmailTab').onclick(); await settle(); h.expireTimeout(20000); await settle();
 assert.match(h.el('ciEmailActionStatus').textContent,/refresh timed out/);
 release(); await settle(); h.el('ciRetry').onclick(); await settle();
 assert.match(h.el('ciEmailActionStatus').textContent,/Choose an email version and an athlete/);
 h.el('ciEmailVersion').value='saturday-check-in'; h.el('ciEmailAthlete').value='a'; h.el('ciEmailAthlete').onchange();
 assert.equal(h.el('ciTest').disabled,false); assert.equal(h.el('ciPreview').disabled,false);
 assert.match(h.el('ciEmailActionStatus').textContent,/Ready to preview/);
});

test('temporary race lock conflicts retry reads but never replay a mutation', async () => {
 const busy=Object.assign(new Error('Another operation is running'),{status:409,code:'RACE_BUSY'});
 const person={participantKey:'a',first:'Sample',last:'Runner',bib:'1',waiverStatus:'signed',version:'v1',issues:[]};
 const h=harness({rosterErrors:[busy],mutationError:busy,participants:[person]});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle(); h.expireTimeout(250); await settle();
 assert.equal(h.requests.length,2); assert.match(h.el('ciSync').textContent,/Last synced/);
 h.el('ciRows').onclick({target:{closest:()=>({disabled:false,dataset:{person:'a',ciAction:'check'}})}}); await settle();
 assert.equal(h.requests.filter(r=>r.input?.desiredCheckedIn).length,1);
 assert.match(h.el('ciSync').textContent,/Last synced/);
});


test('an interrupted test send reloads delivery status and never resends automatically', async () => {
 let release; const h=harness({emailSendGate:new Promise(resolve=>release=resolve),campaigns:[{campaignId:'saturday-check-in',name:'Saturday'}]});
 h.controller.setContext({id:'r1',name:'Race'},true); await settle(); h.el('ciEmailTab').onclick(); await settle();
 h.el('ciEmailVersion').value='saturday-check-in'; h.el('ciEmailAthlete').value='a'; h.el('ciTestTo').value='jake@urbaniron.co';
 h.el('ciTest').onclick(); await settle(); h.expireTimeout(35000); await settle();
 assert.equal(h.requests.filter(r=>r.input?.action==='test').length,1);
 assert.match(h.requests.at(-1).path,/admin-check-in-email\?/,'read delivery ledger after an unknown send response');
 assert.equal(h.el('ciTest').disabled,false,'loading is released after authoritative refresh');
 release(); await settle();
 assert.equal(h.requests.filter(r=>r.input?.action==='test').length,1);
});


test('emergency contact form preserves draft during polling and submits only the chosen athlete', async () => {
 const participant={participantKey:'contact-key',first:'Sample',last:'Runner',bib:'001',waiverStatus:'signed',version:'v1',issues:[],emergencyContactMissing:true,emergencyContact:{name:'',phone:''}};
 const h=harness({participants:[participant]});h.controller.setContext({id:'r1',name:'Race'},true);await settle();
 const choose={disabled:false,dataset:{person:participant.participantKey,ciAction:'emergency-contact'},closest:()=>null};
 h.el('ciRows').onclick({target:{closest:()=>choose}});
 const change=(field,value)=>h.el('ciRows').oninput({target:{dataset:{ciContact:field},value,setCustomValidity(){}}});
 change('name','Test Contact');change('phone','+1 202 555 0199');
 const before=h.requests.length;h.timers.at(-1)();h.windowEvents.focus();await settle();assert.equal(h.requests.length,before,'do not replace a contact draft with background refresh');
 const phone={value:'+1 202 555 0199',reportValidity:()=>true};const form={querySelectorAll:()=>[{reportValidity:()=>true},phone],querySelector:()=>phone};
 const confirm={disabled:false,dataset:{person:participant.participantKey,ciAction:'confirm'},closest:()=>form};
 h.el('ciRows').onclick({target:{closest:()=>confirm}});await settle();
 const cmd=h.requests.find(r=>r.input?.action==='save-emergency-contact');
 assert.equal(cmd.input.participantKey,'contact-key');assert.equal(cmd.input.confirmation,true);assert.equal(cmd.input.expectedVersion,'v1');
 assert.deepEqual(cmd.input.emergencyContact,{name:'Test Contact',phone:'+1 202 555 0199'});
 assert.match(h.el('ciMessage').textContent,/Emergency contact saved/);
 assert.match(h.el('ciRows').innerHTML,/Review emergency contact/);
});
