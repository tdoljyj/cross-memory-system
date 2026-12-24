// Exact non-PR directory classification only. This candidate is not an Owner
// acceptance, Host qualification, execution grant or permission to run a job.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {roleDefinitionDigest,workflowBlob} from './clued-workflow-profile.mjs';

export const COMPONENT_VERSION='1.0.6';
export const NON_PR_CONTROL_SOURCE_PATH='scripts/ci/whimwren-non-pr-control-sources.json';
export const NON_PR_CONTROL_SOURCE_SCHEMA='clued.non-pr-control-sources/1';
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
  ".github/workflows/whimwren-native617-admission-dispatch.yml": {
    "family": "disabled_native617_dispatch",
    "workflow_blob": "1bd524d2770bfcd8974aa9b27891633f72465318",
    "source_sha256": "e31213571e6a5d28b85eba89cba7909d5a6318b2590412828ea08b0665228047",
    "workflow_definition_sha256": "6dd6feb5f9fdd4ee7d9c5c4339b6fca4381324bb49877e1c8675f404f0f8bcf1",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "0cc0168ec0b27c6343dc08fd1d1ba67d9beac34ae68b6898f2f7b0592c1824a9",
      "admit": "83e38ba60320fad3cea58c4b9923ae2671786b3bdb96fad7c4b457bab2bee5ef"
    }
  },
  ".github/workflows/whimwren-runner-isolation-probe.yml": {
    "family": "runner_isolation_probe",
    "workflow_blob": "84747a60f69012f633141f03b14e69708f265afb",
    "source_sha256": "ca0cd22f0824d9bcacd04f731b860b09199f5081489767767adbd99975a32cc3",
    "workflow_definition_sha256": "19eb1cbaca31afc3ac6b04ea6711442ab25324357966bc363a237dee790247aa",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "0cc0168ec0b27c6343dc08fd1d1ba67d9beac34ae68b6898f2f7b0592c1824a9",
      "leave-company-win-01": "93081b7b88147544df83e3081287de990028305f6dfa167ed423ea9f9253a57f",
      "check-company-win-01": "cb1d2d4ccfe97abe1c7a6a66c51f5aca3e67f1ab8db8c83cf3b99213ccbbd391",
      "leave-home-win-01": "9fc14b44d51a5e3a8119d9a3d63bf7ca55b980fa4d3343296e6114f7bd4b73bf",
      "check-home-win-01": "258e0793fc1d07f8b4b09a1749300e1e0fd871b9113ab3779f304e5e59a27d7a",
      "leave-company-linux-01": "ca9eb91d2af4b74f16007a8d7cfccd4b8e574afcd07e09241e95d5fdc538512a",
      "check-company-linux-01": "dcb73bafe0ec3cf339f3efcba17c943e62335475a30342d20023d2c2fb8d306b",
      "leave-company-linux-02": "fe14db4d77d5019053929cc35d163f039c852aa07a87037d7820fcc3e0b7f69b",
      "check-company-linux-02": "df46245a37ed30aed20db7939939968a83d78aae15d2b207c15a26780856bec9",
      "leave-company-linux-03": "f2c7769337c47a73c71f3fbbc8ee642f154c83711bfc270b2b015485add9bd9a",
      "check-company-linux-03": "7d61cef0c7520d31ca6e88c8872b3aff207ac52ef30d94b88c889c2180cc1724",
      "leave-company-linux-04": "8e5696417fb52d27c6c8015f0e648fce7c252c6d8acad9a0ea14a8100f796376",
      "check-company-linux-04": "b5bb511d26b811086bfcacf6e5adddfa7ccd993d12311b5c0c6066f13fdc36e5"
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
