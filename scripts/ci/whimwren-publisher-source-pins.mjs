#!/usr/bin/env node
// 本地开发命令（local development command only）：CI never calls this script and
// it grants no execution qualification of any kind（不授予任何执行资格）. It only
// re-pins the current (last) registered publisher dispatch source of each
// workflow in <dir> to that workflow's present bytes, and refreshes the roles
// key for that source. Historical source entries stay byte-identical.
// 起因 task 2c51a94e: 12-01 手工重登记 3 次、12-04 PR-2 卡住 — these pins had
// no generator, so every re-registration was manual and error-prone.
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {PUBLISHER_SOURCE_PATH,compilePublisherSource,registeredPublisherSource} from './whimwren-production-publisher-source.mjs';
import {roleDefinitionDigest} from './whimwren-workflow-profile.mjs';
import {cloudAppPath} from './cloud-app.mjs';

// Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录（apps/whimwren-cloud 或 apps/clued-cloud）的依赖里取。
const require=createRequire(cloudAppPath(fileURLToPath(new URL('../..',import.meta.url)),'package.json'));
const YAML=require('yaml');
// Locked parser shape, identical to whimwren-production-publisher-source.test.mjs.
const parseYaml=text=>{const d=YAML.parseDocument(text,{uniqueKeys:true});if(d.errors.length)throw d.errors[0];return d.toJS({maxAliasCount:0});};
const DEFAULT_ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const FIELDS=Object.freeze(['workflow_blob','source_sha256','source_yaml','workflow_definition','role_digests']);
const refuse=m=>{throw new Error(`publisher Source pins: ${m}`);};
// ignoreBOM keeps a leading BOM in the text, so workflow blobs are computed on
// the file's exact bytes and a BOM registry is refused instead of stripped.
const decode=b=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b);
const block=(value,indent)=>JSON.stringify(value,null,2).split('\n').map((l,i)=>i?indent+l:l).join('\n');
const lineIndent=(text,idx)=>/^[ \t]*/.exec(text.slice(text.lastIndexOf('\n',idx-1)+1))[0];

// End (exclusive) of the JSON value starting at text[start]; string-aware so
// "${{ ... }}" braces inside source_yaml never unbalance the scan.
function jsonEnd(text,start){
  const head=text[start];
  if(head==='"'){
    for(let i=start+1,esc=false;i<text.length;i++){
      const c=text[i];
      if(esc){esc=false;continue;}
      if(c==='\\'){esc=true;continue;}
      if(c==='"')return i+1;
    }
    return refuse('unterminated JSON string');
  }
  if(head==='{'||head==='['){
    let depth=0,inStr=false,esc=false;
    for(let i=start;i<text.length;i++){
      const c=text[i];
      if(inStr){
        if(esc)esc=false;
        else if(c==='\\')esc=true;
        else if(c==='"')inStr=false;
        continue;
      }
      if(c==='"'){inStr=true;continue;}
      if(c==='{'||c==='['){depth++;continue;}
      if(c==='}'||c===']'){depth--;if(!depth)return i+1;}
    }
    return refuse('unterminated JSON value');
  }
  const m=/^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(start));
  if(!m)return refuse('unexpected JSON value');
  return start+m[0].length;
}

// Span of the sources entry holding the given unique workflow_blob.
function sourceEntrySpan(raw,oldBlob){
  const re=/"sources"\s*:/g;
  let m;
  while((m=re.exec(raw))){
    const list=raw.indexOf('[',m.index);
    let pos=list+1;
    while(pos<raw.length&&raw[pos]!==']'){
      if(raw[pos]==='{'){
        const end=jsonEnd(raw,pos);
        if(raw.slice(pos,end).includes(`"${oldBlob}"`))return [pos,end];
        pos=end;
      } else pos++;
    }
  }
  return refuse('current source entry absent');
}
// Recompute the current (last) source of every registered publisher workflow
// from its present bytes in root; optionally re-pin in place. Returns the
// mismatches found ({file,source_kind,field}) and whether bytes were written.
export function publisherSourcePins(root,{write=false}={}){
  root=path.resolve(root);
  const name=PUBLISHER_SOURCE_PATH;
  const raw=decode(fs.readFileSync(path.join(root,name)));
  if(raw.startsWith('\uFEFF'))refuse(`${name} starts with a UTF-8 BOM; JSON readers of the registry reject it — remove the BOM`);
  const registry=JSON.parse(raw);
  const mismatches=[],updates=[];
  for(const [file,entry] of Object.entries(registry.workflows)){
    const text=decode(fs.readFileSync(path.join(root,file)));
    const last=entry.sources.at(-1);
    const value=parseYaml(text);
    const accepted=Object.keys(value.jobs).sort().map(job_id=>({job_id,definition_sha256:roleDefinitionDigest(value.jobs[job_id])}));
    const compiled=compilePublisherSource(file,text,{parseYaml,accepted_roles:accepted,source_kind:last.source_kind,operation:last.operation});
    const rolesStale=!isDeepStrictEqual(registry.roles[file]?.[compiled.workflow_blob],accepted);
    for(const field of FIELDS){
      const stale=field==='role_digests'
        ?!isDeepStrictEqual(compiled.role_digests,last.role_digests)||rolesStale
        :!isDeepStrictEqual(compiled[field],last[field]);
      if(stale)mismatches.push({file,source_kind:last.source_kind,field});
    }
    updates.push({file,text,last,compiled,accepted});
  }
  let written=false;
  if(write&&mismatches.length){
    const out=path.join(root,name);
    let next=raw;
    for(const u of updates.filter(u=>mismatches.some(m=>m.file===u.file))){
      const [es,ee]=sourceEntrySpan(next,u.last.workflow_blob);
      next=next.slice(0,es)+block(u.compiled,lineIndent(next,es))+next.slice(ee);
      const rolesAt=next.search(/"roles"\s*:/);
      const q=`"${u.last.workflow_blob}"`,key=next.indexOf(q,rolesAt);
      if(rolesAt<0||key<0)refuse(`roles key absent: ${u.file}`);
      next=next.slice(0,key)+`"${u.compiled.workflow_blob}"`+next.slice(key+q.length);
      const colon=next.indexOf(':',key+2);
      let vs=colon+1;while(/\s/.test(next[vs]))vs++;
      const ve=jsonEnd(next,vs);
      if(!isDeepStrictEqual(JSON.parse(next.slice(vs,ve)),u.accepted))
        next=next.slice(0,vs)+block(u.accepted,lineIndent(next,vs))+next.slice(ve);
    }
    // Write and self-check with registeredPublisherSource inside one try: a
    // failed (even partial) write or a failed self-check writes the original
    // bytes back and rethrows, as writeControlSourcePins in
    // whimwren-control-source-pins.mjs restores its originals.
    try{
      fs.writeFileSync(out,next);
      const check=JSON.parse(next);
      for(const u of updates)if(!registeredPublisherSource(check,u.file,u.text).passed)
        refuse(`post-write self-check failed: ${u.file}`);
    }catch(error){fs.writeFileSync(out,raw);throw error;}
    written=true;
  }
  return {mismatches,written};
}

if(import.meta.main){
  try{
    let root=DEFAULT_ROOT,write=false;
    for(let i=2;i<process.argv.length;i++){
      const a=process.argv[i];
      if(a==='--root'&&process.argv[i+1])root=path.resolve(process.argv[++i]);
      else if(a==='--write')write=true;
      else refuse(`unknown argument: ${a}`);
    }
    const value=publisherSourcePins(root,{write});
    if(write)console.log('pins written');
    else if(value.mismatches.length){
      for(const m of value.mismatches)console.error(`${m.file} ${m.source_kind} ${m.field}`);
      process.exitCode=1;
    } else console.log('pins in sync');
  }catch(error){console.error(error.message);process.exitCode=1;}
}

