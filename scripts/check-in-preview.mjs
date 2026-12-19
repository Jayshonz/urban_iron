/** Local synthetic UI review only. Never deployed; no Sheets, database or mail access. */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { renderCheckInEmail } from '../api/check-in-email-template.js';
import { emailRaceConfiguration } from '../api/check-in-email-service.js';
const port = Number(process.env.CHECK_IN_PREVIEW_PORT || 4187);
const race = { id:'miami-2026-12-20',name:'Miami — Winter 2026',city:'Miami',date:'2026-12-20',status:'Active',athletePortalStatus:'Live',heatsReleased:true,assignmentsLocked:false,checkInEnabled:true,raceSheetId:'preview-only',rawTab:'Synthetic registrations',heatAssignmentTab:'Synthetic assignments',photoRaceSlug:'',photoStatus:'Preview only',lastNewParticipants:'' };
const persons = [['Alex','Morgan','101',1,'7:30 AM','Competitive','M',true,true],['Jordan','Smith','102',1,'7:30 AM','Competitive','L',false,false],['Taylor','Davis','118',2,'7:40 AM','Competitive','S',true,true],['Sam','Wilson','145',4,'8:00 AM','Vibes','M',true,false],['Casey','Miller','162',5,'8:10 AM','Vibes','XL',true,false],['Jamie','Lee','187',6,'8:20 AM','Vibes','S',false,false],['Morgan','Jones','205',7,'8:30 AM','Vibes','L',true,false]].map(([first,last,bib,heatNumber,start,division,shirtSize,waiver,checkedIn])=>({participantKey:`synthetic-${bib}`,first,last,bib,heatNumber:String(heatNumber),heatName:`Heat ${heatNumber}`,start,division,shirtSize,waiverStatus:waiver?'signed':'required',checkedIn,checkedInAt:null,source:checkedIn?'manual':'',version:1,issues:[],emergencyContact:{name:bib==='145'?'':'Preview Contact',phone:bib==='145'?'':'+1 202 555 0199'},emergencyContactMissing:bib==='145',email:`athlete-${bib}@example.invalid`}));
function snapshot() { const checkedIn=persons.filter(p=>p.checkedIn).length;return{raceId:race.id,raceName:race.name,checkInOpen:race.checkInEnabled,heatsReleased:true,writeReady:true,lastSync:new Date().toISOString(),snapshotVersion:'synthetic',warnings:['LOCAL PREVIEW — fictional athletes; changes stay in memory. No email is sent.'],participants:persons.map(({email,...p})=>p),summary:{total:persons.length,checkedIn,remaining:persons.length-checkedIn,missingWaivers:persons.filter(p=>p.waiverStatus!=='signed').length,missingEmergencyContacts:persons.filter(p=>p.emergencyContactMissing).length}}; }
const json=(res,status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
const root=resolve('public');
http.createServer(async(req,res)=>{try{
 const url=new URL(req.url,'http://localhost');
 if(url.pathname.startsWith('/api/')){
 let body={};if(req.method!=='GET'){let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>10000)throw Error('Too large');}body=raw?JSON.parse(raw):{};}
 if(url.pathname.endsWith('/admin-session'))return json(res,200,{configured:true,authenticated:true});
 if(url.pathname.endsWith('/admin-race-registry')){if(req.method==='PATCH')Object.assign(race,body.controls);return json(res,200,req.method==='GET'?{races:[race]}:{race});}
 if(url.pathname.endsWith('/admin-check-in-email')){
 if(body.action==='preview'){const p=persons.find(p=>p.participantKey===body.participantKey);return json(res,p?200:404,p?{preview:renderCheckInEmail({race:emailRaceConfiguration(race),participant:p})}:{error:'Select synthetic athlete'});}
 if(req.method!=='GET')return json(res,503,{error:'Local preview cannot send email or change campaign state.'});
 return json(res,200,{raceId:race.id,configuration:{provider:'sendgrid',from:'Urban Iron <passes@example.invalid>',replyTo:'race-team@example.invalid',configured:false,enabled:false,blockingReasons:['Preview only — email sending disabled.'],testDefaultTo:'jake@urbaniron.co'},participants:persons.map(({participantKey,first,last,bib})=>({participantKey,name:`${first} ${last}`,bib})),campaigns:[{campaignId:'saturday-check-in',name:'Saturday, December 19',scheduledAt:'2026-12-19T12:00:00Z',state:'Draft',eligibleCount:5,invalidCount:0},{campaignId:'sunday-check-in',name:'Sunday, December 20',scheduledAt:'2026-12-20T10:00:00Z',state:'Draft',eligibleCount:5,invalidCount:0}],log:[]});
 }
 if(url.pathname.endsWith('/admin-check-in')||url.pathname.endsWith('/admin-check-in-waiver')){
 if(req.method!=='GET'){
 const p=persons.find(p=>p.participantKey===body.participantKey);if(!p)return json(res,404,{error:'Synthetic athlete not found'});
 if(p.version!==body.expectedVersion)return json(res,409,{error:'Synthetic version changed'});
 if(body.action==='save-emergency-contact'){const contact=body.emergencyContact||{};if(!String(contact.name||'').trim()||String(contact.phone||'').replace(/\D/g,'').length<7)return json(res,400,{error:'Emergency contact required'});p.emergencyContact={name:String(contact.name).trim(),phone:String(contact.phone).trim()};p.emergencyContactMissing=false;}
 else if('desiredWaiverStatus'in body){if(p.checkedIn)return json(res,409,{error:'Reverse check-in first'});p.waiverStatus=body.desiredWaiverStatus;}
 else{if(body.desiredCheckedIn&&p.emergencyContactMissing)return json(res,409,{error:'Emergency contact required'});if(body.desiredCheckedIn&&p.waiverStatus!=='signed')return json(res,409,{error:'Waiver required'});if(!body.desiredCheckedIn&&!body.confirmation)return json(res,400,{error:'Confirm undo'});p.checkedIn=body.desiredCheckedIn;p.checkedInAt=p.checkedIn?new Date().toISOString():null;p.source='admin';}
 p.version+=1;
 }return json(res,200,snapshot());}
 return json(res,404,{error:'Preview endpoint unavailable'});
 }
 let path=url.pathname==='/races'||url.pathname==='/'?'/admin.html':url.pathname.replace(/^\/races\//,'/');
 const file=resolve(root,'.'+path);if(!file.startsWith(root+'/'))return json(res,404,{});
 let data=await readFile(file);
 if(extname(file)==='.html')data=Buffer.from(data.toString().replace(/<script src="https:\/\/athletes\.urbaniron\.co\/analytics\.js"[^>]*><\/script>/g,''));
 const type={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png'}[extname(file)]||'application/octet-stream';
 res.writeHead(200,{'content-type':type,'cache-control':'no-store'});res.end(data);
}catch{json(res,500,{error:'Local preview error'});}}).listen(port,'127.0.0.1',()=>console.log(`Synthetic review server: http://127.0.0.1:${port}/races`));
