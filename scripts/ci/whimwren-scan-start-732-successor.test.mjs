import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {parseWorkflowProfiles,registeredWorkflowSource,compileRegisteredWorkflow,roleDefinitionDigest,workflowBlob} from './whimwren-workflow-profile.mjs';
import {registeredBootstrapOrdinarySuccessor,gateFindings,sha256Hex} from './whimwren-work-admission.mjs';
const root=new URL('../../',import.meta.url),fixture='work/actions-hosted-migration/independent-ci-v1/test/fixtures/scan-start-prereg/';
const yaml=createRequire(new URL('apps/whimwren-cloud/package.json',root))('yaml');
const info=JSON.parse(fs.readFileSync(new URL(fixture+'gitleaks-732-source.json',root))),row=info.row;
const text=fs.readFileSync(new URL(fixture+'gitleaks-732.yml',root),'utf8');
// Whimwren 改名 B4（PR-2）：盘上 gitleaks.yml 已是预登记的安全改名后一版；往前比先取预登记时已装的前一版（Git 对象）。
const safeRename=JSON.parse(fs.readFileSync(new URL('scripts/ci/fixtures/whimwren-b4-gated-safe-rename.json',root),'utf8')).rows;
// Whimwren 改名 B4（第三轮）：盘上 gitleaks.yml 又装上第三轮预登记的下一版；先按 fixture 的逐字替换倒回 PR-2 装上的那一版。
const r3=JSON.parse(fs.readFileSync(new URL('scripts/ci/fixtures/whimwren-b4-relay-audience-prereg.json',root),'utf8'));
// 第四轮（只认新名）装上后，先倒回第三轮那一版。
const r4=JSON.parse(fs.readFileSync(new URL('scripts/ci/fixtures/whimwren-b4-single-name-prereg.json',root),'utf8'));
const unwind=(set,file,now)=>{const r=set.rows.find(x=>x.file===file);if(!r||!set.installed)return now;
  assert.equal(workflowBlob(now),r.after,file);
  const back=r.swaps.reduce((t,[from,to,count])=>{assert.equal(t.split(to).length,count+1,to);return t.split(to).join(from);},now);
  assert.equal(workflowBlob(back),r.before,file);return back;};
const readInstalled=file=>{const now=unwind(r3,file,unwind(r4,file,fs.readFileSync(new URL(file,root),'utf8'))),r=safeRename.find(x=>x.file===file);
  return r&&workflowBlob(now)===r.after?execFileSync('git',['cat-file','blob',r.before],{cwd:new URL('.',root),encoding:'utf8'}):now;};
const profiles=parseWorkflowProfiles(fs.readFileSync(new URL('scripts/ci/whimwren-gated-proof-profiles.json',root)));
const roleSpecs=JSON.parse(fs.readFileSync(new URL('scripts/ci/whimwren-gated-proof-role-specs.json',root)));
const before=registeredWorkflowSource(profiles,row.file,row.predecessor_blob).profile.source_yaml;
const check=(baseText=before,headText=text,extra={})=>registeredBootstrapOrdinarySuccessor({file:{filename:row.file,status:'modified'},baseText,headText,profiles,roleSpecs,...extra});
test('732 successor is full-byte registered with complete role and unchanged physical gate',()=>{
  assert.equal(info.ownerSourceAccepted,false);
  assert.equal(workflowBlob(text),row.candidate_blob);assert.equal(sha256Hex(text),row.candidate_sha256);
  // Whimwren 改名 B7 第 3 步：盘上 gitleaks.yml 的 scan-start 钉住值已换成读取方改名那一版；还原那一个 sha256 就是 732 这一版。
  // Whimwren 改名 B4：盘上这一版之后又把准入闸门的两个作业变量改成 WHIMWREN_ 新名；先把这两处改回旧名。
  const disk=['ADMISSION_GATE_SOURCE','ADMISSION_GATE_WAIT_SECONDS'].reduce((t,key)=>{
    assert.equal(t.split(`          WHIMWREN_${key}:`).length,2,key);return t.replace(`          WHIMWREN_${key}:`,`          CLUED_${key}:`);},
    readInstalled(row.file));
  assert.equal(text,disk.replace('echo "4e613040bf432bbf15606ecae89faf2d36020786d201c14710362e527f57b118  $RUNNER_TEMP/clued-scan-start.mjs"',
    'echo "02eea1acaecc39ec179ac4201246509152dbf7bb7119687fb7cf640fb86146e1  $RUNNER_TEMP/clued-scan-start.mjs"'));
  assert.notEqual(text,disk);
  const definition=yaml.parse(text),roles=roleSpecs.workflows[row.file].sources[row.candidate_blob];
  assert.deepEqual(roles.map(({job_id,definition_sha256})=>({job_id,definition_sha256})),row.roles);
  assert.equal(roleDefinitionDigest(definition.jobs[roles[0].job_id]),row.roles[0].definition_sha256);
  const compiled=compileRegisteredWorkflow(text,{primary_ids:roles.map(r=>r.job_id),parseYaml:yaml.parse,accepted_roles:roles});
  assert.deepEqual(compiled,registeredWorkflowSource(profiles,row.file,row.candidate_blob).profile);
  assert.deepEqual(gateFindings(text,text),[]);
  const positive=check();assert.equal(positive.passed,true);assert.equal(positive.execution_authority,false);
  assert.equal(positive.host_qualification,'separate_required');assert.equal(check(text,text).passed,true);
  assert.equal(check(text,before).passed,false);
  const earlier=registeredWorkflowSource(profiles,row.file,'e6fafbb0a40ce37795f1e50bbda03cd33fbf40e0').profile.source_yaml;
  assert.equal(check(earlier,text).passed,false,'a generation cannot be skipped');
});
test('732 exact pin, gate, role and public helper mutations are not granted by caller catalogues',()=>{
  for(const changed of [text+'# unregistered\n',text.replace('f21a46cb2a0c','a21a46cb2a0c'),
    text.replace('d395d46b18aa','a395d46b18aa'),text.replace("needs.admission-gate.outputs.admitted == 'true' &&",'always() &&'),
    text.replace('Acquire one-time scan permission','Skip scan permission')])assert.equal(check(before,changed).passed,false);
  const p=structuredClone(profiles);p.workflows[row.file].accepted_sources=p.workflows[row.file].accepted_sources.filter(s=>s.workflow_blob!==row.candidate_blob);
  assert.equal(check(before,text,{profiles:p}).passed,false);
  const r=structuredClone(roleSpecs);r.workflows[row.file].sources[row.candidate_blob][0].definition.steps.push({run:'echo unregistered'});
  assert.equal(check(before,text,{roleSpecs:r}).passed,false);
});
