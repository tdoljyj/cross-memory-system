// Exact non-PR directory classification only. This candidate is not an Owner
// acceptance, Host qualification, execution grant or permission to run a job.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {roleDefinitionDigest,workflowBlob} from './clued-workflow-profile.mjs';

export const COMPONENT_VERSION='1.0.5';
export const NON_PR_CONTROL_SOURCE_PATH='scripts/ci/clued-non-pr-control-sources.json';
export const NON_PR_CONTROL_SOURCE_SCHEMA='clued.non-pr-control-sources/1';
export const NON_PR_CONTROL_MAX_BYTES=524288;
const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
// Independently pinned complete workflow and every job, including the gate.
export const NON_PR_CONTROL_FILES=freeze({
  ".github/workflows/whimwren-compute-panel.yml": {
    "family": "compute_panel",
    "workflow_blob": "da68da20a67142fec53c3a6a7f81820caa12caec",
    "source_sha256": "86dad65599c0a9518761761b502844ee743e72e2a9845c3adad4d3467ca36ead",
    "workflow_definition_sha256": "c9ba7bae59753be855164ed8e563bf456e089832b7b96c974f320109f1740a93",
    "triggers": [
      "schedule",
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "a38d818cac3e095f0747700e9d206a65a395c3af97728f3230743748b548a1bd",
      "probe-company-linux-01": "c600831a665e3fd22d8145d05dc9c665e21cdb2563ba29d7a6213e0c89f55958",
      "probe-company-linux-02": "c0307174e9b39a83fba963c6a3db43c50fb16f78062dc2b32808c299c74ade20",
      "probe-company-linux-03": "75facaa434ad5965b100e2f4dc9f39c048c8f831fb9185c0a66fdf42e2d39daf",
      "probe-company-linux-04": "2d0975cf83f0961909fd2a9a08789975e0dde018ce1cf3c9612a4e1ba199e894",
      "probe-company-win-01": "ab9fa712651bff0363e63add2b6f1fbbe16a4decdbed3c6db9319d2e0d977dd9",
      "probe-home-win-01": "c0e6de35a1510a9754ae6a58f7a0e06a13579072b4a0a728d044b58d329cd09a",
      "panel": "f6dab50b88823d3dc0e6a7901024d73956582a7a422525084348f52d258b1150"
    }
  },
  ".github/workflows/whimwren-native617-admission-dispatch.yml": {
    "family": "disabled_native617_dispatch",
    "workflow_blob": "e680fa39e49324f6ba3b3a66347e596ff9f786b6",
    "source_sha256": "be79147d0e97840313cf68c0802c24eb19d3d1b312968004838df4b5dd3cc40a",
    "workflow_definition_sha256": "342b8141e2afc133ce321cb06b77744f2c52d738560ccd6ea54e16e49dd12218",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "a38d818cac3e095f0747700e9d206a65a395c3af97728f3230743748b548a1bd",
      "admit": "537f1d9eeda8e9f0dc969054df504ad97bf98eba9019e616bab129d9e52f9a9c"
    }
  },
  ".github/workflows/whimwren-runner-isolation-probe.yml": {
    "family": "runner_isolation_probe",
    "workflow_blob": "e8f7861a8426c7e64d6ee59a17709341a9568790",
    "source_sha256": "c68c4842bd8514e3260dcf057b2551ac048ccba861bce530d40a209289075d7e",
    "workflow_definition_sha256": "52a838adbecd71ae1fb3ee57ac0dd2edb98d7913fd2ce01fddf5f456e453a447",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "a38d818cac3e095f0747700e9d206a65a395c3af97728f3230743748b548a1bd",
      "leave-company-win-01": "b1f61801acfb4c37a77c98fb2f2318b621943d7f7b8c9824ba137eb345a0b688",
      "check-company-win-01": "97c374598aac62efed6adfea31daff5531dde9daf5d661df0eaed82431a7bb10",
      "leave-home-win-01": "bc9f4df62884bc4e8d120cbe506284f3aae1435874f18688c4df550fba066dd5",
      "check-home-win-01": "0375af470bd85a5af3e893858ef29d87e4342bd8ebeb6494ffe6a499a1fd1442",
      "leave-company-linux-01": "e7697a17cb7dd18b325f9393e5de0f693dd396148bf3ea49645600d672d40939",
      "check-company-linux-01": "3d45baeab0fb094596a14c56b587c206bc720ca4621ef8f84b3d5e3ea711b281",
      "leave-company-linux-02": "8260fab4875553f3ecf7e0440a4bd46be73810a160fd7754bf569b43b0dc1d0e",
      "check-company-linux-02": "123d12a063448e852e610ce2f3ebea862bce32d82216a59d9ebd7d50e0a47c48",
      "leave-company-linux-03": "424b19ca403de3494fb1873f3e352ac87bc336828691a5cd21ef3022cd798c11",
      "check-company-linux-03": "552e53d8354423d57f0908945ae5ebc2c9beade2d4a56b0a4d6b3dbf5b826b6a",
      "leave-company-linux-04": "33273d20f76995ad3828106bd069bba43ebf457cb45efa5884608560d780e069",
      "check-company-linux-04": "687fff9e4066a160d9dfe97ae76c580e374288727cdff3ce8b014c2b9c9722c4"
    }
  }
});
const hash=text=>createHash('sha256').update(text).digest('hex');
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
  [Object.prototype,null].includes(Object.getPrototypeOf(value));
const keys=(value,expected)=>plain(value)&&isDeepStrictEqual(Object.keys(value).sort(),[...expected].sort());
const canonical=value=>Array.isArray(value)?value.map(canonical):plain(value)?
  Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const invalid=()=>{throw Error('NON_PR_CONTROL_CATALOGUE_INVALID');};
export function parseNonPrControlCatalogue(raw){
  try{
    if(typeof raw!=='string'&&!Buffer.isBuffer(raw)||typeof raw==='string'&&!raw.isWellFormed())invalid();
    const bytes=Buffer.isBuffer(raw)?raw:Buffer.from(raw,'utf8');
    if(bytes.length>NON_PR_CONTROL_MAX_BYTES)invalid();
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes),value=JSON.parse(text);
    if(JSON.stringify(canonical(value),null,2)+'\n'!==text)invalid();
    return value;
  }catch{invalid();}
}
const unknown=reason=>({passed:false,state:'unknown',reason,pull_request_ci:false,
  execution_authority:false,host_qualified:false});
export function classifyNonPrControlWorkflowSource(registry,file,text,{repository='tdoljyj/cross-memory-system'}={}){
  try{
    const fixed=NON_PR_CONTROL_FILES[file];
    if(!fixed||!keys(registry,['schema','repository','default_branch','purpose','source_acceptance','execution_authority','workflows','roles'])||
      registry.schema!==NON_PR_CONTROL_SOURCE_SCHEMA||registry.repository!=='tdoljyj/cross-memory-system'||
      registry.repository!==repository||registry.default_branch!=='main'||
      registry.purpose!=='exact_non_pr_source_classification_only'||registry.source_acceptance!==null||registry.execution_authority!==false||
      !keys(registry.workflows,Object.keys(NON_PR_CONTROL_FILES))||!keys(registry.roles,Object.keys(NON_PR_CONTROL_FILES)))
      return unknown('non-PR catalogue identity');
    // Validate the complete fixed family, not merely the requested row.
    for(const [name,pin]of Object.entries(NON_PR_CONTROL_FILES)){
      const source=registry.workflows[name],roles=registry.roles[name];
      if(!keys(source,['family','workflow_blob','source_sha256','workflow_definition_sha256','source_yaml_lines','workflow_definition'])||
        source.family!==pin.family||source.workflow_blob!==pin.workflow_blob||source.source_sha256!==pin.source_sha256||
        source.workflow_definition_sha256!==pin.workflow_definition_sha256||
        !Array.isArray(source.source_yaml_lines)||!source.source_yaml_lines.length||source.source_yaml_lines.length>8192||
        Object.keys(source.source_yaml_lines).length!==source.source_yaml_lines.length||
        source.source_yaml_lines.some(line=>typeof line!=='string'||!line.isWellFormed()||/[\r\n\u0000]/.test(line)))
        return unknown('non-PR exact Source shape');
      const yaml=source.source_yaml_lines.join('\n'),definition=source.workflow_definition;
      if(Buffer.byteLength(yaml)>NON_PR_CONTROL_MAX_BYTES||workflowBlob(yaml)!==pin.workflow_blob||hash(yaml)!==pin.source_sha256||
        !plain(definition)||roleDefinitionDigest(definition)!==pin.workflow_definition_sha256||
        !keys(definition.on,pin.triggers)||Object.hasOwn(definition.on,'pull_request')||Object.hasOwn(definition.on,'pull_request_target')||
        !keys(definition.jobs,Object.keys(pin.roles))||!Array.isArray(roles)||roles.length!==Object.keys(pin.roles).length||
        new Set(roles.map(role=>role?.job_id)).size!==roles.length)
        return unknown('non-PR complete workflow definition');
      for(const role of roles)if(!keys(role,['job_id','definition_sha256','definition'])||
        !Object.hasOwn(pin.roles,role.job_id)||role.definition_sha256!==pin.roles[role.job_id]||
        roleDefinitionDigest(role.definition)!==pin.roles[role.job_id]||
        !isDeepStrictEqual(role.definition,definition.jobs[role.job_id]))
        return unknown('non-PR complete independent roles');
    }
    const selected=registry.workflows[file];
    if(typeof text!=='string'||!text.isWellFormed()||Buffer.byteLength(text)>NON_PR_CONTROL_MAX_BYTES||
      workflowBlob(text)!==fixed.workflow_blob||hash(text)!==fixed.source_sha256||selected.source_yaml_lines.join('\n')!==text)
      return unknown('non-PR current Git bytes differ');
    return {passed:true,state:'source_classified',scope:'exact_non_pr_control_source_only',family:fixed.family,
      workflow_blob:fixed.workflow_blob,pull_request_ci:false,execution_authority:false,host_qualified:false};
  }catch{return unknown('non-PR Source integrity');}
}
