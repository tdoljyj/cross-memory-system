import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {PUBLISHER_SOURCE_PIN_FIX} from '../ci/clued-production-publisher-source.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const SCRIPT=path.join(ROOT,'scripts/ci/clued-publisher-source-pins.mjs');
const REGISTRY='scripts/ci/clued-production-publisher-sources.json';
const WORKFLOW='.github/workflows/clued-cloud-production-release.yml';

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
  assert.equal(PUBLISHER_SOURCE_PIN_FIX,'node scripts/ci/clued-publisher-source-pins.mjs --root <checkout> --write');
});
