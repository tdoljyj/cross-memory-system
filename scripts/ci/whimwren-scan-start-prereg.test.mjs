import assert from 'node:assert/strict';
import './whimwren-scan-start-732-successor.test.mjs';
import { restoreRetiredEntries, PR_ERA_REQUIRED_TESTS } from './fixtures/retired-gated-proof-catalogue.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取
import {
  GATE_JOB_SHA256, gateConditionHolds, gateFindings, registeredBootstrapOrdinarySuccessor,
  sha256Hex, workflowFindings, workflowJobs,
} from './whimwren-work-admission.mjs';
import {
  compileRegisteredWorkflow, registeredWorkflowSource, roleDefinitionDigest,
  rolesForSource, workflowBlob, parseWorkflowProfiles, REQUIRED_TESTS_SOURCE,
} from './whimwren-workflow-profile.mjs';

// These exact preregistered workflow bytes are active only in this unaccepted integrated candidate.
// Their registration and presence do not grant execution or qualify an installed Source.
// Copied byte-for-byte from Git 956078fcec98844ab9be05e857fe4f53b3372fc4.
// CI uses these local fixtures; it need not fetch that future commit.
const ROOT = new URL('../../', import.meta.url);
const require = createRequire(cloudPackageJson());
const yaml = require('yaml');
const load = name => JSON.parse(fs.readFileSync(new URL(`scripts/ci/${name}`, ROOT), 'utf8'));
const profiles = parseWorkflowProfiles(fs.readFileSync(new URL('scripts/ci/whimwren-gated-proof-profiles.json', ROOT)));
const roleSpecs = load('whimwren-gated-proof-role-specs.json');
// Whimwren 改名 B4（PR-2）：十个门控工作流已装上预登记的安全改名后一版（fixtures/whimwren-b4-gated-safe-rename.json 的 after）。
// 往前投历史的各段从预登记时已装的前一版（before，从 Git 对象取）出发。
const B4_SAFE_RENAME_INSTALLED = load('fixtures/whimwren-b4-gated-safe-rename.json').rows;
// Whimwren 改名 B4（第三轮预登记）：四个门控工作流（中继受众 whimwren-hosted-relay-v1、gitleaks 标记两种名都认、
// 新增 __WHIMWREN_BUILD_SHA__ 定义）的下一版已登记。installed=false 时盘上仍是 before；工作流 PR 装上后改成 true，
// 往前投历史的各段先按 fixture 的逐字替换倒回 before（就是 PR-2 装上的那一版），再走下面原来的还原链。
const B4_R3 = load('fixtures/whimwren-b4-relay-audience-prereg.json');
const b4R3Swap = (text, row, back = false) => {
  for (const [from, to, count] of row.swaps) {
    const [a, b] = back ? [to, from] : [from, to];
    assert.equal(text.split(a).length, count + 1, `${row.file}: ${a}`);
    text = text.split(a).join(b);
  }
  return text;
};
// Whimwren 改名 B8（PR-A 预登记）：G4 下一版只把 db lint 的 clued_private 改成 whimwren_private（两处）。盘上仍是 before；
// B8 装上后盘上是 after，读盘时换回 before，往前投历史的各段不用改。
const B8_G4 = { file: '.github/workflows/whimwren-g4-database.yml',
  before: '4a150bb96cee7ee14038c91d7daeb4a9d2cef23b', after: 'ddf6397a6259068fd01ffee4ca49af6924363253',
  sha256: 'af4d417375a03b1bed51b5f3d839e100b40702507fba688e0f4ed08e2dda13d1',
  old: '--schema public,clued_private ', now: '--schema public,whimwren_private ',
  roles: [['database-gate-trusted-self-hosted', '476414bb18ece5c78283e4af4152f53c316e8b6118c46bf9c04336d4d641b6a8'],
    ['database-gate-untrusted-hosted', 'bb637b53741ec8522c1d15ffe1a4d6023d9d90001c5a513d409ca20192d3ee6e']] };
// Whimwren 改名 B4（第四轮预登记）：五个门控工作流只认新名的下一版已登记（fixtures/whimwren-b4-single-name-prereg.json）。
// installed=false 时盘上仍是 before；工作流 PR 装上后改成 true，读盘时先按逐字替换倒回 before，再走下面原来的还原链。
const B4_R4 = load('fixtures/whimwren-b4-single-name-prereg.json');
// trivy 漏洞库过期宽限（预登记）：trivy.yml 的下一版已登记（fixtures/whimwren-trivy-db-grace-prereg.json）。
// installed=false 时盘上仍是 before；装上后（true）读盘时先按逐字替换倒回 before，再走下面原来的还原链。
const TRIVY_GRACE = load('fixtures/whimwren-trivy-db-grace-prereg.json');
const readGraceUnwound = file => {
  const text = fs.readFileSync(new URL(file, ROOT), 'utf8'), row = TRIVY_GRACE.rows.find(r => r.file === file);
  if (!row) return text;
  assert.equal(workflowBlob(text), TRIVY_GRACE.installed ? row.after : row.before, `${file}: disk generation`);
  if (!TRIVY_GRACE.installed) return text;
  const before = b4R3Swap(text, row, true);
  assert.equal(workflowBlob(before), row.before, file);
  return before;
};
const readR4Unwound = file => {
  const text = readGraceUnwound(file), row = B4_R4.rows.find(r => r.file === file);
  if (!row) return text;
  assert.equal(workflowBlob(text), B4_R4.installed ? row.after : row.before, `${file}: disk generation`);
  if (!B4_R4.installed) return text;
  const before = b4R3Swap(text, row, true);
  assert.equal(workflowBlob(before), row.before, file);
  return before;
};
const readInstalled = file => {
  const text = readR4Unwound(file);
  if (file !== B8_G4.file || workflowBlob(text) !== B8_G4.after) return text;
  const before = text.replaceAll(B8_G4.now, B8_G4.old);
  assert.equal(workflowBlob(before), B8_G4.before, file);
  return before;
};
const readR3Unwound = file => {
  const text = readInstalled(file), row = B4_R3.rows.find(r => r.file === file);
  if (!row) return text;
  assert.equal(workflowBlob(text), B4_R3.installed ? row.after : row.before, `${file}: disk generation`);
  if (!B4_R3.installed) return text;
  const before = b4R3Swap(text, row, true);
  assert.equal(workflowBlob(before), row.before, file);
  return before;
};
const readWorkflowFile = file => {
  const text = readR3Unwound(file);
  const row = B4_SAFE_RENAME_INSTALLED.find(r => r.file === file);
  if (!row || workflowBlob(text) !== row.after) return text;
  const before = execFileSync('git', ['cat-file', 'blob', row.before], { cwd: new URL('.', ROOT), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(workflowBlob(before), row.before, file);
  return before;
};
const GATE_SHA = '3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9';
// External2 交接演习退役（2026-12-24）：两个交接工作流和 native617 派发工作流已删，profiles / role-specs 里它们的条目也去掉了。
// 往前投历史的各段仍要从退役前那一版出发：fixture 是被删条目的逐字拷贝，删掉的工作流字节就是其中待审 Source 的 source_yaml。
const RETIRED_EXTERNAL2 = load('fixtures/external2-retired-catalogue-entries.json');
const readRaw = file => {
  const retired = RETIRED_EXTERNAL2.profiles.native617_pending_sources.filter(x => x.file === file);
  if (retired.length && !fs.existsSync(new URL(file, ROOT))) { assert.equal(retired.length, 1, file); return retired[0].source_yaml; }
  return readWorkflowFile(file);
};
function restoreRetiredExternal2(profileBefore, rolesBefore) {
  for (const [catalogue, saved] of [[profileBefore, RETIRED_EXTERNAL2.profiles], [rolesBefore, RETIRED_EXTERNAL2.role_specs]]) {
    assert.deepEqual(catalogue.native617_pending_sources, [], 'retired pending Sources are absent before restoring');
    for (const [file, row] of Object.entries(saved.workflows)) {
      assert.equal(Object.hasOwn(catalogue.workflows, file), false, file);
      assert.equal(fs.existsSync(new URL(file, ROOT)), false, file);
      catalogue.workflows[file] = structuredClone(row);
    }
    catalogue.native617_pending_sources = structuredClone(saved.native617_pending_sources);
  }
}
const HISTORY_732=JSON.parse(fs.readFileSync(new URL('work/actions-hosted-migration/independent-ci-v1/test/fixtures/scan-start-prereg/gitleaks-732-source.json',ROOT),'utf8')).row;
const SOURCES = [
  {
    file: '.github/workflows/gitleaks.yml', job: 'gitleaks-trusted-self-hosted',
    before: 'e6fafbb0a40ce37795f1e50bbda03cd33fbf40e0',
    after: 'ba4690650935961e7f4aa289a3aa0dc874b8b4fd',
    sha256: 'd8daffb6f35d572ada3028f1b372bc9e728edb9d757a6442a702ae423645ff77',
    role: '2325e6f3f3d459f1204a77a842d4726b13cad06e73c1312478a6b9df013882bd',
    skipped: '8d172bdfeda9b554d2c8c0e5868ccae6e1a3096d',
    name: 'gitleaks-hosted-executor',
  },
  {
    file: '.github/workflows/trivy.yml', job: 'trivy-trusted-self-hosted',
    before: '50bd4ae3312ea3c5b1896a9ec81922b0b392343b',
    after: '9867c4c847a61aa33761e27b793e0928bc6cbfdc',
    sha256: 'ef85f4ad53e75d2105c1892600b83b8b70b198dc1518ff856ba53fb6c4053ccb',
    role: '7745a8c7286ffba75761d8ee00fbb099809318a9bdc6bf52760064d040cefa8f',
    skipped: '300ad19a59bf529ccebd45ae7fbb76189f806316',
    name: 'trivy-hosted-executor',
  },
];
// Whimwren 改名 B5-T2: five gated workflows resolve the cloud app directory (apps/whimwren-cloud when it exists, else
// apps/clued-cloud) into CLOUD_APP and list both prefixes in their paths. Each is one more later, additive Source and is
// the workflow on disk; the three ordinary-CI ones also carry one more catalogue row each.
const B5_T2_SOURCES = [
  { file: '.github/workflows/information-flow-e2e.yml', before: '36d6741c86cf7f1e1658a201d900ed747bf1af94',
    after: 'e92668850d704659d94974bd1a09f8de532648f7', sha256: '94bf4db03fda0c3840dfc17db12ac088f330d78194dde9d6bc6c8e21bad2afd1',
    roles: [['e2e-trusted-self-hosted', 'bd856ba34a1a61ba0facec03714e7cf5634c70eac1c1dfc9568f2db2f3dd88cd'],
      ['e2e-untrusted-hosted', 'c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be']], ordinary: true },
  { file: '.github/workflows/public-mcp-behavior.yml', before: '05aaf31c642cee6be608b4aa1f635f6f1f9df5ec',
    after: '5a195fab7a261032b0d0db6b23000a8f83da2315', sha256: '7546eba6f4ce983a3f6c57d9d4fe8772cbbaf05062d0ec27b5bae3d4cef264bd',
    roles: [['trusted-self-hosted', '2b874cf3f3661b18bbc905106bb35639d74f31f217f5d0c5e7f82c8546513e11'],
      ['untrusted-hosted', '3ab59bf3f6e283edced790b12e9319f6849bf0164d6335197b7e9b9379728325']], ordinary: true },
  { file: '.github/workflows/public-mcp-protocol.yml', before: '4bd82cc6a3862ef6def637b9210cd4759fd8846b',
    after: 'eafe179711b488aa38b5087b1b0f78df295134b3', sha256: '6e413dc02a661608f7a7835ea1019120dbb54cfe706989a4e08764368d29f42f',
    roles: [['trusted-self-hosted', 'ec1e453b6de6bd3ac427247a81fce365f2f13585a1de865ab3a19a0dd9c07668'],
      ['untrusted-hosted', '8c956fe1951f6171c904392fcc0dd706c21a23782fdaa3d709ed31ea36033fcf']], ordinary: true },
  { file: '.github/workflows/whimwren-cloud-node22-install.yml', before: 'aaf6b01ade58d3235a744447350376772057b008',
    after: 'a80815dab8ff6a154ed69b653bf71cee633a85fd', sha256: '15cf073e1b1aea94ec6f53f58e2849232331f0618659a7b1fc8c66cacebfb297',
    roles: [['trusted-self-hosted', 'fb6f8b170d264b224134c0d234463d02be55de534ef0b5bf7e94f77b12e00dd3'],
      ['untrusted-hosted', '0b4b7f4642e45a54752c012d0794610c64b99612891d6af79e1b2b279176094b']], ordinary: false },
  { file: '.github/workflows/whimwren-g4-database.yml', before: '5ad17c4bb093d9b1e2431af73e2dbcb0ee874401',
    after: '19a39f9b6c96324aab975c31b3b238fc742e5ebe', sha256: '3588c4d5eb798fa3d3cb954622d4df2b31f80aac168d904b8eddaaed309c2153',
    roles: [['database-gate-trusted-self-hosted', '75db62b7b931d08e83f689a9a5023b52b9fcfa6f126e7779bb279855e00c6a80'],
      ['database-gate-untrusted-hosted', 'e1be6e2f3a5815adc1521e547ef191b7183ac06378fb8e44bb61ec1558b8b132']], ordinary: false },
];
// Whimwren 改名 B7: seven gated workflows route to the self-hosted runner label `whimwren` instead of `clued`; nothing else in
// them changed. Each is one more later, additive Source and is the workflow on disk; the three ordinary-CI ones also carry
// one more catalogue row each (its frozen gate is the label-swapped one).
const B7_LABEL_SOURCES = [
  { file: '.github/workflows/design-refs.yml', before: '0d5575fdabf9f2e811b893d6a09eb4b36d2e7600',
    after: '4b352f2e22f71942f8e6fe3786f4ecba6006eefe', sha256: '277c589b58f29c467d8203e21e6e4344e12a44364e9404095350b759a77b27b6',
    roles: [['design-refs-trusted-self-hosted', 'b48e1469ed8465a842ad7fb2500520065654b45a7eb5ba52785733cf636d4ce5'],
      ['design-refs-untrusted-hosted', '7b6618632196ea0b9e89a001a8ff126b8248ffb7c6d03920546c0f002ebfcc09']], ordinary: false },
  { file: '.github/workflows/information-flow-e2e.yml', before: 'e92668850d704659d94974bd1a09f8de532648f7',
    after: '5d46d256ee9a63594b1c7e624bfb4049ef6ad230', sha256: '0f89704d62a4706f80687f3b6846607bf645c96bf693941d0a3639a6b0265175',
    roles: [['e2e-trusted-self-hosted', '269972f0a958ed2bfec1b9198cf1959198a4229eff9fb48ace395fc9cf8a3b94'],
      ['e2e-untrusted-hosted', 'c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be']], ordinary: true },
  { file: '.github/workflows/model-program-m2-scoped-consumer.yml', before: 'da6c77d5758f8f3e7a124fc3ab667fceebe235f8',
    after: '5625caa83d644a841709cca0c63f4d414ca6796e', sha256: '4eaa036b5e6d6f45e4326f1a76062acbbf4cccdbad892e946e83e368b7a439fc',
    roles: [['trusted-windows', 'c361ef077b1eaef7574155923671c9e42752de94236f894d226e62b8b00e0791'],
      ['untrusted-linux', '64d577a93366bfde9622d48c8c4f59171181dd8770dc3be93c27a890afbae2e6']], ordinary: false },
  { file: '.github/workflows/public-mcp-behavior.yml', before: '5a195fab7a261032b0d0db6b23000a8f83da2315',
    after: '491cd992ff9af50b9719f3223c9c1dc766fdf79c', sha256: '063bf1e4becc2c262f56b878e6f07dea52f408a11c6fb5157bb379c9cf9849f1',
    roles: [['trusted-self-hosted', '1955d3eb0046f9d4a01a1593458937e1af421603c54155f0aa720e83b1817405'],
      ['untrusted-hosted', '3ab59bf3f6e283edced790b12e9319f6849bf0164d6335197b7e9b9379728325']], ordinary: true },
  { file: '.github/workflows/public-mcp-protocol.yml', before: 'eafe179711b488aa38b5087b1b0f78df295134b3',
    after: '22ad7cb87dc883511795767dc150734f282e3581', sha256: 'b58b17a892e9772e143d33a716f4a932ad0ff220aa73cc615142463bd95c13ce',
    roles: [['trusted-self-hosted', 'bf4ce1e742b2a8a3eac070c1775b4ce38775608c9ce46494dc99a5d40bad5c73'],
      ['untrusted-hosted', '8c956fe1951f6171c904392fcc0dd706c21a23782fdaa3d709ed31ea36033fcf']], ordinary: true },
  { file: '.github/workflows/whimwren-cloud-node22-install.yml', before: 'a80815dab8ff6a154ed69b653bf71cee633a85fd',
    after: 'a5760f281438c4fce2e56f12485926a633b0aea9', sha256: 'bb5a5e8724913cfa3bedc4bc8d3f7ec2a2379407f692905e7278a146d36e249e',
    roles: [['trusted-self-hosted', '1e304aaafff84c0c04fba24d7f5c01f04c16864ecac239a97a1d9bf3841ff590'],
      ['untrusted-hosted', '0b4b7f4642e45a54752c012d0794610c64b99612891d6af79e1b2b279176094b']], ordinary: false },
  { file: '.github/workflows/whimwren-g4-database.yml', before: '19a39f9b6c96324aab975c31b3b238fc742e5ebe',
    after: '1fc30c08cb6aedb3ad2bb4f3a1fde16d7c61b247', sha256: 'f663ab78b04c452a74e0d90621f2eedef76b8d909e5165f71085dbb3e6aa2383',
    roles: [['database-gate-trusted-self-hosted', 'f03f7cf82c8b898d66815b91114d838f2b559503c87f950c5fa01c584f429b83'],
      ['database-gate-untrusted-hosted', 'e1be6e2f3a5815adc1521e547ef191b7183ac06378fb8e44bb61ec1558b8b132']], ordinary: false },
];
const B7_LABEL_GATE_SHA = 'a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15';
// The only difference between each installed predecessor and its B7 Source: `clued` -> `whimwren` in a runs-on flow list.
const b7LabelSwap = text => text.replace(/^(\s*runs-on: \[[^\]\n]*?, )clued(, [^\]\n]*\])$/gm, '$1whimwren$2');
const b7LabelUnswap = text => text.replace(/^(\s*runs-on: \[[^\]\n]*?, )whimwren(, [^\]\n]*\])$/gm, '$1clued$2');
// Whimwren 改名 B7: the three native617 pending Sources (both handover qualification workflows and the native617 dispatch)
// moved to the whimwren runs-on label in place. Each is the workflow on disk; its prior generation is the same bytes with the
// label spelled clued again.
const B7_NATIVE617 = [
  { file: '.github/workflows/whimwren-native617-admission-dispatch.yml', job: 'admit',
    now: ['ea80846707900a19c30fd8a30aee26ba41b63ea8', '80cf1086e5423b1caec7ba7911643fbb18872bfeb490338a320a7a9639e95654', '78f119b6619fe4dc84627dc223012f009b2a0c4016c16dd4580fa92b686a6e92'],
    prior: ['e680fa39e49324f6ba3b3a66347e596ff9f786b6', 'be79147d0e97840313cf68c0802c24eb19d3d1b312968004838df4b5dd3cc40a', '537f1d9eeda8e9f0dc969054df504ad97bf98eba9019e616bab129d9e52f9a9c'] },
  { file: '.github/workflows/whimwren-handover-external-qualification.yml', job: 'qualify',
    now: ['9ae1bd9ed4b84e1f119ef679c41ad6b58360718f', '61c2d02f53372d5574923c76529e7f4982db55a2af480aa854f4f73512245968', '6ba7aa09db5d3dd7789596ea5f2b59834397eac3f1f1be3d8438fca4ae948101'],
    prior: ['689a1c5fcdbefa5353715f55e39c0fc08a9f5230', 'c42ab88ddb6e8f0774ec55cecf3507578870f8233d6ec11c09162212f3442d5f', 'a77530f06f94f08370d3fe759d31042687f4f34430d60849f520a2b0526d2ef9'] },
  { file: '.github/workflows/whimwren-handover-disposable-idle.yml', job: 'disposable-idle',
    now: ['6a6dc0957dbadc3c3ce7fba9c38982eb6e575ac1', '6e7fd9e211d4b6074f3d4c26e18f3f0b7aceef37294c48853f48a696d9ffc90b', 'e31cc0b8c2372d6f9775db17c8f7309d848d02bd56b35ec8319ce945083a45ec'],
    prior: ['ade9f16435b6426bad9d9752d5c92ef5bc3fc930', '5029ad99f0bcdd6ae06c76bd6b6c61149a765b2d445408a93f50a9a98c5659e5', 'd6dce50d38f3a75a290776243f8065ad69cbfd4fa68327f75a8ce3055965fd3d'] },
];
// Whimwren 改名 B7 第 3 步：两个 native617 待审 Source 的主作业名从 clued-* 改成 whimwren-*，别的字节不变。
// 盘上文件就是这一版；把作业名改回旧名，就是上面 B7_NATIVE617 的 now（标签已是 whimwren、作业名还是 clued）。
const B7_STEP3_JOB_NAMES = [
  { file: '.github/workflows/whimwren-native617-admission-dispatch.yml', job: 'admit',
    oldName: 'clued-native617-admission-dispatch', newName: 'whimwren-native617-admission-dispatch',
    now: ['b0c3a06ac83318d4c43f7cfd3fceb7388dc9da70', '55c86845ec1260feefdf82eaae869f99fafd72b1917e5099fe9bf6c58a8e7b9b', '94bc87bb48d731b8180e9f5fe9b3c76e37c6170efb3d9c9ee15a6d9680320120'] },
  { file: '.github/workflows/whimwren-handover-external-qualification.yml', job: 'qualify',
    oldName: 'clued-handover-external2', newName: 'whimwren-handover-external2',
    now: ['68085ff902c1fd662c21372348fd03b62036393b', '7acc88fbcefc520d7ad75021b9c0a460afc357bf83773e5ffe8b4debc8a1d78e', 'f12c05d1be3f71c20af5589087cb90e03c293da6303ca53c629730fb7d800cc1'] },
];
// Whimwren 改名 B7 第 3 步：两个交接工作流的显示名 Clued disposable … 改成 Whimwren disposable …，source-only 那一半的
// GitHub 环境 clued-handover-source-only 改成 whimwren-handover-source-only（资格工作流派发那一半仍是 clued-admission），别的字节不变。
// 盘上文件就是这一版；把这两处改回旧值，就是它的前一版（资格工作流是上面 B7_STEP3_JOB_NAMES 的 now，空闲工作流是 B7_NATIVE617 的 now）。
const B7_STEP3_ENV = [
  { file: '.github/workflows/whimwren-handover-external-qualification.yml', job: 'qualify',
    oldName: 'Clued disposable external handover qualification', newName: 'Whimwren disposable external handover qualification',
    oldEnv: "${{ github.event_name == 'workflow_dispatch' && 'clued-admission' || 'clued-handover-source-only' }}",
    newEnv: "${{ github.event_name == 'workflow_dispatch' && 'clued-admission' || 'whimwren-handover-source-only' }}",
    now: ['a19132d0d7fef084aeae7da9bfea2b8c9706669f', 'c963f2979b8e653dbacf69daeb5bc6edec99890bc65e777faf0725f920da7478', 'b895516193c1404a8694efcfc413eed97e86693e43a14916b465b211768811cf'],
    prior: ['68085ff902c1fd662c21372348fd03b62036393b', '7acc88fbcefc520d7ad75021b9c0a460afc357bf83773e5ffe8b4debc8a1d78e', 'f12c05d1be3f71c20af5589087cb90e03c293da6303ca53c629730fb7d800cc1'] },
  { file: '.github/workflows/whimwren-handover-disposable-idle.yml', job: 'disposable-idle',
    oldName: 'Clued disposable cancellation fixture', newName: 'Whimwren disposable cancellation fixture',
    oldEnv: 'clued-handover-source-only', newEnv: 'whimwren-handover-source-only',
    now: ['10cd4508a0c75a2e5c29f834f9eb23d69732f899', '07472a0345a22fed74cc913e75bd1fbd6ce8fc87455639db423e3a99157c2478', 'bd01a2277a4ac7b698be71be2bb229ad3fa589dae06da42b74e426c5d04e7a7c'],
    prior: ['6a6dc0957dbadc3c3ce7fba9c38982eb6e575ac1', '6e7fd9e211d4b6074f3d4c26e18f3f0b7aceef37294c48853f48a696d9ffc90b', 'e31cc0b8c2372d6f9775db17c8f7309d848d02bd56b35ec8319ce945083a45ec'] },
];
const envUnrenameOne = (text, row) => text.replace(`\nname: ${row.newName}\n`, `\nname: ${row.oldName}\n`)
  .replace(`\n    environment: ${row.newEnv}\n`, `\n    environment: ${row.oldEnv}\n`);
const envUnrename = (file, text) => B7_STEP3_ENV.filter(row => row.file === file).reduce(envUnrenameOne, text);
// Whimwren 改名 B7 第 3 步：两个交接工作流的 PR 路径作业要的 handover-native-task617-once 标签要等 native617 主机资格通过才有，
// 没有 runner 带它，作业会排队 24 小时；作业的 if 里加上 vars.WHIMWREN_HANDOVER_NATIVE617_ENABLED == 'true'（未设置就跳过），
// on.pull_request.paths 里改名前的 .github/workflows/clued-handover-*.yml 换成现在的文件名，别的字节不变。
// 盘上文件就是这一版；把这两处改回旧值，就是上面 B7_STEP3_ENV 的 now。
const B7_STEP3_GATE_IF = (tail) => [
  `      needs.admission-gate.outputs.admitted == 'true' &&\n` +
  `      (vars.WHIMWREN_HANDOVER_NATIVE617_ENABLED == 'true' &&\n` +
  `       ((github.event_name == 'pull_request' &&\n` +
  `         github.event.pull_request.head.repo.full_name == github.repository &&\n` +
  `         github.actor_id == '52366662' && github.triggering_actor == github.repository_owner) ||\n` +
  `        (github.event_name == 'workflow_dispatch' &&\n` +
  `         ${tail})))\n`,
  `      needs.admission-gate.outputs.admitted == 'true' &&\n` +
  `      ((github.event_name == 'pull_request' &&\n` +
  `        github.event.pull_request.head.repo.full_name == github.repository &&\n` +
  `        github.actor_id == '52366662' && github.triggering_actor == github.repository_owner) ||\n` +
  `       (github.event_name == 'workflow_dispatch' &&\n` +
  `        ${tail}))\n`];
const B7_STEP3_GATE_PATH = name => [`      - '.github/workflows/whimwren-handover-${name}.yml'\n`, `      - '.github/workflows/clued-handover-${name}.yml'\n`];
const B7_STEP3_GATE = [
  { file: '.github/workflows/whimwren-handover-external-qualification.yml', job: 'qualify',
    swaps: [B7_STEP3_GATE_PATH('external-qualification'), B7_STEP3_GATE_PATH('disposable-idle'),
      B7_STEP3_GATE_IF("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)")],
    now: ['2ee43fe44a7d57e065edd84b1a3c034536c5e4ec', '7bbeb05ec249c8b3aac4b93e09d5eb3774ba1dfc04ad0c94aec08579b11694fb', 'eb630ac84d675e8f317e79a9f37c8234aa8197b3cc01e87b9f14a0c19207eac0'] },
  { file: '.github/workflows/whimwren-handover-disposable-idle.yml', job: 'disposable-idle',
    swaps: [B7_STEP3_GATE_PATH('disposable-idle'),
      B7_STEP3_GATE_IF("startsWith(github.ref, 'refs/heads/clued-handover-disposable-')")],
    now: ['5efa0fbfcd5b97874748bb6342baa17d400124e0', '98f63e8e3f34d01ac32e957e68377311b45cce55c17f5ac38673f490db43a96d', '8d12186a3921a91084b9e4858f8d0d450027fe4453a64bccc22ffc607356e8e3'] },
];
const gateUnrenameOne = (text, row) => row.swaps.reduce((t, [now, old]) => {
  assert.equal(t.split(now).length, 2, row.file); return t.replace(now, old); }, text);
const gateUnrename = (file, text) => B7_STEP3_GATE.filter(row => row.file === file).reduce(gateUnrenameOne, text);
// Whimwren 改名 B7 第 3 步：工作流显示名统一成小写（同 whimwren-boarding）：两个交接工作流 Whimwren disposable … 改成
// whimwren-handover-*，G4 的 Whimwren G4 Database Gate 改成 whimwren-g4-database，别的字节不变。盘上文件就是这一版；
// 把显示名改回去，交接工作流是上面 B7_STEP3_GATE 的 now，G4 是 B7 标签那一版（B7_GATED 的 after）。
const B7_STEP3_WFNAME = [
  { file: '.github/workflows/whimwren-handover-external-qualification.yml', job: 'qualify',
    oldName: 'Whimwren disposable external handover qualification', newName: 'whimwren-handover-external-qualification',
    now: ['724c07c4f36d42d56795fa06dad7fd6cc31b349d', '48ac3f0a459268ecf6a95001ebd3a860bd866bccbfc0dbb985b5680ef1c16308', 'eb630ac84d675e8f317e79a9f37c8234aa8197b3cc01e87b9f14a0c19207eac0'] },
  { file: '.github/workflows/whimwren-handover-disposable-idle.yml', job: 'disposable-idle',
    oldName: 'Whimwren disposable cancellation fixture', newName: 'whimwren-handover-disposable-idle',
    now: ['a7c84c2e7d615f4c677cbf5e62d104e5dba970fb', 'd89bf7c250eb92a86d1816f952b26f1f375a1fdc6e03e80dc2bb2af7dc215ebe', '8d12186a3921a91084b9e4858f8d0d450027fe4453a64bccc22ffc607356e8e3'] },
];
const B7_STEP3_G4_NAME = { file: '.github/workflows/whimwren-g4-database.yml', oldName: 'Whimwren G4 Database Gate', newName: 'whimwren-g4-database',
  before: '1fc30c08cb6aedb3ad2bb4f3a1fde16d7c61b247', after: '84295c0285f4df3f691cee0f7856f0f322957add',
  sha256: 'd14f953c1b1dde7251f9d22a3bbe8881c31995f340ea22309332fb979459ce4f',
  roles: [['database-gate-trusted-self-hosted', 'f03f7cf82c8b898d66815b91114d838f2b559503c87f950c5fa01c584f429b83'],
    ['database-gate-untrusted-hosted', 'e1be6e2f3a5815adc1521e547ef191b7183ac06378fb8e44bb61ec1558b8b132']] };
const wfnameUnrenameOne = (text, row) => { const now = row.file === B7_STEP3_G4_NAME.file ? `name: ${row.newName}\n` : `\nname: ${row.newName}\n`;
  assert.equal(text.split(now).length, 2, row.file);
  return row.file === B7_STEP3_G4_NAME.file ? (assert.equal(text.startsWith(now), true, row.file), `name: ${row.oldName}\n` + text.slice(now.length))
    : text.replace(now, `\nname: ${row.oldName}\n`); };
const wfnameUnrename = (file, text) => [...B7_STEP3_WFNAME, B7_STEP3_G4_NAME].filter(row => row.file === file).reduce(wfnameUnrenameOne, text);
// Whimwren 改名 B7（工件名与步骤名）：native617 派发的步骤名 Verify the work claim with Clued 改成 … with Whimwren、
// 工件名 clued-r9-natural-source-… 改成 whimwren-r9-natural-source-…；交接资格工作流的工件名 clued-disposable-handover-… 改成
// whimwren-disposable-handover-…；G4 的工件名 clued-tested-tree-… 改成 whimwren-tested-tree-…，别的字节不变。盘上文件就是这一版；
// 把这几处改回旧值，就是它的前一版（native617 是 B7_STEP3_JOB_NAMES 的 now，交接资格是 B7_STEP3_WFNAME 的 now，G4 是 B7_STEP3_G4_NAME 的 after）。
const B7_ART = [
  { file: '.github/workflows/whimwren-native617-admission-dispatch.yml', job: 'admit',
    swaps: [['      - name: Verify the work claim with Whimwren\n', '      - name: Verify the work claim with Clued\n'],
      ['          name: whimwren-r9-natural-source-', '          name: clued-r9-natural-source-']],
    now: ['640630d4a94e85bef7f2ab6bf01e1580645425f3', '443c040229bdaff18f2e35d60408f623a110207fbab1466d375c2ef6f95c30ec', '61906f42205cc5bfb27fdd4209afee0a9305e3a1a6e11681c6fed12f7ad1ab54'] },
  { file: '.github/workflows/whimwren-handover-external-qualification.yml', job: 'qualify',
    swaps: [['          name: whimwren-disposable-handover-', '          name: clued-disposable-handover-']],
    now: ['1553845a2bbf3b6faf6f03db162567abd69d6d09', '078afa9deb3423443bc1559137b66bba5e0d9110feda0200100334a7fd844bea', '279ff27fbb47c76be9b2c1304a8cae655a8c8cc08ad18faeec25ab12733a463b'] },
];
const B7_ART_G4 = { file: '.github/workflows/whimwren-g4-database.yml',
  swaps: [['          name: whimwren-tested-tree-', '          name: clued-tested-tree-']],
  before: '84295c0285f4df3f691cee0f7856f0f322957add', after: '9091ddca2318e7679dfc55d91e2daca22fa682b9',
  sha256: '266351b68c12448303ae1f5ba709f4cedb9a1efcb85ae0c890e9c7472b07dd7b',
  roles: [['database-gate-trusted-self-hosted', '2841299245e2357acc1f5098f1acea1a88135c137d906456915dd0dccc72fc71'],
    ['database-gate-untrusted-hosted', 'e1be6e2f3a5815adc1521e547ef191b7183ac06378fb8e44bb61ec1558b8b132']] };
const artUnrenameOne = (text, row) => row.swaps.reduce((t, [now, old]) => {
  assert.equal(t.split(now).length, 2, row.file); return t.replace(now, old); }, text);
const artUnrename = (file, text) => [...B7_ART, B7_ART_G4].filter(row => row.file === file).reduce(artUnrenameOne, text);
// Whimwren 改名 B4（准入令牌）：native617 派发改读 secrets.WHIMWREN_ADMISSION_TOKEN，一个发版内回退到旧名。盘上文件就是这一版；
// 把这一处改回只读旧名，就是 B7_ART 的 now。
const B4_TOKEN = { file: '.github/workflows/whimwren-native617-admission-dispatch.yml', job: 'admit',
  swap: ['${{ secrets.WHIMWREN_ADMISSION_TOKEN || secrets.WHIMWREN_ADMISSION_CLUED_TOKEN }}', '${{ secrets.WHIMWREN_ADMISSION_CLUED_TOKEN }}'],
  now: ['1bd524d2770bfcd8974aa9b27891633f72465318', 'e31213571e6a5d28b85eba89cba7909d5a6318b2590412828ea08b0665228047', '83e38ba60320fad3cea58c4b9923ae2671786b3bdb96fad7c4b457bab2bee5ef'] };
const tokenUnswap = (file, text) => {
  if (file !== B4_TOKEN.file) return text;
  assert.equal(text.split(B4_TOKEN.swap[0]).length, 2, file);
  return text.replace(B4_TOKEN.swap[0], B4_TOKEN.swap[1]);
};
// Whimwren 改名 B4：五个门控工作流的作业变量改名版（B4_ENV_SOURCES）已在盘上；往前比对的各段先还原成各自已装的前一版。
// Whimwren 改名 B7（G4 docker 前缀）：G4 盘上又往后走了一版（B7_G4_PREFIX），先还原那几处，就是 B4 作业变量改名那一版。
const readDiskB4 = file => tokenUnswap(file, b4EnvUnrenameFile(file, g4PrefixUnrenameFile(file, fixturePrefixUnswap(file, readRaw(file)))));
// 盘上原样读出后只还原 G4 前缀与 B4 作业变量名（其余各段按自己的改名往前还原）。
// Whimwren 改名 B8-J：两个 public-mcp 工作流里写死的测试令牌前缀 clued_bnd_ / clued_ses_ 改成 whimwren_bnd_ / whimwren_ses_，
// 别的字节不变。盘上文件是这一版；往前比对的各段先还原前缀，回到 B7 标签那一版。
const B8J_FIXTURE_PREFIX = [
  { file: '.github/workflows/public-mcp-behavior.yml', before: '491cd992ff9af50b9719f3223c9c1dc766fdf79c',
    after: 'ee63d664323e425fe05e6e7ec7dc647515893682', sha256: 'e0a05b7f2cd26b53171bd9d43b43c3e811dad649f4fb13ec47dbcdaf04d0be3f',
    roles: [['trusted-self-hosted', 'db82e63afe3076460b372757a44b4c0ea466e4ab33a0fd50615b6a383bc4486c'],
      ['untrusted-hosted', '2e626e6b9440859731322a8ff97e5ed31c2008b76fc60abef9fe11f65c5250b3']] },
  { file: '.github/workflows/public-mcp-protocol.yml', before: '22ad7cb87dc883511795767dc150734f282e3581',
    after: '901528fa81d97734e12def329bddaf3a42868cd3', sha256: 'a6bb52620af2444f03864ebd558bda16db52fe005b7fe8d94b40bdf94cf77a1c',
    roles: [['trusted-self-hosted', 'b08cf5dd9351b657e79dee8ae150a042d9f0f5016045f7b905990ea9bbf86df3'],
      ['untrusted-hosted', '47f6389dbc85b29aa1eec5cb12481ade8843439e1ab43f14cd6df040b0942e37']] },
];
const fixturePrefixSwap = text => text.replace(/\bclued_(bnd|ses)_/g, 'whimwren_$1_');
const fixturePrefixUnswap = (file, text) => B8J_FIXTURE_PREFIX.some(row => row.file === file) ? text.replace(/\bwhimwren_(bnd|ses)_/g, 'clued_$1_') : text;
const readInstalledB4 = file => b4EnvUnrenameFile(file, g4PrefixUnrenameFile(file, fixturePrefixUnswap(file, readWorkflowFile(file))));
// Whimwren 改名 B7（收尾）：G4 的 tested-tree 临时文件 ${{ runner.temp }}/clued-tested-tree.json 改成 whimwren-tested-tree.json
// （REUSE_REPORT_PATH 与上传 path 两处），别的字节不变，同一 PR 登记。盘上文件就是这一版；改回旧值就是 B7_ART_G4 的 after。
const B7_TMP_G4 = { file: '.github/workflows/whimwren-g4-database.yml',
  now: '${{ runner.temp }}/whimwren-tested-tree.json', old: '${{ runner.temp }}/clued-tested-tree.json',
  before: '9091ddca2318e7679dfc55d91e2daca22fa682b9', after: '0a7c68f1a154475f0fecc9a4a7b75bf7a41d9e07',
  sha256: '2353cc488ba5c7b42b18aea6a21a03d9b11d17909cbbd361eb97cbb8c633e89a',
  roles: [['database-gate-trusted-self-hosted', '61079f470b47262efefe7c19bc4146f8d9c5e4a1b45756a26321a7d62f8082fb'],
    ['database-gate-untrusted-hosted', 'e1be6e2f3a5815adc1521e547ef191b7183ac06378fb8e44bb61ec1558b8b132']] };
const tmpUnrenameOne = (text, row) => { assert.equal(text.split(row.now).length, 3, row.file); return text.replaceAll(row.now, row.old); };
// Whimwren 改名 B7（本地开发目录与 G4 docker 前缀）：G4 的并发组 clued-g4-database- 改成 whimwren-g4-database-、作业变量
// CLUED_G4_START_LOCK_FD / CLUED_G4_FRESH_PROJECT 改成 WHIMWREN_G4_*、项目名前缀 clued-g4- 改成 whimwren-g4-、诊断文件
// clued-g4-fresh-….json 改成 whimwren-g4-fresh-….json，别的字节不变，同一 PR 登记。盘上文件就是这一版；它排在 B4 作业变量改名那一版
// （B4_ENV_SOURCES 里 G4 的 after，1d95352e）后面，改回旧值就是那一版。
const B7_G4_PREFIX = { file: '.github/workflows/whimwren-g4-database.yml',
  swaps: [['  group: whimwren-g4-database-${{ github.ref }}', '  group: clued-g4-database-${{ github.ref }}', 1],
    ['export WHIMWREN_G4_START_LOCK_FD=9', 'export CLUED_G4_START_LOCK_FD=9', 2],
    ['export WHIMWREN_G4_FRESH_PROJECT="whimwren-g4-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"', 'export CLUED_G4_FRESH_PROJECT="clued-g4-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"', 2],
    ["if: always() && env.WHIMWREN_G4_FRESH_PROJECT != ''", "if: always() && env.CLUED_G4_FRESH_PROJECT != ''", 4],
    ['${{ runner.temp }}/whimwren-g4-fresh-${{ github.run_id }}-${{ github.run_attempt }}.json', '${{ runner.temp }}/clued-g4-fresh-${{ github.run_id }}-${{ github.run_attempt }}.json', 2]],
  before: '1d95352ecf977cbf7b9f61bcb9e1a31c6b8c045c', after: '7ad3cadd18fa88404b6c71785ea40459c7fe4061',
  sha256: 'ddf589c236383cc1bcf9393da35d9729682f10fbd7f74f445f32121ac1e97956',
  roles: [['database-gate-trusted-self-hosted', '58c5f462ed0d41c12d5ad8d368acb2c8f473f4fe6e69bcca1dd8e2b110bbe7c8'],
    ['database-gate-untrusted-hosted', '56e8caa64e9e59e3f5fba8a9021fb117e42fe1651af4aadc89c82db98df8e5da']] };
const g4PrefixUnrename = text => B7_G4_PREFIX.swaps.reduce((t, [now, old, count]) => {
  assert.equal(t.split(now).length, count + 1, B7_G4_PREFIX.file); return t.replaceAll(now, old); }, text);
const g4PrefixUnrenameFile = (file, text) => file === B7_G4_PREFIX.file ? g4PrefixUnrename(text) : text;
const readPreTmp = file => { const text = readDiskB4(file);
  return file === B7_TMP_G4.file ? tmpUnrenameOne(text, B7_TMP_G4) : file === B7_TAIL_IFE2E.file ? tailUnrename(text, B7_TAIL_IFE2E) : text; };
const readPreArt = file => artUnrename(file, readPreTmp(file));
// Whimwren 改名 B7（收尾，预登记）：IFE2E 的 tested-tree 临时文件 clued-tested-tree.json 改成 whimwren-tested-tree.json（两处）、
// 工件名 clued-tested-tree-information-flow-e2e.yml-… 改成 whimwren-tested-tree-…，别的字节不变。它是普通 CI Source：
// 预登记那一次先登记了这一版（目录行、登记簿 accepted Source、两条带定义的 role）；工作流 PR 装上它，盘上就是这一版。
// 往前比对的各段先把盘上文件还原成它的前一版（B7 标签那一版）。
const B7_TAIL_IFE2E = { file: '.github/workflows/information-flow-e2e.yml',
  swaps: [['${{ runner.temp }}/clued-tested-tree.json', '${{ runner.temp }}/whimwren-tested-tree.json', 2],
    ['          name: clued-tested-tree-information-flow-e2e.yml-', '          name: whimwren-tested-tree-information-flow-e2e.yml-', 1]],
  before: '5d46d256ee9a63594b1c7e624bfb4049ef6ad230', after: '1d4aadc8af4b9d4b1753961fdfe595d98ff64b3e',
  sha256: '9b0e564a08334bce56f8dd859df5e928f970c5e435459fad7c02405049d2799a',
  gate: 'a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15',
  roles: [['e2e-trusted-self-hosted', '04b9261c33910ada160f404af2e1ff763e52e5a0ea6d2bbd91f9486d3cf5dd41'],
    ['e2e-untrusted-hosted', 'c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be']] };
const tailRename = (text, row) => row.swaps.reduce((t, [old, now, count]) => {
  assert.equal(t.split(old).length, count + 1, row.file); return t.replaceAll(old, now); }, text);
const tailUnrename = (text, row) => row.swaps.reduce((t, [old, now, count]) => {
  assert.equal(t.split(now).length, count + 1, row.file); return t.replaceAll(now, old); }, text);
const readPreWfname = file => wfnameUnrename(file, readPreArt(file));
const readPreGate = file => gateUnrename(file, readPreWfname(file));
// Whimwren 改名 B7 第 3 步（预登记）：node22 安装工作流两个主作业发的检查名从 clued-cloud-node22-install* 改成
// whimwren-cloud-node22-install*，别的字节不变。先登记这一版，工作流 PR 再装上它；盘上文件此时仍是 B7 标签那一版。
const B7_STEP3_NODE22 = { file: '.github/workflows/whimwren-cloud-node22-install.yml', before: 'a5760f281438c4fce2e56f12485926a633b0aea9',
  after: '3c36e3128fa5e7acd44224195f3c8330906edb7b', sha256: '3d7d927fcb38e9bd13e69915be7aa65fca77e2c1f58417bb9e322c84435c8268',
  roles: [['trusted-self-hosted', '36c07647b819fe0ed3aa4059e8db37373626b3d50c1fe19e7470a02f7af45237'],
    ['untrusted-hosted', 'b1b320f1ace563fc87f779da0a318b865f6658c8a39b21ab5d569d1cb0488ee8']] };
const node22Rename = text => text.replaceAll("&& 'clued-cloud-node22-install' || 'clued-cloud-node22-install-",
  "&& 'whimwren-cloud-node22-install' || 'whimwren-cloud-node22-install-");
// 工作流 PR 已装上 node22 改名版；往前比对的各段先把盘上文件还原成它的前一版。
const node22Unrename = text => text.replaceAll("&& 'whimwren-cloud-node22-install' || 'whimwren-cloud-node22-install-",
  "&& 'clued-cloud-node22-install' || 'clued-cloud-node22-install-");
// Whimwren 改名 B7 第 3 步（预登记）：gitleaks / trivy 扫描许可步骤里 clued-scan-start.mjs 的 sha256 钉住值换成读取方改名
// （只认 App 5368905 的 whimwren-work-admission）那一版的字节，别的字节不变。先登记这一版，读取方 PR 再装上它。
// 读取方 PR 已装上：盘上文件就是这一版；往前比对的各段先把钉住值还原成它的前一版。
const B7_STEP3_SCAN_START = { old: '02eea1acaecc39ec179ac4201246509152dbf7bb7119687fb7cf640fb86146e1',
  new: '4e613040bf432bbf15606ecae89faf2d36020786d201c14710362e527f57b118', rows: [
    { file: '.github/workflows/gitleaks.yml', before: '6441fc32b084002de697415ea8343af07816c929',
      after: 'c7e58a7a1e9bc383aac38105fd14639498bffdc2', sha256: '8f26f68167abfc8310180d63ce5e50dab1a373550ca91b60ccd7b5d00813e740',
      roles: [['gitleaks-trusted-self-hosted', '26b339bf5c61c0b9b570e8a598c91c7ce9ef63bbb567da4f8dc05bd0ec6cb14d']] },
    { file: '.github/workflows/trivy.yml', before: '9867c4c847a61aa33761e27b793e0928bc6cbfdc',
      after: 'c4b2a0b5d26c77c42dd4dcceb7393f467a608921', sha256: '56ae1b34169c34bad38eb8014fdc040cc73f6614c19c66ffa91de7399eda011c',
      roles: [['trivy-trusted-self-hosted', '26234638a1899a84b554e69665d78d4c3b878802837cfa8782419fde1b535f0b']] }] };
const scanStartRepin = text => text.replace(`echo "${B7_STEP3_SCAN_START.old}  $RUNNER_TEMP/clued-scan-start.mjs"`,
  `echo "${B7_STEP3_SCAN_START.new}  $RUNNER_TEMP/clued-scan-start.mjs"`);
const scanStartUnpin = text => text.replace(`echo "${B7_STEP3_SCAN_START.new}  $RUNNER_TEMP/clued-scan-start.mjs"`,
  `echo "${B7_STEP3_SCAN_START.old}  $RUNNER_TEMP/clued-scan-start.mjs"`);
const scanStartRepinned = file => B7_STEP3_SCAN_START.rows.some(row => row.file === file);
const readDisk = file => { const text = readPreWfname(file);
  return file === B7_STEP3_NODE22.file ? node22Unrename(text) : scanStartRepinned(file) ? scanStartUnpin(text) : text; };
const step3Unrename = text => B7_STEP3_JOB_NAMES.reduce((t, row) => t.replace(`\n    name: ${row.newName}\n`, `\n    name: ${row.oldName}\n`), text);
const readPreStep3 = file => step3Unrename(envUnrename(file, gateUnrename(file, readDisk(file))));
// The workflow on disk as it was before B7 moved it to the whimwren label (the history blocks below bind to these bytes).
const preB7 = file => b7LabelUnswap(readPreStep3(file));
// Whimwren 改名 B4（预登记）：五个门控工作流只改作业变量名，别的字节不变：门里的 CLUED_ADMISSION_GATE_SOURCE /
// _WAIT_SECONDS 只设新名 WHIMWREN_*（IFE2E 的门没有这两行，不动）；contract-placement 作业和 IFE2E 的“Isolate local
// Supabase ports”一步先设新名、旧名照设（行内脚本仍读旧名）。每个都是预登记的后一个 Source，工作流 PR 已装上（盘上就是这一版）；
// gitleaks / trivy / IFE2E 另各有一条普通 CI 目录行（gitleaks / trivy 的冻结门是 3f48159e… 的改名版）。
const B4_ENV_GATE = [["          CLUED_ADMISSION_GATE_SOURCE:", "          WHIMWREN_ADMISSION_GATE_SOURCE:"],
  ["          CLUED_ADMISSION_GATE_WAIT_SECONDS:", "          WHIMWREN_ADMISSION_GATE_WAIT_SECONDS:"]];
const b4Both = (key, value) => [`          CLUED_${key}: ${value}\n`, `          WHIMWREN_${key}: ${value}\n          CLUED_${key}: ${value}\n`];
// Whimwren 改名 B4（预登记安全改名）：十个门控工作流文件内安全改名的下一版已登记，盘上仍是前一版。
// fixture 给出逐字替换；工作流 PR 装上后把这里的 disk/installed 对调即可。
const B4_SAFE_RENAME = load('fixtures/whimwren-b4-gated-safe-rename.json').rows;
const b4SafeRename = (text, row) => {
  for (const [from, to, count] of row.swaps) {
    assert.equal(text.split(from).length, count + 1, `${row.file}: ${from}`);
    text = text.split(from).join(to);
  }
  return text;
};
const B4_ENV_SOURCES = [
  { file: '.github/workflows/contract-placement.yml', before: '3640f0895cc72caffb8b2bc0c1df21b76b4b5340',
    after: '0f00c642b813551f15a7617a5af50397b66f4528', sha256: '8b105a255724073920855af6d5eb3776692f433afa587cc3eba6fc6e19788c93',
    swaps: [...B4_ENV_GATE, b4Both('AUTOMATION_SELF_HOSTED', '${{ needs.admission-gate.outputs.automation_self_hosted }}')],
    gate: '9b78998f98d145d8fb9824ec87e2165e5e79d7686af587947387aa3b921434c5',
    roles: [['contract-placement', 'ca5a266ac5533bbf114f48a5c93a4e2792c64b651607bd581c9ef7846b52606c']], definitions: true, ordinary: false },
  { file: '.github/workflows/gitleaks.yml', before: 'c7e58a7a1e9bc383aac38105fd14639498bffdc2',
    after: 'e17e18a6fc581e47e42884119a0a4fe4ad8cc64c', sha256: '59cd67f72d6eda22ad4d5d454b4021f148da0536f7085976e8b9434055cfbb08',
    swaps: B4_ENV_GATE, gate: '9b78998f98d145d8fb9824ec87e2165e5e79d7686af587947387aa3b921434c5',
    roles: [['gitleaks-trusted-self-hosted', '26b339bf5c61c0b9b570e8a598c91c7ce9ef63bbb567da4f8dc05bd0ec6cb14d']], definitions: true, ordinary: true },
  { file: '.github/workflows/trivy.yml', before: 'c4b2a0b5d26c77c42dd4dcceb7393f467a608921',
    after: '1f7382c531bbd20e3a67fea71c05cce9a2033b87', sha256: '980dcc442258cc1dbd08d729c58fe434a67fed35e53a67848c80799efdb40162',
    swaps: B4_ENV_GATE, gate: '9b78998f98d145d8fb9824ec87e2165e5e79d7686af587947387aa3b921434c5',
    roles: [['trivy-trusted-self-hosted', '26234638a1899a84b554e69665d78d4c3b878802837cfa8782419fde1b535f0b']], definitions: true, ordinary: true },
  { file: '.github/workflows/whimwren-g4-database.yml', before: '0a7c68f1a154475f0fecc9a4a7b75bf7a41d9e07',
    after: '1d95352ecf977cbf7b9f61bcb9e1a31c6b8c045c', sha256: 'a2bc218e7de4f77ac09672c53a18f537364935b026862c5d7fc5b07c76480400',
    swaps: B4_ENV_GATE, gate: '104912c7993d76961b6ba08a56e51adaf39ad8f7a2408ef1c5e9e10e9d4143a9',
    roles: [['database-gate-trusted-self-hosted', '61079f470b47262efefe7c19bc4146f8d9c5e4a1b45756a26321a7d62f8082fb'],
      ['database-gate-untrusted-hosted', 'e1be6e2f3a5815adc1521e547ef191b7183ac06378fb8e44bb61ec1558b8b132']], definitions: false, ordinary: false },
  { file: '.github/workflows/information-flow-e2e.yml', before: '1d4aadc8af4b9d4b1753961fdfe595d98ff64b3e',
    after: 'b94079eb97311d200158836f79da672af3565747', sha256: 'c1ad41cf047e86d37752589c49f6f8302925a3919efb1d5a03e53e55ce0ae5e0',
    swaps: [b4Both('IFE2E_RUN_ID', '${{ github.run_id }}')], gate: 'a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15',
    roles: [['e2e-trusted-self-hosted', 'c63bf2e736ef040af138199c343c7079b1f40aa8aa75a9c516713c8026191822'],
      ['e2e-untrusted-hosted', 'c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be']], definitions: true, ordinary: true },
];
const b4EnvRename = (text, row) => row.swaps.reduce((t, [from, to]) => {
  assert.equal(t.split(from).length, 2, `${row.file}: ${from}`); return t.replace(from, to); }, text);
// 工作流 PR 已装上：反过来把新名还原成旧名，就是已装的前一版。
const b4EnvUnrename = (text, row) => row.swaps.reduceRight((t, [from, to]) => {
  assert.equal(t.split(to).length, 2, `${row.file}: ${to}`); return t.replace(to, from); }, text);
function b4EnvUnrenameFile(file, text) {
  const row = B4_ENV_SOURCES.find(item => item.file === file);
  return row ? b4EnvUnrename(text, row) : text;
}
function parseYaml(text) {
  assert.equal(require('yaml/package.json').version, '2.9.0', 'the registration parser is lockfile-pinned');
  const doc = yaml.parseDocument(text, { version: '1.2', uniqueKeys: true, strict: true, merge: false });
  assert.deepEqual(doc.errors, []);
  return doc.toJS({ maxAliasCount: 0 });
}
function source(file, blob) {
  const result = registeredWorkflowSource(profiles, file, blob);
  assert.equal(result.passed, true, result.reason);
  return result.profile.source_yaml;
}
function stripRegisteredG4AutomationSuccessor(profileBefore, rolesBefore) {
  const file = '.github/workflows/clued-g4-database.yml';
  const blob = '9d81933776a2646bdf0ff77f6ee2621cda551ec2';
  assert.equal(profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob === blob).length, 1);
  const result = registeredWorkflowSource(profileBefore, file, blob);
  assert.equal(result.passed, true, result.reason);
  const text = result.profile.source_yaml, definition = parseYaml(text);
  assert.equal(workflowBlob(text), blob);
  assert.equal(sha256Hex(text), '989ce56d8c80f1afb6e1dfee8280fd7347cb91398c219b5b65cd36435d75dfde');
  const roles = rolesForSource(rolesBefore, file, blob);
  const expected = [
    ['database-gate-trusted-self-hosted', '0fa93fb5c2971639ab6ce63fcc40e661b6c86242b069513f6bab3b2e14dd5294'],
    ['database-gate-untrusted-hosted', '5bc34c9167c890b0b1923a82fa546932db1c0dd179265ce851c069ab788cb29d'],
  ];
  assert.deepEqual(roles, expected.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })));
  for (const role of roles) assert.equal(roleDefinitionDigest(definition.jobs[role.job_id]), role.definition_sha256);
  assert.deepEqual(compileRegisteredWorkflow(text, {
    primary_ids: result.profile.primary_ids, parseYaml, accepted_roles: roles,
  }), result.profile);
  profileBefore.workflows[file].accepted_sources = profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob !== blob);
  delete rolesBefore.workflows[file].sources[blob];
}
function stripRegisteredG4NodeSuccessor(profileBefore, rolesBefore) {
  const file = '.github/workflows/clued-g4-database.yml';
  const blob = '0d6d85aee624a113074f1cc37e1af12ba6f22361';
  assert.equal(profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob === blob).length, 1);
  const result = registeredWorkflowSource(profileBefore, file, blob);
  assert.equal(result.passed, true, result.reason);
  const text = result.profile.source_yaml, definition = parseYaml(text);
  assert.equal(workflowBlob(text), blob);
  assert.equal(sha256Hex(text), '90a90a8276bb5d5158ca810d369be4848768342a02a768503d1189f0b69049cc');
  const roles = rolesForSource(rolesBefore, file, blob);
  const expected = [
    ['database-gate-trusted-self-hosted', '5093d1849e78f5689693f3f2adc5d533abe7cea4a879633c1674049d00d2dc81'],
    ['database-gate-untrusted-hosted', '503ed6a669e30378ac53df1f9342cafdde945573f30dc7e689260a2ed6d1bfe9'],
  ];
  assert.deepEqual(roles, expected.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })));
  for (const role of roles) assert.equal(roleDefinitionDigest(definition.jobs[role.job_id]), role.definition_sha256);
  assert.deepEqual(compileRegisteredWorkflow(text, {
    primary_ids: result.profile.primary_ids, parseYaml, accepted_roles: roles,
  }), result.profile);
  profileBefore.workflows[file].accepted_sources = profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob !== blob);
  delete rolesBefore.workflows[file].sources[blob];
}
function stripRegisteredG4Successor(profileBefore, rolesBefore) {
  const file = '.github/workflows/clued-g4-database.yml';
  const blob = 'd7876890a4df616fddae675c4d66737a70eb7045';
  const oldBlob = 'a09cfc44e506a9672e5221a7fa6737747ddcb787';
  assert.equal(profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob === blob).length, 1);
  const result = registeredWorkflowSource(profileBefore, file, blob);
  assert.equal(result.passed, true, result.reason);
  const text = result.profile.source_yaml;
  assert.equal(workflowBlob(text), blob);
  assert.equal(sha256Hex(text), '570cfb6e8b9b13c562de6cd690e01c8ef68b525b79206d937950bedf954d8c3d');
  const roles = rolesForSource(rolesBefore, file, blob);
  assert.deepEqual(roles, rolesForSource(rolesBefore, file, oldBlob));
  assert.deepEqual(compileRegisteredWorkflow(text, {
    primary_ids: result.profile.primary_ids, parseYaml, accepted_roles: roles,
  }), result.profile);
  profileBefore.workflows[file].accepted_sources = profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob !== blob);
  delete rolesBefore.workflows[file].sources[blob];
}
function fixture(row) {
  return fs.readFileSync(new URL(`work/actions-hosted-migration/independent-ci-v1/test/fixtures/scan-start-prereg/${row.file.split('/').at(-1)}`, ROOT));
}
function check(row, baseText = source(row.file, row.before), headText = fixture(row).toString('utf8'), extra = {}) {
  return registeredBootstrapOrdinarySuccessor({
    file: { filename: row.file, status: 'modified' }, baseText, headText, profiles, roleSpecs, ...extra,
  });
}
const HEAD = 'a'.repeat(40), BASE = 'b'.repeat(40);
async function findings(row, headText, baseText = source(row.file, row.before), extraEnv = {}) {
  const seen = [];
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://offline.invalid');
    assert.equal(parsed.pathname, `/repos/tdoljyj/cross-memory-system/contents/${row.file}`);
    assert.equal(options.method ?? 'GET', 'GET');
    const ref = parsed.searchParams.get('ref');
    assert.ok([HEAD, BASE].includes(ref)); seen.push(ref);
    const text = ref === HEAD ? headText : baseText;
    return new Response(JSON.stringify({ encoding: 'base64', content: Buffer.from(text).toString('base64') }), { status: 200 });
  };
  const result = await workflowFindings(fetchImpl, { ...extraEnv, GITHUB_API_URL: 'https://offline.invalid' },
    'tdoljyj/cross-memory-system', [{ filename: row.file, status: 'modified' }], HEAD, BASE);
  assert.deepEqual(seen, [HEAD, BASE], 'only the two fixed source reads; no Native or other request');
  return result;
}

test('the integrated candidate uses exactly the two preregistered workflow bytes and preserves the prior catalogue', () => {
  const profileBefore = structuredClone(profiles), rolesBefore = structuredClone(roleSpecs);
  // Whimwren 改名 B4（第四轮预登记）：五个后一版由 fixture 的逐字替换从已装的前一版得到，用锁定解析器复编译等于登记的
  // Source，FullRole 与登记一致；四个的门作业只换注释里的准入 App 名，前后两种门都已登记。先剥掉这五个后一版。
  // trivy 漏洞库过期宽限（预登记）：后一版复编译等于登记的 Source；先剥掉，再剥第四轮。
  for (const row of TRIVY_GRACE.rows) {
    const before = readGraceUnwound(row.file), text = b4R3Swap(before, row);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    assert.equal(registeredBootstrapOrdinarySuccessor({ file: { filename: row.file, status: 'modified' },
      headText: text, baseText: before, profiles, roleSpecs }).passed, true, row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  assert.equal(B4_R4.rows.length, 5);
  for (const row of B4_R4.rows) {
    const before = readR4Unwound(row.file), text = b4R3Swap(before, row);
    assert.equal(workflowBlob(before), row.before, row.file);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.doesNotMatch(text, /__CLUED_BUILD_SHA__|kooyumi/, row.file);
    const gate = t => sha256Hex(workflowJobs(t).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(before), row.gate, row.file); assert.equal(gate(text), row.gate_after, row.file);
    for (const digest of [row.gate, row.gate_after]) assert.equal(GATE_JOB_SHA256.has(digest), true, row.file);
    assert.deepEqual(gateFindings(text, before), [], row.file);
    assert.equal(source(row.file, row.after), text, row.file); assert.equal(source(row.file, row.before), before, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.every(role => Object.hasOwn(role, 'definition') && roleDefinitionDigest(role.definition) === role.definition_sha256), row.definitions, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    if (row.ordinary) assert.equal(registeredBootstrapOrdinarySuccessor({ file: { filename: row.file, status: 'modified' },
      headText: text, baseText: before, profiles, roleSpecs }).passed, true, row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B8（PR-A 预登记）：G4 下一版由已装版换两处 lint 模式名得到，用锁定解析器复编译等于登记的 Source，
  // 门作业字节不变；先剥掉。
  {
    const row = B8_G4, installed = readInstalled(row.file);
    assert.equal(workflowBlob(installed), row.before, row.file);
    assert.equal(installed.split(row.old).length, 3, row.file);
    const text = installed.replaceAll(row.old, row.now);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.equal(source(row.file, row.after), text, row.file); assert.equal(source(row.file, row.before), installed, row.file);
    const gate = t => sha256Hex(workflowJobs(t).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(text), gate(installed), row.file);
    assert.deepEqual(gateFindings(text, installed), [], row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B4（第三轮预登记）：四个后一版由 fixture 的逐字替换从前一版得到，用锁定解析器复编译等于登记的 Source，
  // FullRole 与登记一致（带完整定义），门作业字节不变且已登记；placement 那一版另有评估器里的接替行。先剥掉这四个后一版。
  assert.equal(B4_R3.rows.length, 4);
  for (const row of B4_R3.rows) {
    const disk = readR4Unwound(row.file), before = readR3Unwound(row.file), text = b4R3Swap(before, row);
    assert.equal(workflowBlob(disk), B4_R3.installed ? row.after : row.before, row.file);
    assert.equal(workflowBlob(before), row.before, row.file);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    if (B4_R3.installed) assert.equal(text, disk, row.file);
    const gate = t => sha256Hex(workflowJobs(t).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(before), row.gate, row.file); assert.equal(gate(text), row.gate, row.file);
    assert.equal(GATE_JOB_SHA256.has(row.gate), true, row.file);
    assert.equal(source(row.file, row.after), text, row.file); assert.equal(source(row.file, row.before), before, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.every(role => Object.hasOwn(role, 'definition') && roleDefinitionDigest(role.definition) === role.definition_sha256), row.definitions, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    if (row.ordinary) assert.equal(registeredBootstrapOrdinarySuccessor({ file: { filename: row.file, status: 'modified' },
      headText: text, baseText: before, profiles, roleSpecs }).passed, true, row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B4（预登记安全改名）：盘上是已装的前一版；后一版由 fixture 的逐字替换得到，用锁定解析器复编译
  // 等于登记的 Source，FullRole 与登记一致；门作业改读新路径的评估器，前后两版门摘要都核，后一版已登记。先剥掉这十个后一版。
  assert.equal(B4_SAFE_RENAME.length, 10);
  for (const row of B4_SAFE_RENAME) {
    // Whimwren 改名 B4（PR-2）：工作流 PR 已装上后一版；盘上是 after，前一版从 Git 对象取。
    const installed = readR3Unwound(row.file), disk = readWorkflowFile(row.file), text = b4SafeRename(disk, row);
    assert.equal(workflowBlob(installed), row.after, `${row.file} is the installed successor`);
    assert.equal(text, installed, `${row.file}: the successor is exactly the fixture's swaps`);
    assert.equal(workflowBlob(disk), row.before, `${row.file}: its predecessor`);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    const gate = t => sha256Hex(workflowJobs(t).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(disk), row.gate_before, row.file); assert.equal(gate(text), row.gate_after, row.file);
    assert.equal(GATE_JOB_SHA256.has(row.gate_after), true, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.every(role => Object.hasOwn(role, 'definition')), row.definitions, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B4：工作流 PR 已装上作业变量改名版，盘上就是登记的后一个 Source；用锁定解析器从登记簿文本复编译，
  // 等于前一版只改了作业变量名；先剥掉。
  for (const row of B4_ENV_SOURCES) {
    // Whimwren 改名 B7（G4 docker 前缀）：G4 盘上又往后走了一版（下面另剥）；先还原那几处，就是 B4 作业变量改名那一版。
    const disk = g4PrefixUnrenameFile(row.file, readWorkflowFile(row.file)), installed = b4EnvUnrename(disk, row);
    assert.equal(workflowBlob(disk), row.after, `${row.file} is the preregistered env rename`);
    assert.equal(workflowBlob(installed), row.before, `${row.file} restores to its installed predecessor`);
    const text = source(row.file, row.after);
    assert.equal(text, disk, row.file); assert.equal(source(row.file, row.before), installed, row.file);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.equal(text, b4EnvRename(installed, row), `${row.file} differs from its predecessor only in the env names`);
    assert.doesNotMatch(text, /^\s*CLUED_ADMISSION_GATE_/m, row.file);
    assert.equal(sha256Hex(workflowJobs(text).find(job => job.name === 'admission-gate').lines.join('\n')), row.gate, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.every(role => Object.hasOwn(role, 'definition')), row.definitions, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // External2 退役：先把这个 PR 删掉的条目原样放回，回到退役前那一版，下面各段照旧往前投。
  restoreRetiredExternal2(profileBefore, rolesBefore);
  // Whimwren 改名 B7: bind each native617 pending Source to the workflow on disk, then project it back to its clued-label
  // generation (whole Source, parsed definition and the one FullRole) for the history blocks below.
  // Whimwren 改名 B7 第 3 步：先把两个主作业名改名后的 Source 绑到盘上文件，再投回作业名还是 clued-* 的那一版。
  // Whimwren 改名 B7 第 3 步：两个交接工作流先把显示名与 source-only 环境改名后的 Source 绑到盘上文件，再投回改名前那一版。
  // Whimwren 改名 B7 第 3 步：两个交接工作流先把加了 native617 开关、paths 改成现名的 Source 绑到盘上文件，再投回加开关前那一版。
  // Whimwren 改名 B7 第 3 步：两个交接工作流先把显示名统一成小写的 Source 绑到盘上文件，再投回显示名还是 Whimwren disposable … 那一版。
  // Whimwren 改名 B7（工件名与步骤名）：两个待审 Source 先绑到盘上文件，再投回改名前那一版。
  // Whimwren 改名 B4（准入令牌）：先把 native617 待审 Source 绑到盘上文件，再投回只读旧名的那一版（B7_ART 的 now）。
  {
    const disk = readRaw(B4_TOKEN.file), prior = tokenUnswap(B4_TOKEN.file, disk);
    const [entry, ...extraEntry] = profileBefore.native617_pending_sources.filter(x => x.file === B4_TOKEN.file);
    const [roleEntry, ...extraRole] = rolesBefore.native617_pending_sources.filter(x => x.file === B4_TOKEN.file);
    assert.deepEqual([extraEntry.length, extraRole.length], [0, 0]);
    assert.equal(entry.source_yaml, disk);
    assert.deepEqual([entry.workflow_blob, entry.source_sha256, workflowBlob(disk), sha256Hex(disk)],
      [...B4_TOKEN.now.slice(0, 2), ...B4_TOKEN.now.slice(0, 2)]);
    const [role, ...extraRoles] = roleEntry.roles;
    assert.deepEqual([extraRoles.length, role.job_id, role.definition_sha256, roleEntry.workflow_blob],
      [0, B4_TOKEN.job, B4_TOKEN.now[2], B4_TOKEN.now[0]]);
    assert.deepEqual(entry.workflow_definition, parseYaml(disk));
    assert.deepEqual(role.definition, entry.workflow_definition.jobs[B4_TOKEN.job]);
    const before = parseYaml(prior), prev = B7_ART.find(x => x.file === B4_TOKEN.file).now;
    assert.deepEqual([workflowBlob(prior), sha256Hex(prior), roleDefinitionDigest(before.jobs[B4_TOKEN.job])], prev);
    Object.assign(entry, { workflow_blob: prev[0], source_sha256: prev[1], source_yaml: prior, workflow_definition: before });
    roleEntry.workflow_blob = prev[0];
    roleEntry.roles[0] = { ...role, definition: structuredClone(before.jobs[B4_TOKEN.job]), definition_sha256: prev[2] };
  }
  for (const row of B7_ART) {
    const disk = readDiskB4(row.file), prior = artUnrenameOne(disk, row);
    assert.notEqual(prior, disk, row.file);
    const [entry, ...extraEntry] = profileBefore.native617_pending_sources.filter(x => x.file === row.file);
    const [roleEntry, ...extraRole] = rolesBefore.native617_pending_sources.filter(x => x.file === row.file);
    assert.deepEqual([extraEntry.length, extraRole.length], [0, 0], row.file);
    assert.equal(entry.source_yaml, disk, row.file);
    assert.deepEqual([entry.workflow_blob, entry.source_sha256, workflowBlob(disk), sha256Hex(disk)],
      [...row.now.slice(0, 2), ...row.now.slice(0, 2)], row.file);
    const [role, ...extraRoles] = roleEntry.roles;
    assert.deepEqual([extraRoles.length, role.job_id, role.definition_sha256, roleEntry.workflow_blob], [0, row.job, row.now[2], row.now[0]], row.file);
    assert.deepEqual(entry.workflow_definition, parseYaml(disk), row.file);
    assert.deepEqual(role.definition, entry.workflow_definition.jobs[row.job], row.file);
    // Only the renamed names differ: the earlier generation's definition is the disk one with them swapped back.
    const before = parseYaml(prior);
    assert.deepEqual(Object.keys(before.jobs), Object.keys(entry.workflow_definition.jobs), row.file);
    entry.workflow_definition = before; roleEntry.roles[0] = { ...role, definition: structuredClone(before.jobs[row.job]) };
    const prev = (B7_STEP3_WFNAME.find(x => x.file === row.file) ?? B7_STEP3_JOB_NAMES.find(x => x.file === row.file)).now;
    assert.deepEqual([workflowBlob(prior), sha256Hex(prior), roleDefinitionDigest(before.jobs[row.job])], prev, row.file);
    Object.assign(entry, { workflow_blob: prev[0], source_sha256: prev[1], source_yaml: prior });
    roleEntry.workflow_blob = prev[0]; roleEntry.roles[0].definition_sha256 = prev[2];
  }
  for (const row of B7_STEP3_WFNAME) {
    const disk = readPreArt(row.file), prior = wfnameUnrenameOne(disk, row);
    assert.notEqual(prior, disk, row.file); assert.doesNotMatch(disk, /^name: [A-Z]/m, row.file);
    const [entry, ...extraEntry] = profileBefore.native617_pending_sources.filter(x => x.file === row.file);
    const [roleEntry, ...extraRole] = rolesBefore.native617_pending_sources.filter(x => x.file === row.file);
    assert.deepEqual([extraEntry.length, extraRole.length], [0, 0], row.file);
    assert.equal(entry.source_yaml, disk, row.file);
    assert.deepEqual([entry.workflow_blob, entry.source_sha256, workflowBlob(disk), sha256Hex(disk)],
      [...row.now.slice(0, 2), ...row.now.slice(0, 2)], row.file);
    const [role, ...extraRoles] = roleEntry.roles;
    assert.deepEqual([extraRoles.length, role.job_id, role.definition_sha256, roleEntry.workflow_blob], [0, row.job, row.now[2], row.now[0]], row.file);
    assert.deepEqual(entry.workflow_definition, parseYaml(disk), row.file);
    assert.equal(entry.workflow_definition.name, row.newName, row.file);
    entry.workflow_definition.name = row.oldName;
    assert.deepEqual(entry.workflow_definition, parseYaml(prior), row.file);
    assert.deepEqual(role.definition, entry.workflow_definition.jobs[row.job], row.file);
    const prev = B7_STEP3_GATE.find(x => x.file === row.file).now;
    assert.deepEqual([workflowBlob(prior), sha256Hex(prior), roleDefinitionDigest(role.definition)], prev, row.file);
    Object.assign(entry, { workflow_blob: prev[0], source_sha256: prev[1], source_yaml: prior });
    roleEntry.workflow_blob = prev[0]; role.definition_sha256 = prev[2];
  }
  for (const row of B7_STEP3_GATE) {
    const disk = readPreWfname(row.file), prior = gateUnrenameOne(disk, row);
    assert.notEqual(prior, disk, row.file);
    assert.doesNotMatch(disk, /\.github\/workflows\/clued-handover-/, row.file);
    const [entry, ...extraEntry] = profileBefore.native617_pending_sources.filter(x => x.file === row.file);
    const [roleEntry, ...extraRole] = rolesBefore.native617_pending_sources.filter(x => x.file === row.file);
    assert.deepEqual([extraEntry.length, extraRole.length], [0, 0], row.file);
    assert.equal(entry.source_yaml, disk, row.file);
    assert.deepEqual([entry.workflow_blob, entry.source_sha256, workflowBlob(disk), sha256Hex(disk)],
      [...row.now.slice(0, 2), ...row.now.slice(0, 2)], row.file);
    const [role, ...extraRoles] = roleEntry.roles;
    assert.deepEqual([extraRoles.length, role.job_id, role.definition_sha256, roleEntry.workflow_blob], [0, row.job, row.now[2], row.now[0]], row.file);
    assert.deepEqual(entry.workflow_definition, parseYaml(disk), row.file);
    const before = parseYaml(prior);
    assert.match(entry.workflow_definition.jobs[row.job].if, /^needs\.admission-gate\.outputs\.admitted == 'true' && \(vars\.WHIMWREN_HANDOVER_NATIVE617_ENABLED == 'true' &&\n/, row.file);
    entry.workflow_definition.on.pull_request.paths = before.on.pull_request.paths;
    entry.workflow_definition.jobs[row.job].if = before.jobs[row.job].if; role.definition.if = before.jobs[row.job].if;
    assert.deepEqual(entry.workflow_definition, before, row.file);
    assert.deepEqual(role.definition, entry.workflow_definition.jobs[row.job], row.file);
    const prev = B7_STEP3_ENV.find(x => x.file === row.file).now;
    assert.deepEqual([workflowBlob(prior), sha256Hex(prior), roleDefinitionDigest(role.definition)], prev, row.file);
    Object.assign(entry, { workflow_blob: prev[0], source_sha256: prev[1], source_yaml: prior });
    roleEntry.workflow_blob = prev[0]; role.definition_sha256 = prev[2];
  }
  for (const row of B7_STEP3_ENV) {
    const disk = readPreGate(row.file), prior = envUnrenameOne(disk, row);
    assert.notEqual(prior, disk, row.file); assert.doesNotMatch(disk, /clued-handover-source-only|^name: Clued /m, row.file);
    const [entry, ...extraEntry] = profileBefore.native617_pending_sources.filter(x => x.file === row.file);
    const [roleEntry, ...extraRole] = rolesBefore.native617_pending_sources.filter(x => x.file === row.file);
    assert.deepEqual([extraEntry.length, extraRole.length], [0, 0], row.file);
    assert.equal(entry.source_yaml, disk, row.file);
    assert.deepEqual([entry.workflow_blob, entry.source_sha256, workflowBlob(disk), sha256Hex(disk)],
      [...row.now.slice(0, 2), ...row.now.slice(0, 2)], row.file);
    const [role, ...extraRoles] = roleEntry.roles;
    assert.deepEqual([extraRoles.length, role.job_id, role.definition_sha256, roleEntry.workflow_blob], [0, row.job, row.now[2], row.now[0]], row.file);
    assert.deepEqual(entry.workflow_definition, parseYaml(disk), row.file);
    assert.deepEqual([entry.workflow_definition.name, entry.workflow_definition.jobs[row.job].environment, role.definition.environment],
      [row.newName, row.newEnv, row.newEnv], row.file);
    entry.workflow_definition.name = row.oldName;
    entry.workflow_definition.jobs[row.job].environment = row.oldEnv; role.definition.environment = row.oldEnv;
    assert.deepEqual(entry.workflow_definition, parseYaml(prior), row.file);
    assert.deepEqual(role.definition, entry.workflow_definition.jobs[row.job], row.file);
    assert.deepEqual([workflowBlob(prior), sha256Hex(prior), roleDefinitionDigest(role.definition)], row.prior, row.file);
    Object.assign(entry, { workflow_blob: row.prior[0], source_sha256: row.prior[1], source_yaml: prior });
    roleEntry.workflow_blob = row.prior[0]; role.definition_sha256 = row.prior[2];
  }
  for (const row of B7_STEP3_JOB_NAMES) {
    const disk = envUnrename(row.file, readPreGate(row.file)), prior = step3Unrename(disk);
    assert.notEqual(prior, disk, row.file); assert.doesNotMatch(disk, new RegExp(`^    name: ${row.oldName}$`, 'm'), row.file);
    const [entry, ...extraEntry] = profileBefore.native617_pending_sources.filter(x => x.file === row.file);
    const [roleEntry, ...extraRole] = rolesBefore.native617_pending_sources.filter(x => x.file === row.file);
    assert.deepEqual([extraEntry.length, extraRole.length], [0, 0], row.file);
    assert.equal(entry.source_yaml, disk, row.file);
    assert.deepEqual([entry.workflow_blob, entry.source_sha256, workflowBlob(disk), sha256Hex(disk)],
      [...row.now.slice(0, 2), ...row.now.slice(0, 2)], row.file);
    const [role, ...extraRoles] = roleEntry.roles;
    assert.deepEqual([extraRoles.length, role.job_id, role.definition_sha256, roleEntry.workflow_blob], [0, row.job, row.now[2], row.now[0]], row.file);
    assert.deepEqual(entry.workflow_definition, parseYaml(disk), row.file);
    assert.equal(entry.workflow_definition.jobs[row.job].name, row.newName, row.file);
    entry.workflow_definition.jobs[row.job].name = row.oldName; role.definition.name = row.oldName;
    assert.deepEqual(entry.workflow_definition, parseYaml(prior), row.file);
    const before = B7_NATIVE617.find(x => x.file === row.file).now;
    assert.deepEqual([workflowBlob(prior), sha256Hex(prior), roleDefinitionDigest(role.definition)], before, row.file);
    Object.assign(entry, { workflow_blob: before[0], source_sha256: before[1], source_yaml: prior });
    roleEntry.workflow_blob = before[0]; role.definition_sha256 = before[2];
  }
  for (const row of B7_NATIVE617) {
    const disk = readPreStep3(row.file), prior = b7LabelUnswap(disk);
    assert.notEqual(prior, disk, row.file); assert.equal(b7LabelSwap(prior), disk, row.file);
    assert.doesNotMatch(disk, /^\s*runs-on: .*\bclued\b/m, row.file);
    const [entry, ...extraEntry] = profileBefore.native617_pending_sources.filter(x => x.file === row.file);
    const [roleEntry, ...extraRole] = rolesBefore.native617_pending_sources.filter(x => x.file === row.file);
    assert.deepEqual([extraEntry.length, extraRole.length], [0, 0], row.file);
    assert.equal(entry.source_yaml, disk, row.file);
    assert.deepEqual([entry.workflow_blob, entry.source_sha256], row.now.slice(0, 2), row.file);
    assert.deepEqual([workflowBlob(disk), sha256Hex(disk)], row.now.slice(0, 2), row.file);
    assert.equal(roleEntry.workflow_blob, row.now[0], row.file);
    const [role, ...extraRoles] = roleEntry.roles;
    assert.deepEqual([extraRoles.length, role.job_id, role.definition_sha256], [0, row.job, row.now[2]], row.file);
    assert.deepEqual(entry.workflow_definition, parseYaml(disk), row.file);
    const unswap = def => { def['runs-on'] = def['runs-on'].map(label => label === 'whimwren' ? 'clued' : label); };
    for (const job of Object.values(entry.workflow_definition.jobs)) unswap(job);
    unswap(role.definition);
    assert.deepEqual(entry.workflow_definition, parseYaml(prior), row.file);
    assert.deepEqual(role.definition, entry.workflow_definition.jobs[row.job], row.file);
    assert.deepEqual([workflowBlob(prior), sha256Hex(prior), roleDefinitionDigest(role.definition)], row.prior, row.file);
    Object.assign(entry, { workflow_blob: row.prior[0], source_sha256: row.prior[1], source_yaml: prior });
    roleEntry.workflow_blob = row.prior[0]; role.definition_sha256 = row.prior[2];
  }
  // Whimwren 改名 B7: each later Source is the workflow on disk, recompiles with the locked parser and is its registered
  // predecessor with only the runs-on label swapped; strip it first.
  // Whimwren 改名 B7 第 3 步：G4 显示名统一成小写那一版同一 PR 登记，已在盘上；从登记文本重编译，等于前一版只改显示名；先剥掉。
  {
    // Whimwren 改名 B7（收尾）：IFE2E 的 tested-tree 改名版已在盘上，从登记文本重编译，等于前一版只改临时文件名与工件名；先剥掉。
    {
      const row = B7_TAIL_IFE2E, disk = readInstalledB4(row.file), installed = tailUnrename(disk, row);
      assert.equal(workflowBlob(disk), row.after, `${row.file} is the tested-tree rename`);
      assert.equal(workflowBlob(installed), row.before, `${row.file} restores to its predecessor`);
      const text = source(row.file, row.after);
      assert.equal(text, disk, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
      assert.equal(source(row.file, row.before), installed, row.file);
      assert.equal(text, tailRename(installed, row), `${row.file} differs from its predecessor only in the tested-tree names`);
      assert.doesNotMatch(text, /clued-tested-tree/, row.file);
      const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
      assert.equal(picked.length, 1, row.file);
      const roles = rolesBefore.workflows[row.file].sources[row.after], value = parseYaml(text);
      assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
      for (const role of roles) assert.deepEqual(role.definition, value.jobs[role.job_id], `${row.file} ${role.job_id}`);
      assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
      const gate = t => sha256Hex(workflowJobs(t).find(job => job.name === 'admission-gate').lines.join('\n'));
      assert.equal(gate(text), row.gate, row.file); assert.equal(gate(installed), row.gate, row.file);
      profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
      delete rolesBefore.workflows[row.file].sources[row.after];
    }
    // Whimwren 改名 B7（本地开发目录与 G4 docker 前缀）：G4 的 whimwren-g4 前缀那一版同一 PR 登记，已在盘上；从登记文本重编译，先剥掉。
    {
      const row = B7_G4_PREFIX, now = readWorkflowFile(row.file), prior = g4PrefixUnrename(now);
      assert.equal(workflowBlob(now), row.after, row.file); assert.equal(sha256Hex(now), row.sha256, row.file);
      assert.equal(workflowBlob(prior), row.before, row.file);
      assert.equal(source(row.file, row.after), now, row.file); assert.equal(source(row.file, row.before), prior, row.file);
      assert.doesNotMatch(now, /CLUED_G4_|"clued-g4-\$|clued-g4-fresh-\$|group: clued-g4-/, row.file);
      const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
      assert.equal(picked.length, 1, row.file);
      const roles = rolesBefore.workflows[row.file].sources[row.after];
      assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
      assert.equal(roles.some(role => Object.hasOwn(role, 'definition')), false, row.file);
      assert.deepEqual(compileRegisteredWorkflow(now, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
      const gate = t => sha256Hex(workflowJobs(t).find(job => job.name === 'admission-gate').lines.join('\n'));
      assert.equal(gate(now), gate(prior), `${row.file} keeps its admission gate`);
      profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
      delete rolesBefore.workflows[row.file].sources[row.after];
    }
    // Whimwren 改名 B7（收尾）：G4 的 tested-tree 临时文件改名那一版同一 PR 登记，已在盘上；从登记文本重编译，先剥掉。
    {
      const tmp = B7_TMP_G4, now = readInstalledB4(tmp.file), prior = tmpUnrenameOne(now, tmp);
      assert.equal(workflowBlob(now), tmp.after, tmp.file); assert.equal(sha256Hex(now), tmp.sha256, tmp.file);
      assert.equal(workflowBlob(prior), tmp.before, tmp.file);
      assert.equal(source(tmp.file, tmp.after), now, tmp.file); assert.equal(source(tmp.file, tmp.before), prior, tmp.file);
      const picked = profileBefore.workflows[tmp.file].accepted_sources.filter(x => x.workflow_blob === tmp.after);
      assert.equal(picked.length, 1, tmp.file);
      const roles = rolesBefore.workflows[tmp.file].sources[tmp.after];
      assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), tmp.roles, tmp.file);
      assert.equal(roles.some(role => Object.hasOwn(role, 'definition')), false, tmp.file);
      assert.deepEqual(compileRegisteredWorkflow(now, { primary_ids: tmp.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], tmp.file);
      profileBefore.workflows[tmp.file].accepted_sources = profileBefore.workflows[tmp.file].accepted_sources.filter(x => x.workflow_blob !== tmp.after);
      delete rolesBefore.workflows[tmp.file].sources[tmp.after];
    }
    // Whimwren 改名 B7（工件名）：G4 的 tested-tree 工件名改名那一版同一 PR 登记，已在盘上；从登记文本重编译，先剥掉。
    {
      const art = B7_ART_G4, now = readPreTmp(art.file), prior = artUnrenameOne(now, art);
      assert.equal(workflowBlob(now), art.after, art.file); assert.equal(sha256Hex(now), art.sha256, art.file);
      assert.equal(workflowBlob(prior), art.before, art.file);
      assert.equal(source(art.file, art.after), now, art.file); assert.equal(source(art.file, art.before), prior, art.file);
      const picked = profileBefore.workflows[art.file].accepted_sources.filter(x => x.workflow_blob === art.after);
      assert.equal(picked.length, 1, art.file);
      const roles = rolesBefore.workflows[art.file].sources[art.after];
      assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), art.roles, art.file);
      assert.equal(roles.some(role => Object.hasOwn(role, 'definition')), false, art.file);
      assert.deepEqual(compileRegisteredWorkflow(now, { primary_ids: art.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], art.file);
      profileBefore.workflows[art.file].accepted_sources = profileBefore.workflows[art.file].accepted_sources.filter(x => x.workflow_blob !== art.after);
      delete rolesBefore.workflows[art.file].sources[art.after];
    }
    const row = B7_STEP3_G4_NAME, disk = readPreArt(row.file), installed = wfnameUnrenameOne(disk, row);
    assert.equal(workflowBlob(disk), row.after, `${row.file} is the lowercase display name`);
    assert.equal(workflowBlob(installed), row.before, `${row.file} restores to its predecessor`);
    const text = source(row.file, row.after);
    assert.equal(text, disk, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.equal(parseYaml(text).name, row.newName, row.file); assert.equal(parseYaml(source(row.file, row.before)).name, row.oldName, row.file);
    assert.equal(source(row.file, row.before), installed, `${row.file} differs from its predecessor only in the display name`);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.deepEqual(roles, rolesBefore.workflows[row.file].sources[row.before], row.file);
    assert.equal(roles.some(role => Object.hasOwn(role, 'definition')), false, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B7 第 3 步（预登记）：node22 的检查名改名版从登记文本重编译，等于盘上文件只改两处作业名；先剥掉。
  {
    const row = B7_STEP3_NODE22, disk = readWorkflowFile(row.file), installed = node22Unrename(disk);
    assert.equal(workflowBlob(disk), row.after, `${row.file} is the preregistered rename`);
    assert.equal(workflowBlob(installed), row.before, `${row.file} restores to its predecessor`);
    const text = source(row.file, row.after);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.equal(text, node22Rename(installed), `${row.file} differs from its predecessor only in the two job names`);
    assert.notEqual(text, installed, row.file); assert.doesNotMatch(text, /clued-cloud-node22-install/, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    assert.deepEqual(picked[0].routes.map(route => route.name), ['whimwren-cloud-node22-install', 'whimwren-cloud-node22-install'], row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.some(role => Object.hasOwn(role, 'definition')), false, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B7 第 3 步：gitleaks / trivy 的 scan-start 钉住值换新版，已在盘上；从登记文本重编译，等于前一版只换那一个
  // sha256；FullRole 带完整定义（普通 CI 后继），先剥掉。
  for (const row of B7_STEP3_SCAN_START.rows) {
    const disk = readInstalledB4(row.file), installed = scanStartUnpin(disk);
    assert.equal(workflowBlob(disk), row.after, `${row.file} is the preregistered repin`);
    assert.equal(workflowBlob(installed), row.before, `${row.file} restores to its predecessor`);
    const text = source(row.file, row.after);
    assert.equal(text, disk, row.file);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.equal(text, scanStartRepin(installed), `${row.file} differs from its predecessor only in the scan-start pin`);
    assert.notEqual(text, installed, row.file); assert.equal(text.includes(B7_STEP3_SCAN_START.old), false, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.every(role => Object.hasOwn(role, 'definition') && roleDefinitionDigest(role.definition) === role.definition_sha256), true, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    // 准入按 main 的登记表核对：前一版 -> 这一版是登记过的普通 CI 后继，门不变。
    const verdict = registeredBootstrapOrdinarySuccessor({ file: { filename: row.file, status: 'modified' }, baseText: installed, headText: text, profiles, roleSpecs });
    assert.equal(verdict.passed, true, `${row.file}: ${verdict.reason}`);
    assert.deepEqual(gateFindings(text, installed, { registeredBootstrapOrdinaryTransition: verdict.registeredBootstrapOrdinaryTransition }), [], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B8-J：令牌前缀改名版就是盘上文件，能重编译，等于登记的前一版只改前缀；先剥掉。
  for (const row of B8J_FIXTURE_PREFIX) {
    const text = readWorkflowFile(row.file);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.equal(source(row.file, row.after), text, row.file);
    assert.equal(text, fixturePrefixSwap(source(row.file, row.before)), `${row.file} differs from its predecessor only in the fixture prefixes`);
    assert.doesNotMatch(text, /clued_(?:bnd|ses)_/, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.every(role => Object.hasOwn(role, 'definition')), true, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  for (const row of B7_LABEL_SOURCES) {
    const text = readDisk(row.file), predecessor = source(row.file, row.before);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    assert.equal(source(row.file, row.after), text, row.file);
    assert.equal(text, b7LabelSwap(predecessor), `${row.file} differs from its predecessor only in the runs-on label`);
    assert.notEqual(text, predecessor, row.file); assert.doesNotMatch(text, /^\s*runs-on: .*\bclued\b/m, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.equal(roles.every(role => Object.hasOwn(role, 'definition')), row.ordinary, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren 改名 B5-T2: each later Source recompiles with the locked parser; strip it first. B7 moved each on disk to its
  // whimwren-label Source (stripped above), so this one is read from the registry.
  for (const row of B5_T2_SOURCES) {
    const text = source(row.file, row.after);
    assert.equal(workflowBlob(text), row.after, row.file); assert.equal(sha256Hex(text), row.sha256, row.file);
    const picked = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob === row.after);
    assert.equal(picked.length, 1, row.file);
    const roles = rolesBefore.workflows[row.file].sources[row.after];
    assert.deepEqual(roles.map(role => [role.job_id, role.definition_sha256]), row.roles, row.file);
    assert.deepEqual(compileRegisteredWorkflow(text, { primary_ids: row.roles.map(([job]) => job), parseYaml, accepted_roles: roles }), picked[0], row.file);
    profileBefore.workflows[row.file].accepted_sources = profileBefore.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    delete rolesBefore.workflows[row.file].sources[row.after];
  }
  // Whimwren rename B4-3: G4 and the two handover workflows are registered under their new file names (G4 with one more
  // successor), and the native617 dispatch pending Source lists the new handover names. Pin each to disk, then project the
  // catalogue back to the B4-2 generation the blocks below describe.
  {
    const W = '.github/workflows/';
    const MAP = [['clued-g4-database.yml', 'whimwren-g4-database.yml'], ['clued-handover-disposable-idle.yml', 'whimwren-handover-disposable-idle.yml'],
      ['clued-handover-external-qualification.yml', 'whimwren-handover-external-qualification.yml']];
    const G4_NEW = W + 'whimwren-g4-database.yml', G4_SUCCESSOR = '5ad17c4bb093d9b1e2431af73e2dbcb0ee874401';
    // B5-T2 moved the file on disk to a later Source (stripped above); its predecessor is this registered Source.
    assert.equal(workflowBlob(source(G4_NEW, G4_SUCCESSOR)), G4_SUCCESSOR);
    assert.equal(profileBefore.workflows[G4_NEW].accepted_sources.filter(x => x.workflow_blob === G4_SUCCESSOR).length, 1);
    profileBefore.workflows[G4_NEW].accepted_sources = profileBefore.workflows[G4_NEW].accepted_sources.filter(x => x.workflow_blob !== G4_SUCCESSOR);
    assert.equal(Object.hasOwn(rolesBefore.workflows[G4_NEW].sources, G4_SUCCESSOR), true);
    delete rolesBefore.workflows[G4_NEW].sources[G4_SUCCESSOR];
    for (const [oldName, newName] of MAP) for (const catalogue of [profileBefore, rolesBefore]) {
      assert.equal(Object.hasOwn(catalogue.workflows, W + oldName), false, oldName);
      catalogue.workflows[W + oldName] = catalogue.workflows[W + newName]; delete catalogue.workflows[W + newName];
      for (const entry of catalogue.native617_pending_sources) if (entry.file === W + newName) entry.file = W + oldName;
    }
    const DISPATCH = W + 'whimwren-native617-admission-dispatch.yml';
    const [entry] = profileBefore.native617_pending_sources.filter(x => x.file === DISPATCH);
    const [roleEntry] = rolesBefore.native617_pending_sources.filter(x => x.file === DISPATCH);
    // Whimwren rename B4 environment switch: the dispatch runs in whimwren-admission and reads the token under its
    // WHIMWREN_ADMISSION_ name. Pin those bytes to disk, then project the pending Source back to the B4-3 bytes below.
    {
      const SWITCH_BLOB = 'e680fa39e49324f6ba3b3a66347e596ff9f786b6';
      const SWITCH_SHA = 'be79147d0e97840313cf68c0802c24eb19d3d1b312968004838df4b5dd3cc40a';
      const SWITCH_ADMIT = '537f1d9eeda8e9f0dc969054df504ad97bf98eba9019e616bab129d9e52f9a9c';
      const B43_BLOB = '31402660be7284870384fa1ee95999b51c6d8219';
      const B43_SHA = '643a79e1658f03eaaada364a98012b9acabecf86aeb0e0d4e1f7281f63098a5e';
      const B43_ADMIT = '9cfb9fb59855803c42ba4f554be031265e86425eadc1d2ecdbda74fb1e5c2467';
      assert.equal(workflowBlob(preB7(DISPATCH)), SWITCH_BLOB);
      assert.equal(entry.workflow_blob, SWITCH_BLOB); assert.equal(roleEntry.workflow_blob, SWITCH_BLOB);
      assert.equal(workflowBlob(entry.source_yaml), SWITCH_BLOB); assert.equal(sha256Hex(entry.source_yaml), SWITCH_SHA);
      assert.equal(entry.source_sha256, SWITCH_SHA);
      let b43 = entry.source_yaml;
      for (const [oldText, newText] of [['`clued-admission` environment', '`whimwren-admission` environment'],
        ['    environment: clued-admission\n', '    environment: whimwren-admission\n'],
        ['secrets.CLUED_ADMISSION_CLUED_TOKEN', 'secrets.WHIMWREN_ADMISSION_CLUED_TOKEN']]) {
        assert.equal(b43.split(newText).length, 2, newText);
        b43 = b43.replace(newText, oldText);
      }
      assert.equal(workflowBlob(b43), B43_BLOB); assert.equal(sha256Hex(b43), B43_SHA);
      const [role] = roleEntry.roles.filter(r => r.job_id === 'admit');
      assert.equal(role.definition_sha256, SWITCH_ADMIT);
      for (const def of [entry.workflow_definition.jobs.admit, role.definition]) {
        assert.equal(def.environment, 'whimwren-admission'); def.environment = 'clued-admission';
        const [step] = def.steps.filter(x => x.env?.CLUED_CONTEXT_READ_TOKEN);
        assert.equal(step.env.CLUED_CONTEXT_READ_TOKEN, '${{ secrets.WHIMWREN_ADMISSION_CLUED_TOKEN }}');
        step.env.CLUED_CONTEXT_READ_TOKEN = '${{ secrets.CLUED_ADMISSION_CLUED_TOKEN }}';
      }
      assert.equal(roleDefinitionDigest(role.definition), B43_ADMIT);
      role.definition_sha256 = B43_ADMIT;
      Object.assign(entry, { workflow_blob: B43_BLOB, source_sha256: B43_SHA, source_yaml: b43 });
      roleEntry.workflow_blob = B43_BLOB;
    }
    const CURRENT_BLOB = '31402660be7284870384fa1ee95999b51c6d8219';
    const CURRENT_SHA = '643a79e1658f03eaaada364a98012b9acabecf86aeb0e0d4e1f7281f63098a5e';
    const B42_BLOB = '3ee9720e3816841fc595a3d7977125515d383bf2';
    const B42_SHA = '72144bda60b3701dfaa3bd66591ff79e9308f94661a127a504b6369af46bee48';
    assert.equal(entry.workflow_blob, CURRENT_BLOB); assert.equal(roleEntry.workflow_blob, CURRENT_BLOB);
    assert.equal(workflowBlob(entry.source_yaml), CURRENT_BLOB); assert.equal(sha256Hex(entry.source_yaml), CURRENT_SHA);
    assert.equal(entry.source_sha256, CURRENT_SHA);
    let prior = entry.source_yaml;
    for (const [oldName, newName] of MAP.slice(1)) {
      assert.equal(prior.split(`          - ${newName}\n`).length, 2, newName);
      prior = prior.replace(`          - ${newName}\n`, `          - ${oldName}\n`);
    }
    assert.equal(workflowBlob(prior), B42_BLOB); assert.equal(sha256Hex(prior), B42_SHA);
    const input = entry.workflow_definition.on.workflow_dispatch.inputs.workflow;
    const options = input.options.map(name => MAP.find(([, n]) => n === name)?.[0] ?? name);
    assert.deepEqual(options, ['clued-handover-external-qualification.yml', 'clued-handover-disposable-idle.yml']);
    Object.assign(entry, { workflow_blob: B42_BLOB, source_sha256: B42_SHA, source_yaml: prior });
    input.options = options;
    roleEntry.workflow_blob = B42_BLOB;
  }
  // Whimwren rename B4-1: node22 is registered under its new file name with one more successor, and G4 with one more
  // successor. Project both back to the generation this test describes: drop each successor (its bytes pinned on disk first)
  // and give node22 its old key again, so the retired entries restore as before.
  const NODE22_OLD = '.github/workflows/clued-cloud-node22-install.yml', NODE22_NEW = '.github/workflows/whimwren-cloud-node22-install.yml';
  for (const [file, blob] of [[NODE22_NEW, 'aaf6b01ade58d3235a744447350376772057b008'],
    ['.github/workflows/clued-g4-database.yml', '12f2966fb15c4bd02227447526362d278428e3b0']]) {
    assert.equal(profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob === blob).length, 1, file);
    // B5-T2 moved node22 on disk to a later Source (stripped above); this one is its registered predecessor.
    if (file === NODE22_NEW) assert.equal(workflowBlob(source(file, blob)), blob, file);
    profileBefore.workflows[file].accepted_sources = profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob !== blob);
    assert.equal(Object.hasOwn(rolesBefore.workflows[file].sources, blob), true, file);
    delete rolesBefore.workflows[file].sources[blob];
  }
  profileBefore.workflows[NODE22_OLD] = profileBefore.workflows[NODE22_NEW]; delete profileBefore.workflows[NODE22_NEW];
  rolesBefore.workflows[NODE22_OLD] = rolesBefore.workflows[NODE22_NEW]; delete rolesBefore.workflows[NODE22_NEW];
  // Whimwren rename B4-2: the native617 admission dispatch pending Source is registered under its new file name, name
  // line and blobs. Pin the current entry to disk first, then project it back to this generation's name and bytes.
  {
    const OLD_FILE = '.github/workflows/clued-native617-admission-dispatch.yml';
    const NEW_FILE = '.github/workflows/whimwren-native617-admission-dispatch.yml';
    const OLD_NAME = 'clued-native617-admission-dispatch', NEW_NAME = 'whimwren-native617-admission-dispatch';
    const OLD_BLOB = 'b3bac281913f30e0a30ad2adba28e1c9e822e5a5', NEW_BLOB = '3ee9720e3816841fc595a3d7977125515d383bf2';
    const OLD_SHA = '03528c7c651114476d596e16944643108743681024bc32a54760f8ad93dbe460';
    const NEW_SHA = '72144bda60b3701dfaa3bd66591ff79e9308f94661a127a504b6369af46bee48';
    const pending = profileBefore.native617_pending_sources.filter(x => x.file === NEW_FILE);
    const roles = rolesBefore.native617_pending_sources.filter(x => x.file === NEW_FILE);
    assert.equal(pending.length, 1); assert.equal(roles.length, 1);
    const [entry] = pending, [roleEntry] = roles;
    // Disk now carries the B4-3 bytes; the B4-3 block above pinned them and projected this entry back to NEW_BLOB.
    assert.equal(entry.workflow_blob, NEW_BLOB); assert.equal(roleEntry.workflow_blob, NEW_BLOB);
    assert.equal(workflowBlob(entry.source_yaml), NEW_BLOB); assert.equal(sha256Hex(entry.source_yaml), NEW_SHA);
    assert.equal(entry.source_sha256, NEW_SHA); assert.equal(entry.workflow_definition.name, NEW_NAME);
    assert.equal(entry.source_yaml.split('\n')[0], `name: ${NEW_NAME}`);
    const prior = entry.source_yaml.replace(`name: ${NEW_NAME}\n`, `name: ${OLD_NAME}\n`);
    assert.notEqual(prior, entry.source_yaml);
    assert.equal(workflowBlob(prior), OLD_BLOB); assert.equal(sha256Hex(prior), OLD_SHA);
    Object.assign(entry, { file: OLD_FILE, workflow_blob: OLD_BLOB, source_sha256: OLD_SHA, source_yaml: prior,
      workflow_definition: { ...entry.workflow_definition, name: OLD_NAME } });
    roleEntry.file = OLD_FILE; roleEntry.workflow_blob = OLD_BLOB;
  }
  // The ten workflows deleted after this generation are restored from the last catalogue that registered them, and the two
  // required-tests workflows (deleted by task b89cb5ae with 丁′) from their last PR-era catalogue.
  const RETIRED = restoreRetiredEntries(profileBefore, rolesBefore);
  assert.equal(RETIRED.length, 10, RETIRED.join(', '));
  for (const file of RETIRED) assert.equal(fs.existsSync(new URL(file, ROOT)), false, file);
  const h=registeredWorkflowSource(profileBefore,HISTORY_732.file,HISTORY_732.candidate_blob);
  assert.equal(h.passed,true);
  assert.equal(h.profile.source_sha256,HISTORY_732.candidate_sha256);
  assert.deepEqual(rolesBefore.workflows[HISTORY_732.file].sources[HISTORY_732.candidate_blob].map(({job_id,definition_sha256})=>({job_id,definition_sha256})),HISTORY_732.roles);
  profileBefore.workflows[HISTORY_732.file].accepted_sources=profileBefore.workflows[HISTORY_732.file].accepted_sources.filter(x=>x.workflow_blob!==HISTORY_732.candidate_blob);
  delete rolesBefore.workflows[HISTORY_732.file].sources[HISTORY_732.candidate_blob];
  for (const row of SOURCES) {
    const records = profileBefore.workflows[row.file].accepted_sources;
    assert.equal(records.filter(x => x.workflow_blob === row.after).length, 1);
    profileBefore.workflows[row.file].accepted_sources = records.filter(x => x.workflow_blob !== row.after);
    assert.equal(Object.hasOwn(rolesBefore.workflows[row.file].sources, row.after), true);
    delete rolesBefore.workflows[row.file].sources[row.after];
    const active = readDisk(row.file);
    const current=row.file===HISTORY_732.file?{after:HISTORY_732.candidate_blob,sha256:HISTORY_732.candidate_sha256}:row;
    assert.equal(workflowBlob(active), current.after, 'the candidate switches only to an exact preregistered Source');
    assert.equal(sha256Hex(active), current.sha256);
    assert.equal(active, source(row.file, current.after));
    assert.equal(active,row.file===HISTORY_732.file?fs.readFileSync(new URL('work/actions-hosted-migration/independent-ci-v1/test/fixtures/scan-start-prereg/gitleaks-732.yml',ROOT),'utf8'):fixture(row).toString('utf8'));
  }
  // The separately frozen compound candidate is additive to this earlier
  // scan-start generation. Verify its exact identity before comparing the
  // unchanged predecessor catalogue; disk /3 is decoded above, never repinned.
  assert.equal(profileBefore.workflows[REQUIRED_TESTS_SOURCE.file].workflow_blob, REQUIRED_TESTS_SOURCE.workflow_blob);
  assert.deepEqual(rolesBefore.workflows[REQUIRED_TESTS_SOURCE.file].sources[REQUIRED_TESTS_SOURCE.workflow_blob]
    .map(role => [role.job_id, role.definition_sha256]), REQUIRED_TESTS_SOURCE.primary_ids
    .map(id => [id, REQUIRED_TESTS_SOURCE.role_sha256[id]]));
  delete profileBefore.workflows[REQUIRED_TESTS_SOURCE.file];
  delete rolesBefore.workflows[REQUIRED_TESTS_SOURCE.file];
  // Resident ADR 0032 step 2: the Windows side of the required tests is registered after this generation, additive too
  // The current Source exports the trusted base from the local candidate object store (Task 04f9b91b).
  const WINDOWS = '.github/workflows/clued-required-tests-windows.yml';
  // 丁′ (Decision 3ba39ac0): the live file runs on main and train pushes only and is no registrable Source; its last Source is the
  // PR-era one restored above.
  const WINDOWS_BLOB = profileBefore.workflows[WINDOWS].workflow_blob;
  assert.equal(WINDOWS_BLOB, PR_ERA_REQUIRED_TESTS[WINDOWS]);
  assert.deepEqual(rolesBefore.workflows[WINDOWS].sources[WINDOWS_BLOB].map(role => [role.job_id, role.definition_sha256]),
    [['ci-suites-windows', '33451d0e5e3cc561d4b33ac2530087efe60b3e4f8f2c2db7382ce42d2a46b195']]);
  delete profileBefore.workflows[WINDOWS];
  delete rolesBefore.workflows[WINDOWS];
  // #988: the Node 22 install managed-cache Source is registered after this generation; strip it like the other later successors.
  const NODE22 = NODE22_OLD, NODE22_BLOB = '30e783feb7ab54a578b5ed3b692fa664e00207d1';
  assert.equal(profileBefore.workflows[NODE22].accepted_sources.filter(x => x.workflow_blob === NODE22_BLOB).length, 1);
  profileBefore.workflows[NODE22].accepted_sources = profileBefore.workflows[NODE22].accepted_sources.filter(x => x.workflow_blob !== NODE22_BLOB);
  assert.equal(Object.hasOwn(rolesBefore.workflows[NODE22].sources, NODE22_BLOB), true);
  delete rolesBefore.workflows[NODE22].sources[NODE22_BLOB];
  // #1217 R2b: three gated workflows lost their main push trigger; each new byte form is a later additive Source and is
  // the workflow on disk. Strip it like the other later successors.
  for (const [file, blob] of [[NODE22_OLD, 'a07a290c763654a7aaa749a1c2088d484afc4eed'],
    ['.github/workflows/design-refs.yml', '0d5575fdabf9f2e811b893d6a09eb4b36d2e7600'],
    ['.github/workflows/model-program-m2-scoped-consumer.yml', 'da6c77d5758f8f3e7a124fc3ab667fceebe235f8']]) {
    assert.equal(profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob === blob).length, 1, file);
    // B7 moved design-refs and the m2 scoped consumer on disk to their whimwren-label Sources (stripped above).
    if (file !== NODE22_OLD) assert.equal(workflowBlob(source(file, blob)), blob, file);
    profileBefore.workflows[file].accepted_sources = profileBefore.workflows[file].accepted_sources.filter(x => x.workflow_blob !== blob);
    assert.equal(Object.hasOwn(rolesBefore.workflows[file].sources, blob), true, file);
    delete rolesBefore.workflows[file].sources[blob];
  }
  // #1620 (task f79929d9) added two comment lines to the disposable-idle pending Source in place; that is a registration
  // after this generation. Bind the current entry to the exact bytes on disk, then restore its prior bytes for history.
  {
    const file = '.github/workflows/clued-handover-disposable-idle.yml';
    const NOW = { blob: 'ade9f16435b6426bad9d9752d5c92ef5bc3fc930',
      sha256: '5029ad99f0bcdd6ae06c76bd6b6c61149a765b2d445408a93f50a9a98c5659e5' };
    const PRIOR = { blob: '97c39730ce75f2ea2427c9fa3845f9df32e998f8',
      sha256: '133554a025b122737198289925920b31992191a96a5321242d3c78cf119acf66' };
    const NOTE = '# A PR that edits this file has its first attempt refused by the runner hook (hosted admission\n' +
      "# lands after the hook reads); the hosted train's hostedGateRerun re-runs it once admitted.\n";
    const pending = profileBefore.native617_pending_sources.filter(x => x.file === file);
    const roles = rolesBefore.native617_pending_sources.filter(x => x.file === file);
    assert.equal(pending.length, 1); assert.equal(roles.length, 1);
    // B4-3 renamed the file on disk; its bytes are unchanged (the B4-3 block above re-keyed this entry back).
    const [entry] = pending, active = preB7('.github/workflows/whimwren-handover-disposable-idle.yml');
    assert.equal(entry.workflow_blob, NOW.blob); assert.equal(roles[0].workflow_blob, NOW.blob);
    assert.equal(workflowBlob(active), NOW.blob); assert.equal(sha256Hex(active), NOW.sha256);
    assert.equal(entry.source_sha256, NOW.sha256); assert.equal(entry.source_yaml, active);
    const at = entry.source_yaml.indexOf('\n') + 1;
    assert.equal(entry.source_yaml.slice(at, at + NOTE.length), NOTE);
    const prior = entry.source_yaml.slice(0, at) + entry.source_yaml.slice(at + NOTE.length);
    assert.equal(workflowBlob(prior), PRIOR.blob); assert.equal(sha256Hex(prior), PRIOR.sha256);
    Object.assign(entry, { workflow_blob: PRIOR.blob, source_sha256: PRIOR.sha256, source_yaml: prior });
    roles[0].workflow_blob = PRIOR.blob;
  }
  // A preregisters this exact later successor without consuming its YAML.
  // Authenticate its full Source and unchanged roles before projecting history.
  // Verify the later automation route's exact bytes and both complete roles,
  // then remove only that addition from this older historical projection.
  {
    // The report-skip G4 successor is a later addition than this historical projection: drop it, bytes pinned first.
    const g4 = '.github/workflows/clued-g4-database.yml', skip = '31bfb891fef5b407b8914b8d12f844d9541a3ac4';
    assert.equal(profileBefore.workflows[g4].accepted_sources.filter(x => x.workflow_blob === skip).length, 1);
    assert.equal(rolesBefore.workflows[g4].sources[skip].length, 2);
    profileBefore.workflows[g4].accepted_sources = profileBefore.workflows[g4].accepted_sources.filter(x => x.workflow_blob !== skip);
    delete rolesBefore.workflows[g4].sources[skip];
    // The one-shot-slot DOCKER_HOST G4 successor is one more later Source: drop it, bytes pinned first.
    const slot = '167d55d8f1881126e4b91b9fd667af0c7c12eb76';
    assert.equal(profileBefore.workflows[g4].accepted_sources.filter(x => x.workflow_blob === slot).length, 1);
    assert.equal(rolesBefore.workflows[g4].sources[slot].length, 2);
    profileBefore.workflows[g4].accepted_sources = profileBefore.workflows[g4].accepted_sources.filter(x => x.workflow_blob !== slot);
    delete rolesBefore.workflows[g4].sources[slot];
    // The same step wiring in information-flow-e2e.yml is one more later Source: drop it, bytes pinned first.
    const ife2e = '.github/workflows/information-flow-e2e.yml', ifeSkip = '36d6741c86cf7f1e1658a201d900ed747bf1af94';
    assert.equal(profileBefore.workflows[ife2e].accepted_sources.filter(x => x.workflow_blob === ifeSkip).length, 1);
    assert.equal(rolesBefore.workflows[ife2e].sources[ifeSkip].length, 2);
    profileBefore.workflows[ife2e].accepted_sources = profileBefore.workflows[ife2e].accepted_sources.filter(x => x.workflow_blob !== ifeSkip);
    delete rolesBefore.workflows[ife2e].sources[ifeSkip];
    // 489152fa B8-H: the public-mcp-protocol readiness probe on the renamed continuity path is one more later Source.
    const pmp = '.github/workflows/public-mcp-protocol.yml', pmpProbe = '4bd82cc6a3862ef6def637b9210cd4759fd8846b';
    assert.equal(profileBefore.workflows[pmp].accepted_sources.filter(x => x.workflow_blob === pmpProbe).length, 1);
    assert.equal(rolesBefore.workflows[pmp].sources[pmpProbe].length, 2);
    profileBefore.workflows[pmp].accepted_sources = profileBefore.workflows[pmp].accepted_sources.filter(x => x.workflow_blob !== pmpProbe);
    delete rolesBefore.workflows[pmp].sources[pmpProbe];
  }
  stripRegisteredG4NodeSuccessor(profileBefore, rolesBefore);
  stripRegisteredG4AutomationSuccessor(profileBefore, rolesBefore);
  stripRegisteredG4Successor(profileBefore, rolesBefore);
  // Both catalogues carried the schema names from before the Whimwren rename.
  profileBefore.schema = 'clued.gated-proof-profiles/2';
  rolesBefore.schema = 'clued.gated-proof-role-specs/2';
  assert.equal(roleDefinitionDigest(profileBefore), 'ee9f3a94a83bb9dbfa0b02c5c7d2c9daaa7c48019bf98302a9f48877c7130c87');
  assert.equal(roleDefinitionDigest(rolesBefore), 'b884d1473b6aa27a124019f8e4a836a9e861fe7b8b96a970bdd8188d755bf75b');
  const admission = fs.readFileSync(new URL('./whimwren-work-admission.mjs', import.meta.url), 'utf8');
  const anchor = 'const BOOTSTRAP_ORDINARY_SOURCES=Object.freeze(';
  const start = admission.indexOf(anchor) + anchor.length, end = admission.indexOf(']);', start);
  const descriptors = JSON.parse(admission.slice(start, end + 1));
  assert.equal(descriptors.length, 44);
  assert.equal(roleDefinitionDigest(descriptors.slice(0, 13)), 'fd91deb730baa43753ecd06acf169f030ea8be747de65613f3da8d774012b95b');
  assert.deepEqual(descriptors.slice(13,15), SOURCES.map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: GATE_SHA, roles: [{ job_id: row.job, definition_sha256: row.role }],
  })));
  assert.deepEqual(descriptors[15],HISTORY_732);
  // 9f140413: the IFE2E report-skip bytes follow their registered predecessor 312e1ef4 (not the pre-registered 7b098eb7).
  assert.deepEqual(descriptors[16], {
    file: ".github/workflows/information-flow-e2e.yml",
    predecessor_blob: "312e1ef4d963ccf5be13ee9db57b30cdaef6cf99",
    candidate_blob: "36d6741c86cf7f1e1658a201d900ed747bf1af94",
    candidate_sha256: "fe0d58ce35ff948aca28ddcec6b47fe676323f1e2805941b665086549bfe24c3",
    gate_sha256: "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    roles: [
      { job_id: "e2e-trusted-self-hosted", definition_sha256: "fbc5be6f77fd0f3d2b68a528485a5a2f71644b2117fafe0a8f55d34b68569fe0" },
      { job_id: "e2e-untrusted-hosted", definition_sha256: "9953c379eaf83bb1ca9d5b194c04b2f095b2ac8b3883ab7455cd39af0c02d8c2" },
    ],
  });
  // 489152fa B8-H: the public-mcp-protocol readiness probe on /.well-known/whimwren-continuity follows the installed cdd4a4a1.
  assert.deepEqual(descriptors[17], {
    file: ".github/workflows/public-mcp-protocol.yml",
    predecessor_blob: "cdd4a4a1e55c3e59b933b8617fdd9c44310f2078",
    candidate_blob: "4bd82cc6a3862ef6def637b9210cd4759fd8846b",
    candidate_sha256: "974f04c2718189f7cef884e3ba514435b249b167602eadeb8af610aa971c44e2",
    gate_sha256: "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    roles: [
      { job_id: "trusted-self-hosted", definition_sha256: "65f4276b32728fc42226d3a4ff3dfb672407443c7fd2c892522d9b7870896fc5" },
      { job_id: "untrusted-hosted", definition_sha256: "37fae787eccda268563ffccef8c8b46ecf1cf722780836365304be21ebc3d195" },
    ],
  });
  // Whimwren 改名 B5-T2: the three ordinary-CI workflows that resolve the cloud app directory follow their installed bytes.
  assert.deepEqual(descriptors.slice(18, 21), B5_T2_SOURCES.filter(row => row.ordinary).map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  // Whimwren 改名 B7: the three ordinary-CI workflows follow their installed bytes with the whimwren label;
  // the frozen gate is the registered one with the same label swap.
  assert.deepEqual(descriptors.slice(21, 24), B7_LABEL_SOURCES.filter(row => row.ordinary).map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: B7_LABEL_GATE_SHA,
    roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  // Whimwren 改名 B7 第 3 步（预登记）：gitleaks / trivy 的 scan-start 钉住值换新版，各跟在已装的前一版后面，门不变。
  assert.deepEqual(descriptors.slice(24, 26), B7_STEP3_SCAN_START.rows.map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: GATE_SHA, roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  // Whimwren 改名 B7（收尾）：IFE2E 的 tested-tree 改名版跟在 B7 标签那一版后面，门不变。
  assert.deepEqual(descriptors[26], { file: B7_TAIL_IFE2E.file, predecessor_blob: B7_TAIL_IFE2E.before,
    candidate_blob: B7_TAIL_IFE2E.after, candidate_sha256: B7_TAIL_IFE2E.sha256, gate_sha256: B7_TAIL_IFE2E.gate,
    roles: B7_TAIL_IFE2E.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })) });
  // Whimwren 改名 B4（预登记）：gitleaks / trivy / IFE2E 的作业变量改名版各跟在已装的前一版后面；gitleaks / trivy 的冻结门是改名版。
  assert.deepEqual(descriptors.slice(27, 30), B4_ENV_SOURCES.filter(row => row.ordinary).map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: row.gate, roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  for (const row of B4_ENV_SOURCES.filter(row => row.ordinary)) {
    const gate = text => sha256Hex(workflowJobs(text).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(source(row.file, row.before)), row.file === B7_TAIL_IFE2E.file ? B7_TAIL_IFE2E.gate : GATE_SHA, row.file);
    assert.equal(gate(source(row.file, row.after)), row.gate, row.file);
  }
  // Whimwren 改名 B8-J：两个 public-mcp 工作流的令牌前缀改名版，各跟在已装的前一版后面，门不变。
  assert.deepEqual(descriptors.slice(30, 32), B8J_FIXTURE_PREFIX.map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: B7_LABEL_GATE_SHA, roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  for (const row of B8J_FIXTURE_PREFIX) {
    const gate = text => sha256Hex(workflowJobs(text).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(source(row.file, row.before)), B7_LABEL_GATE_SHA, row.file);
    assert.equal(gate(source(row.file, row.after)), B7_LABEL_GATE_SHA, row.file);
  }
  // Whimwren 改名 B4（预登记安全改名）：五个普通 CI 工作流的安全改名版各跟在已装的前一版后面，门作业换成新路径的评估器（gate_after）。
  assert.deepEqual(descriptors.slice(32, 37), B4_SAFE_RENAME.filter(row => row.ordinary).map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: row.gate_after, roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  // Whimwren 改名 B4（第三轮预登记）：gitleaks、public-mcp-protocol、trivy 的下一版各跟在 PR-2 装上的那一版后面，门不变。
  assert.deepEqual(descriptors.slice(37, 40), B4_R3.rows.filter(row => row.ordinary).map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: row.gate, roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  // Whimwren 改名 B4（第四轮预登记）：同三个工作流只认新名的下一版，各跟在第三轮装上的那一版后面。
  assert.deepEqual(descriptors.slice(40, 43), B4_R4.rows.filter(row => row.ordinary).map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: row.gate_after, roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  assert.deepEqual(descriptors.slice(43), TRIVY_GRACE.rows.map(row => ({
    file: row.file, predecessor_blob: row.before, candidate_blob: row.after, candidate_sha256: row.sha256,
    gate_sha256: row.gate_after, roles: row.roles.map(([job_id, definition_sha256]) => ({ job_id, definition_sha256 })),
  })));
  for (const row of B7_STEP3_SCAN_START.rows) {
    const gate = text => sha256Hex(workflowJobs(text).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(source(row.file, row.before)), GATE_SHA, row.file);
    assert.equal(gate(source(row.file, row.after)), GATE_SHA, row.file);
  }
  for (const row of B7_LABEL_SOURCES.filter(row => row.ordinary)) {
    const gate = text => sha256Hex(workflowJobs(text).find(job => job.name === 'admission-gate').lines.join('\n'));
    assert.equal(gate(source(row.file, row.before)), 'd6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9', row.file);
    assert.equal(gate(source(row.file, row.after)), B7_LABEL_GATE_SHA, row.file);
  }
});

test('the G4 automation projection refuses missing, duplicate, altered Source or FullRole', () => {
  const file = '.github/workflows/whimwren-g4-database.yml', blob = '9d81933776a2646bdf0ff77f6ee2621cda551ec2';
  for (const mutate of [
    (p, r) => { p.workflows[file].accepted_sources = p.workflows[file].accepted_sources.filter(x => x.workflow_blob !== blob); },
    (p, r) => { p.workflows[file].accepted_sources.push(structuredClone(p.workflows[file].accepted_sources.find(x => x.workflow_blob === blob))); },
    (p, r) => { p.workflows[file].accepted_sources.find(x => x.workflow_blob === blob).source_yaml += '\n'; },
    (p, r) => { p.workflows[file].accepted_sources.find(x => x.workflow_blob === blob).routes[0].self_hosted = false; },
    (p, r) => { delete r.workflows[file].sources[blob]; },
    (p, r) => { r.workflows[file].sources[blob][0].definition_sha256 = '0'.repeat(64); },
    (p, r) => { r.workflows[file].sources[blob][0].definition = { permissions: { contents: 'write' } }; },
    (p, r) => { r.workflows[file].sources[blob].push(structuredClone(r.workflows[file].sources[blob][0])); },
  ]) {
    const p = structuredClone(profiles), r = structuredClone(roleSpecs);
    mutate(p, r);
    assert.throws(() => stripRegisteredG4AutomationSuccessor(p, r));
  }
});

test('the later G4 projection refuses missing, duplicate, altered Source or FullRole', () => {
  const file = '.github/workflows/whimwren-g4-database.yml', blob = 'd7876890a4df616fddae675c4d66737a70eb7045';
  for (const mutate of [
    (p, r) => { p.workflows[file].accepted_sources = p.workflows[file].accepted_sources.filter(x => x.workflow_blob !== blob); },
    (p, r) => { p.workflows[file].accepted_sources.push(structuredClone(p.workflows[file].accepted_sources.find(x => x.workflow_blob === blob))); },
    (p, r) => { p.workflows[file].accepted_sources.find(x => x.workflow_blob === blob).source_yaml += '\n'; },
    (p, r) => { delete r.workflows[file].sources[blob]; },
    (p, r) => { r.workflows[file].sources[blob][0].definition_sha256 = '0'.repeat(64); },
  ]) {
    const p = structuredClone(profiles), r = structuredClone(roleSpecs);
    mutate(p, r);
    assert.throws(() => stripRegisteredG4Successor(p, r));
  }
});

test('the existing condition parser stays byte-identical and refuses PR-first, OR and always bypasses', () => {
  assert.equal(sha256Hex(gateConditionHolds.toString().replaceAll('\r\n', '\n')),
    'ef0108bde378363a14088d02756bc4eb001acb38973285daff78077f7c832a43');
  const gate = "needs.admission-gate.outputs.admitted == 'true'";
  assert.equal(gateConditionHolds(`${gate} && (github.event_name == 'pull_request' && (true))`), true);
  for (const condition of [
    `github.event_name == 'pull_request' && ${gate} && (true)`,
    `${gate} || (true)`, `${gate} && (true) || always()`, `${gate} && ((true) || (false)) || (true)`,
    'always()', null,
  ]) assert.equal(gateConditionHolds(condition), false, String(condition));
});

for (const row of SOURCES) {
  test(`${row.file}: exact LF Git bytes recompile with locked parser and full independent role`, () => {
    const bytes = fixture(row), text = bytes.toString('utf8');
    assert.ok(Buffer.from(text).equals(bytes)); assert.ok(!text.includes('\r'));
    assert.equal(workflowBlob(text), row.after); assert.equal(sha256Hex(text), row.sha256);
    const value = parseYaml(text), roles = rolesForSource(roleSpecs, row.file, row.after);
    assert.deepEqual(roles, [{ job_id: row.job, definition_sha256: row.role, definition: value.jobs[row.job] }]);
    assert.equal(roleDefinitionDigest(value.jobs[row.job]), row.role);
    const compiled = compileRegisteredWorkflow(text, { primary_ids: [row.job], parseYaml, accepted_roles: roles });
    assert.deepEqual(compiled, registeredWorkflowSource(profiles, row.file, row.after).profile);
    assert.deepEqual(compiled.routes.map(x => [x.name, x.self_hosted]), [[row.name, false]]);
    assert.equal(Object.keys(compiled.routes[0].required_steps)[0], 'Acquire one-time scan permission');
    assert.equal(Object.keys(compiled.routes[0].required_steps).at(-1), 'Emit relay identity');
    assert.equal(sha256Hex(workflowJobs(text).find(x => x.name === 'admission-gate').lines.join('\n')), GATE_SHA);
    assert.deepEqual(gateFindings(text, text), []);
  });

  test(`${row.file}: exact predecessor and self-pair pass without execution/host qualification authority`, async () => {
    const text = fixture(row).toString('utf8');
    for (const base of [source(row.file, row.before), text]) {
      const result = check(row, base, text);
      assert.equal(result.passed, true, result.reason);
      assert.equal(result.registeredBootstrapOrdinaryTransition, false);
      assert.equal(result.execution_authority, false);
      assert.equal(result.host_qualification, 'separate_required');
      assert.deepEqual(await findings(row, text, base), { gate: [], owner: [] });
    }
  });

  test(`${row.file}: skipped generation, rollback, unknown bytes, renamed/added identity stay refused`, () => {
    const text = fixture(row).toString('utf8');
    assert.equal(check(row, source(row.file, row.skipped)).passed, false);
    assert.equal(check(row, text, source(row.file, row.before)).passed, false);
    assert.equal(check(row, undefined, text + '# unknown source\n').passed, false);
    assert.equal(check(row, undefined, text.replace('--mode gate', '--mode required')).passed, false);
    for (const file of [
      { filename: row.file, status: 'added' },
      { filename: row.file, status: 'modified', previous_filename: '.github/workflows/unrelated.yml' },
    ]) assert.equal(check(row, undefined, text, { file }).passed, false);
  });

  test(`${row.file}: missing/ambiguous profile or changed FullRole is never inherited`, () => {
    const missing = structuredClone(profiles);
    missing.workflows[row.file].accepted_sources = missing.workflows[row.file].accepted_sources.filter(x => x.workflow_blob !== row.after);
    assert.equal(check(row, undefined, undefined, { profiles: missing }).passed, false);
    const duplicate = structuredClone(profiles);
    duplicate.workflows[row.file].accepted_sources.push(structuredClone(registeredWorkflowSource(profiles, row.file, row.after).profile));
    assert.equal(check(row, undefined, undefined, { profiles: duplicate }).passed, false);
    for (const edit of [
      specs => { delete specs.workflows[row.file].sources[row.after]; },
      specs => { specs.workflows[row.file].sources[row.after][0].definition.steps.push({ run: 'echo changed-role' }); },
      specs => { const role = specs.workflows[row.file].sources[row.after][0]; role.definition.steps.push({ run: 'echo forged-role' }); role.definition_sha256 = roleDefinitionDigest(role.definition); },
    ]) { const specs = structuredClone(roleSpecs); edit(specs); assert.equal(check(row, undefined, undefined, { roleSpecs: specs }).passed, false); }
    assert.equal(check(row, undefined, undefined, { profiles: null }).passed, false);
    assert.equal(check(row, undefined, undefined, { roleSpecs: null }).passed, false);
  });

  test(`${row.file}: caller catalogue cannot authorize a third source or change the fixed transition`, async () => {
    const text = fixture(row).toString('utf8') + '# syntactically valid but not pre-registered\n';
    const value = parseYaml(text), roles = [{ job_id: row.job, definition_sha256: roleDefinitionDigest(value.jobs[row.job]), definition: value.jobs[row.job] }];
    const fake = compileRegisteredWorkflow(text, { primary_ids: [row.job], parseYaml, accepted_roles: roles });
    const forgedProfiles = structuredClone(profiles), forgedRoles = structuredClone(roleSpecs);
    forgedProfiles.workflows[row.file].accepted_sources.push(fake);
    forgedRoles.workflows[row.file].sources[fake.workflow_blob] = roles;
    assert.equal(registeredWorkflowSource(forgedProfiles, row.file, fake.workflow_blob).passed, true);
    assert.equal(check(row, undefined, text, { profiles: forgedProfiles, roleSpecs: forgedRoles }).passed, false);
    const result = await findings(row, text, undefined, { profiles: forgedProfiles, roleSpecs: forgedRoles });
    assert.ok(result.gate.includes(`workflow_gate:${row.file}:bootstrap_ordinary_Source_not_registered`));
  });

  test(`${row.file}: the actual gate still rejects a missing admission dependency/condition`, () => {
    const text = fixture(row).toString('utf8');
    for (const [before, after] of [
      ['    needs: admission-gate\n', ''],
      ["needs.admission-gate.outputs.admitted == 'true' &&", 'always() &&'],
    ]) {
      const changed = text.replace(before, after);
      assert.notEqual(changed, text); assert.ok(gateFindings(changed, text).length > 0);
      assert.equal(check(row, undefined, changed).passed, false);
    }
  });
}
