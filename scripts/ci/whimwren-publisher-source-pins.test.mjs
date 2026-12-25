import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {PUBLISHER_SOURCE_PIN_FIX} from '../ci/whimwren-production-publisher-source.mjs';
import {roleDefinitionDigest} from '../ci/whimwren-workflow-profile.mjs';
import {publisherSourcePins} from '../ci/whimwren-publisher-source-pins.mjs';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const SCRIPT=path.join(ROOT,'scripts/ci/whimwren-publisher-source-pins.mjs');
const REGISTRY='scripts/ci/whimwren-production-publisher-sources.json';
const WORKFLOW='.github/workflows/whimwren-cloud-production-release.yml';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'publisher-source-pins-'));
  for(const name of [REGISTRY,WORKFLOW]){
    const target=path.join(dir,name);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(path.join(ROOT,name),target);
  }
  t.after(()=>{
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(dir).startsWith('publisher-source-pins-'));
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  return dir;
}
const read=(root,name)=>fs.readFileSync(path.join(root,name),'utf8').replace(/\r\n/g,'\n');
const run=(root,...extra)=>spawnSync(process.execPath,[SCRIPT,'--root',root,...extra],{cwd:ROOT,encoding:'utf8'});
const appendComment=root=>fs.appendFileSync(path.join(root,WORKFLOW),'# stale pin fixture comment\n');
const registryOf=root=>JSON.parse(read(root,REGISTRY));
const lastSources=registry=>Object.fromEntries(Object.entries(registry.workflows).map(([file,entry])=>[file,entry.sources.slice(-1)[0]]));
const YAML=createRequire(cloudPackageJson())('yaml');
// Accepted roles recomputed from the fixture workflow's present bytes.
const acceptedRoles=(root,file)=>{
  const doc=YAML.parseDocument(fs.readFileSync(path.join(root,file),'utf8'),{uniqueKeys:true});
  const jobs=doc.toJS({maxAliasCount:0}).jobs;
  return Object.keys(jobs).sort().map(job_id=>({job_id,definition_sha256:roleDefinitionDigest(jobs[job_id])}));
};
// Byte checks use Buffer.equals: a deepEqual diff of two large registries
// exhausts host memory when they differ.
const rawRegistry=root=>fs.readFileSync(path.join(root,REGISTRY));
const editRegistry=(root,edit)=>{const r=JSON.parse(rawRegistry(root).toString('utf8'));edit(r);fs.writeFileSync(path.join(root,REGISTRY),JSON.stringify(r,null,2)+'\n');};

test('an unmodified copy of the registry and workflow reports pins in sync without writing',t=>{
  const root=fixture(t),before=read(root,REGISTRY);
  const result=run(root);
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/pins in sync/);
  assert.equal(read(root,REGISTRY),before);
});

test('a workflow byte change is reported as workflow_blob and source_sha256 mismatches',t=>{
  const root=fixture(t);
  appendComment(root);
  const before=read(root,REGISTRY);
  const result=run(root);
  assert.equal(result.status,1);
  assert.match(result.stderr,/workflow_blob/);
  assert.match(result.stderr,/source_sha256/);
  assert.equal(read(root,REGISTRY),before);
});

test('--write re-pins only the current source of each workflow and the check then passes',t=>{
  const root=fixture(t);
  appendComment(root);
  const before=registryOf(root);
  const written=run(root,'--write');
  assert.equal(written.status,0,written.stderr);
  assert.match(written.stdout,/pins written/);
  const after=registryOf(root);
  for(const file of Object.keys(before.workflows)){
    assert.deepEqual(after.workflows[file].sources.slice(0,-1).map(s=>JSON.stringify(s)),
      before.workflows[file].sources.slice(0,-1).map(s=>JSON.stringify(s)),file);
    assert.notEqual(JSON.stringify(after.workflows[file].sources.slice(-1)[0]),
      JSON.stringify(before.workflows[file].sources.slice(-1)[0]),file);
    // roles keys are exactly the sources' blobs; the current one maps to the
    // recomputed accepted roles, historical ones keep their values.
    const blobs=after.workflows[file].sources.map(s=>s.workflow_blob);
    assert.deepEqual(Object.keys(after.roles[file]).sort(),[...blobs].sort(),file);
    assert.deepEqual(after.roles[file][blobs.at(-1)],acceptedRoles(root,file),file);
    for(const blob of blobs.slice(0,-1))assert.deepEqual(after.roles[file][blob],before.roles[file][blob],file);
  }
  const verified=run(root);
  assert.equal(verified.status,0,verified.stderr);
  assert.match(verified.stdout,/pins in sync/);
});

test('a second --write leaves the registry bytes unchanged',t=>{
  const root=fixture(t);
  appendComment(root);
  assert.equal(run(root,'--write').status,0);
  const once=fs.readFileSync(path.join(root,REGISTRY));
  const twice=run(root,'--write');
  assert.equal(twice.status,0,twice.stderr);
  assert.match(twice.stdout,/pins written/);
  assert.deepEqual(fs.readFileSync(path.join(root,REGISTRY)),once);
});

test('the publisher error text points at the single --write recompute command',()=>{
  assert.equal(PUBLISHER_SOURCE_PIN_FIX,'node scripts/ci/whimwren-publisher-source-pins.mjs --root <checkout> --write');
});

test('a current source missing role_digests is reported by field and restored by --write',t=>{
  const root=fixture(t);
  editRegistry(root,r=>{for(const entry of Object.values(r.workflows))delete entry.sources.at(-1).role_digests;});
  const checked=run(root);
  assert.equal(checked.status,1);
  assert.deepEqual(checked.stderr.trim().split(/\r?\n/),Object.entries(lastSources(registryOf(root))).map(([file,s])=>`${file} ${s.source_kind} role_digests`));
  const written=run(root,'--write');
  assert.equal(written.status,0,written.stderr);
  for(const s of Object.values(lastSources(registryOf(root))))assert.ok(s.role_digests&&Object.keys(s.role_digests).length);
  const verified=run(root);
  assert.equal(verified.status,0,verified.stderr);
  assert.match(verified.stdout,/pins in sync/);
});

test('a failed post-write self-check leaves the registry bytes unchanged and exits 1',t=>{
  const root=fixture(t);
  // The catalogue identity is outside the five recomputed fields, so the
  // rewrite proceeds and registeredPublisherSource then rejects the result.
  editRegistry(root,r=>{r.repository='example/not-this-repository';});
  appendComment(root);
  const before=rawRegistry(root);
  const result=run(root,'--write');
  assert.equal(result.status,1);
  assert.match(result.stderr,/post-write self-check failed/);
  assert.ok(rawRegistry(root).equals(before),'registry bytes changed');
});

test('an unknown argument is refused without touching the registry',t=>{
  const root=fixture(t),before=rawRegistry(root);
  const result=run(root,'--bogus');
  assert.equal(result.status,1);
  assert.match(result.stderr,/unknown argument: --bogus/);
  assert.ok(rawRegistry(root).equals(before),'registry bytes changed');
});

test('a registry with a UTF-8 BOM is refused in check and --write and its bytes are kept',t=>{
  const root=fixture(t);
  const target=path.join(root,REGISTRY);
  fs.writeFileSync(target,Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),fs.readFileSync(target)]));
  const before=rawRegistry(root);
  const checked=run(root);
  assert.equal(checked.status,1);
  assert.match(checked.stderr,/BOM/);
  appendComment(root);
  const written=run(root,'--write');
  assert.equal(written.status,1);
  assert.match(written.stderr,/BOM/);
  assert.ok(rawRegistry(root).equals(before),'registry bytes changed');
});

test('a registry write that fails part-way is rolled back to the original bytes',t=>{
  const root=fixture(t);
  appendComment(root);
  const target=path.join(root,REGISTRY),before=rawRegistry(root),write=fs.writeFileSync;
  let failed=false;
  // First registry write lands half its bytes and then fails like ENOSPC.
  t.mock.method(fs,'writeFileSync',(file,data,...rest)=>{
    if(!failed&&path.resolve(String(file))===target){
      failed=true;
      write(file,Buffer.from(data).subarray(0,Buffer.byteLength(data)>>1));
      throw Object.assign(new Error('ENOSPC: no space left on device, write'),{code:'ENOSPC'});
    }
    return write(file,data,...rest);
  });
  assert.throws(()=>publisherSourcePins(root,{write:true}),/ENOSPC/);
  t.mock.restoreAll();
  assert.ok(failed);
  assert.ok(rawRegistry(root).equals(before),'registry bytes changed');
});
