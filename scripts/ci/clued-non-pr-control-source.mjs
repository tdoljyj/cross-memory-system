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
    "workflow_blob": "55301b7a00dcd3160cd786bf517a85cdb73729fd",
    "source_sha256": "b3817726a4ed2fbf420190fe73f5b2a2ddcca84521fb55ac0c97be255c38a496",
    "workflow_definition_sha256": "eb5649d13cf75daa8afc5ec9da4cf4b3a69d89a228dd2ee2315929bdb498fa95",
    "triggers": [
      "schedule",
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "a38d818cac3e095f0747700e9d206a65a395c3af97728f3230743748b548a1bd",
      "probe-company-linux-01": "96794dc2c7b6e48f7fa7d7f62ff84b2c6f74dd3a8bed39c412f8ef2600de4c09",
      "probe-company-linux-02": "561b704bbd0b8066d54d0fa13d089ec105e45f320157289fea31d8a8c88b9769",
      "probe-company-linux-03": "52f75abb45e4a2cee0364ead371ec8955beb43278341c5fabdf4da8177ece149",
      "probe-company-linux-04": "50f64197a6c55061e23063a21f2f0f4d92ad7d3af8beecda76bd76167cc5db7c",
      "probe-company-win-01": "e9d3a88481e33b2fa7ab26fb4ccce67c87a95e70e47d4520eee3aab870e4c190",
      "probe-home-win-01": "1c8e63c417f3c139435bbbdc9eff3007d74b162c745f5cd0c6d88a00f50c6f8c",
      "panel": "f6dab50b88823d3dc0e6a7901024d73956582a7a422525084348f52d258b1150"
    }
  },
  ".github/workflows/whimwren-native617-admission-dispatch.yml": {
    "family": "disabled_native617_dispatch",
    "workflow_blob": "31402660be7284870384fa1ee95999b51c6d8219",
    "source_sha256": "643a79e1658f03eaaada364a98012b9acabecf86aeb0e0d4e1f7281f63098a5e",
    "workflow_definition_sha256": "5bc9127a3a20cb90cbfd39e7e6bdacb23bc0d0125503e0f3aa21447ea31552f9",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "a38d818cac3e095f0747700e9d206a65a395c3af97728f3230743748b548a1bd",
      "admit": "9cfb9fb59855803c42ba4f554be031265e86425eadc1d2ecdbda74fb1e5c2467"
    }
  },
  ".github/workflows/whimwren-runner-isolation-probe.yml": {
    "family": "runner_isolation_probe",
    "workflow_blob": "8fd68cebdb785eab691eb2ef6b27f7afad064529",
    "source_sha256": "0897afe4a472908668c9f8996bee32333c47db9e0d835e84f61209688faa4053",
    "workflow_definition_sha256": "042e512fe2e778c9d166f3b6c3a016131f566a0469a5f0b9fe134d30217b2253",
    "triggers": [
      "workflow_dispatch"
    ],
    "roles": {
      "admission-gate": "a38d818cac3e095f0747700e9d206a65a395c3af97728f3230743748b548a1bd",
      "leave-company-win-01": "c6324ba94180f4ce10e1e8792d3d10fd6b859cdefe76863640f24212d49e65b8",
      "check-company-win-01": "340a36705cdb1d6b12c85367c28f7bf7367ec58ee7d592cb8ea03d4ee0311ecd",
      "leave-home-win-01": "f70708caec0144e8ba3873d7b66b75fa03bcf9458769a921f97c4e53210660bb",
      "check-home-win-01": "3d0e35032996d6226a4c94c1ab1a82fb8c875dac30205c0ecd6af9b1a7ff3f65",
      "leave-company-linux-01": "e788b050f8011c46d3a1ab125e6dd3a6afcc5c6355360c285142f27f424e6768",
      "check-company-linux-01": "190026f030fd9e496604c4e0c596c067a39d1d3b988126ee4079d35ec1749e7b",
      "leave-company-linux-02": "beef1cb97ccf03fa38aaa40963ae0ab6a2844420c01b11ed60671e6cd25715c6",
      "check-company-linux-02": "1bea3f3f57d43ecb18fd6231591c6bf575e816c2f0c80b448787b433e966ac59",
      "leave-company-linux-03": "08ab7ce5c0face40989dd047c5ea453352466e38f482ba2abde599a1589f6280",
      "check-company-linux-03": "3451a440744cad8ba57073242cbdb212a1d5c752eaf41d4063d99d5b5474c672",
      "leave-company-linux-04": "42b0c9bd567759713130fb4effc5c56eab6651ab08deb97da3e21f8ee99a48bf",
      "check-company-linux-04": "d2d045a9ce70da0fb308a49fcaa1d65c807975ac91c792a42dfd612a7c10b8d7"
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
