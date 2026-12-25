// Exact non-PR directory classification only. This candidate is not an Owner
// acceptance, Host qualification, execution grant or permission to run a job.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {roleDefinitionDigest,workflowBlob} from './clued-workflow-profile.mjs';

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
    "workflow_blob": "3f0132d704d1bc277ae23bd57182524c3276d612",
    "source_sha256": "cdba9df8ec700413fb41238c339fe875d1699737d959d6e7a22854152c8704ba",
    "workflow_definition_sha256": "f677b57b0d0f1ade073b0ecff048fd3bfb5f9f658f603b5bfd46f96ac9ad9539",
    "triggers": [
      "schedule",
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "0cc0168ec0b27c6343dc08fd1d1ba67d9beac34ae68b6898f2f7b0592c1824a9",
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
    "workflow_blob": "c4304d191f070995e8ac578cd930136cce122ad5",
    "source_sha256": "8493924214b5034229bd7b3441171c104524a0d78e27c993dc8735fc0fa6107d",
    "workflow_definition_sha256": "93f5f664a7c04776886e1ba7438c3ca84d841d8c2cd5d94228f95602becb1863",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "0cc0168ec0b27c6343dc08fd1d1ba67d9beac34ae68b6898f2f7b0592c1824a9",
      "leave-company-win-01": "93081b7b88147544df83e3081287de990028305f6dfa167ed423ea9f9253a57f",
      "check-company-win-01": "cb1d2d4ccfe97abe1c7a6a66c51f5aca3e67f1ab8db8c83cf3b99213ccbbd391",
      "leave-home-win-01": "9fc14b44d51a5e3a8119d9a3d63bf7ca55b980fa4d3343296e6114f7bd4b73bf",
      "check-home-win-01": "258e0793fc1d07f8b4b09a1749300e1e0fd871b9113ab3779f304e5e59a27d7a",
      "leave-company-linux-01": "7382703d25aab2689ec01f5ba0c9ff69a8f682bf2ce6fd996e63ab3ca07bf8e2",
      "check-company-linux-01": "fa97551a31be94f3226255ce3d95457886c60b3f4cd97a01a8caf48c7b9de619",
      "leave-company-linux-02": "dad899e448d1cdc3c64f42ac3ed746c67f54cb704f6480e890b7df205127fe14",
      "check-company-linux-02": "ca5ec1d8226a32387d957303288b4756d274c1c8ca3d778bd69648ea9df50e42",
      "leave-company-linux-03": "31a028f0f028669c827c02fa5b4d8ccd463216090f7a47ceb5fa91af833dcdd0",
      "check-company-linux-03": "0d9fcb0ca88ffb6527975c3d099dabd366760e66cb98468880b8866b05b4f44d",
      "leave-company-linux-04": "8a91311c798b4b81f80d8caccdf1d6c73530215f77986065212696831176a101",
      "check-company-linux-04": "2197fe2dc9318d171d5a0f0d6864aa422293ef8b4c4455c8cbba3d30be2dc072"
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
