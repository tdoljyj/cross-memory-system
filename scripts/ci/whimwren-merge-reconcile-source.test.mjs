import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {verifyReconcileSource,verifyReconcileRegistration,SOURCE_FILE,WORKFLOW_FILE,canonical,hash} from './whimwren-merge-reconcile-source.mjs';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取

// 已审定的候选工作流摘要，原样内联自 merge-reconcile-config.mjs#MERGE_RECONCILE_WORKFLOW_SHA256（该模块随执行器删除；
// 常驻已不再装载这份配置，测试只借这个常量钉住 Source）。
// Whimwren 改名 B4（PR-2）：工作流去掉 WHIMWREN_ADMISSION_WHIMWREN_TOKEN 回退，摘要重钉（原 0c2b7a07…）。
const MERGE_RECONCILE_WORKFLOW_SHA256='63fab9cae6d748e62fa3a648de8e51a5fc7d19d3de3e640998829f85e1aaeab8';

const root=path.resolve(new URL('../../',import.meta.url).pathname.replace(/^\/([A-Za-z]:)/,'$1'));
const yaml=createRequire(cloudPackageJson())('yaml');
const raw=()=>fs.readFileSync(path.join(root,WORKFLOW_FILE),'utf8');

test('registered complete Source and Role match the fixed self-owned default-branch controller',()=>{
  const source=verifyReconcileSource(root),workflow=yaml.parse(raw());
  assert.deepEqual(workflow.jobs.reconcile,source.role.definition);
  assert.equal(source.role.sha256,hash(JSON.stringify(canonical(workflow.jobs.reconcile))));
  assert.equal(source.workflow.sha256,MERGE_RECONCILE_WORKFLOW_SHA256);
  assert.equal(source.executionAuthority,false);assert.equal(source.hostQualification,'separate_required');
  assert.deepEqual(workflow.on,{workflow_dispatch:{inputs:{reconcile_request_id:{description:'Wake-up identity only; never a PR, head or permission',type:'string',required:true}}}});
  assert.equal(workflow.jobs.reconcile.if,"github.ref == 'refs/heads/main'");
  assert.equal(workflow.jobs.reconcile.environment,'whimwren-admission');
  assert.deepEqual(workflow.jobs.reconcile.concurrency,{group:'whimwren-merge-executor','cancel-in-progress':false});
  assert.equal(workflow.jobs.reconcile.steps[0].with.ref,'main');
  assert.equal(workflow.jobs.reconcile.steps[0].with['persist-credentials'],false);
  assert.equal(workflow.jobs.reconcile.steps.findIndex(x=>x.run==='node scripts/ci/whimwren-merge-reconcile-source.mjs'),3);
  assert.equal(workflow.jobs.reconcile.steps.findIndex(x=>x.env?.WHIMWREN_ADMISSION_APP_PRIVATE_KEY),4);
  assert.equal(raw().includes('actions/upload-artifact@'),false);
  assert.equal(raw().includes('actions/cache@'),false);
});

test('changed byte/Role, omitted dependency and claimed authority cannot become registered Source',()=>{
  const manifest=fs.readFileSync(path.join(root,SOURCE_FILE),'utf8');
  const alterations=[s=>{s.executionAuthority=true;},s=>{s.hostQualification='qualified';},
    s=>{s.runnerHookException=true;},s=>{s.role.definition['runs-on']='ubuntu-slim';},
    s=>{s.role.definition.permissions={contents:'write'};s.role.sha256=hash(JSON.stringify(canonical(s.role.definition)));},
    s=>{s.files={};},s=>{s.files=null;},s=>{s.files=[];}];
  for(const alter of alterations){const changed=JSON.parse(manifest);alter(changed);
    assert.throws(()=>verifyReconcileSource(root,(name,encoding)=>name===path.join(root,SOURCE_FILE)?JSON.stringify(changed):fs.readFileSync(name,encoding)),/UNQUALIFIED/);}
  assert.throws(()=>verifyReconcileSource(root,(name,encoding)=>name===path.join(root,WORKFLOW_FILE)?raw()+'\n':fs.readFileSync(name,encoding)),/UNQUALIFIED/);
});

test('mechanical policy bytes are part of the complete reconcile Source and cannot be omitted or substituted',()=>{
  const policy='config/whimwren-mechanical-files.json';
  const manifest=JSON.parse(fs.readFileSync(path.join(root,SOURCE_FILE),'utf8'));
  assert.equal(Object.hasOwn(manifest,'files'),false);
  assert.equal(verifyReconcileSource(root).files[policy],hash(fs.readFileSync(path.join(root,policy))));
  assert.throws(()=>verifyReconcileSource(root,(name,encoding)=>name===path.join(root,policy)?fs.readFileSync(name,'utf8')+'\n':fs.readFileSync(name,encoding)),/UNQUALIFIED/);
});

// 已删：原用例校验 companion 的 merge-reconcile 配置（merge-reconcile-config.mjs），该配置随常驻执行器一起退役。

test('B4 rename: the registration schema is read under the new name and the old one; any other is refused',()=>{
  const as=schema=>(name,encoding)=>name===path.join(root,SOURCE_FILE)
    ?fs.readFileSync(name,'utf8').replace('"schema": "whimwren.merge-reconcile-source/1"',`"schema": "${schema}"`):fs.readFileSync(name,encoding);
  for(const schema of ['whimwren.merge-reconcile-source/1','whimwren.merge-reconcile-source/1'])
    assert.equal(verifyReconcileRegistration(root,as(schema)).schema,schema);
  assert.throws(()=>verifyReconcileRegistration(root,as('other.merge-reconcile-source/1')),/UNQUALIFIED/);
});
