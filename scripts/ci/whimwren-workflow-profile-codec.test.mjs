import assert from 'node:assert/strict';
import {restoreRetiredEntries,retiredProfilesRaw,PR_ERA_CATALOGUE_COMMIT,PR_ERA_REQUIRED_TESTS} from './fixtures/retired-gated-proof-catalogue.mjs';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {scannerMatches,assertRegistryScannerClean,REGISTRY_FILES,MAX_LINE_CHARS} from './whimwren-registry-scan-guard.mjs';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取
import {decodeWorkflowProfiles,encodeWorkflowProfiles,parseWorkflowProfiles,serializeWorkflowProfiles,
  registeredWorkflowSource,rolesForSource,roleDefinitionDigest,workflowBlob,
  REQUIRED_TESTS_SOURCE,
  WORKFLOW_PROFILES_MAX_BYTES,WORKFLOW_SOURCE_MAX_BYTES,WORKFLOW_SOURCE_MAX_LINES,
  WORKFLOW_SOURCE_MAX_LINE_BYTES} from './whimwren-workflow-profile.mjs';

const require=createRequire(cloudPackageJson());
const yaml=require('yaml');
const hash=s=>createHash('sha256').update(s).digest('hex');
const read=()=>parseWorkflowProfiles(fs.readFileSync(new URL('./whimwren-gated-proof-profiles.json',import.meta.url)));
const NODE22_FILE='.github/workflows/whimwren-cloud-node22-install.yml';
// 工作流 PR 已装上 node22 改名版；往前比对的各段先把盘上文件还原成它的前一版。
const node22Unrename=text=>text.replaceAll("&& 'whimwren-cloud-node22-install' || 'whimwren-cloud-node22-install-","&& 'clued-cloud-node22-install' || 'clued-cloud-node22-install-");
// 工作流显示名统一成小写（B7 第 3 步）：G4 改名版已在盘上；往前比对的各段先把盘上文件还原成它的前一版（显示名还是 Whimwren G4 Database Gate）。
const G4_FILE='.github/workflows/whimwren-g4-database.yml',G4_LOWER_BLOB='84295c0285f4df3f691cee0f7856f0f322957add';
const g4Unrename=text=>{assert.equal(text.startsWith('name: whimwren-g4-database\n'),true,G4_FILE);
  return 'name: Whimwren G4 Database Gate\n'+text.slice('name: whimwren-g4-database\n'.length);};
// Whimwren 改名 B7（工件名）：G4 的工件名 clued-tested-tree-… 改成 whimwren-tested-tree-…，盘上是这一版（9091ddca）；
// 改回旧值就是它的前一版（G4_LOWER_BLOB）。往前比对的各段先还原这一处。
const G4_ART_BLOB='9091ddca2318e7679dfc55d91e2daca22fa682b9';
const g4ArtUnrename=text=>{const now='          name: whimwren-tested-tree-';assert.equal(text.split(now).length,2,G4_FILE);
  return text.replace(now,'          name: clued-tested-tree-');};
// Whimwren 改名 B7（收尾）：G4 的 tested-tree 临时文件 clued-tested-tree.json 改成 whimwren-tested-tree.json（两处），
// 盘上是这一版（0a7c68f1）；改回旧值就是它的前一版（G4_ART_BLOB）。往前比对的各段先还原这两处。
const G4_TMP_BLOB='0a7c68f1a154475f0fecc9a4a7b75bf7a41d9e07';
const g4TmpUnrename=text=>{const now='${{ runner.temp }}/whimwren-tested-tree.json';assert.equal(text.split(now).length,3,G4_FILE);
  return text.replaceAll(now,'${{ runner.temp }}/clued-tested-tree.json');};
// Whimwren 改名 B7（收尾）：IFE2E 的 tested-tree 临时文件与工件名改成 whimwren-tested-tree*，盘上是这一版（1d4aadc8）；
// 改回旧值就是它的前一版（5d46d256）。
const IFE2E_FILE='.github/workflows/information-flow-e2e.yml';
const ife2eTailUnrename=text=>{const tmp='${{ runner.temp }}/whimwren-tested-tree.json',art='          name: whimwren-tested-tree-';
  assert.equal(text.split(tmp).length,3,IFE2E_FILE);assert.equal(text.split(art).length,2,IFE2E_FILE);
  return text.replaceAll(tmp,'${{ runner.temp }}/clued-tested-tree.json').replace(art,'          name: clued-tested-tree-');};
// Whimwren 改名 B7（本地开发目录与 G4 docker 前缀）：G4 的并发组、作业变量、项目名前缀与诊断文件名从 clued-g4 / CLUED_G4_ 改成
// whimwren-g4 / WHIMWREN_G4_，盘上是这一版（7ad3cadd），排在 B4 作业变量改名那一版（G4_B4_BLOB）后面；改回旧值就是 G4_B4_BLOB。
// 往前比对的各段先还原这几处，再还原 B4 的作业变量名。
const G4_PREFIX_BLOB='7ad3cadd18fa88404b6c71785ea40459c7fe4061',G4_B4_BLOB='1d95352ecf977cbf7b9f61bcb9e1a31c6b8c045c';
const G4_PREFIX_SWAPS=[['  group: whimwren-g4-database-${{ github.ref }}','  group: clued-g4-database-${{ github.ref }}',1],
  ['export WHIMWREN_G4_START_LOCK_FD=9','export CLUED_G4_START_LOCK_FD=9',2],
  ['export WHIMWREN_G4_FRESH_PROJECT="whimwren-g4-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"','export CLUED_G4_FRESH_PROJECT="clued-g4-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',2],
  ["if: always() && env.WHIMWREN_G4_FRESH_PROJECT != ''","if: always() && env.CLUED_G4_FRESH_PROJECT != ''",4],
  ['${{ runner.temp }}/whimwren-g4-fresh-${{ github.run_id }}-${{ github.run_attempt }}.json','${{ runner.temp }}/clued-g4-fresh-${{ github.run_id }}-${{ github.run_attempt }}.json',2]];
const g4PrefixUnrename=text=>G4_PREFIX_SWAPS.reduce((t,[now,old,count])=>{assert.equal(t.split(now).length,count+1,G4_FILE);
  return t.replaceAll(now,old);},text);
// Whimwren 改名 B4（PR-2）：十个门控工作流已换成 PR-1 预登记的终版字节（fixtures/whimwren-b4-gated-safe-rename.json 的 after）；
// 往前投历史先换回预登记时盘上已装的前一版（before，从 Git 对象取），再走下面原来的还原链。
const B4_SAFE_RENAME_ROWS=JSON.parse(fs.readFileSync(new URL('./fixtures/whimwren-b4-gated-safe-rename.json',import.meta.url),'utf8')).rows;
// Whimwren 改名 B4（第三轮预登记）：四个门控工作流的下一版已登记（fixtures/whimwren-b4-relay-audience-prereg.json）。
// installed=false 时盘上仍是 before；装上后（true）先按逐字替换倒回 before（PR-2 装上的那一版），再走下面的还原链。
const B4_R3=JSON.parse(fs.readFileSync(new URL('./fixtures/whimwren-b4-relay-audience-prereg.json',import.meta.url),'utf8'));
// Whimwren 改名 B8（PR-A 预登记）：G4 下一版只把 db lint 的 clued_private 改成 whimwren_private（两处）。盘上仍是 before
// （4a150bb9）；B8 装上后盘上是 after，这里换回 before，往前投历史的各段不用改。
const G4_B8={before:'4a150bb96cee7ee14038c91d7daeb4a9d2cef23b',after:'ddf6397a6259068fd01ffee4ca49af6924363253',
  now:'--schema public,whimwren_private ',old:'--schema public,clued_private '};
// Whimwren 改名 B4（第四轮预登记）：五个门控工作流只认新名的下一版已登记（fixtures/whimwren-b4-single-name-prereg.json）。
// installed=false 时盘上仍是 before；工作流 PR 装上后改成 true，读盘时先按逐字替换倒回 before，再走下面原来的还原链。
const B4_R4=JSON.parse(fs.readFileSync(new URL('./fixtures/whimwren-b4-single-name-prereg.json',import.meta.url),'utf8'));
// trivy 漏洞库过期宽限（预登记）：trivy.yml 的下一版已登记（fixtures/whimwren-trivy-db-grace-prereg.json）。
// installed=false 时盘上仍是 before；装上后（true）读盘时先按逐字替换倒回 before，再走下面原来的还原链。
const TRIVY_GRACE=JSON.parse(fs.readFileSync(new URL('./fixtures/whimwren-trivy-db-grace-prereg.json',import.meta.url),'utf8'));
const readGraceUnwound=file=>{const text=fs.readFileSync(new URL(`../../${file}`,import.meta.url),'utf8'),row=TRIVY_GRACE.rows.find(r=>r.file===file);
  if(!row)return text;
  assert.equal(workflowBlob(text),TRIVY_GRACE.installed?row.after:row.before,`${file}: disk generation`);
  if(!TRIVY_GRACE.installed)return text;
  const before=row.swaps.reduce((t,[from,to,count])=>{assert.equal(t.split(to).length,count+1,`${file}: ${to}`);return t.split(to).join(from);},text);
  assert.equal(workflowBlob(before),row.before,file);return before;};
const readR4Unwound=file=>{const text=readGraceUnwound(file),row=B4_R4.rows.find(r=>r.file===file);
  if(!row)return text;
  assert.equal(workflowBlob(text),B4_R4.installed?row.after:row.before,`${file}: disk generation`);
  if(!B4_R4.installed)return text;
  const before=row.swaps.reduce((t,[from,to,count])=>{assert.equal(t.split(to).length,count+1,`${file}: ${to}`);return t.split(to).join(from);},text);
  assert.equal(workflowBlob(before),row.before,file);return before;};
const readInstalled=file=>{const text=readR4Unwound(file);
  if(file!==G4_FILE||workflowBlob(text)!==G4_B8.after)return text;
  const before=text.replaceAll(G4_B8.now,G4_B8.old);assert.equal(workflowBlob(before),G4_B8.before,file);return before;};
const readR3Unwound=file=>{const text=readInstalled(file),row=B4_R3.rows.find(r=>r.file===file);
  if(!row)return text;
  assert.equal(workflowBlob(text),B4_R3.installed?row.after:row.before,`${file}: disk generation`);
  if(!B4_R3.installed)return text;
  const before=row.swaps.reduce((t,[from,to,count])=>{assert.equal(t.split(to).length,count+1,`${file}: ${to}`);return t.split(to).join(from);},text);
  assert.equal(workflowBlob(before),row.before,file);return before;};
const readRepoWorkflow=file=>{const text=readR3Unwound(file);
  const row=B4_SAFE_RENAME_ROWS.find(r=>r.file===file);
  if(!row||workflowBlob(text)!==row.after)return text;
  const before=execFileSync('git',['cat-file','blob',row.before],{cwd:fileURLToPath(new URL('../../',import.meta.url)),encoding:'utf8',maxBuffer:4*1024*1024});
  assert.equal(workflowBlob(before),row.before,file);return before;};
const readDiskPrefix=file=>{const text=readRepoWorkflow(file);
  return file===G4_FILE?g4PrefixUnrename(text):text;};
// Whimwren 改名 B4：五个门控工作流的作业变量改名版已在盘上（门里 CLUED_ADMISSION_GATE_SOURCE / _WAIT_SECONDS 只设新名；
// contract-placement 的自托管标记、IFE2E 的运行号新旧都设）。把新名改回旧名就是各自已装的前一版，往前比对的各段先还原。
const B4_GATE_SWAPS=[['          WHIMWREN_ADMISSION_GATE_SOURCE:','          CLUED_ADMISSION_GATE_SOURCE:'],
  ['          WHIMWREN_ADMISSION_GATE_WAIT_SECONDS:','          CLUED_ADMISSION_GATE_WAIT_SECONDS:']];
const B4_ENV_SWAPS={'.github/workflows/contract-placement.yml':[...B4_GATE_SWAPS,
    ['          WHIMWREN_AUTOMATION_SELF_HOSTED: ${{ needs.admission-gate.outputs.automation_self_hosted }}\n','']],
  '.github/workflows/gitleaks.yml':B4_GATE_SWAPS,'.github/workflows/trivy.yml':B4_GATE_SWAPS,
  '.github/workflows/whimwren-g4-database.yml':B4_GATE_SWAPS,
  '.github/workflows/information-flow-e2e.yml':[['          WHIMWREN_IFE2E_RUN_ID: ${{ github.run_id }}\n','']]};
const b4EnvUnrename=(file,text)=>(B4_ENV_SWAPS[file]??[]).reduce((t,[now,old])=>{
  assert.equal(t.split(now).length,2,`${file}: ${now}`);return t.replace(now,old);},text);
const readDiskB4=file=>b4EnvUnrename(file,readDiskPrefix(file));
const readDiskTmp=file=>{const text=readDiskB4(file);
  return file===G4_FILE?g4TmpUnrename(text):file===IFE2E_FILE?ife2eTailUnrename(text):text;};
// Whimwren 改名 B8-J：两个 public-mcp 工作流的测试令牌前缀改名版；还原前缀就是它的前一版（B7 标签那一版）。
const PUBLIC_MCP_FILES=['.github/workflows/public-mcp-behavior.yml','.github/workflows/public-mcp-protocol.yml'];
const fixturePrefixUnswap=text=>text.replace(/\bwhimwren_(bnd|ses)_/g,'clued_$1_');
const readDiskArt=file=>{const text=readDiskTmp(file);
  return file===G4_FILE?g4ArtUnrename(text):text;};
const readDisk=file=>{const text=readDiskArt(file);
  return file===NODE22_FILE?node22Unrename(text):file===G4_FILE?g4Unrename(text):PUBLIC_MCP_FILES.includes(file)?fixturePrefixUnswap(text):text;};
const specs=JSON.parse(fs.readFileSync(new URL('./whimwren-gated-proof-role-specs.json',import.meta.url)));
// External2 交接演习退役（2026-12-24）：两个交接工作流的登记和三份 native617 待审 Source 已从 profiles / role-specs 删除。
// 往前投历史时先把它们原样放回（fixture 是被删条目的逐字拷贝），回到退役前那一版。
const RETIRED_EXTERNAL2=JSON.parse(fs.readFileSync(new URL('./fixtures/external2-retired-catalogue-entries.json',import.meta.url),'utf8'));
function restoreRetiredExternal2(profiles,roleSpecs){
  for(const [catalogue,saved] of [[profiles,RETIRED_EXTERNAL2.profiles],[roleSpecs,RETIRED_EXTERNAL2.role_specs]]){
    assert.deepEqual(catalogue.native617_pending_sources,[]);
    for(const [file,row] of Object.entries(saved.workflows)){
      assert.equal(Object.hasOwn(catalogue.workflows,file),false,file);catalogue.workflows[file]=structuredClone(row);
    }
    catalogue.native617_pending_sources=structuredClone(saved.native617_pending_sources);
  }
}
const fixture=(text='name: codec-fixture\n')=>({schema:'whimwren.gated-proof-profiles/2',workflows:{
  '.github/workflows/fixture.yml':{source_yaml:text,workflow_blob:workflowBlob(text),source_sha256:hash(text)}}});
const root=r=>r.workflows['.github/workflows/fixture.yml'];
const bad=fn=>assert.throws(fn,e=>e?.message==='WORKFLOW_PROFILES_CODEC_INVALID'&&e.code==='WORKFLOW_PROFILES_CODEC_INVALID');
function sources(v,path=[],out=[]) {
  if(Array.isArray(v))v.forEach((x,i)=>sources(x,[...path,i],out));
  else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v)) {
    if(k==='source_yaml')out.push({path,row:v,text:x});else sources(x,[...path,k],out);
  }
  return out;
}

test('all original sources and complete successors roundtrip without losing bytes, roles or metadata',()=>{
  const semantic=read(),wire=encodeWorkflowProfiles(semantic),text=serializeWorkflowProfiles(semantic);
  const decoded=parseWorkflowProfiles(Buffer.from(text));
  assert.deepEqual(decoded,semantic);
  assert.equal(wire.schema,'whimwren.gated-proof-profiles/3');
  assert.equal(decoded.schema,'whimwren.gated-proof-profiles/2');
  // Task b89cb5ae deleted the two required-tests entries (one Source each) when 丁′ made them main and S push workflows.
  // Whimwren rename B4-3 registered one more G4 Source (5ad17c4b, the renamed file's bytes).
  // Whimwren 改名 B5-T2 registered five more (the gated workflows that resolve the cloud app directory).
  // Whimwren 改名 B7 registered seven more (the gated workflows on the whimwren runner label).
  // Whimwren 改名 B7 第 3 步预登记了一个（node22 两个主作业的检查名改成 whimwren-*）。
  // Whimwren 改名 B7 第 3 步又预登记了两个（gitleaks / trivy 的 scan-start 钉住值换成读取方改名那一版）。
  // Whimwren 改名 B7 第 3 步：G4 显示名改成 whimwren-g4-database，同一 PR 登记一个。
  // Whimwren 改名 B7（工件名）：G4 工件名改成 whimwren-tested-tree-，同一 PR 登记一个。
  // Whimwren 改名 B7（收尾）：G4 的 tested-tree 临时文件改成 whimwren-tested-tree.json，同一 PR 登记一个；
  // IFE2E 的临时文件与工件名改成 whimwren-tested-tree*，先预登记一个，工作流 PR 再装上它。
  // External2 退役删了两个交接工作流（共三个 Source）和三份 native617 待审 Source：盘上少 6 个，放回后是退役前的 80 个。
  // Whimwren 改名 B4：五个门控工作流只改作业变量名（CLUED_* -> WHIMWREN_*），预登记过五个，工作流 PR 已装上（数目不变）。
  // Whimwren 改名 B7（本地开发目录与 G4 docker 前缀）：G4 的 whimwren-g4 前缀那一版同一 PR 登记一个（下面先剥掉，还是 79 个）。
  // Whimwren 改名 B8-J 预登记了两个（public-mcp 两个工作流的测试令牌前缀改成 whimwren_*）。
  // Whimwren 改名 B4（PR-1 预登记）：十个门控工作流在改名 PR 后的最终字节（门里改读新路径的评估器、引用的脚本改成
  // whimwren-*，再加文件内安全改名），先预登记十个，改名 PR 再装上（下面先剥掉，还是 82 个）。
  // Whimwren 改名 B4（第三轮预登记）：四个门控工作流的下一版（中继受众、gitleaks 标记两种名、__WHIMWREN_BUILD_SHA__），
  // 先预登记四个，工作流 PR 再装上（下面先剥掉，还是 92 个）。
  // Whimwren 改名 B8（PR-A 预登记）：G4 的 db lint 改查 whimwren_private 的下一版（下面先剥掉，还是 96 个）。
  // Whimwren 改名 B4（第四轮预登记）：五个门控工作流只认新名的下一版，先预登记五个，工作流 PR 再装上（下面先剥掉，还是 97 个）。
  // trivy 漏洞库过期宽限：trivy.yml 的下一版预登记一个（下面先剥掉）。
  assert.equal(sources(decoded).length,103);
  // The original catalogue still registered the ten workflows deleted later and the two required-tests workflows (at their
  // PR-era bytes); restore them before comparing it.
  const original=structuredClone(decoded),oldRoles=structuredClone(specs);
  for(const row of TRIVY_GRACE.rows){
    assert.equal(workflowBlob(readGraceUnwound(row.file)),row.before,row.file);
    assert.equal(original.workflows[row.file].accepted_sources.filter(source=>source.workflow_blob===row.after).length,1,row.file);
    original.workflows[row.file].accepted_sources=original.workflows[row.file].accepted_sources.filter(source=>source.workflow_blob!==row.after);
    assert.equal(oldRoles.workflows[row.file].sources[row.after].length,row.roles.length,row.file);
    delete oldRoles.workflows[row.file].sources[row.after];
  }
  for(const row of B4_R4.rows){
    assert.equal(workflowBlob(readR4Unwound(row.file)),row.before,row.file);
    assert.equal(original.workflows[row.file].accepted_sources.filter(source=>source.workflow_blob===row.after).length,1,row.file);
    original.workflows[row.file].accepted_sources=original.workflows[row.file].accepted_sources.filter(source=>source.workflow_blob!==row.after);
    assert.equal(oldRoles.workflows[row.file].sources[row.after].length,row.roles.length,row.file);
    delete oldRoles.workflows[row.file].sources[row.after];
  }
  assert.equal(sources(original).length,97);
  // Whimwren 改名 B8（PR-A 预登记）：G4 下一版恰好是已装版换掉两处 lint 模式名，门与角色按锁定解析器可复算；先剥掉。
  {
    const installed=readInstalled(G4_FILE);assert.equal(workflowBlob(installed),G4_B8.before,G4_FILE);
    assert.equal(installed.split(G4_B8.old).length,3,G4_FILE);
    const next=installed.replaceAll(G4_B8.old,G4_B8.now);assert.equal(workflowBlob(next),G4_B8.after,G4_FILE);
    const picked=original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob===G4_B8.after);
    assert.equal(picked.length,1,G4_FILE);assert.equal(picked[0].source_yaml,next,G4_FILE);
    original.workflows[G4_FILE].accepted_sources=original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob!==G4_B8.after);
    const roles=oldRoles.workflows[G4_FILE].sources[G4_B8.after],jobs=yaml.parse(next).jobs;
    assert.equal(roles.length,2,G4_FILE);
    for(const role of roles)assert.equal(roleDefinitionDigest(jobs[role.job_id]),role.definition_sha256,role.job_id);
    delete oldRoles.workflows[G4_FILE].sources[G4_B8.after];
  }
  assert.equal(sources(original).length,96);
  for(const row of B4_R3.rows){
    assert.equal(workflowBlob(readR3Unwound(row.file)),row.before,row.file);
    assert.equal(original.workflows[row.file].accepted_sources.filter(source=>source.workflow_blob===row.after).length,1,row.file);
    original.workflows[row.file].accepted_sources=original.workflows[row.file].accepted_sources.filter(source=>source.workflow_blob!==row.after);
    assert.equal(oldRoles.workflows[row.file].sources[row.after].length,row.roles.length,row.file);
    delete oldRoles.workflows[row.file].sources[row.after];
  }
  assert.equal(sources(original).length,92);
  // Whimwren 改名 B4（预登记）：十个后来的 Source，登记时工作流还没改（盘上仍是各自已装的前一版）；先剥掉，再往前投历史。
  for(const [file,before,blob] of [
    ['.github/workflows/contract-placement.yml','0f00c642b813551f15a7617a5af50397b66f4528','08754d49dec6ba5534ed5e6a80a489d6c3c92433'],
    ['.github/workflows/design-refs.yml','4b352f2e22f71942f8e6fe3786f4ecba6006eefe','8a0f9b25eebdbcf5115457c137b96f69e47227d7'],
    ['.github/workflows/gitleaks.yml','e17e18a6fc581e47e42884119a0a4fe4ad8cc64c','d7c2c7c5572d26b3feed2a6162ac3ae2bd5c1462'],
    ['.github/workflows/information-flow-e2e.yml','b94079eb97311d200158836f79da672af3565747','3ff2119b7c31bee8306605eb31f66052809e4d5c'],
    ['.github/workflows/model-program-m2-scoped-consumer.yml','5625caa83d644a841709cca0c63f4d414ca6796e','b081f5167212248da0ef8e8c349fd8ad25fb0c6d'],
    ['.github/workflows/public-mcp-behavior.yml','ee63d664323e425fe05e6e7ec7dc647515893682','c31cbd450aec114ec1a9ee2c4de2d22d44a1ebdc'],
    ['.github/workflows/public-mcp-protocol.yml','901528fa81d97734e12def329bddaf3a42868cd3','fb62f541786553e235a64976834b3c0fa3df0d42'],
    ['.github/workflows/trivy.yml','1f7382c531bbd20e3a67fea71c05cce9a2033b87','4b78f10ff2704ebd1dc9f9c740768fe68cc03866'],
    ['.github/workflows/whimwren-cloud-node22-install.yml','3c36e3128fa5e7acd44224195f3c8330906edb7b','b2d4248d0cbd7bfe99de6261e8eeac96302ab01d'],
    ['.github/workflows/whimwren-g4-database.yml','7ad3cadd18fa88404b6c71785ea40459c7fe4061','4a150bb96cee7ee14038c91d7daeb4a9d2cef23b']]) {
    // Whimwren 改名 B4（PR-2）：盘上已是预登记的终版；换回前一版就是 before。
    assert.equal(workflowBlob(readR3Unwound(file)),blob,file);
    assert.equal(workflowBlob(readRepoWorkflow(file)),before,file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.ok(Array.isArray(oldRoles.workflows[file].sources[blob]),file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // Whimwren 改名 B7（本地开发目录与 G4 docker 前缀）：G4 前缀改名版已在盘上，它的前一版（B4 作业变量改名那一版）仍登记着；先剥掉。
  {
    assert.equal(workflowBlob(readRepoWorkflow(G4_FILE)),G4_PREFIX_BLOB,G4_FILE);
    assert.equal(workflowBlob(readDiskPrefix(G4_FILE)),G4_B4_BLOB,G4_FILE);
    assert.equal(original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob===G4_B4_BLOB).length,1,G4_FILE);
    assert.equal(original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob===G4_PREFIX_BLOB).length,1,G4_FILE);
    original.workflows[G4_FILE].accepted_sources=original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob!==G4_PREFIX_BLOB);
    assert.equal(oldRoles.workflows[G4_FILE].sources[G4_PREFIX_BLOB].length,2,G4_FILE);
    delete oldRoles.workflows[G4_FILE].sources[G4_PREFIX_BLOB];
  }
  // Whimwren 改名 B8-J：两个 public-mcp 工作流的令牌前缀改名版在盘上，它的前一版（B7 标签那一版）仍登记着；先剥掉。
  for(const [file,before,blob] of [['.github/workflows/public-mcp-behavior.yml','491cd992ff9af50b9719f3223c9c1dc766fdf79c','ee63d664323e425fe05e6e7ec7dc647515893682'],
    ['.github/workflows/public-mcp-protocol.yml','22ad7cb87dc883511795767dc150734f282e3581','901528fa81d97734e12def329bddaf3a42868cd3']]) {
    assert.equal(workflowBlob(readRepoWorkflow(file)),blob,file);
    assert.equal(workflowBlob(readDisk(file)),before,file);
    const picked=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob);
    assert.equal(picked.length,1,file);assert.equal(workflowBlob(fixturePrefixUnswap(picked[0].source_yaml)),before,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.equal(oldRoles.workflows[file].sources[blob].length,2,file);
    delete oldRoles.workflows[file].sources[blob];
  }
  assert.equal(sources(original).length,79);
  // Whimwren 改名 B4：五个作业变量改名的 Source 已在盘上，把新名改回旧名就是各自已装的前一版；先剥掉，再往前投历史。
  for(const [file,before,blob] of [['.github/workflows/contract-placement.yml','3640f0895cc72caffb8b2bc0c1df21b76b4b5340','0f00c642b813551f15a7617a5af50397b66f4528'],
    ['.github/workflows/gitleaks.yml','c7e58a7a1e9bc383aac38105fd14639498bffdc2','e17e18a6fc581e47e42884119a0a4fe4ad8cc64c'],
    ['.github/workflows/trivy.yml','c4b2a0b5d26c77c42dd4dcceb7393f467a608921','1f7382c531bbd20e3a67fea71c05cce9a2033b87'],
    ['.github/workflows/whimwren-g4-database.yml','0a7c68f1a154475f0fecc9a4a7b75bf7a41d9e07','1d95352ecf977cbf7b9f61bcb9e1a31c6b8c045c'],
    ['.github/workflows/information-flow-e2e.yml','1d4aadc8af4b9d4b1753961fdfe595d98ff64b3e','b94079eb97311d200158836f79da672af3565747']]) {
    // G4 的盘上文件已是 whimwren-g4 前缀那一版（上面已剥）；还原这几处就是 B4 作业变量改名那一版。
    assert.equal(workflowBlob(readDiskPrefix(file)),blob,file);
    assert.equal(workflowBlob(readDiskB4(file)),before,file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===before).length,1,file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.ok(Array.isArray(oldRoles.workflows[file].sources[blob]),file);
    delete oldRoles.workflows[file].sources[blob];
  }
  restoreRetiredExternal2(original,oldRoles);
  assert.equal(sources(original).length,80);
  // Whimwren 改名 B7（收尾）：IFE2E 的 tested-tree 改名版已在盘上（预登记过），它的前一版（5d46d256）仍登记着；先剥掉。
  {
    const file='.github/workflows/information-flow-e2e.yml',blob='1d4aadc8af4b9d4b1753961fdfe595d98ff64b3e';
    assert.equal(workflowBlob(readDiskB4(file)),blob,file);
    assert.equal(workflowBlob(readDiskTmp(file)),'5d46d256ee9a63594b1c7e624bfb4049ef6ad230',file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.ok(Array.isArray(oldRoles.workflows[file].sources[blob]),file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // Whimwren 改名 B7（收尾）：G4 临时文件改名版已在盘上，它的前一版（G4_ART_BLOB）仍登记着；先剥掉。
  {
    assert.equal(workflowBlob(readDiskB4(G4_FILE)),G4_TMP_BLOB,G4_FILE);
    assert.equal(workflowBlob(readDiskTmp(G4_FILE)),G4_ART_BLOB,G4_FILE);
    assert.equal(original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob===G4_TMP_BLOB).length,1,G4_FILE);
    original.workflows[G4_FILE].accepted_sources=original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob!==G4_TMP_BLOB);
    assert.ok(Array.isArray(oldRoles.workflows[G4_FILE].sources[G4_TMP_BLOB]),G4_FILE);
    delete oldRoles.workflows[G4_FILE].sources[G4_TMP_BLOB];
  }
  // Whimwren 改名 B7（工件名）：G4 工件名改名版已在盘上，它的前一版（G4_LOWER_BLOB）仍登记着；先剥掉。
  {
    assert.equal(workflowBlob(readDiskTmp(G4_FILE)),G4_ART_BLOB,G4_FILE);
    assert.equal(workflowBlob(readDiskArt(G4_FILE)),G4_LOWER_BLOB,G4_FILE);
    assert.equal(original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob===G4_ART_BLOB).length,1,G4_FILE);
    original.workflows[G4_FILE].accepted_sources=original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob!==G4_ART_BLOB);
    assert.ok(Array.isArray(oldRoles.workflows[G4_FILE].sources[G4_ART_BLOB]),G4_FILE);
    delete oldRoles.workflows[G4_FILE].sources[G4_ART_BLOB];
  }
  // Whimwren 改名 B7 第 3 步：node22 检查名改名版已在盘上，还原后是它的前一版；先剥掉。
  {
    const file='.github/workflows/whimwren-cloud-node22-install.yml',blob='3c36e3128fa5e7acd44224195f3c8330906edb7b';
    assert.equal(workflowBlob(readRepoWorkflow(file)),blob,file);
    assert.equal(workflowBlob(readDisk(file)),'a5760f281438c4fce2e56f12485926a633b0aea9',file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.equal(oldRoles.workflows[file].sources[blob].length,2,file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // Whimwren 改名 B7 第 3 步：gitleaks / trivy 的 scan-start 钉住值换新版，已在盘上，它的前一版仍登记着；先剥掉。
  for(const [file,before,blob] of [['.github/workflows/gitleaks.yml','6441fc32b084002de697415ea8343af07816c929','c7e58a7a1e9bc383aac38105fd14639498bffdc2'],
    ['.github/workflows/trivy.yml','9867c4c847a61aa33761e27b793e0928bc6cbfdc','c4b2a0b5d26c77c42dd4dcceb7393f467a608921']]) {
    assert.equal(workflowBlob(readDisk(file)),blob,file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===before).length,1,file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.equal(oldRoles.workflows[file].sources[blob].length,1,file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // Whimwren 改名 B7 第 3 步：G4 显示名改成 whimwren-g4-database 的 Source 在盘上，它的前一版（B7 标签那一版）仍登记着；先剥掉。
  {
    const before='1fc30c08cb6aedb3ad2bb4f3a1fde16d7c61b247';
    assert.equal(workflowBlob(readDiskArt(G4_FILE)),G4_LOWER_BLOB,G4_FILE);
    assert.equal(workflowBlob(readDisk(G4_FILE)),before,G4_FILE);
    assert.equal(original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob===before).length,1,G4_FILE);
    assert.equal(original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob===G4_LOWER_BLOB).length,1,G4_FILE);
    original.workflows[G4_FILE].accepted_sources=original.workflows[G4_FILE].accepted_sources.filter(source=>source.workflow_blob!==G4_LOWER_BLOB);
    assert.deepEqual(oldRoles.workflows[G4_FILE].sources[G4_LOWER_BLOB],oldRoles.workflows[G4_FILE].sources[before],G4_FILE);
    delete oldRoles.workflows[G4_FILE].sources[G4_LOWER_BLOB];
  }
  // Whimwren 改名 B7: each of the seven later Sources is the workflow on disk; strip it before the older projections below.
  for(const [file,before,blob] of [['.github/workflows/design-refs.yml','0d5575fdabf9f2e811b893d6a09eb4b36d2e7600','4b352f2e22f71942f8e6fe3786f4ecba6006eefe'],
    ['.github/workflows/information-flow-e2e.yml','e92668850d704659d94974bd1a09f8de532648f7','5d46d256ee9a63594b1c7e624bfb4049ef6ad230'],
    ['.github/workflows/model-program-m2-scoped-consumer.yml','da6c77d5758f8f3e7a124fc3ab667fceebe235f8','5625caa83d644a841709cca0c63f4d414ca6796e'],
    ['.github/workflows/public-mcp-behavior.yml','5a195fab7a261032b0d0db6b23000a8f83da2315','491cd992ff9af50b9719f3223c9c1dc766fdf79c'],
    ['.github/workflows/public-mcp-protocol.yml','eafe179711b488aa38b5087b1b0f78df295134b3','22ad7cb87dc883511795767dc150734f282e3581'],
    ['.github/workflows/whimwren-cloud-node22-install.yml','a80815dab8ff6a154ed69b653bf71cee633a85fd','a5760f281438c4fce2e56f12485926a633b0aea9'],
    ['.github/workflows/whimwren-g4-database.yml','19a39f9b6c96324aab975c31b3b238fc742e5ebe','1fc30c08cb6aedb3ad2bb4f3a1fde16d7c61b247']]) {
    assert.equal(workflowBlob(readDisk(file)),blob,file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===before).length,1,file);
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.equal(oldRoles.workflows[file].sources[blob].length,2,file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // Whimwren 改名 B5-T2: five later Sources; strip each before the older projections below. B7 moved each on disk to its
  // whimwren-label Source (stripped above), so these are no longer the disk bytes.
  for(const [file,blob] of [['.github/workflows/information-flow-e2e.yml','e92668850d704659d94974bd1a09f8de532648f7'],
    ['.github/workflows/public-mcp-behavior.yml','5a195fab7a261032b0d0db6b23000a8f83da2315'],
    ['.github/workflows/public-mcp-protocol.yml','eafe179711b488aa38b5087b1b0f78df295134b3'],
    ['.github/workflows/whimwren-cloud-node22-install.yml','a80815dab8ff6a154ed69b653bf71cee633a85fd'],
    ['.github/workflows/whimwren-g4-database.yml','19a39f9b6c96324aab975c31b3b238fc742e5ebe']]) {
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.equal(oldRoles.workflows[file].sources[blob].length,2,file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // Whimwren rename B4-1: node22 is registered under its new file name with one more successor, and G4 with one more
  // successor. Whimwren rename B4 batch 3 (PR-β): G4 is registered under its new file name with one more successor too.
  // Project both back to the original generation: drop each successor (the live bytes pinned on disk first) and give
  // each its old key again, so the retired entries restore as before.
  const NODE22_OLD='.github/workflows/clued-cloud-node22-install.yml',NODE22_NEW='.github/workflows/whimwren-cloud-node22-install.yml';
  const G4_OLD='.github/workflows/clued-g4-database.yml',G4_NEW='.github/workflows/whimwren-g4-database.yml';
  // B5-T2 moved node22 and G4 on disk to the later Sources stripped above, so these two are no longer the disk bytes.
  for(const [file,blob,onDisk] of [[NODE22_NEW,'aaf6b01ade58d3235a744447350376772057b008',false],
    [G4_NEW,'5ad17c4bb093d9b1e2431af73e2dbcb0ee874401',false],[G4_NEW,'12f2966fb15c4bd02227447526362d278428e3b0',false]]) {
    assert.equal(original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob).length,1,file);
    if(onDisk)assert.equal(workflowBlob(readDisk(file)),blob,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
    assert.equal(oldRoles.workflows[file].sources[blob].length,2,file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // PR-β also renamed the two handover workflows without new Sources; give them their old keys back too.
  const HANDOVER=['handover-external-qualification','handover-disposable-idle']
    .map(name=>[`.github/workflows/clued-${name}.yml`,`.github/workflows/whimwren-${name}.yml`]);
  for(const [oldFile,newFile] of [[NODE22_OLD,NODE22_NEW],[G4_OLD,G4_NEW],...HANDOVER]) {
    original.workflows[oldFile]=original.workflows[newFile];delete original.workflows[newFile];
    oldRoles.workflows[oldFile]=oldRoles.workflows[newFile];delete oldRoles.workflows[newFile];
  }
  assert.equal(restoreRetiredEntries(original,oldRoles).length,10);
  assert.equal(sources(original).length,80); // unchanged: the five B5-T2 and seven B7 Sources were stripped above
  delete original.workflows[REQUIRED_TESTS_SOURCE.file];
  // Resident ADR 0032 step 2: the Windows side of the required tests is a later, additive Source with one primary.
  // The current Source exports the trusted base from the local candidate object store (Task 04f9b91b).
  const WINDOWS='.github/workflows/clued-required-tests-windows.yml';
  // 丁′ (Decision 3ba39ac0): the live Windows workflow only main and S pushes start is no PR CI; its last Source is the PR-era one.
  const WINDOWS_BLOB=original.workflows[WINDOWS].workflow_blob;
  assert.equal(WINDOWS_BLOB,PR_ERA_REQUIRED_TESTS[WINDOWS]);assert.deepEqual(original.workflows[WINDOWS].primary_ids,['ci-suites-windows']);
  assert.equal(Object.hasOwn(original.workflows[WINDOWS],'execution_mode'),false);delete original.workflows[WINDOWS];
  const G4='.github/workflows/clued-g4-database.yml',G4_BLOB='d7876890a4df616fddae675c4d66737a70eb7045';
  assert.equal(original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob===G4_BLOB).length,1);
  original.workflows[G4].accepted_sources=original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob!==G4_BLOB);
  // Native automation adds exactly one complete successor, preserving the
  // immutable original catalogue and its role digest after removing it here.
  const G4_AUTOMATION='9d81933776a2646bdf0ff77f6ee2621cda551ec2';
  const automation=original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob===G4_AUTOMATION);
  assert.equal(automation.length,1);
  const automationRoles=oldRoles.workflows[G4].sources[G4_AUTOMATION];
  assert.equal(automationRoles.length,2);
  const automationDefinition=yaml.parse(automation[0].source_yaml);
  assert.equal(workflowBlob(automation[0].source_yaml),G4_AUTOMATION);
  for(const role of automationRoles)assert.equal(roleDefinitionDigest(automationDefinition.jobs[role.job_id]),role.definition_sha256);
  original.workflows[G4].accepted_sources=original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob!==G4_AUTOMATION);
  delete oldRoles.workflows[G4].sources[G4_AUTOMATION];
  // The report-skip successor is one more complete G4 Source; it is removed here too, as the original catalogue lacks it.
  const G4_REPORT_SKIP='31bfb891fef5b407b8914b8d12f844d9541a3ac4';
  assert.equal(original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob===G4_REPORT_SKIP).length,1);
  original.workflows[G4].accepted_sources=original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob!==G4_REPORT_SKIP);
  assert.equal(oldRoles.workflows[G4].sources[G4_REPORT_SKIP].length,2);
  delete oldRoles.workflows[G4].sources[G4_REPORT_SKIP];
  // The one-shot-slot DOCKER_HOST successor is one more complete G4 Source, removed the same way.
  const G4_SLOT_HOST='167d55d8f1881126e4b91b9fd667af0c7c12eb76';
  assert.equal(original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob===G4_SLOT_HOST).length,1);
  original.workflows[G4].accepted_sources=original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob!==G4_SLOT_HOST);
  assert.equal(oldRoles.workflows[G4].sources[G4_SLOT_HOST].length,2);
  delete oldRoles.workflows[G4].sources[G4_SLOT_HOST];
  // The same report-skip step wiring in information-flow-e2e.yml is one more complete Source, removed the same way.
  const IFE2E='.github/workflows/information-flow-e2e.yml',IFE2E_REPORT_SKIP='36d6741c86cf7f1e1658a201d900ed747bf1af94';
  assert.equal(original.workflows[IFE2E].accepted_sources.filter(source=>source.workflow_blob===IFE2E_REPORT_SKIP).length,1);
  original.workflows[IFE2E].accepted_sources=original.workflows[IFE2E].accepted_sources.filter(source=>source.workflow_blob!==IFE2E_REPORT_SKIP);
  assert.equal(oldRoles.workflows[IFE2E].sources[IFE2E_REPORT_SKIP].length,2);
  delete oldRoles.workflows[IFE2E].sources[IFE2E_REPORT_SKIP];
  // 489152fa B8-H: the public-mcp-protocol readiness probe on the renamed continuity path is one more complete Source, removed the same way.
  const PMP='.github/workflows/public-mcp-protocol.yml',PMP_WHIMWREN_PROBE='4bd82cc6a3862ef6def637b9210cd4759fd8846b';
  assert.equal(original.workflows[PMP].accepted_sources.filter(source=>source.workflow_blob===PMP_WHIMWREN_PROBE).length,1);
  original.workflows[PMP].accepted_sources=original.workflows[PMP].accepted_sources.filter(source=>source.workflow_blob!==PMP_WHIMWREN_PROBE);
  assert.equal(oldRoles.workflows[PMP].sources[PMP_WHIMWREN_PROBE].length,2);
  delete oldRoles.workflows[PMP].sources[PMP_WHIMWREN_PROBE];
  // The Node 24.21.0 successor of the G4 gate is one more later, additive Source with the roles of its predecessor's jobs.
  const G4_NODE_24_21='0d6d85aee624a113074f1cc37e1af12ba6f22361';
  const node24=original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob===G4_NODE_24_21);
  assert.equal(node24.length,1);
  const node24Roles=oldRoles.workflows[G4].sources[G4_NODE_24_21];
  assert.equal(node24Roles.length,2);
  const node24Definition=yaml.parse(node24[0].source_yaml);
  assert.equal(workflowBlob(node24[0].source_yaml),G4_NODE_24_21);
  assert.equal(node24[0].source_sha256,'90a90a8276bb5d5158ca810d369be4848768342a02a768503d1189f0b69049cc');
  for(const role of node24Roles)assert.equal(roleDefinitionDigest(node24Definition.jobs[role.job_id]),role.definition_sha256);
  original.workflows[G4].accepted_sources=original.workflows[G4].accepted_sources.filter(source=>source.workflow_blob!==G4_NODE_24_21);
  delete oldRoles.workflows[G4].sources[G4_NODE_24_21];
  const successor=original.workflows['.github/workflows/gitleaks.yml'].accepted_sources
    .filter(source=>source.workflow_blob==='6441fc32b084002de697415ea8343af07816c929');
  assert.equal(successor.length,1);
  assert.equal(successor[0].source_sha256,'116e6b201e30251b0f702ff4416dcfd015d2b311cbd2f000cdcd3e81e6d29966');
  original.workflows['.github/workflows/gitleaks.yml'].accepted_sources=original.workflows['.github/workflows/gitleaks.yml'].accepted_sources
    .filter(source=>source.workflow_blob!=='6441fc32b084002de697415ea8343af07816c929');
  // #988: the Linux managed-cache successor of the Node 22 install workflow is a later accepted source, not an original one.
  const NODE22=NODE22_OLD,NODE22_BLOB='30e783feb7ab54a578b5ed3b692fa664e00207d1';
  assert.equal(original.workflows[NODE22].accepted_sources.filter(source=>source.workflow_blob===NODE22_BLOB).length,1);
  original.workflows[NODE22].accepted_sources=original.workflows[NODE22].accepted_sources.filter(source=>source.workflow_blob!==NODE22_BLOB);
  // #1217 R2b: three gated workflows lost their main push trigger; each new byte form is a later additive Source with the
  // roles of the entry it follows, and is the workflow on disk; strip it like the other later successors.
  const NO_PUSH=[[NODE22_OLD,'a07a290c763654a7aaa749a1c2088d484afc4eed'],
    ['.github/workflows/design-refs.yml','0d5575fdabf9f2e811b893d6a09eb4b36d2e7600'],
    ['.github/workflows/model-program-m2-scoped-consumer.yml','da6c77d5758f8f3e7a124fc3ab667fceebe235f8']];
  for(const [file,blob] of NO_PUSH) {
    const added=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob===blob);
    assert.equal(added.length,1,file);
    // B7 moved design-refs and the m2 scoped consumer on disk to their whimwren-label Sources (stripped above).
    if(file!==NODE22_OLD)assert.equal(workflowBlob(added[0].source_yaml),blob,file);
    original.workflows[file].accepted_sources=original.workflows[file].accepted_sources.filter(source=>source.workflow_blob!==blob);
  }
  assert.equal(sources(original).length,66);
  // B7：三个 native617 待审 Source（两个交接资格工作流与 native617 派发）改用 whimwren 标签，下面两个目录摘要随之重钉。
  // B7 第 3 步：native617 派发与交接资格工作流的主作业名改成 whimwren-*，下面两个目录摘要再重钉一次。
  // B7 第 3 步：两个交接工作流的显示名改成 Whimwren …、source-only 环境改成 whimwren-handover-source-only，两个目录摘要又重钉一次。
  // B7 第 3 步：两个交接工作流的 PR 路径作业加 native617 开关（vars.WHIMWREN_HANDOVER_NATIVE617_ENABLED）、paths 改成现名，两个目录摘要再重钉一次。
  // B7 第 3 步：两个交接工作流的显示名统一成小写（whimwren-handover-*），两个目录摘要再重钉一次。
  // B7（工件名与步骤名）：native617 派发改了步骤名和工件名、交接资格工作流改了工件名，两个目录摘要再重钉一次。
  // B4（准入令牌）：native617 派发改读 WHIMWREN_ADMISSION_TOKEN（一个发版内回退旧名），两个目录摘要再重钉一次
  // （External2 退役后这里比的是上面放回的退役前那一版）。
  // Both catalogues carried the schema names from before the Whimwren rename.
  original.schema='clued.gated-proof-profiles/2';
  oldRoles.schema='clued.gated-proof-role-specs/2';
  assert.equal(roleDefinitionDigest(original),'d0518d3a7344d06c78da370513fcd52760cf426f76cbd8637b14555cc2e5b27d');
  delete oldRoles.workflows[REQUIRED_TESTS_SOURCE.file];
  assert.deepEqual(oldRoles.workflows[WINDOWS].sources[WINDOWS_BLOB].map(role=>[role.job_id,role.definition_sha256]),
    [['ci-suites-windows','33451d0e5e3cc561d4b33ac2530087efe60b3e4f8f2c2db7382ce42d2a46b195']]);
  delete oldRoles.workflows[WINDOWS];
  assert.ok(oldRoles.workflows[G4].sources[G4_BLOB]);
  delete oldRoles.workflows[G4].sources[G4_BLOB];
  assert.equal(oldRoles.workflows['.github/workflows/gitleaks.yml'].sources['6441fc32b084002de697415ea8343af07816c929'][0]
    .definition_sha256,'9dd1c58aa9a60dce0a079158bd0ce3ac47b93626854c85672e9c217f5a623caf');
  delete oldRoles.workflows['.github/workflows/gitleaks.yml'].sources['6441fc32b084002de697415ea8343af07816c929'];
  assert.equal(oldRoles.workflows[NODE22].sources[NODE22_BLOB].length,2);
  delete oldRoles.workflows[NODE22].sources[NODE22_BLOB];
  for(const [file,blob] of NO_PUSH) {
    assert.ok(Array.isArray(oldRoles.workflows[file].sources[blob])&&oldRoles.workflows[file].sources[blob].length>0,file);
    delete oldRoles.workflows[file].sources[blob];
  }
  // B4（准入令牌）：native617 派发 admit 角色改读新令牌名，角色目录摘要随之重钉（比的是放回的退役前那一版）。
  assert.equal(roleDefinitionDigest(oldRoles),'ff37ea8ff869cbb43d634cf94133b00fe3b50a45dc666f7dd8f9dabf7247b51b');
  assert.ok(Buffer.byteLength(text)<=WORKFLOW_PROFILES_MAX_BYTES);
  assert.notEqual(hash(text),hash(JSON.stringify(semantic,null,2)+'\n'),'disk Source identity changes');
  for(const {path,row,text:source} of sources(decoded)) {
    assert.equal(workflowBlob(source),row.workflow_blob);
    assert.equal(hash(source),row.source_sha256);
    const file=path[0]==='workflows'?path[1]:row.file;
    const roles=path[0]==='native617_pending_sources'
      ?specs.native617_pending_sources.find(x=>x.file===file&&x.workflow_blob===row.workflow_blob)?.roles
      :rolesForSource(specs,file,row.workflow_blob);
    assert.ok(Array.isArray(roles)&&roles.length>0);
    const definition=yaml.parse(source);
    for(const role of roles)assert.equal(roleDefinitionDigest(definition.jobs[role.job_id]),role.definition_sha256);
  }
});

test('deterministic /3 disk form keeps blank lines, leading/trailing whitespace and terminal empty string',()=>{
  for(const source of ['', '\n', '  leading\ntrailing  \n\n', 'a\tb\nlast']) {
    const semantic=fixture(source),wire=encodeWorkflowProfiles(semantic);
    assert.deepEqual(root(wire).source_yaml_lines,source.split('\n'));
    assert.equal(root(parseWorkflowProfiles(serializeWorkflowProfiles(semantic))).source_yaml,source);
    assert.equal(decodeWorkflowProfiles(semantic),semantic,'historical semantic identity stays reference-stable');
    const reversed=Object.fromEntries(Object.entries(semantic).reverse());
    assert.equal(serializeWorkflowProfiles(reversed),serializeWorkflowProfiles(semantic));
  }
  const disk=serializeWorkflowProfiles(fixture('first\nsecond\n'));
  assert.ok(disk.includes('\n"first",\n"second",\n""\n'));
  assert.ok(disk.endsWith('\n'));
});

test('historical /2 remains readable and runtime boundaries decode /3 before original blob/SHA checks',()=>{
  const semantic=read(),wire=encodeWorkflowProfiles(semantic);
  assert.deepEqual(parseWorkflowProfiles(JSON.stringify(semantic)),semantic);
  const file='.github/workflows/gitleaks.yml',blob=semantic.workflows[file].accepted_sources[5].workflow_blob;
  assert.equal(registeredWorkflowSource(wire,file,blob).passed,true);
  const altered=structuredClone(wire);altered.workflows[file].accepted_sources[5].source_yaml_lines[0]+=' changed';
  assert.equal(registeredWorkflowSource(altered,file,blob).passed,false);
});

test('/3 rejects mixed, omitted, unknown, noncanonical and malformed source representations',()=>{
  for(const edit of [
    x=>{root(x).source_yaml='conflict';},x=>{delete root(x).source_yaml_lines;},
    x=>{root(x).source_yaml_lines='not-an-array';},x=>{root(x).source_yaml_lines=[];},
    x=>{root(x).source_yaml_lines=[null];},x=>{root(x).source_yaml_lines=['a\nb'];},
    x=>{root(x).source_yaml_lines=['a\rb'];},x=>{root(x).source_yaml_lines=['a\0b'];},
    x=>{root(x).source_yaml_lines=Array(2);},x=>{root(x).source_yaml_lines.extra='not-a-line';},
    x=>{x.extra='unknown';},x=>{x.schema='whimwren.gated-proof-profiles/4';},
    x=>{root(x).extra='unknown-profile-field';},x=>{x.future_workflows={};},
    x=>{root(x).accepted_sources={};},x=>{x.audit_source='not-a-source-commit';},
    x=>{x.untrusted={source_yaml_lines:['hidden']};}
  ]) {const wire=encodeWorkflowProfiles(fixture());edit(wire);bad(()=>decodeWorkflowProfiles(wire));}
  const legacy=fixture();root(legacy).source_yaml_lines=['mixed'];bad(()=>decodeWorkflowProfiles(legacy));
  const canonical=serializeWorkflowProfiles(fixture('curl fixture\n'));
  bad(()=>parseWorkflowProfiles(JSON.stringify(JSON.parse(canonical))));
  bad(()=>parseWorkflowProfiles(canonical.replace('curl fixture','\\u0063url fixture')));
  bad(()=>parseWorkflowProfiles(canonical.replace('"schema":','"schema":"whimwren.gated-proof-profiles/3",\n"schema":')));
  bad(()=>parseWorkflowProfiles(Buffer.from([0xff])));
  bad(()=>parseWorkflowProfiles('{malformed'));
});

test('the new mode field is admitted only for the full exact required-tests Source projection',()=>{
  // 丁′ (Decision 3ba39ac0): the compound Source is registered only in the last PR-era catalogue (task b89cb5ae).
  const semantic=parseWorkflowProfiles(retiredProfilesRaw(PR_ERA_CATALOGUE_COMMIT)),wire=encodeWorkflowProfiles(semantic);
  assert.equal(registeredWorkflowSource(wire,REQUIRED_TESTS_SOURCE.file,REQUIRED_TESTS_SOURCE.workflow_blob).passed,true);
  for(const edit of [
    p=>p.execution_mode='alternative',p=>p.workflow_blob='a'.repeat(40),p=>p.source_sha256='b'.repeat(64),
    p=>p.routes[0].command_digests['Select suites'][0]='c'.repeat(64),p=>p.primary_ids.pop(),
    p=>p.source_yaml_lines[0]+=' changed'
  ]){const altered=structuredClone(wire);edit(altered.workflows[REQUIRED_TESTS_SOURCE.file]);bad(()=>decodeWorkflowProfiles(altered));}
  const moved=structuredClone(wire);moved.workflows['.github/workflows/other.yml']=moved.workflows[REQUIRED_TESTS_SOURCE.file];
  delete moved.workflows[REQUIRED_TESTS_SOURCE.file];bad(()=>decodeWorkflowProfiles(moved));
  const ordinary=fixture();root(ordinary).execution_mode='all_required_primaries';bad(()=>encodeWorkflowProfiles(ordinary));
});

test('source line/count/aggregate bounds and disk byte ceiling are fail-closed',()=>{
  bad(()=>encodeWorkflowProfiles(fixture('x'.repeat(WORKFLOW_SOURCE_MAX_LINE_BYTES+1))));
  bad(()=>encodeWorkflowProfiles(fixture('\n'.repeat(WORKFLOW_SOURCE_MAX_LINES))));
  bad(()=>encodeWorkflowProfiles(fixture(('x'.repeat(65535)+'\n').repeat(9))));
  assert.ok(WORKFLOW_SOURCE_MAX_BYTES===524288);
  bad(()=>parseWorkflowProfiles(Buffer.alloc(WORKFLOW_PROFILES_MAX_BYTES+1,32)));
  const huge=fixture();huge.audit_source='x'.repeat(WORKFLOW_PROFILES_MAX_BYTES);bad(()=>serializeWorkflowProfiles(huge));
});

test('foreign accessors, proxies and thrown values cannot expose errors or execute a field getter',()=>{
  let getters=0,coercions=0;
  const foreign={get code(){getters++;return 'FOREIGN_SECRET';},toString(){coercions++;return 'FOREIGN_SECRET';}};
  const getter=fixture();Object.defineProperty(root(getter),'source_yaml',{get(){getters++;throw foreign;},enumerable:true});
  bad(()=>decodeWorkflowProfiles(getter));
  for(const trap of ['getOwnPropertyDescriptor','getPrototypeOf','ownKeys']) {
    const proxy=new Proxy(fixture(),{[trap](){throw foreign;}});bad(()=>decodeWorkflowProfiles(proxy));
  }
  assert.equal(getters,0);assert.equal(coercions,0);
});

// Public upstream v8.30.1 rule, unchanged. JS terminal $ is used only for this
// bounded offline regex experiment (no scanner, rule change or live evidence).
const CURL_AUTH_USER=/\bcurl\b(?:.*|.*(?:[\r\n]{1,2}.*){1,5})[ \t\n\r](?:-u|--user)(?:=|[ \t]{0,5})("(:[^"]{3,}|[^:"]{3,}:|[^:"]{3,}:[^"]{3,})"|'([^:']{3,}:[^']{3,})'|((?:"[^"]{3,}"|'[^']{3,}'|[\w$@.-]+):(?:"[^"]{3,}"|'[^']{3,}'|[\w${}@.-]+)))(?:\s|$)/g;
const detections=text=>[...text.matchAll(new RegExp(CURL_AUTH_USER.source,'g'))];
test('two escaped-long-line false positives disappear only in the transparent current disk form',()=>{
  const semantic=read();
  for(const [file,index] of [['gitleaks',5],['trivy',3]]) {
    const row=semantic.workflows['.github/workflows/'+file+'.yml'].accepted_sources[index];
    const oldLine=JSON.stringify({source_yaml:row.source_yaml});
    const legacy=detections(oldLine);
    assert.equal(legacy.length,1);assert.equal(/^\d+:\d+$/.test(legacy[0][1]),true);
    assert.equal(detections(row.source_yaml).length,0);
  }
  assert.equal(detections(serializeWorkflowProfiles(semantic)).length,0);
});

test('literal credential structure remains visible and detectable in /3 plaintext lines',()=>{
  // Fabricated input, never an account or a real secret. Assemble it as test
  // data to avoid registering this adversarial fixture as an actual credential.
  const synthetic=['curl','-u',['fixture-identity','fixture-auth-value'].join(':'),'https://invalid.example'].join(' ');
  assert.equal(detections(synthetic).length,1);
  const disk=serializeWorkflowProfiles(fixture(synthetic+'\n'));
  assert.equal(detections(disk).length,1);
  assert.equal(root(parseWorkflowProfiles(disk)).source_yaml,synthetic+'\n');
});

// Task b7765949: registering a gitleaks.yml Source must not add a gitleaks finding. The upstream
// rules are run over the exact bytes of both registries (whimwren-registry-scan-guard.mjs), never
// relaxed, never allow-listed; a registration that would loop is refused before it is committed.
// This file is itself scanned: the download command's name is assembled from parts so that no
// fixture here puts it within reach of a user option (the guard's own rule would flag this file).
const CMD=['cur','l'].join('');
const RULE_USER=CMD+'-auth-user',RULE_HEADER=CMD+'-auth-header';
const GITLEAKS_YML='.github/workflows/gitleaks.yml';
const DOCKER_USER='docker run --user=65532:65532 image';
const registryText=name=>fs.readFileSync(new URL(name,import.meta.url),'utf8');
const REPIN=/\b[0-9a-f]{64}\b/g;
const repin=(text,tag)=>text.replace(REPIN,h=>hash(tag+h));
// The newest registered gitleaks.yml Source and its Roles are the template of the next registration, so
// this keeps working after the next successor is registered.
function template() {
  const rows=read().workflows[GITLEAKS_YML].accepted_sources;
  const live=workflowBlob(fs.readFileSync(new URL('../../.github/workflows/gitleaks.yml',import.meta.url),'utf8').replace(/\r\n/g,'\n'));
  // The registered form of the workflow as it is on disk; before its registration lands, the newest registered one.
  const row=rows.find(source=>source.workflow_blob===live)??rows.at(-1);
  assert.equal(row.registration_status,'registered');
  assert.ok(Array.isArray(specs.workflows[GITLEAKS_YML].sources[row.workflow_blob]));
  return row;
}
// The registration commit's two registry files with `successorText` registered as a new accepted Source of
// gitleaks.yml, built the way the registrations are: the semantic profile re-serialized (/3), the role
// specs re-written as JSON with two-space indent.
function registerSuccessor(successorText,tag='repin') {
  const semantic=read(),entry=semantic.workflows[GITLEAKS_YML];
  const last=template();
  const blob=workflowBlob(successorText);
  entry.accepted_sources.push({...structuredClone(last),source_yaml:successorText,workflow_blob:blob,
    source_sha256:hash(successorText)});
  const roles=structuredClone(specs),sources=roles.workflows[GITLEAKS_YML].sources;
  sources[blob]=structuredClone(sources[last.workflow_blob]).map(role=>{
    const definition=JSON.parse(repin(JSON.stringify(role.definition),tag));
    return {...role,definition,definition_sha256:roleDefinitionDigest(definition)};
  });
  return {profiles:serializeWorkflowProfiles(semantic),roleSpecs:JSON.stringify(roles,null,2)+'\n',blob};
}
const withGap=(gap,option=DOCKER_USER)=>[CMD+' -fsS https://invalid.example -o /dev/null',...Array(gap).fill('x'),option].join('\n');

test('the committed registries carry no upstream download-command auth match',()=>{
  const profiles=registryText('./whimwren-gated-proof-profiles.json'),roleSpecs=registryText('./whimwren-gated-proof-role-specs.json');
  assert.deepEqual(scannerMatches(profiles),[]);
  assert.deepEqual(scannerMatches(roleSpecs),[]);
  assertRegistryScannerClean({profiles,roleSpecs});
  assert.deepEqual(REGISTRY_FILES,['scripts/ci/whimwren-gated-proof-profiles.json','scripts/ci/whimwren-gated-proof-role-specs.json']);
});

test('registering the hosted gitleaks.yml successor (repinned scan inputs) leaves both registries gitleaks-clean',()=>{
  const last=template();
  const successor=repin(last.source_yaml,'repin');
  assert.ok(last.source_yaml.match(REPIN).length>=5,'the repin changes the scan input pins');
  assert.notEqual(successor,last.source_yaml);
  const registered=registerSuccessor(successor);
  assert.notEqual(registered.blob,last.workflow_blob);
  // The workflow's own shape: the download command and the docker user option are in the Source, only the
  // registered form decides whether they match.
  assert.match(successor,new RegExp('\\b'+CMD+'\\b'));assert.match(successor,/--user=65532:65532/);
  assert.deepEqual(scannerMatches(registered.profiles),[]);
  assert.deepEqual(scannerMatches(registered.roleSpecs),[]);
  assertRegistryScannerClean({profiles:registered.profiles,roleSpecs:registered.roleSpecs});
  // The registered form round-trips: what is committed is what the readers decode.
  const source=registeredWorkflowSource(parseWorkflowProfiles(registered.profiles),GITLEAKS_YML,registered.blob);
  assert.equal(source.passed,true);assert.equal(source.profile.source_yaml,successor);
  assert.equal(rolesForSource(JSON.parse(registered.roleSpecs),GITLEAKS_YML,registered.blob).length,last.primary_ids.length);
});

test('the same Source embedded as one escaped JSON line is exactly what looped before /3, and the guard reports it',()=>{
  const successor=repin(template().source_yaml,'repin');
  const oneLine=JSON.stringify({source_yaml:successor});
  assert.ok(scannerMatches(oneLine).length>=1,'legacy single-line form matches an upstream rule');
  assert.throws(()=>assertRegistryScannerClean({'legacy.json':oneLine}),e=>e.code==='REGISTRY_SCANNER_MATCH'&&
    e.findings.every(f=>f.file==='legacy.json'&&Number.isSafeInteger(f.line))&&!e.message.includes('65532'));
});

test('the user rule reaches exactly five lines after the command: 5 newlines match, 6 do not',()=>{
  // Boundary measured against the pinned scanner image (v8.30.1) as well, see the registration notes.
  assert.deepEqual(scannerMatches(withGap(0)),[{rule:RULE_USER,line:1}]);
  assert.deepEqual(scannerMatches(withGap(4)),[{rule:RULE_USER,line:1}]);
  assert.deepEqual(scannerMatches(withGap(5)),[]);
  assert.deepEqual(scannerMatches(withGap(8)),[]);
  // Same line, either spelling of the option, and the short form.
  for(const option of ['--user=65532:65532','--user 65532:65532','-u 65532:65532'])
    assert.deepEqual(scannerMatches(`${CMD} -fsS https://invalid.example ${option} `).map(m=>m.rule),[RULE_USER]);
  // Go's `.` takes every character but LF, JS's also stops at CR and U+2028.
  assert.deepEqual(scannerMatches(`${CMD} x\u2028 ${DOCKER_USER}`).map(m=>m.rule),[RULE_USER]);
  assert.deepEqual(scannerMatches(`${CMD} x\r ${DOCKER_USER}`).map(m=>m.rule),[RULE_USER]);
});

test('the header rule is part of the guard',()=>{
  const bearer=`${CMD} -fsS -H 'Authorization: Bearer abcdefgh12345678' https://invalid.example\n`;
  assert.deepEqual(scannerMatches(bearer),[{rule:RULE_HEADER,line:1}]);
  assert.deepEqual(scannerMatches(`${CMD} -fsS \\\n  -H 'Authorization: Bearer abcdefgh12345678' \\\n  https://invalid.example\n`),[{rule:RULE_HEADER,line:1}]);
  assert.deepEqual(scannerMatches(`${CMD} -fsS -H "authorization: bearer abcdefgh12345678" https://invalid.example
`),[{rule:RULE_HEADER,line:1}]);
  // Variable references are not values: the registered Sources' own header lines stay clean.
  assert.deepEqual(scannerMatches(`${CMD} -fsS -H "Authorization: Bearer $TOKEN" https://invalid.example\n`),[]);
  assert.throws(()=>assertRegistryScannerClean({'h.json':bearer}),e=>e.findings[0].rule===RULE_HEADER);
  assert.throws(()=>assertRegistryScannerClean({'long.json':(CMD+' ').repeat(70000)}),e=>/scan limit/.test(e.message)&&!/registration loop/.test(e.message));
});

test('a Source whose download command and --user option are within five lines is refused, not registered by ignore',()=>{
  // Fabricated, non-credential text. The pair is a numeric docker uid:gid.
  const base=template().source_yaml;
  const near=registerSuccessor(base+'\n# near\n'+withGap(2)+'\n','near');
  assert.ok(scannerMatches(near.profiles).some(m=>m.rule===RULE_USER));
  assert.throws(()=>assertRegistryScannerClean({profiles:near.profiles}),e=>e instanceof Error&&e.code==='REGISTRY_SCANNER_MATCH');
  // The same pair six lines apart in /3 profile lines is not a match.
  assert.deepEqual(scannerMatches(registerSuccessor(base+'\n# far\n'+withGap(5)+'\n','far').profiles),[]);
});

test('role specs keep one escaped line per run step, so the pair in one step is refused whatever the distance',()=>{
  const roles=structuredClone(specs),sources=roles.workflows[GITLEAKS_YML].sources;
  const job=structuredClone(sources[template().workflow_blob][0]);
  const step=job.definition.steps.find(s=>typeof s.run==='string');
  // An escaped `\n` + name has no word boundary before the name, so the command follows `&&` as scripts write it.
  step.run=step.run+'\ntrue && '+withGap(20)+'\n';
  sources['0000000000000000000000000000000000000001']=[job];
  const text=JSON.stringify(roles,null,2)+'\n';
  assert.ok(scannerMatches(text).some(m=>m.rule===RULE_USER),'one-line run text is within the rule reach');
  assert.throws(()=>assertRegistryScannerClean({roleSpecs:text}),e=>e.code==='REGISTRY_SCANNER_MATCH');
  // The same two commands in different run steps are separate JSON lines, more than five apart.
  const split=structuredClone(roles);
  const parts=split.workflows[GITLEAKS_YML].sources['0000000000000000000000000000000000000001'][0];
  const target=parts.definition.steps.find(s=>typeof s.run==='string');
  const cut=target.run.indexOf(DOCKER_USER);
  const tail=target.run.slice(cut);
  target.run=target.run.slice(0,cut);
  parts.definition.steps.push({name:'a'},{name:'b'},{name:'c'},{name:'d'},{name:'e'},{name:'second',run:tail});
  assert.deepEqual(scannerMatches(JSON.stringify(split,null,2)+'\n').filter(m=>m.rule===RULE_USER),[]);
});

test('a line too long to scan in bounded time is refused outright',()=>{
  const line=(CMD+' ').repeat(70000);
  assert.ok(line.length>MAX_LINE_CHARS);
  assert.deepEqual(scannerMatches('ok\n'+line+'\n'),[{rule:'line-too-long',line:2}]);
});

test('no reviewed fingerprint or ignore entry covers a registry file except the three historical /2 findings',()=>{
  const toml=fs.readFileSync(new URL('../../.gitleaks.toml',import.meta.url),'utf8');
  const entries=[...toml.matchAll(/^# (?:clued|whimwren)-reviewed-finding: (\{.*\})$/gm)].map(m=>JSON.parse(m[1]).fingerprint)
    .filter(fp=>/clued-gated-proof-(profiles|role-specs)\.json/.test(fp)).sort();
  // Whimwren 改名 B4（PR-2）：三条历史指纹记的是当时的旧路径（.gitleaks.toml 指纹不改）。
  const registry='scripts/ci/clued-gated-proof-profiles.json';
  assert.deepEqual(entries,[
    `cc353e29a32b991696df95d5fc3f9b9d107e8d1c:${registry}:${RULE_USER}:3829`,
    `cc353e29a32b991696df95d5fc3f9b9d107e8d1c:${registry}:${RULE_USER}:5538`,
    `d94cd486e29a7362888fc32cd807ceb38890acb6:${registry}:${RULE_USER}:3829`]);
  const ignore=fs.readFileSync(new URL('../../.gitleaksignore',import.meta.url),'utf8');
  assert.doesNotMatch(ignore,/clued-gated-proof-(profiles|role-specs)/);
  // The rules themselves stay the default set: no allowlist may name the registries or the rules.
  assert.doesNotMatch(toml.replace(/^#.*$/gm,''),new RegExp('clued-gated-proof|'+CMD+'-auth'));
});

test('the guard command exits 1 with the rule and line for a looping file and 0 for the registries',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scan-guard-'));
  try {
    const bad=path.join(dir,'bad.json');
    fs.writeFileSync(bad,JSON.stringify({source_yaml:`${CMD} -fsS https://invalid.example && ${DOCKER_USER}\n`},null,1));
    const guard=fileURLToPath(new URL('./whimwren-registry-scan-guard.mjs',import.meta.url));
    const failed=spawnSync(process.execPath,[guard,bad],{encoding:'utf8'});
    assert.equal(failed.status,1);assert.match(failed.stderr,new RegExp('REGISTRY_SCANNER_MATCH: .*bad\\.json:\\d+ '+RULE_USER));
    const passed=spawnSync(process.execPath,[guard],{encoding:'utf8'});
    assert.equal(passed.status,0,passed.stderr);assert.match(passed.stdout,/no \S+-auth match/);
    // Reached through a differently spelled path (a relative one) the command still runs.
    const relative=spawnSync(process.execPath,[path.relative(process.cwd(),guard),bad],{encoding:'utf8'});
    assert.equal(relative.status,1,relative.stderr);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});


test('profile-only 2 MiB capacity decodes old and new bounded wire bytes, then refuses the next byte',()=>{
  assert.equal(WORKFLOW_PROFILES_MAX_BYTES,2097152);
  assert.equal(WORKFLOW_SOURCE_MAX_BYTES,524288);
  const value=fixture(),text=JSON.stringify(value)+'\n';
  for(const size of [1048576,1048577,2097152]) {
    const raw=text+' '.repeat(size-Buffer.byteLength(text));
    assert.equal(Buffer.byteLength(raw),size);
    assert.deepEqual(parseWorkflowProfiles(raw),value);
  }
  bad(()=>parseWorkflowProfiles(text+' '.repeat(2097153-Buffer.byteLength(text))));
});
