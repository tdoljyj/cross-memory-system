// 节点安装事实接线（任务 25282558 第 2 块“接线补完”）：Broker 每轮观测后用已装 node 跑 collectFleetFacts、原子写
// <resident>\state\fleet-facts.json；伴随进程经 companion-main 的 readFleetFacts 端口读它、随心跳带 fleet_facts。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { companionHeartbeat } from '../src/companion-main.mjs';
import { FLEET_FACTS_COLLECTOR_VERSION, FLEET_FACTS_CONTRACT, FLEET_FACTS_FILE, readFleetFacts } from '../src/fleet-facts.mjs';
import { brokerFixture, tempDir } from '../rollout/fleet/test/fleet-fixtures.mjs';
import { tempRoot } from './helpers.mjs';

const exec = promisify(execFile);
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const BROKER_SOURCE = fileURLToPath(new URL('../windows/SwapBroker.cs', import.meta.url));
const NODE = '0a1b2c3d-0000-4000-8000-0000000000aa';
const TOKEN = 'clued_hbt_FixtureHeartbeatToken0123456789abcdefghijkl';
const SECTIONS = ['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded', 'upgrade', 'ownership', 'install',
  'keptRoots', 'progress', 'readNode'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const windows = { skip: process.platform !== 'win32' };

// 已装节点的最小形状：resident 根下 config\resident-installed-manifest.json 列出入口（和可选的生命周期脚本），
// resident\<清单摘要>\ 下是同一份 src\；install\ 有回执；journal\ 有 operation.json。
async function installedNode(t, { entry, lifecycle } = {}) {
  const ci = await tempDir(t, 'facts-wire');
  const root = path.join(ci, 'resident'), journal = path.join(ci, 'journal'), probeTemp = path.join(ci, 'probe-temp');
  for (const dir of ['config', 'install', 'state']) await fs.mkdir(path.join(root, dir), { recursive: true });
  await fs.mkdir(journal, { recursive: true });
  await fs.mkdir(probeTemp, { recursive: true });
  await fs.writeFile(path.join(root, 'install', 'install-receipt.json'), JSON.stringify({ node: { nodeId: NODE } }));
  await fs.writeFile(path.join(journal, 'operation.json'), JSON.stringify({ stage: 'fixture' }));
  const entryBytes = entry ?? await fs.readFile(path.join(SRC, 'fleet-facts.mjs'));
  const files = [{ bytes: entryBytes.length, path: 'src/fleet-facts.mjs', sha256: sha(entryBytes) }];
  if (lifecycle) files.push({ bytes: lifecycle.length, path: 'rollout/fleet/package-lifecycle.ps1', sha256: sha(lifecycle) });
  const manifest = JSON.stringify({ contract: 'clued.independent-ci.resident-installed-manifest/1', files });
  await fs.writeFile(path.join(root, 'config', 'resident-installed-manifest.json'), manifest);
  const installed = path.join(root, 'resident', sha(Buffer.from(manifest, 'utf8')));
  await fs.cp(SRC, path.join(installed, 'src'), { recursive: true });
  await fs.writeFile(path.join(installed, 'src', 'fleet-facts.mjs'), entryBytes);
  if (lifecycle) {
    await fs.mkdir(path.join(installed, 'rollout', 'fleet'), { recursive: true });
    await fs.writeFile(path.join(installed, 'rollout', 'fleet', 'package-lifecycle.ps1'), lifecycle);
  }
  return { ci, root, journal, probeTemp, installed };
}

async function brokerRound(t, node, mode) {
  const broker = await brokerFixture(t);
  const { stdout } = await exec(broker, ['--fleet-facts-fixture', node.root, process.execPath, node.journal, node.probeTemp, mode],
    { windowsHide: true });
  t.diagnostic(stdout.trim());
  return JSON.parse(stdout);
}
const factsFile = node => path.join(node.root, ...FLEET_FACTS_FILE.split('/'));
// 伴随进程的读法（readFleetFacts），“此刻”取文件自带的采集时刻：只核契约和形状，不读真钟。
async function written(node) {
  const observedAt = JSON.parse(await fs.readFile(factsFile(node), 'utf8')).observedAt;
  return readFleetFacts({ root: node.root, now: Date.parse(observedAt) });
}

test('Broker 一轮：用已装 node 跑 collectFleetFacts，原子写 state\\fleet-facts.json，伴随进程读得到', windows, async t => {
  const node = await installedNode(t);
  const round = await brokerRound(t, node, 'once');
  assert.equal(round.started, true, '这一轮起了采集');
  const facts = await written(node);
  assert.ok(facts, 'state\\fleet-facts.json 合契约，伴随进程的读法读得出');
  assert.equal(facts.contract, FLEET_FACTS_CONTRACT);
  assert.equal(facts.collectorVersion, FLEET_FACTS_COLLECTOR_VERSION);
  assert.equal(facts.nodeId, NODE, '文件事实照采：回执里的节点');
  assert.equal(facts.progress.exists, true, 'operation.json 从 Broker 给的 journal 目录读');
  assert.deepEqual(facts.install.files.map(f => f.name), ['install-receipt.json']);
  // 清单里还没有 package-lifecycle.ps1（随包等 d81efffe）：探针各节只记码，不挡文件事实。
  assert.equal(facts.hive.code, 'PROBE_FAILED:LIFECYCLE_NOT_INSTALLED');
  assert.deepEqual(await fs.readdir(path.join(node.root, 'state')), ['fleet-facts.json'], '只留最终文件，没有 .tmp');
});

test('Broker 一轮：清单列了生命周期脚本就点源它跑探针（清空环境下 PowerShell 照常起）', windows, async t => {
  // 什么函数也不定义的替身：探针本身跑起来，各节记“找不到命令”一类的码，而不是 PROBE_FAILED。
  const lifecycle = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 替身：不定义任何 Fleet 函数\n', 'utf8')]);
  const node = await installedNode(t, { lifecycle });
  const round = await brokerRound(t, node, 'once');
  assert.equal(round.started, true);
  const facts = await written(node);
  assert.ok(facts);
  t.diagnostic(JSON.stringify(Object.fromEntries(['inventory', 'hive', 'hiveLoaded'].map(k => [k, facts[k].code]))));
  for (const key of ['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded']) {
    assert.equal(facts[key].ok, false, `${key} 记失败`);
    assert.doesNotMatch(String(facts[key].code), /^PROBE_(FAILED|MISSING)/, `${key} 的码来自探针本身：${facts[key].code}`);
  }
});

test('Broker 采集失败只是这一轮不写：入口与清单不符时不起子进程、不抛、旧文件原样', windows, async t => {
  const node = await installedNode(t);
  await fs.writeFile(path.join(node.installed, 'src', 'fleet-facts.mjs'), '// 被改过的入口\n');
  await fs.writeFile(factsFile(node), 'OLD');
  const round = await brokerRound(t, node, 'once');
  assert.equal(round.started, false);
  assert.equal(round.threw, false, '失败不外抛，不挡 Broker 别的职责');
  assert.equal(await fs.readFile(factsFile(node), 'utf8'), 'OLD');
});

test('Broker 采集子进程失败或输出不合契约都不写', windows, async t => {
  for (const [name, body] of [['exit', 'process.exit(3);\n'],
    ['contract', 'export async function collectFleetFacts() { return { contract: "other/1" }; }\nexport function powershellProbe() { return async () => ({}); }\n']]) {
    const node = await installedNode(t, { entry: Buffer.from(body) });
    await fs.writeFile(factsFile(node), 'OLD');
    const round = await brokerRound(t, node, 'once');
    assert.equal(round.started, true, name);
    assert.equal(await fs.readFile(factsFile(node), 'utf8'), 'OLD', `${name}：不写`);
  }
});

test('Broker 下一轮结束上一轮还没完的采集，轮次节拍就是时限，不另起循环', windows, async t => {
  const hang = Buffer.from('setInterval(() => {}, 1000);\nexport async function collectFleetFacts() { await new Promise(() => {}); }\n' +
    'export function powershellProbe() { return async () => ({}); }\n');
  const node = await installedNode(t, { entry: hang });
  const round = await brokerRound(t, node, 'twice');
  assert.equal(round.started, true);
  assert.equal(round.previousEnded, true, '第二轮起来时第一轮的子进程被结束，回收线程随即退出');
  assert.deepEqual(await fs.readdir(path.join(node.root, 'state')), [], '被结束的那轮不写');
});

test('Broker 观测线程每轮调用采集：已装 runtime\\node.exe、生命周期日志目录、系统临时目录，失败不出线程', async () => {
  const source = await fs.readFile(BROKER_SOURCE, 'utf8');
  const loop = source.slice(source.indexOf('protected override void OnStart'), source.indexOf('protected override void OnStop'));
  assert.match(loop, /FleetFacts\.Start\(root,Path\.Combine\(root,"runtime","node\.exe"\),Path\.GetDirectoryName\(FleetPull\.LifecycleJournal\),/,
    'OnStart 的观测循环里每轮起一次采集');
  assert.ok(loop.indexOf('FleetFacts.Start(') < loop.indexOf('stopped.WaitOne(TimeSpan.FromMinutes(10))'), '在每轮等待之前');
});

test('companion-main：CompanionHeartbeat 的 readFleetFacts 端口读 resident 根下的 state\\fleet-facts.json，心跳带 fleet_facts', async t => {
  const root = await tempRoot(t);
  let now = Date.parse('2026-12-10T12:00:00Z');
  const facts = { contract: FLEET_FACTS_CONTRACT, collectorVersion: FLEET_FACTS_COLLECTOR_VERSION,
    observedAt: new Date(now - 60_000).toISOString(), nodeId: NODE, ...Object.fromEntries(SECTIONS.map(k => [k, { ok: true, code: null }])) };
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  await fs.writeFile(path.join(root, 'state', 'fleet-facts.json'), JSON.stringify(facts));
  await fs.mkdir(path.join(root, 'secrets', 'heartbeat'), { recursive: true });
  await fs.writeFile(path.join(root, 'secrets', 'heartbeat', 'ci-node-heartbeat.token'), `${TOKEN}\r\n`);
  const bodies = [];
  const hb = companionHeartbeat({ root, nodeName: 'node-b', ghExe: 'gh', repo: 'r/r', run: async () => ({ code: 0 }), clock: () => now,
    store: { data: { notified: {} }, save: async () => {} },
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return { status: 200, text: async () => '{"status":"ok"}' }; },
    readJson: async () => ({ supabaseUrl: 'https://abc123.supabase.co', publishableKey: 'sb_publishable_x1', scope: 'project:0a1b2c3d-0000-4000-8000-0000000000bb' }) });
  assert.equal(typeof hb.readFleetFacts, 'function', 'companion-main 接上 readFleetFacts 端口');
  assert.deepEqual(await hb.readFleetFacts({ now }), facts);
  await hb.step();
  const sent = bodies.map(b => b.p_input ?? b).find(b => b && b.fleet_facts);
  assert.deepEqual(sent?.fleet_facts, facts, '心跳实发带上 Broker 写的事实');
  now += 20 * 60_000;
  assert.equal(await hb.readFleetFacts({ now }), null, '过了 15 分钟新鲜窗口就不带');
});
