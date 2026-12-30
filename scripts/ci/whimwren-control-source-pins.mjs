#!/usr/bin/env node
// Refresh only proven, policy-listed COMPONENT_VERSION changes. Historical
// implementation snapshots, workflow bytes, FullRoles and authority stay bound
// to the caller's trusted base; this command grants no execution qualification.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

export const CONTROL_SOURCE_MODULE='scripts/ci/whimwren-control-workflow-source.mjs';
export const CONTROL_SOURCE_REGISTRY='scripts/ci/whimwren-control-workflow-sources.json';
export const MECHANICAL_POLICY='config/whimwren-mechanical-files.json';
export const CONTROL_SOURCE_PIN_FIX='node scripts/ci/whimwren-control-source-pins.mjs --root <checkout> --base <trusted main commit> --write';
const EXPORT='export const MERGE_RECONCILE_CONTROL_SOURCE=freeze(';
const PROFILE='scripts/ci/whimwren-workflow-profile.mjs';
const DEFAULT_ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const refuse=m=>{throw new Error(`control Source pins: ${m}`);};
const git=(root,args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
const lf=s=>s.replace(/\r\n/g,'\n');
const sha256=text=>createHash('sha256').update(text).digest('hex');
const blob=s=>{const b=Buffer.from(lf(s));return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');};
function readPlain(root,name){
  const full=path.join(root,name);
  for(let p=full;;p=path.dirname(p)){
    const st=fs.lstatSync(p);
    if(st.isSymbolicLink()||(p===full?!st.isFile()||st.size>2**21:!st.isDirectory()))refuse(`not a plain path: ${name}`);
    if(path.dirname(p)===p)break;
  }
  return lf(new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(full)));
}
// Whimwren 改名 B4（PR-2）：可信基线可能早于改名，那里这些文件还叫旧名。
const BEFORE_RENAME=Object.freeze({
  [CONTROL_SOURCE_MODULE]:'scripts/ci/clued-control-workflow-source.mjs',
  [CONTROL_SOURCE_REGISTRY]:'scripts/ci/clued-control-workflow-sources.json',
  [MECHANICAL_POLICY]:'config/clued-mechanical-files.json',
  [PROFILE]:'scripts/ci/clued-workflow-profile.mjs',
});
const REGISTRY_SCHEMA='whimwren.control-workflow-sources/1',REGISTRY_SCHEMA_BEFORE_RENAME='clued.control-workflow-sources/1';
const namedCatalogue=registry=>registry?.schema===REGISTRY_SCHEMA_BEFORE_RENAME?{...registry,schema:REGISTRY_SCHEMA}:registry;
function basePath(root,base,name){
  const old=BEFORE_RENAME[name];
  if(!old||git(root,['ls-tree','-z',base,'--',name])!=='')return name;
  return old;
}
function assertBaseMode(root,base,name,baseName=basePath(root,base,name)){
  const old=git(root,['ls-tree','-z',base,'--',baseName]).match(/^([0-9]{6}) blob [a-f0-9]{40}\t[^\0]+\0$/);
  const current=git(root,['ls-files','--stage','-z','--',name]).match(/^([0-9]{6}) [a-f0-9]{40} 0\t[^\0]+\0$/);
  if(!old||!current||!['100644','100755'].includes(old[1])||current[1]!==old[1])refuse(`file mode differs from trusted base: ${name}`);
  if(process.platform!=='win32'&&Boolean(fs.statSync(path.join(root,name)).mode&0o111)!==(old[1]==='100755'))refuse(`working file mode differs from trusted base: ${name}`);
}
function descriptor(text){
  const start=text.indexOf(EXPORT);
  if(start<0||text.indexOf(EXPORT,start+1)!==-1)refuse('one descriptor export required');
  const a=start+EXPORT.length,b=text.indexOf('\n});',a);
  if(b<0)refuse('descriptor boundary missing');
  const value=JSON.parse(text.slice(a,b+2));
  if(!value||Array.isArray(value)||!value.implementation_blobs)refuse('descriptor invalid');
  return {a,b:b+2,value};
}
function version(text){
  const rows=[...text.matchAll(/^export const COMPONENT_VERSION[ \t]*=[ \t]*(['"])([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?)\1[ \t]*;[ \t]*$/gm)];
  if(rows.length!==1)refuse('exactly one component version marker required');
  return rows[0][2];
}
function withoutVersion(text){version(text);return text.replace(/^(export const COMPONENT_VERSION[ \t]*=[ \t]*['"])[^'"]+(['"][ \t]*;[ \t]*)$/m,'$1<component-version>$2');}
// Same narrow normalisation as the base policy, without executing a mutable
// candidate policy module. Exactly one marker is mandatory in both texts.
function mechanicalVersionOnly(before,after){return withoutVersion(before)===withoutVersion(after);}
// Candidates for a refresh: the descriptor's pinned version-bearing modules that
// the trusted base's one generated-file list declares (no second list). Only a
// pin that still tracks its file at the trusted base follows a version-only
// change; every other pin is historical and stays as it is (see the plan).
// Pinned generated registries (.json) keep their historical pin.
export function controlSourceMechanicalFiles(policy,implementationBlobs){
  if(policy?.schema!==1||policy.repository!=='tdoljyj/cross-memory-system'||!Array.isArray(policy.mechanical_paths)
    ||policy.mechanical_paths.some(p=>typeof p!=='string'))refuse('trusted mechanical policy invalid');
  // Both sections of the one list; a policy from before marker_paths existed lists them as mechanical.
  const listed=[...policy.mechanical_paths,...(Array.isArray(policy.marker_paths)?policy.marker_paths:[])];
  const declared=name=>listed.some(p=>name===p||(typeof p==='string'&&p.endsWith('/**')&&name.startsWith(p.slice(0,-2))));
  const names=Object.keys(implementationBlobs??{}).filter(n=>n.endsWith('.mjs')&&declared(n)).sort();
  if(!names.length)refuse('no mechanical pin declared by trusted policy');
  return names;
}
function projectedDescriptor(value,names){
  const result=structuredClone(value);
  for(const name of names){if(!/^[a-f0-9]{40}$/.test(result.implementation_blobs[name]??''))refuse(`missing mechanical pin: ${name}`);result.implementation_blobs[name]='<mechanical-version-blob>';}
  return result;
}
function initialEntry(registry,file){
  const rows=registry?.workflows?.[file]?.sources;
  if(!Array.isArray(rows)||rows.length!==1||rows[0]?.source_kind!=='merge_reconcile_initial')refuse('one initial reconciliation registration required');
  return rows[0];
}
function projectedRegistry(value,file,names){const result=structuredClone(value),entry=initialEntry(result,file);entry.implementation_blobs=projectedDescriptor({implementation_blobs:entry.implementation_blobs},names).implementation_blobs;return result;}
// Task 788c2598 authorizes these two exact appends. Bind both compiler shapes
// and every appended Source/FullRole independently of the candidate code.
const TRAIN_V2_REGISTRATIONS=[
  ['.github/workflows/clued-merge-slot-ci.yml','73215475c1b1a7098b9aee18fb00bbe05c65bc48',
    'a33f1786c7b07a3eb9a8d2bb682e084c3b56122adce85c8d6064f066796a9286'],
  ['.github/workflows/clued-merge-executor.yml','9bf8f722f369ff16592e2919b58e7ae898d8e566',
    'e36eb2b49426610f9e4b99c9ef0221eae30c6c520d2fe43c137508897fc18b07'],
];
function withoutRegisteredTrainV2(registry,previousShape,nextShape){
  if(sha256(previousShape)!=='b2f9a544b42587519c8124147cb16c7b94baf8dc59ef79aa90aa7b992678556c'||
    sha256(nextShape)!=='fd09f8cabaac542f6ac48ad93041f0bc2d260d82d383e1f27399ac4873e180d9')
    refuse('Source implementation changed beyond its version marker');
  const projected=structuredClone(registry);
  for(const [file,workflowBlob,digest] of TRAIN_V2_REGISTRATIONS){
    const appended=projected.workflows?.[file]?.sources?.pop();
    const roles=projected.roles?.[file];
    if(appended?.workflow_blob!==workflowBlob||sha256(JSON.stringify([appended,roles?.[workflowBlob]]))!==digest)
      refuse('frozen catalogue/Role/workflow/authority changed outside the registered train v2 appends');
    delete roles[workflowBlob];
  }
  return projected;
}
function ensureVersionManifest(manifest,file,text){
  // A marker file is relative to its component root (e.g. root scripts/ci, file whimwren-source-only-workflow.mjs).
  const rows=manifest.components?.filter(c=>typeof c.version_marker?.file==='string'&&path.posix.join(c.root??'.',c.version_marker.file)===file);
  if(rows?.length!==1||rows[0].version!==version(text))refuse(`version/manifest mismatch: ${file}`);
}

export async function planControlSourcePins(root=DEFAULT_ROOT,{base}={}){
  root=path.resolve(root);
  if(!/^[a-f0-9]{40}$/.test(base??''))refuse('exact trusted base commit required');
  git(root,['rev-parse','--verify',`${base}^{commit}`]);
  const before=lf(git(root,['show',`${base}:${basePath(root,base,CONTROL_SOURCE_MODULE)}`]));
  const beforeRegistry=JSON.parse(git(root,['show',`${base}:${basePath(root,base,CONTROL_SOURCE_REGISTRY)}`]));
  const old=descriptor(before);
  let policy;try{policy=JSON.parse(git(root,['show',`${base}:${basePath(root,base,MECHANICAL_POLICY)}`]));}catch{refuse('trusted mechanical policy invalid');}
  const mechanical=controlSourceMechanicalFiles(policy,old.value.implementation_blobs);
  // A pinned module the candidate deleted (External2 retirement) has no file to track: its pin stays historical.
  // Whimwren 改名 B4（PR-2）：描述里的 pin 键是历史路径；改了名的文件按新路径找，键不改。
  const tracked=name=>git(root,['ls-files','-z','--',name])!=='';
  const renamed=name=>name.replace(/(^|\/)clued-([^/]+)$/,'$1whimwren-$2');
  const currentName=name=>tracked(name)||!tracked(renamed(name))?name:renamed(name);
  const present=name=>tracked(currentName(name));
  for(const name of [CONTROL_SOURCE_MODULE,CONTROL_SOURCE_REGISTRY,PROFILE])assertBaseMode(root,base,name);
  for(const name of mechanical.filter(present))assertBaseMode(root,base,currentName(name),name);
  const source=readPlain(root,CONTROL_SOURCE_MODULE),registered=readPlain(root,CONTROL_SOURCE_REGISTRY);
  const d=descriptor(source),registry=JSON.parse(registered);
  if(!isDeepStrictEqual(projectedDescriptor(d.value,mechanical),projectedDescriptor(old.value,mechanical)))refuse('frozen descriptor changed beyond mechanical pins');
  // Whimwren 改名 B4：只把改名带来的两处路径和登记表 schema 名还原成旧名再比形状，别的字节一个不放过。
  const beforeRenameShape=text=>text
    .replace("from './whimwren-workflow-profile.mjs';","from './clued-workflow-profile.mjs';")
    .replace("CONTROL_WORKFLOW_SOURCE_PATH='scripts/ci/whimwren-control-workflow-sources.json';","CONTROL_WORKFLOW_SOURCE_PATH='scripts/ci/clued-control-workflow-sources.json';")
    .replace(`CONTROL_WORKFLOW_SOURCE_SCHEMA='${REGISTRY_SCHEMA}';`,`CONTROL_WORKFLOW_SOURCE_SCHEMA='${REGISTRY_SCHEMA_BEFORE_RENAME}';`);
  const moduleShape=(text,part)=>beforeRenameShape(withoutVersion(text.slice(0,part.a)+'<registered-descriptor>'+text.slice(part.b)));
  const previousShape=moduleShape(before,old),nextShape=moduleShape(source,d);
  const catalogue=previousShape===nextShape?registry:withoutRegisteredTrainV2(registry,previousShape,nextShape);
  if(!isDeepStrictEqual(projectedRegistry(namedCatalogue(catalogue),d.value.file,mechanical),projectedRegistry(namedCatalogue(beforeRegistry),old.value.file,mechanical)))refuse('frozen catalogue/Role/workflow/authority changed');
  const entry=initialEntry(registry,d.value.file);
  if(!isDeepStrictEqual(entry.implementation_blobs,d.value.implementation_blobs))refuse('descriptor/catalogue pins disagree');
  const manifest=JSON.parse(readPlain(root,'config/whimwren-components.json'));
  ensureVersionManifest(manifest,CONTROL_SOURCE_MODULE,source);
  const next=structuredClone(d.value),changes=[];
  for(const name of mechanical){
    const expected=old.value.implementation_blobs[name],candidate=d.value.implementation_blobs[name];
    let derived=expected;
    if(!present(name)){
      if(candidate!==expected)refuse(`candidate pin is neither trusted nor derived: ${name}`);
      next.implementation_blobs[name]=expected;continue;
    }
    const current=readPlain(root,currentName(name)),actual=blob(current);
    // A pin equal to the file's blob at the trusted base tracks that file; any
    // other pin is a historical snapshot and never moves. A tracking pin moves
    // only with a version-marker change; any other edit leaves it as it was, so
    // implementation logic is never converted into registry metadata.
    const tracking=git(root,['rev-parse',`${base}:${name}`]).trim()===expected;
    if(tracking&&actual!==expected){
      ensureVersionManifest(manifest,currentName(name),current);
      // The old content comes from an authenticated Git object, never a caller-
      // supplied old string or the mutable candidate's self-reported digest.
      const historical=lf(git(root,['cat-file','blob',expected]));
      if(blob(historical)!==expected)refuse(`historical object mismatch: ${name}`);
      if(mechanicalVersionOnly(historical,current))derived=actual;
    }
    if(candidate!==expected&&candidate!==derived)refuse(`candidate pin is neither trusted nor derived: ${name}`);
    next.implementation_blobs[name]=derived;
    if(candidate!==derived)changes.push({file:name,before:candidate,after:derived});
  }
  // Historical descriptors use the compiler from the trusted base, even when
  // the candidate contains a compiler successor. Keep the candidate path
  // checks, but never execute its bytes to authenticate historical metadata.
  readPlain(root,PROFILE);
  const profile=lf(git(root,['show',`${base}:${basePath(root,base,PROFILE)}`]));
  // Whimwren 改名 B4（PR-2）：可信基线的编译器可能还从旧名 clued-workflow-profile.mjs 引入。
  const profileImports=["'./whimwren-workflow-profile.mjs'","'./clued-workflow-profile.mjs'"];
  if(profileImports.reduce((n,i)=>n+source.split(i).length-1,0)!==1)refuse('one known profile import required');
  const profileUrl='data:text/javascript;base64,'+Buffer.from(profile).toString('base64');
  const trustedCompiler=before.slice(0,old.a)+source.slice(d.a,d.b)+before.slice(old.b);
  const baseImport=profileImports.filter(i=>trustedCompiler.split(i).length===2);
  if(baseImport.length!==1)refuse('one known profile import required');
  const verified=trustedCompiler.replace(baseImport[0],JSON.stringify(profileUrl));
  const mod=await import('data:text/javascript;base64,'+Buffer.from(verified).toString('base64'));
  const roles=registry.roles?.[d.value.file]?.[entry.workflow_blob];
  const compiled=mod.compileControlWorkflowSource(d.value.file,entry.source_yaml,{parseYaml:()=>entry.workflow_definition,accepted_roles:roles,source_kind:'merge_reconcile_initial'});
  if(!isDeepStrictEqual(compiled,entry))refuse('registered initial Source does not compile exactly');
  const nextRegistry=structuredClone(registry);initialEntry(nextRegistry,d.value.file).implementation_blobs={...next.implementation_blobs};
  const outputModule=source.slice(0,d.a)+JSON.stringify(next,null,2)+source.slice(d.b);
  return {base,changes,outputs:{[CONTROL_SOURCE_MODULE]:outputModule,[CONTROL_SOURCE_REGISTRY]:JSON.stringify(nextRegistry,null,2)+'\n'},originals:{[CONTROL_SOURCE_MODULE]:source,[CONTROL_SOURCE_REGISTRY]:registered}};
}
export async function checkControlSourcePins(root=DEFAULT_ROOT,options={}){
  const fix=CONTROL_SOURCE_PIN_FIX.replace('<checkout>',JSON.stringify(path.resolve(root))).replace('<trusted main commit>',options.base??'<trusted main commit>');
  try{const p=await planControlSourcePins(root,options);return {id:'control-source-pins',status:p.changes.length?'stale':'ok',registry:CONTROL_SOURCE_REGISTRY,details:p.changes.map(c=>`mechanical version pin stale: ${c.file}`),fix};}
  catch(error){return {id:'control-source-pins',status:options.base?'stale':'unchecked',registry:CONTROL_SOURCE_REGISTRY,details:[error.message],fix};}
}
export async function writeControlSourcePins(root=DEFAULT_ROOT,options={}){
  root=path.resolve(root);const p=await planControlSourcePins(root,options);
  if(!p.changes.length)return {changed:false,base:p.base,changes:[]};
  // All semantic checks above precede either write. Check both original byte
  // observations again before materialising the two derived registry mirrors.
  for(const [name,value]of Object.entries(p.originals))if(readPlain(root,name)!==value)refuse(`input changed during generation: ${name}`);
  const written=[];
  try{for(const [name,value]of Object.entries(p.outputs)){fs.writeFileSync(path.join(root,name),value);written.push(name);}}
  catch(error){for(const name of written.reverse())fs.writeFileSync(path.join(root,name),p.originals[name]);throw error;}
  return {changed:true,base:p.base,changes:p.changes,qualification:'mechanical_metadata_only_not_execution_authority'};
}
if(import.meta.main){
  try{let root=DEFAULT_ROOT,base,write=false;for(let i=2;i<process.argv.length;i++){const a=process.argv[i];if(a==='--root'&&process.argv[i+1])root=path.resolve(process.argv[++i]);else if(a==='--base'&&process.argv[i+1])base=process.argv[++i];else if(a==='--write')write=true;else refuse(`unknown argument: ${a}`);}
    const value=write?await writeControlSourcePins(root,{base}):await checkControlSourcePins(root,{base});console.log(JSON.stringify(value));if(!write&&value.status!=='ok')process.exitCode=1;
  }catch(error){console.error(error.message);process.exitCode=1;}
}
