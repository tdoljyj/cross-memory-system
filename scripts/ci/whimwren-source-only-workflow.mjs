// Source metadata recognition only. No acceptance, execution proof, dispatch or activation.
import {decodeWorkflowProfiles,registeredWorkflowSource,rolesForSource,roleDefinitionDigest} from './whimwren-workflow-profile.mjs';

export const COMPONENT_VERSION='1.0.2';
export const REGISTERED_SOURCE='REGISTERED_SOURCE';
export const SOURCE_METADATA_ONLY_DISABLED='SOURCE_METADATA_ONLY_DISABLED';
const CONTRACT='whimwren.catalogue-workflow-source-recognition/1';
const freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};
// The External2 / native617 Source-only pins were retired with that route; no
// Source is recognized as metadata-only any more.
export const SOURCE_ONLY_METADATA_PINS=freeze({});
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
    const ordinaryCache=new Map();
    return Object.freeze(function readCatalogueSource(request){
      try{
        const {file,blob}=fields(request,['file','blob']);
        need(typeof file==='string'&&file.length<=255&&/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(file)&&
          typeof blob==='string'&&/^[a-f0-9]{40}$/.test(blob));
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
