import assert from 'node:assert/strict';
import {retiredCatalogue} from './fixtures/retired-gated-proof-catalogue.mjs';
import fs from 'node:fs';
import test from 'node:test';
import {parseWorkflowProfiles,workflowBlob} from './whimwren-workflow-profile.mjs';
import {COMPONENT_VERSION,recognizeCatalogueWorkflow,createCatalogueSourceReader,REGISTERED_SOURCE,
  SOURCE_ONLY_METADATA_PINS} from './whimwren-source-only-workflow.mjs';
const load=()=>({registry:parseWorkflowProfiles(fs.readFileSync(new URL('./whimwren-gated-proof-profiles.json',import.meta.url))),
  roleSpecs:JSON.parse(fs.readFileSync(new URL('./whimwren-gated-proof-role-specs.json',import.meta.url)))});
// Ordinary registered Source fixtures (whimwren-components, deleted with its entries) come from the last catalogue that had them.
const loadRetired=()=>{const {registry,specs}=retiredCatalogue();return {registry,roleSpecs:specs};};
// An ordinary registered Source, as a well-formed request whose refusal can only come from the edit under test.
const ORDINARY='.github/workflows/whimwren-components.yml';
const input=(world=loadRetired())=>({...world,file:ORDINARY,blob:world.registry.workflows[ORDINARY].workflow_blob});
// External2 / native617 退役（2026-12-24）：两个交接工作流和派发工作流都已删除，
// SOURCE_ONLY_METADATA_PINS 为空，不再有“只认元数据、停用”的 Source。
const RETIRED={'.github/workflows/whimwren-handover-external-qualification.yml':'1553845a2bbf3b6faf6f03db162567abd69d6d09',
  '.github/workflows/whimwren-handover-disposable-idle.yml':'a7c84c2e7d615f4c677cbf5e62d104e5dba970fb'};
function denied(args){const r=recognizeCatalogueWorkflow(args);assert.equal(r.source_identified,false);assert.equal(r.execution_eligible,false);
  assert.equal(r.kind,null);assert.equal(r.reason,'CATALOGUE_SOURCE_NOT_IDENTIFIED');assert.equal(Object.hasOwn(r,'passed'),false);}

test('ordinary registered Source retains independent legacy roles and input is not mutated',()=>{
  const world=loadRetired(),file='.github/workflows/whimwren-components.yml',blob=world.registry.workflows[file].workflow_blob;
  const before=JSON.stringify(world),r=recognizeCatalogueWorkflow({...world,file,blob});
  assert.equal(COMPONENT_VERSION,JSON.parse(fs.readFileSync(new URL('../../config/whimwren-components.json',import.meta.url))).components.find(c=>c.id==='script.source-only-workflow').version);assert.equal(r.source_identified,true);assert.equal(r.kind,REGISTERED_SOURCE);
  assert.equal(r.execution_eligible,true);assert.ok(r.roles.length>0);
  assert.equal(Object.hasOwn(r,'passed'),false);assert.equal(Object.hasOwn(r,'NativeProof'),false);
  assert.equal(JSON.stringify(world),before);assert.ok(Object.isFrozen(r)&&Object.isFrozen(r.profile)&&Object.isFrozen(r.roles));
  assert.notEqual(r.profile,world.registry.workflows[file]);
});

test('External2 retired: no Source-only metadata pin remains and the former disabled subjects are never identified',()=>{
  assert.deepEqual(Object.keys(SOURCE_ONLY_METADATA_PINS),[]);assert.ok(Object.isFrozen(SOURCE_ONLY_METADATA_PINS));
  const world=load();
  assert.deepEqual(world.registry.native617_pending_sources,[]);assert.deepEqual(world.roleSpecs.native617_pending_sources,[]);
  for(const [file,blob] of Object.entries(RETIRED)){
    assert.equal(fs.existsSync(new URL('../../'+file,import.meta.url)),false,file);
    denied({...world,file,blob});assert.equal(createCatalogueSourceReader(world)({file,blob}).source_identified,false);
  }
});

test('caller overrides and unknown inputs never authorize a Source',()=>{
  for(const extra of [{host_qualified:true},{execution_eligible:true},{operator_accepted:true}])denied({...input(),...extra});
  for(const missing of ['registry','roleSpecs','file','blob']){const args=input();delete args[missing];denied(args);}
  denied(undefined);denied(null);denied({});denied({...input(),blob:'UNKNOWN'});
});

test('accessors, proxies, functions, cycles and foreign errors are refused without reading error details',()=>{
  let getters=0,strings=0;const foreign={get code(){getters++;return 'FOREIGN_VALUE';},toString(){strings++;return 'FOREIGN_VALUE';}};
  const args=input();Object.defineProperty(args,'registry',{enumerable:true,get(){getters++;throw foreign;}});denied(args);
  for(const trap of ['ownKeys','getPrototypeOf','getOwnPropertyDescriptor'])denied(new Proxy(input(),{[trap](){throw foreign;}}));
  const cyclic=input();cyclic.registry.cycle=cyclic;denied(cyclic);
  const fn=input();fn.roleSpecs.extra=()=>true;denied(fn);
  assert.equal(getters,0);assert.equal(strings,0);
});

test('ordinary Source recognition still rejects missing, partial or altered independent roles',()=>{
  const file='.github/workflows/whimwren-components.yml';
  for(const edit of [w=>{delete w.roleSpecs.workflows[file];},w=>{const b=w.registry.workflows[file].workflow_blob;w.roleSpecs.workflows[file].sources[b]=[];},
    w=>{const b=w.registry.workflows[file].workflow_blob;w.roleSpecs.workflows[file].sources[b][0].definition={steps:[]};}]){
    const world=loadRetired(),blob=world.registry.workflows[file].workflow_blob;edit(world);denied({...world,file,blob});
  }
});

test('every existing ordinary registered profile keeps its ordinary classification',()=>{
  const world=load();let count=0;
  for(const [file,row] of Object.entries(world.registry.workflows))for(const profile of [row,...(row.accepted_sources??[])]){
    const r=recognizeCatalogueWorkflow({...world,file,blob:profile.workflow_blob});
    assert.equal(r.source_identified,true,file);assert.equal(r.kind,REGISTERED_SOURCE,file);
    assert.equal(r.execution_eligible,true,file);count++;
  }
  assert.ok(count>0);
});

test('disk/3 wire input classifies ordinary Sources without mutating its wire catalogue',()=>{
  const world=load(),wire=JSON.parse(fs.readFileSync(new URL('./whimwren-gated-proof-profiles.json',import.meta.url))),before=JSON.stringify(wire);
  assert.equal(wire.schema,'whimwren.gated-proof-profiles/3');
  const [file,row]=Object.entries(world.registry.workflows)[0];
  const r=recognizeCatalogueWorkflow({...world,registry:wire,file,blob:row.workflow_blob});
  assert.equal(r.source_identified,true);assert.equal(r.kind,REGISTERED_SOURCE);
  assert.equal(JSON.stringify(wire),before);
});

test('factory ordinary cache is immutable static data and a fresh factory validates changed source anew',()=>{
  const world=loadRetired(),file='.github/workflows/whimwren-components.yml',blob=world.registry.workflows[file].workflow_blob,
    reader=createCatalogueSourceReader(world),first=reader({file,blob});
  assert.equal(first.source_identified,true);assert.equal(reader({file,blob}),first);
  world.registry.workflows[file].source_yaml+=' changed';
  assert.equal(reader({file,blob}),first,'private snapshot must not refer to mutable caller data');
  assert.equal(createCatalogueSourceReader(world)({file,blob}).source_identified,false);
  assert.throws(()=>{first.profile.execution_eligible=false;},TypeError);
  assert.equal(reader({file,blob}).execution_eligible,true);
});

test('factory and per-read getter/proxy inputs refuse without foreign error inspection',()=>{
  let getters=0,strings=0;const foreign={get code(){getters++;return 'FOREIGN_VALUE';},toString(){strings++;return 'FOREIGN_VALUE';}};
  const world=loadRetired(),request={file:ORDINARY,blob:world.registry.workflows[ORDINARY].workflow_blob};
  const getter={roleSpecs:world.roleSpecs};Object.defineProperty(getter,'registry',{enumerable:true,get(){getters++;throw foreign;}});
  assert.equal(createCatalogueSourceReader(getter)(request).source_identified,false);
  for(const trap of ['ownKeys','getPrototypeOf','getOwnPropertyDescriptor']){
    assert.equal(createCatalogueSourceReader(new Proxy(world,{[trap](){throw foreign;}}))(request).source_identified,false);
    assert.equal(createCatalogueSourceReader(world)(new Proxy(request,{[trap](){throw foreign;}})).source_identified,false);
  }
  const readGetter={blob:request.blob};Object.defineProperty(readGetter,'file',{enumerable:true,get(){getters++;throw foreign;}});
  assert.equal(createCatalogueSourceReader(world)(readGetter).source_identified,false);
  assert.equal(getters,0);assert.equal(strings,0);
});

// So every registered workflow's committed bytes must be identified with exactly its primary roles; all misses are reported at once.
test('every registered workflow file is identified at its committed bytes with roles equal to its primary ids',()=>{
  const world=load(),reader=createCatalogueSourceReader(world),misses=[];
  for(const file of Object.keys(world.registry.workflows)){
    const url=new URL('../../'+file,import.meta.url);
    if(!fs.existsSync(url)){misses.push(file+': missing from the tree');continue;}
    const r=reader({file,blob:workflowBlob(fs.readFileSync(url,'utf8'))});
    if(!r.source_identified){misses.push(file+': not a registered Source');continue;}
    const roles=r.roles.map(role=>role.job_id).sort(),ids=[...r.profile.primary_ids].sort();
    if(JSON.stringify(roles)!==JSON.stringify(ids))misses.push(file+': roles '+roles.join(',')+' != primary_ids '+ids.join(','));
  }
  assert.deepEqual(misses,[]);
});

test('one request reader retains every registered profile while repeated lookups reuse private descriptors',()=>{
  const world=load(),reader=createCatalogueSourceReader(world);
  for(const [file,row] of Object.entries(world.registry.workflows))for(const profile of [row,...(row.accepted_sources??[])]){
    const request={file,blob:profile.workflow_blob},first=reader(request);
    assert.equal(first.source_identified,true,file);assert.equal(first.kind,REGISTERED_SOURCE,file);
    assert.equal(reader(request),first);
  }
});
