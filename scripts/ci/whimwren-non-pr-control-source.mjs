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
    "workflow_blob": "3612c9a0709d733457ce389b0c1b61075405f87b",
    "source_sha256": "f506d78677c638d0874f516c12d2baf82795998c11eedc431c1bcca94c089240",
    "workflow_definition_sha256": "64aa329ba892930757ddba4a839f2bb415c5e4d7b4ef7e38d235514758cbc80f",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "3a1c2df3c779477eaa3e0474a3fb29200df48d900242754af8964566089fdb60",
      "leave-company-win-01": "b1dcc2b69bd9e8395819b1c0bb2132fd426822bbc514d8eb0baf4cb6cdfa2389",
      "check-company-win-01": "29ea0514a945bdccf98bc15f715bdebc56c1d49c49d30130fefdbf67bf978a45",
      "leave-home-win-01": "6969796737e84b0734233aee2488ce15b0f723e45e41b765e9c710302dcc7967",
      "check-home-win-01": "bf7151de8084d61e60b411f8eb32aea4f63b0db5126fa55fa59a8077237d5016",
      "leave-company-linux-01": "ac640652e6328555714c010fc0b011b7af0b3fde53fb49ecaf951ccd18d01290",
      "check-company-linux-01": "cc2782d1b94b16a90d97c284756b18793a1df6c0798996a0a0b5b8a8112cc9cd",
      "leave-company-linux-02": "04cad36acedb5a66878a627adef6776c78c50b4d4c349615cb5bca0fc672e42e",
      "check-company-linux-02": "34a0687dd585ffa21e60a104811f90a60b4da31bfa171ccef003699a1692481e",
      "leave-company-linux-03": "b49dcb17a90b48547ce5518b373778bda920b7024e5e39484c7f4cf493656af2",
      "check-company-linux-03": "6659c67bd938ab2a2eb3669c65eab5dd9fd4734fc8d8605de8a5eba02216be57",
      "leave-company-linux-04": "51bb438cdb1b6692e623ee8ef0d0b2997edbec6b693b92c782e8cd511229ccb4",
      "check-company-linux-04": "e981508ae0b150532c605940fb694eea4c6093f1beda0db0ed4056ab5ee2209f"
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
