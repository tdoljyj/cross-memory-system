// Exact non-PR directory classification only. This candidate is not an Owner
// acceptance, Host qualification, execution grant or permission to run a job.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {roleDefinitionDigest,workflowBlob} from './whimwren-workflow-profile.mjs';

export const COMPONENT_VERSION='1.0.9';
export const NON_PR_CONTROL_SOURCE_PATH='scripts/ci/whimwren-non-pr-control-sources.json';
export const NON_PR_CONTROL_SOURCE_SCHEMA='whimwren.non-pr-control-sources/1';
export const NON_PR_CONTROL_MAX_BYTES=524288;
const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
// Independently pinned complete workflow and every job, including the gate.
export const NON_PR_CONTROL_FILES=freeze({
  ".github/workflows/whimwren-compute-panel.yml": {
    "family": "compute_panel",
    "workflow_blob": "952b1e5bb875145bf5e4e8eede481f407f1e5469",
    "source_sha256": "8c9bf69596b621fd9a59213703f1b38d383f3135223a3f24b486543c3508a5c5",
    "workflow_definition_sha256": "ff8a411989f52e5ec984f85b952b0f4bdb435ee1c963fc9e3a346715df264043",
    "triggers": [
      "schedule",
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "3a1c2df3c779477eaa3e0474a3fb29200df48d900242754af8964566089fdb60",
      "probe-company-linux-02": "f6253b0efee02bf2c37d6fbc780738d5182bd0bccb1494554e4c3546bf3730ac",
      "probe-company-linux-03": "afe6d68f12ca72a4a4565a370c8cf2af22e737e347786cd3e5cbf201e5fc1e03",
      "probe-company-linux-04": "1bc05f8c5465fb9b235d570416e1124c5121a4c9380224b14d51832ddc3ae83a",
      "probe-company-win-01": "1c7e957ed1c4cd88114dd289a0e79bd7fa98df1d4d9e155a90eaf56c35bb819c",
      "probe-home-win-01": "5cdb2c7427411ba592f2ddd67a6b743857a82a05eac27e6bec1dcc6a12466e6e",
      "panel": "c8e29fa2b60eb2faf30d61843174da3380653173d4d0b9aa152f77ca3f2d5e39"
    }
  },
  ".github/workflows/whimwren-runner-isolation-probe.yml": {
    "family": "runner_isolation_probe",
    "workflow_blob": "09d4489ad759a14fa7c81452ce1c3bbcfffd34df",
    "source_sha256": "14210abb0e7e85b420c8af1fb08073b39f1777b35f783661dd04ee7bb8187339",
    "workflow_definition_sha256": "de060bd1a0777bd2d2caf40173b0f7e821f3b5f9c6a0649b14b36e3d92a47072",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "3a1c2df3c779477eaa3e0474a3fb29200df48d900242754af8964566089fdb60",
      "leave-company-win-01": "a0c6f19a57e6ccdebad5edfda964c15303aa515d52f5fcf41d301cfbfb8c6763",
      "check-company-win-01": "f282ed3f00f98f52ab38225c1e35bc04e70ee642d8757ccfea2b0f7be29478e5",
      "leave-home-win-01": "7a501d025096e7da7f170b53220465018eb1ba31f895a321ae1e70b453a0002f",
      "check-home-win-01": "38750f73897c3506e47cd260e0e83a5e358ff8a13c7eda2b630f6e32a03dd214",
      "leave-company-linux-01": "58b0ddbaee6dc0c6121e2f0ba6377fd66cfb470e92917aa2644ac4e473abb94a",
      "check-company-linux-01": "8bd3f35041abe844a8acdec82341170da551861e2c3f739f1dd3591451752ef0",
      "leave-company-linux-02": "a9cc1f9609a05697cace10a27a79072957d99494536a6fc71467123ebd369e23",
      "check-company-linux-02": "4e41bfe7e67536856edddfa12d34dde070028d9a040a80566e3e8f2c9556c161",
      "leave-company-linux-03": "f44891d5d2f5425b3557a54d6d64513ffe8abf34630df15734e4f75fd60cb1b2",
      "check-company-linux-03": "e2c1bca33d491db57415a999156c42538fcf955c6eba083c4b058fda6d2a45a1",
      "leave-company-linux-04": "648b546805cafd6135901fb5110030275a89a47f7bfdab896f76d7286b2d5445",
      "check-company-linux-04": "669777c96f0c186cca01ab8029529e26726ad2495cf13789c03aa0bb7761901a"
    }
  },
  ".github/workflows/whimwren-train-mechanical.yml": {
    "family": "train_mechanical_trial",
    "workflow_blob": "a3ef7ddbfa265fa9f84d5995cf8dddc03566e7c0",
    "source_sha256": "bca8188df080ae5215e86e2bef746804748dfd662966864b6a29d33a9845d740",
    "workflow_definition_sha256": "758b7fe216f472cd85339bec9571621053186739a19e2cbb999d6dc66d3ae058",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "3a1c2df3c779477eaa3e0474a3fb29200df48d900242754af8964566089fdb60",
      "trial": "b15306706fc9e917f06a568f3fc155a44f000242030316b000df31298610f054"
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
