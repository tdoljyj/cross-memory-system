// Exact non-PR directory classification only. This candidate is not an Owner
// acceptance, Host qualification, execution grant or permission to run a job.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {roleDefinitionDigest,workflowBlob} from './whimwren-workflow-profile.mjs';

export const COMPONENT_VERSION='1.0.7';
export const NON_PR_CONTROL_SOURCE_PATH='scripts/ci/whimwren-non-pr-control-sources.json';
export const NON_PR_CONTROL_SOURCE_SCHEMA='clued.non-pr-control-sources/1';
// B4 改名：读方先认 whimwren. 新名、clued. 旧名兜底；登记表本身仍写旧名，换写新名另一个 PR。
export const NON_PR_CONTROL_SOURCE_SCHEMAS=Object.freeze(['whimwren.non-pr-control-sources/1',NON_PR_CONTROL_SOURCE_SCHEMA]);
export const NON_PR_CONTROL_MAX_BYTES=524288;
const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
// Independently pinned complete workflow and every job, including the gate.
export const NON_PR_CONTROL_FILES=freeze({
  ".github/workflows/whimwren-compute-panel.yml": {
    "family": "compute_panel",
    "workflow_blob": "ec552f434e83698eeaff2c02973b86edc9ae0b5e",
    "source_sha256": "cad9fb10364997e4aa2248a46c087ef62716246521bb7354d44b31f53074a71b",
    "workflow_definition_sha256": "2a5ae5b52afeff43a9a26571e79421983e48ff570924a01a2fec3e225e0aeaee",
    "triggers": [
      "schedule",
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "3a1c2df3c779477eaa3e0474a3fb29200df48d900242754af8964566089fdb60",
      "probe-company-linux-02": "d8d1fa22f98b276d12cd9b49b661029b73c150aa0224c5e037221096468e589e",
      "probe-company-linux-03": "1933ea892664861cd066ec266292dbfbeefcb7dccf73cff7e5983bbccd192e34",
      "probe-company-linux-04": "e08c80dddb327b47487de882c8e97928f93ea4b36b54f6c2b779ddb19df16272",
      "probe-company-win-01": "28dc45277ba81d1fdecf1a679f7333de94f9843490ed2674e2b27661690a60c4",
      "probe-home-win-01": "12f9c555fa9011a2d2950e18d594fa4bc5e03201e8a199a2e5e7c4ba6c92abd6",
      "panel": "c8e29fa2b60eb2faf30d61843174da3380653173d4d0b9aa152f77ca3f2d5e39"
    }
  },
  ".github/workflows/whimwren-runner-isolation-probe.yml": {
    "family": "runner_isolation_probe",
    "workflow_blob": "453748b343d37e4d503a1c96c35239c184099ea2",
    "source_sha256": "12db4bc4f3a7ba798b23dbe0b3e49290f215373babbd3c560eeac486f3c78159",
    "workflow_definition_sha256": "822feccb07437541ba3fd2aad431a4f07e71f2ecf3566d97852d0795959b60b2",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "3a1c2df3c779477eaa3e0474a3fb29200df48d900242754af8964566089fdb60",
      "leave-company-win-01": "b1dcc2b69bd9e8395819b1c0bb2132fd426822bbc514d8eb0baf4cb6cdfa2389",
      "check-company-win-01": "29ea0514a945bdccf98bc15f715bdebc56c1d49c49d30130fefdbf67bf978a45",
      "leave-home-win-01": "6969796737e84b0734233aee2488ce15b0f723e45e41b765e9c710302dcc7967",
      "check-home-win-01": "bf7151de8084d61e60b411f8eb32aea4f63b0db5126fa55fa59a8077237d5016",
      "leave-company-linux-01": "5f09ec79f29d85961fd0f61f6e7c1182a941ef1d211f2b6fbacf0f9b600c0cc3",
      "check-company-linux-01": "cdb80595fc4e66a990cb0e95eb48afa57cbfda3a520318f7b1f3a44bd9a67934",
      "leave-company-linux-02": "3713d59604cccb2f664f3048bd12e7ca0747d57d4bb6975dc793ce832bb4b91f",
      "check-company-linux-02": "051d3c19cb4e98545a7c250b7fbea0f0b4c7a3605d8179a8c7df862889f609de",
      "leave-company-linux-03": "a536b4f86b15ed38fba8d8aca95d913cc86d95d2cffe968584ed46e93dc5200e",
      "check-company-linux-03": "b03551e2a94acb89becbe9ed4f4db53000efad8c3335123891793695ecb2fae9",
      "leave-company-linux-04": "ea922a9c6bd788754074f0a164541b88bc1c0919e298654391c79edd02349d0e",
      "check-company-linux-04": "5fad2e0783ac53671fd7e532c71e8093ebe71000cc1bfa74fb4ae811b4a5ae57"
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
      !NON_PR_CONTROL_SOURCE_SCHEMAS.includes(registry.schema)||registry.repository!=='tdoljyj/cross-memory-system'||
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
