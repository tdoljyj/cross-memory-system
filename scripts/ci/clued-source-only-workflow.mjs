// Source metadata recognition only. No acceptance, execution proof, dispatch or activation.
import {compileRegisteredWorkflow,decodeWorkflowProfiles,native617PendingWorkflowCatalogue,
  registeredWorkflowSource,rolesForSource,roleDefinitionDigest,workflowBlob} from './clued-workflow-profile.mjs';
import {createHash} from 'node:crypto';

export const COMPONENT_VERSION='1.0.1';
export const REGISTERED_SOURCE='REGISTERED_SOURCE';
export const SOURCE_METADATA_ONLY_DISABLED='SOURCE_METADATA_ONLY_DISABLED';
const CONTRACT='clued.catalogue-workflow-source-recognition/1';
const hash=text=>createHash('sha256').update(text).digest('hex');
const freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};
// Exact already recorded technical Source bytes and complete definitions. These
// pins carry no current Host/TTL/Operator/installation acceptance or permission.
export const SOURCE_ONLY_METADATA_PINS=freeze({
  '.github/workflows/whimwren-handover-external-qualification.yml':{
    blob:'724c07c4f36d42d56795fa06dad7fd6cc31b349d',
    source_sha256:'48ac3f0a459268ecf6a95001ebd3a860bd866bccbfc0dbb985b5680ef1c16308',
    workflow_definition_sha256:'bfe3ba48b4c0d1a5fa14804f94f85f58cb15352cbf0c33b5c3f59620d33ad241',
    job_id:'qualify',full_role_sha256:'eb630ac84d675e8f317e79a9f37c8234aa8197b3cc01e87b9f14a0c19207eac0'},
  '.github/workflows/whimwren-handover-disposable-idle.yml':{
    blob:'a7c84c2e7d615f4c677cbf5e62d104e5dba970fb',
    source_sha256:'d89bf7c250eb92a86d1816f952b26f1f375a1fdc6e03e80dc2bb2af7dc215ebe',
    workflow_definition_sha256:'1aff24171342f3537c21544cf17c19cc98006747c770562ecfe614a10a115e17',
    job_id:'disposable-idle',full_role_sha256:'8d12186a3921a91084b9e4858f8d0d450027fe4453a64bccc22ffc607356e8e3'}
});
const deny=()=>freeze({contract:CONTRACT,source_identified:false,kind:null,execution_eligible:false,
  reason:'CATALOGUE_SOURCE_NOT_IDENTIFIED'});
const need=value=>{if(!value)throw Error('CATALOGUE_SOURCE_NOT_IDENTIFIED');};

// Snapshot descriptor values once. No getter/toJSON/function or foreign error
// value is evaluated or copied into the returned, deeply frozen descriptor.
function snapshot(value){
  let nodes=0;const seen=new Set();
  function copy(v,depth=0){
    need(++nodes<=250000&&depth<=64);
    if(v===null||typeof v==='boolean')return v;
    if(typeof v==='string'){need(v.isWellFormed());return v;}
    if(typeof v==='number'){need(Number.isFinite(v));return v;}
    need(v&&typeof v==='object'&&!seen.has(v));
    const array=Array.isArray(v),proto=Object.getPrototypeOf(v);
    need(array?proto===Array.prototype:proto===Object.prototype||proto===null);
    seen.add(v);const descriptors=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(descriptors);
    need(keys.every(key=>typeof key==='string'&&Object.hasOwn(descriptors[key],'value')&&
      (array&&key==='length'||descriptors[key].enumerable)&&!['__proto__','prototype','constructor'].includes(key)));
    let result;
    if(array){
      const length=descriptors.length?.value;
      need(Number.isSafeInteger(length)&&length<=20000&&keys.length===length+1);result=[];
      for(let index=0;index<length;index++){
        need(Object.hasOwn(descriptors,String(index)));result.push(copy(descriptors[index].value,depth+1));
      }
    }else{
      result={};for(const key of keys)result[key]=copy(descriptors[key].value,depth+1);
    }
    seen.delete(v);return result;
  }
  const result=copy(value);need(Buffer.byteLength(JSON.stringify(result))<=2097152);return result;
}
function independentRoles(specs,file,blob,primaryIds){
  const roles=rolesForSource(specs,file,blob);
  need(Array.isArray(primaryIds)&&primaryIds.length>0&&new Set(primaryIds).size===primaryIds.length&&
    Array.isArray(roles)&&roles.length===primaryIds.length&&roles.every(role=>
      ['definition_sha256|job_id','definition|definition_sha256|job_id'].includes(Object.keys(role).sort().join('|'))&&
      primaryIds.includes(role.job_id)&&(!Object.hasOwn(role,'definition')||
        role.definition&&roleDefinitionDigest(role.definition)===role.definition_sha256)));
  return roles;
}

function metadataDescriptors(registry,roleSpecs){
  // Preserve every top-level catalogue scope. Only the active file map is
  // narrowed to the complete three pending subjects needed by this checker.
  const names=registry.native617_pending_sources.map(entry=>entry.file);
  const pendingView={...registry,workflows:Object.fromEntries(names.filter(name=>
    Object.hasOwn(registry.workflows,name)).map(name=>[name,registry.workflows[name]]))};
  const pending=native617PendingWorkflowCatalogue(pendingView,roleSpecs);
  need(pending.structurally_valid===true&&pending.passed===false&&pending.host_qualified===false&&
    pending.execution_permitted===false);
  // Validate both exact External subjects even when only one is requested.
  // The whole-definition pin binds paths/triggers and the independent role
  // pin binds execution steps; caller-supplied assertions cannot replace either.
  const verified=new Map();
  for(const [name,pin] of Object.entries(SOURCE_ONLY_METADATA_PINS)){
    const entries=pending.entries.filter(entry=>entry.file===name&&entry.workflow_blob===pin.blob);
    need(entries.length===1);const entry=entries[0];
    need(entry.source_sha256===pin.source_sha256&&workflowBlob(entry.source_yaml)===pin.blob&&
      hash(entry.source_yaml)===pin.source_sha256&&
      roleDefinitionDigest(entry.workflow_definition)===pin.workflow_definition_sha256);
    const rows=roleSpecs.native617_pending_sources.filter(row=>row.file===name&&row.workflow_blob===pin.blob);
    need(rows.length===1&&rows[0].roles.length===1);const roles=rows[0].roles,role=roles[0];
    need(role.job_id===pin.job_id&&role.definition_sha256===pin.full_role_sha256&&
      roleDefinitionDigest(role.definition)===pin.full_role_sha256);
    verified.set(name,{entry,roles});
  }
  const descriptors=new Map();
  for(const [file,{entry,roles}] of verified){
    const fixed=SOURCE_ONLY_METADATA_PINS[file],blob=fixed.blob;
    // Pure command/path projection using the exact pinned definition. The
    // compiler's registered result is never returned, stored or granted.
    const projection=compileRegisteredWorkflow(entry.source_yaml,{primary_ids:[fixed.job_id],
      accepted_roles:roles,parseYaml:()=>entry.workflow_definition});
    const profile={schema:'clued.source-only-workflow-profile/1',registration_status:'source_metadata_only_disabled',
      execution_eligible:false,workflow_blob:blob,source_sha256:fixed.source_sha256,
      primary_ids:projection.primary_ids,pull_request:projection.pull_request,gated:projection.gated,
      routes:projection.routes.map(route=>({...route,execution_eligible:false}))};
    descriptors.set(file,freeze({contract:CONTRACT,source_identified:true,kind:SOURCE_METADATA_ONLY_DISABLED,
      execution_eligible:false,file,blob,host_qualified:false,operator_accepted:false,runtime_authorized:false,
      profile,roles}));
  }
  return descriptors;
}


// Only descriptor reads are used by the one-off adapter. Large catalogue data
// are copied exactly once inside the factory, never once for argument unpacking.
function fields(input,expected){
  need(input&&typeof input==='object'&&!Array.isArray(input));
  const proto=Object.getPrototypeOf(input);need(proto===Object.prototype||proto===null);
  const descriptors=Object.getOwnPropertyDescriptors(input),keys=Reflect.ownKeys(descriptors);
  need(keys.length===expected.length&&keys.every(key=>typeof key==='string'&&expected.includes(key)&&
    Object.hasOwn(descriptors[key],'value')&&descriptors[key].enumerable));
  return Object.fromEntries(expected.map(key=>[key,descriptors[key].value]));
}

export function createCatalogueSourceReader(input){
  try{
    const args=snapshot(input);
    need(args&&Object.keys(args).sort().join('|')==='registry|roleSpecs');
    const registry=freeze(decodeWorkflowProfiles(args.registry)),roleSpecs=freeze(args.roleSpecs);
    // Request-local immutable data only. This stores no raw re-read, Owner
    // currentness, acceptance, TTL or admission result; callers reverify those.
    const ordinaryCache=new Map();let metadata=null,metadataAttempted=false;
    return Object.freeze(function readCatalogueSource(request){
      try{
        const {file,blob}=fields(request,['file','blob']);
        need(typeof file==='string'&&file.length<=255&&/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(file)&&
          typeof blob==='string'&&/^[a-f0-9]{40}$/.test(blob));
        const fixed=SOURCE_ONLY_METADATA_PINS[file];
        if(fixed?.blob===blob){
          // Validate all three pending/active boundaries before any ordinary
          // lookup for a disabled subject. A self-registration anywhere in the
          // shared pending set must not turn a sibling into an ordinary Source.
          if(!metadataAttempted){
            metadataAttempted=true;
            try{metadata=metadataDescriptors(registry,roleSpecs);}catch{metadata=null;}
          }
          return metadata?.get(file)??deny();
        }
        const key=file+'\0'+blob;
        if(ordinaryCache.has(key))return ordinaryCache.get(key);
        const root=registry.workflows[file];
        if(!root)return deny();
        // Retain all schema/future/native catalogue scopes and the complete
        // target root+accepted_sources. Existing core relation validation still
        // runs; it no longer traverses unrelated active file Sources each time.
        const view={...registry,workflows:{[file]:root}};
        const ordinary=registeredWorkflowSource(view,file,blob);
        if(!ordinary.passed)return deny();
        const roles=independentRoles(roleSpecs,file,blob,ordinary.profile.primary_ids);
        const descriptor=freeze({contract:CONTRACT,source_identified:true,kind:REGISTERED_SOURCE,
          execution_eligible:true,file,blob,profile:ordinary.profile,roles});
        // Cache only verified static identities: arbitrary unknown inputs cannot
        // grow a request-local map or become proof/authorization cache entries.
        ordinaryCache.set(key,descriptor);return descriptor;
      }catch{return deny();}
    });
  }catch{return Object.freeze(()=>deny());}
}

export function recognizeCatalogueWorkflow(input){
  try{
    const {registry,roleSpecs,file,blob}=fields(input,['registry','roleSpecs','file','blob']);
    return createCatalogueSourceReader({registry,roleSpecs})({file,blob});
  }catch{return deny();}
}
