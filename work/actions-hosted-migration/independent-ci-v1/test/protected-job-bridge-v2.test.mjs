// C1b compatibility boundary, not a qualification of the legacy provider on another node.
// The callable v1 provider retains its original /1 acceptance and fixed TURING permissions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { canonical, digest } from '../src/proof.mjs';
import { fixtureRecord, NOW } from './resident-v2-fixtures.mjs';
import { deriveBatch, deriveTrainRun, residentBatchKey } from '../src/resident-v2/derive-batch.mjs';
import { trainRunKey } from '../src/resident-v2/train-run.mjs';
import { subject } from './resident-v2-fixtures.mjs';
import { createFullAdmissionPortV2 } from '../src/full-admission-v2.mjs';
import { makeJobV2 } from '../src/job-v2.mjs';

const SID = 'S-1-5-21-1173730660-3877291096-655431861-1015';
const hash = b => createHash('sha256').update(b).digest('hex');
const uuid = '11111111-2222-4333-8444-555555555555';
const identity = { platform: 'win32', arch: 'x64', account: 'whimwren-control', hostname: 'TURING' };

function held(docs, controllerSid = SID) {
  const policy = Buffer.from('{"fixture":true}');
  return Buffer.from(JSON.stringify({ contract: 'whimwren.independent-ci.held-source-bytes/1', controllerSid, expiresAt: new Date(NOW + 3600000).toISOString(),
    documents: Object.fromEntries(Object.entries(docs).filter(([n]) => ['installation.json','acceptance.json','source-manifest.json','signers.json'].includes(n)).map(([n,b]) => [n, Buffer.from(b).toString('base64')])),
    sourceHashes: { 'config/merge-admission-policy.json': hash(policy) }, policyBase64: policy.toString('base64') }));
}

test('all actual current formal/train producers bind the same complete-node hash without selecting a legacy entry', () => {
  const r=fixtureRecord(), s=subject(), key=residentBatchKey(s), batchId=key.slice(0,16)+'-123456789abc';
  const d=deriveBatch({recordDocs:r.docs,subject:s,batchKey:key,batchId,now:NOW});
  const rk=trainRunKey({repo:s.repo,seed:'e'.repeat(64)});
  const tr=deriveTrainRun({recordDocs:r.docs,runId:rk.slice(0,16)+'-abcdef012345',runKey:rk,mode:'shadow',now:NOW});
  const plans=Object.entries({...d.files,...tr.files}).filter(([n])=>n.endsWith('/formal-service-entry.json')).map(([,v])=>JSON.parse(v));
  assert.equal(plans.length,9);
  for(const p of plans){assert.equal(p.contract,'whimwren.independent-ci.fixed-formal-windows-entry/3');assert.equal(p.nodeProfileSha256,digest(r.inputs.node));assert.equal(p.acceptanceSha256,r.recordManifest.acceptanceSha256);}
  const publisher=fs.readFileSync(new URL('../src/independent-control-checks-v2/publisher.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(publisher,/(?:import\(|from\s*)['"][^'"]*independent-control-checks-v1/);
  assert.equal(canonical(r.inputs.node),JSON.stringify(JSON.parse(canonical(r.inputs.node))));
});

test('the actual v2 admission environment cannot inherit an ambient request for the legacy installed consumer', async () => {
  const repo='tdoljyj/cross-memory-system', scope=`project:${uuid}`, policyText='{"fixture":"policy"}';
  const job=makeJobV2({...subject(),testSha:subject().headSha,role:'control-admission',sourceManifestSha256:'d'.repeat(64)});
  const config={domain:'fixture',repository:repo,scope,workspace:os.tmpdir(),sourceManifestSha256:job.sourceManifestSha256,
    evaluatorSha256:digest('FIXTURE_EVALUATOR'),policyText,policySha256:digest(policyText),ciPrincipalBindingId:uuid,
    ciPrincipalQualificationRef:'fixture-qualification',publishableKey:'sb_publishable_fixture',supabaseUrl:'https://fixture.example.invalid'};
  let seen=null;
  const port=createFullAdmissionPortV2({protectedConfig:config,clock:()=>NOW,
    tokenProvider:async()=>({githubToken:'fixture-github',ciAdmissionToken:['whimwren','bnd','fixture123'].join('_'),ciPrincipalBindingId:uuid,ciPrincipalQualificationRef:config.ciPrincipalQualificationRef}),
    modeProvider:async()=>({complete:true,repository:repo,variable:'WHIMWREN_MERGE_ADMISSION_STATE',source:'github-repository-variables',exists:false,observedAt:new Date(NOW).toISOString(),proofRef:'fixture-mode'}),
    recorderProvider:async()=>({domain:'fixture',kind:'independent-controller',observedAt:new Date(NOW).toISOString(),observationRef:'fixture',recorder:{newId:()=>uuid,record(){}}}),
    fetchImpl:async url=>{assert.ok(new URL(url).pathname.endsWith(`/pulls/${job.pr}`));return {ok:true,status:200,json:async()=>({number:job.pr,state:'open',body:`Clued-Work-Claim: ${uuid}\nClued-Work-Scope: ${scope}`,head:{sha:job.headSha,repo:{full_name:repo}},base:{sha:job.baseSha,ref:'main',repo:{full_name:repo}}})};},
    fixtureHooks:{evaluatorReader:()=>'FIXTURE_EVALUATOR',evaluateImpl:async({env})=>{seen=env;return {admitted:false,verdict:'DENIED',reasons:[]};}}});
  const original=process.env.WHIMWREN_EXECUTION_PROVIDER;
  try{
    process.env.WHIMWREN_EXECUTION_PROVIDER='independent-control-checks-v1';
    const facts=await port.evaluatePr(job,{complete:true,pr:job.pr,headSha:job.headSha,baseSha:job.baseSha,paths:['a.txt']});
    assert.equal(facts.reason,'full_admission_rejected');
    assert.ok(seen);assert.equal(Object.hasOwn(seen,'WHIMWREN_EXECUTION_PROVIDER'),false);
  }finally{if(original===undefined)delete process.env.WHIMWREN_EXECUTION_PROVIDER;else process.env.WHIMWREN_EXECUTION_PROVIDER=original;}
});
