import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {ACTOR_WORKFLOW,compileActorSource,classifyActorSource,trustedActorCatalogue} from './whimwren-standard-runner-actor-source.mjs';
import {ciWorkflows} from './whimwren-merge-slot-ci.mjs';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取
const require=createRequire(cloudPackageJson()),YAML=require('yaml');
const registry=trustedActorCatalogue(),raw=registry.source.source_yaml;
const compile=(text,r=registry)=>compileActorSource(ACTOR_WORKFLOW,text,{parseYaml:s=>YAML.parse(s,{uniqueKeys:true}),roles:r.roles,rows:r.source.rows});
test('actor exact real YAML, all three complete independent roles; no OS authority',()=>{
 assert.deepEqual(compile(raw),registry.source.profile);
 assert.deepEqual(classifyActorSource(registry,ACTOR_WORKFLOW,raw).profile,registry.source.profile);
 assert.equal(classifyActorSource(registry,ACTOR_WORKFLOW,raw).execution_authority,false);
 assert.equal(classifyActorSource(registry,ACTOR_WORKFLOW,raw).host_qualified,false);
 assert.equal(registry.source.profile.pull_request_ci,false);
});
for(const [name,change] of [
 ['Owner filter',s=>s.replace("github.actor_id == '52366662'","github.actor_id != '52366662'")],
 ['main filter',s=>s.replace("github.ref == 'refs/heads/main'","true")],
 ['command',s=>s.replace('--execute','--plan')],
 ['route',s=>s.replace('site-company','site-home')],
 ['gate',s=>s.replace('needs: admission-gate','needs: other')],
 ['permission',s=>s.replace('contents: read','contents: write')],
 ['extra trigger',s=>s.replace('on:\n','on:\n  pull_request:\n')],
 ['row selector',s=>s.replace("inputs.node_id == 'desk-w-591-windows-runner-caches'","true")],
 ['unknown input',s=>s.replace('    inputs:\n','    inputs:\n      command: {type: string}\n')]
])test('actor rejects changed '+name,()=>assert.throws(()=>compile(change(raw))));
test('actor missing, changed or extra full roles never register',()=>{
 for(const mutation of [r=>r.roles.pop(),r=>{r.roles[0].definition.permissions.actions='write';},r=>r.roles.push(r.roles[0]),r=>{r.roles[1].definition_sha256='a'.repeat(64);}]){
  const r=structuredClone(registry);mutation(r);assert.equal(classifyActorSource(r,ACTOR_WORKFLOW,raw).passed,false);
 }
});
test('actor exact Source cannot be self-promoted by flags/unknown catalog fields',()=>{
 for(const mutate of [r=>{r.source.profile.execution_authority=true;},r=>{r.source.profile.pull_request_ci=true;},r=>{r.qualified=true;},r=>{r.default_branch='feature';}]){
  const r=structuredClone(registry);mutate(r);assert.equal(classifyActorSource(r,ACTOR_WORKFLOW,raw).passed,false);
 }
 assert.equal(classifyActorSource(registry,'.github/workflows/other.yml',raw).passed,false);
});
test('actor Source bytes bound before parser, 256KiB remains a real cap',()=>{
 let calls=0;assert.throws(()=>compileActorSource(ACTOR_WORKFLOW,'x'.repeat(262145),{parseYaml:()=>{calls++;},roles:registry.roles,rows:registry.source.rows}));assert.equal(calls,0);
 assert.equal(classifyActorSource(registry,ACTOR_WORKFLOW,raw+'\n').passed,false);
});
test('typed actor excluded from PR count only on exact complete Source; mutated/unknown remain count1',()=>{
 const root=fileURLToPath(new URL('../../',import.meta.url));
 // B7: the workflow file is retired; the registered Source bytes stand in for it here.
 const read=(p)=>p.endsWith('whimwren-standard-runner-actor-sources.json')?Buffer.from(JSON.stringify(registry)):p.endsWith('whimwren-standard-runner-actor-qualification.yml')?Buffer.from(raw):fs.readFileSync(p);
 assert.equal(ciWorkflows(root,()=>['whimwren-standard-runner-actor-qualification.yml'],read).size,0);
 const changed=(p)=>p.endsWith('whimwren-standard-runner-actor-qualification.yml')?Buffer.from(raw.replace('--execute','--plan')):read(p);
 assert.equal(ciWorkflows(root,()=>['whimwren-standard-runner-actor-qualification.yml'],changed).size,1);
});
test('B4 rename: the catalogue schema is read under the new name and the old one; any other is refused',()=>{
 for(const schema of ['whimwren.standard-runner-actor-sources/1','whimwren.standard-runner-actor-sources/1'])
  assert.deepEqual(classifyActorSource({...structuredClone(registry),schema},ACTOR_WORKFLOW,raw).profile,registry.source.profile);
 assert.throws(()=>{const r=classifyActorSource({...structuredClone(registry),schema:'other.standard-runner-actor-sources/1'},ACTOR_WORKFLOW,raw);if(!r||r.passed===false||!r.profile)throw Error('refused');});
});
