// The last gated-proof catalogue that registered the ten workflows deleted with their entries
// (clued-cloud-quality-gate, clued-components, runner-budget-policy, the six handover hook
// qualification workflows and clued-connection-authorization): the exact Git objects of main 4a3e0485. Tests whose fixtures were those
// entries, or whose frozen digests describe a catalogue that still had them, read them from here;
// nothing in this module is an active registration.
import {execFileSync} from 'node:child_process';
import {parseWorkflowProfiles} from '../whimwren-workflow-profile.mjs';

export const RETIRED_CATALOGUE_COMMIT='4a3e048579e766d66285246b7fa93cd545514fb3';
export const RETIRED_CATALOGUE_BLOBS=Object.freeze({profiles:'2a59cc0fee3ea1d62b6e2a18dea41b835184f28f',roles:'e23a3d9f16bd4ac0fa0791175ad070096e0314bf'});
// The last catalogue in which the two required-test workflows were PR CI: main 23ac18ad. 丁′ (Decision 3ba39ac0) made them run
// on main and S pushes only, which the compiler does not register, so task b89cb5ae deleted their entries. Tests of the compound
// Source and of the retiring repair lane read those PR-era entries, roles and bytes from here (4a3e0485 holds older bytes).
export const PR_ERA_CATALOGUE_COMMIT='23ac18ad8a948b8c7fc5175d6219038bab09c0ba';
export const PR_ERA_CATALOGUE_BLOBS=Object.freeze({profiles:'cc4432c1aba3323be10def888ea78d01260ecc11',roles:'be639c2cd4c8d459503c3f559fe7cf31acec73a8'});
export const PR_ERA_REQUIRED_TESTS=Object.freeze({'.github/workflows/clued-required-tests.yml':'6b499f567889e96e215e763b6865e7dedfb7898d',
  '.github/workflows/clued-required-tests-windows.yml':'87488dd41a4cdf9f488df45cab6a5bb0712cc5fd'});
const ROOT=new URL('../../../',import.meta.url);
const object=blob=>execFileSync('git',['cat-file','blob',blob],{cwd:ROOT,maxBuffer:8*1024*1024});
// Other retired generations are read from their immutable commit trees, never the working catalogue.
const catalogueObject=(commit,kind)=>{
  if(commit===RETIRED_CATALOGUE_COMMIT)return object(RETIRED_CATALOGUE_BLOBS[kind]);
  if(commit===PR_ERA_CATALOGUE_COMMIT)return object(PR_ERA_CATALOGUE_BLOBS[kind]);
  if(!/^[a-f0-9]{40}$/.test(commit))throw Error('retired catalogue requires a full commit SHA');
  const file=kind==='profiles'?'clued-gated-proof-profiles.json':'clued-gated-proof-role-specs.json';
  return object(`${commit}:scripts/ci/${file}`);
};
export const retiredProfilesRaw=(commit=RETIRED_CATALOGUE_COMMIT)=>catalogueObject(commit,'profiles');
export const retiredRolesRaw=(commit=RETIRED_CATALOGUE_COMMIT)=>catalogueObject(commit,'roles');
// The bytes a retired workflow had at that commit: the last Source its catalogue entry described.
export const retiredWorkflowBlob=file=>execFileSync('git',['rev-parse',`${RETIRED_CATALOGUE_COMMIT}:${file}`],{cwd:ROOT,encoding:'utf8'}).trim();
export const retiredCatalogue=(commit=RETIRED_CATALOGUE_COMMIT)=>({registry:parseWorkflowProfiles(retiredProfilesRaw(commit)),specs:JSON.parse(retiredRolesRaw(commit))});
let prEraCatalogue=null;
// One of the two required-test workflows as the PR-era catalogue registered it: its entry, its role specs and its bytes (copies).
export function prEraRequiredTestsEntry(file){
  if(!Object.hasOwn(PR_ERA_REQUIRED_TESTS,file))throw Error(`${file} is not a PR-era required-tests workflow`);
  prEraCatalogue??=retiredCatalogue(PR_ERA_CATALOGUE_COMMIT);
  const profile=prEraCatalogue.registry.workflows[file],specs=prEraCatalogue.specs.workflows[file];
  if(profile?.workflow_blob!==PR_ERA_REQUIRED_TESTS[file]||!specs)throw Error(`the PR-era catalogue does not register ${file} at ${PR_ERA_REQUIRED_TESTS[file]}`);
  return {profile:structuredClone(profile),specs:structuredClone(specs),source_yaml:profile.source_yaml};
}
// Puts the retired workflows' entries back into a copy of the current catalogue (registry and specs are mutated) and returns
// the ten restored from 4a3e0485. The two required-test workflows come back at their PR-era bytes, not 4a3e0485's older ones.
export function restoreRetiredEntries(registry,specs){
  const old=retiredCatalogue(),files=Object.keys(old.registry.workflows)
    .filter(file=>!Object.hasOwn(registry.workflows,file)&&!Object.hasOwn(PR_ERA_REQUIRED_TESTS,file));
  for(const file of files){registry.workflows[file]=old.registry.workflows[file];specs.workflows[file]=old.specs.workflows[file];}
  for(const file of Object.keys(PR_ERA_REQUIRED_TESTS))if(!Object.hasOwn(registry.workflows,file)){
    const entry=prEraRequiredTestsEntry(file);registry.workflows[file]=entry.profile;specs.workflows[file]=entry.specs;
  }
  return files;
}
