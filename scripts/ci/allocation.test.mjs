// 算力分配（任务 0365176c，规划 PLAN-targeted-balanced-allocation-20261130 第 2 节、第 6 节第 3 步②⑤）：
// placement 只查表；作业级判断与选机都是纯函数，夹具里的节点一律用假名，源码里不许出现任何登记节点的名字。
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// 模块在用例里加载：修前它不存在，各条用例各自红。
const allocation = () => import('./allocation.mjs');

// 丁′（PLAN-cicd-endstate-v3-20261130 1.4、2.2）：服务端不再有“模式”，落点只跟仓库可见性走。五类作业（发布照旧，不在表里）。
const JOB_KINDS = ['admission', 'trainBeat', 'boarding', 'required', 'targeted'];
const TABLE = {
  public: { admission: 'hosted', trainBeat: 'hosted', boarding: 'hosted', required: 'hosted', targeted: 'hosted' },
  private: { admission: 'hosted', trainBeat: 'hosted', boarding: 'node', required: 'node', targeted: 'node' },
};
const cellOf = (placed, job) => (job === 'targeted' ? placed.targeted.overflow : placed[job]);

test('丁′①placement：公开/私有 × 五类作业逐格；私有无在线节点 runner 时只有重套件落托管兜底；源码里搜不到 mode', async () => {
  const { placement, JOBS } = await allocation();
  assert.deepEqual([...JOBS], JOB_KINDS);
  for (const visibility of ['public', 'private']) {
    for (const nodeRunnersOnline of [true, false]) {
      const placed = placement({ visibility, nodeRunnersOnline });
      assert.deepEqual(Object.keys(placed).sort(), [...JOB_KINDS].sort(), visibility);
      for (const job of JOB_KINDS) {
        const want = visibility === 'private' && job === 'required' && !nodeRunnersOnline ? 'hosted' : TABLE[visibility][job];
        assert.equal(cellOf(placed, job), want, `${visibility}/节点在线=${nodeRunnersOnline}/${job}`);
      }
    }
  }
  for (const visibility of [undefined, null, '']) assert.equal(placement({ visibility }).required, 'hosted', `读不到按公开：${visibility}`);
  assert.equal(placement({ visibility: 'internal' }).required, 'node', '不是公开就不上托管机');
  // 定向测试那一格照旧：公开且托管有排队或未接时不溢出，私有只去节点 runner。
  assert.equal(placement({ visibility: 'public', hostedQueued: true }).targeted.overflow, null);
  assert.equal(placement({ visibility: 'private', hostedRefused: true }).targeted.overflow, 'node');
  const source = readFileSync(path.join(ROOT, 'scripts/ci/allocation.mjs'), 'utf8');
  assert.doesNotMatch(source, /\bmodes?\b|direct|hosted-train|node-train/i, 'allocation.mjs 里不再有模式');
  assert.doesNotMatch(source, /^import |process\.|readFileSync|fetch\(/m, 'allocation.mjs 只查表，不读任何东西');
});

// 提交 C（PLAN-s6v3-ding-followup-20261130 第 2 条①，替换丁′④）：place 不再联网读 runner 列表，落点只看可见性与引用。
// 私有：clued-train/staging 与 main → 三组节点标签；clued-train/staging-hosted（列车一拍判定“没有在线节点”后推的引用）→ 三组托管标签。
test('提交C①place：私有 staging → 三组节点标签且不读网络；staging-hosted 且名单内推送者 → 三组托管、run=true；名单外 → run=false', async (t) => {
  const { placeOutputs, main } = await import('./clued-place.mjs');
  const { REQUIRED_RUNS_ON } = await allocation();
  const node = ['linux', 'linux_docker', 'windows'].map((group) => [...REQUIRED_RUNS_ON[group].node]);
  const hosted = ['linux', 'linux_docker', 'windows'].map((group) => REQUIRED_RUNS_ON[group].hosted);
  const groups = (out) => [JSON.parse(out.linux), JSON.parse(out.linux_docker), JSON.parse(out.windows)];
  const bot = 'clued-admission[bot]';
  const push = (ref, actor, visibility) => placeOutputs({ event: 'push', ref, actor, visibility });
  const staging = push('refs/heads/clued-train/staging', bot, 'private');
  assert.equal(staging.run, true);
  assert.deepEqual(groups(staging), node, '私有 staging：三组节点标签');
  assert.deepEqual(groups(push('refs/heads/main', 'someone', 'private')), node, '私有 main 推送：节点标签');
  const fallback = push('refs/heads/clued-train/staging-hosted', bot, 'private');
  assert.equal(fallback.run, true, '名单内推送者推 staging-hosted 真跑');
  assert.deepEqual(groups(fallback), hosted, '私有 staging-hosted：三组托管标签');
  for (const actor of ['clued-ci-checks-turing-20261018[bot]', bot]) {
    assert.equal(push('refs/heads/clued-train/staging-hosted', actor, 'private').run, true, actor);
  }
  assert.equal(push('refs/heads/clued-train/staging-hosted', 'someone', 'private').run, false, '名单外推送者不跑');
  assert.equal(push('refs/heads/clued-train/staging-other', bot, 'private').run, false, '别的引用不跑');
  assert.deepEqual(groups(push('refs/heads/clued-train/staging', bot, 'public')), hosted, '公开一律托管');
  assert.deepEqual(groups(push('refs/heads/main', 'someone', undefined)), hosted, '可见性读不到按公开');
  assert.equal(placeOutputs({ event: 'pull_request', ref: 'refs/pull/9/merge', actor: 'o', visibility: 'public' }).run, false);
  // 入口：私有 staging 推送跑一遍 main，fetch 替身（参数与全局）一次都不被调用。
  const dir = mkdtempSync(path.join(tmpdir(), 'clued-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventPath = path.join(dir, 'event.json');
  const outputPath = path.join(dir, 'output');
  writeFileSync(eventPath, JSON.stringify({ repository: { visibility: 'private', default_branch: 'main' } }));
  writeFileSync(outputPath, '');
  let fetched = 0;
  const stub = async () => { fetched += 1; return new Response('{}', { status: 200 }); };
  const realFetch = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    await main({ GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/clued-train/staging',
      GITHUB_ACTOR: bot, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'test-only', CLUED_RUNNERS_READ_TOKEN: 'test-only' }, stub);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetched, 0, 'place 不再联网读 runner 列表（这里没有 GITHUB_SHA，复用判定不读）');
  const written = Object.fromEntries(readFileSync(outputPath, 'utf8').trim().split('\n').map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  assert.equal(written.run, 'true');
  assert.deepEqual([JSON.parse(written.linux), JSON.parse(written.linux_docker), JSON.parse(written.windows)], node);
  const source = readFileSync(path.join(ROOT, 'scripts/ci/clued-place.mjs'), 'utf8');
  assert.doesNotMatch(source, /readRunners|CLUED_RUNNERS_READ_TOKEN|actions\/runners/, 'place 源码里不再有读 runner 的代码');
});

// 提交 C（PLAN-s6v3-ding-followup-20261130 第 2 条②、第 3 条做法 1）：place 公开落托管 slim、私有落节点 Linux 池（Windows 那份同样），
// 列车一拍推的 clued-train/staging-hosted 也落托管；YAML 里那组节点标签逐字等于 REQUIRED_RUNS_ON.linux.node。place 不再读 runner，
// 工作流里没有 CI_HEALTH_GITHUB_TOKEN；place 的权限加 actions: read（C2 读暂存运行用）。
test('丁′②重套件两份工作流：没有 pull_request、workflow_dispatch 触发，没有 admission-gate；只由 main 与两个暂存引用推送触发，首个作业 place 按可见性与引用落点', async () => {
  const { workflowJobs, workflowTriggers } = await import('./clued-work-admission.mjs');
  const { REQUIRED_RUNS_ON } = await allocation();
  // Whimwren 改名 B7-1c-a：暂存分支读侧新旧都认（旧 clued-train/* 与新 whimwren-train/* 都触发、都落托管），写侧不动。
  const placeRoute = "    runs-on: ${{ (github.event.repository.visibility == 'public' || github.ref == 'refs/heads/clued-train/staging-hosted'"
    + " || github.ref == 'refs/heads/whimwren-train/staging-hosted')"
    + ` && 'ubuntu-slim' || fromJSON('${JSON.stringify(REQUIRED_RUNS_ON.linux.node)}') }}`;
  assert.equal(placeRoute, "    runs-on: ${{ (github.event.repository.visibility == 'public' || github.ref == 'refs/heads/clued-train/staging-hosted'"
    + " || github.ref == 'refs/heads/whimwren-train/staging-hosted')"
    + " && 'ubuntu-slim' || fromJSON('[\"self-hosted\",\"Linux\",\"X64\",\"clued\",\"pool-general\",\"trust-internal\"]') }}");
  for (const file of ['whimwren-required-tests.yml', 'whimwren-required-tests-windows.yml']) {
    const text = readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8').replace(/\r\n/g, '\n');
    const triggers = workflowTriggers(text);
    assert.doesNotMatch(triggers, /pull_request|workflow_dispatch|schedule|workflow_run/, `${file}：开一个 PR，它的 head 上不跑重套件`);
    assert.equal(triggers, 'on:\n  push:\n    branches: [main, clued-train/staging, clued-train/staging-hosted, whimwren-train/staging, whimwren-train/staging-hosted]', file);
    // 并发组：旧前缀照旧 startsWith，新前缀显式枚举两个值——不写 startsWith(refs/heads/whimwren-train/)，否则
    // whimwren-train/staging.tmp 也进并发组，与 ci-required-selection.test.mjs 的口径冲突。
    assert.ok(text.includes("  group: ${{ github.workflow }}-${{ ((startsWith(github.ref, 'refs/heads/clued-train/')"
      + " || github.ref == 'refs/heads/whimwren-train/staging' || github.ref == 'refs/heads/whimwren-train/staging-hosted')"
      + " && github.sha) || github.ref }}\n"), `${file}：四个暂存引用都按 S 提交分并发组（新前缀显式枚举两个值）`);
    assert.doesNotMatch(text, /startsWith\(github\.ref, 'refs\/heads\/whimwren-train\/'\)/, `${file}：新前缀不写前缀匹配`);
    assert.doesNotMatch(text, /CI_HEALTH_GITHUB_TOKEN|CLUED_RUNNERS_READ_TOKEN/, `${file}：place 不再读 runner，不带这个 secret`);
    const jobs = workflowJobs(text);
    assert.ok(!jobs.some((job) => job.name === 'admission-gate'), `${file}：不再有等节点准入的门作业`);
    assert.equal(jobs[0].name, 'place', `${file}：首个作业是 place`);
    assert.ok(jobs[0].lines.includes(placeRoute), `${file}：place 公开在托管 slim、私有在节点 Linux 池`);
    const permissions = jobs[0].lines.slice(jobs[0].lines.indexOf('    permissions:') + 1);
    assert.deepEqual(permissions.slice(0, permissions.findIndex((line) => !line.startsWith('      '))),
      ['      contents: read', '      actions: read'], `${file}：place 能读 Actions 运行`);
    for (const job of jobs.slice(1)) {
      const runsOn = job.lines.find((line) => line.startsWith('    runs-on:'));
      const verdict = /^(.+)-verdict$/.exec(job.name);
      if (verdict) {
        // 缺陷 216：汇总作业等 place 和它那一个重作业，place 说跑就跑（分片红了也要出结论），走 place 选的 Linux 路。
        assert.ok(job.lines.includes(`    needs: [place, ${verdict[1]}]`), `${file}/${job.name} needs place and ${verdict[1]}`);
        assert.ok(jobs.some((other) => other.name === verdict[1]), `${file}/${job.name}：${verdict[1]} 在同一文件`);
        assert.ok(job.lines.includes("    if: always() && (needs.place.outputs.run == 'true' || needs.place.outputs.reuse == 'true')"), `${file}/${job.name}`);
        assert.equal(runsOn, '    runs-on: ${{ fromJSON(needs.place.outputs.linux) }}', `${file}/${job.name}`);
        continue;
      }
      assert.ok(job.lines.includes('    needs: place'), `${file}/${job.name} needs place`);
      assert.match(runsOn, /^    runs-on: \$\{\{ fromJSON\(needs\.place\.outputs\.(linux|linux_docker|windows)\) \}\}$/, `${file}/${job.name}`);
      assert.ok(job.lines.includes("    if: needs.place.outputs.run == 'true'"), `${file}/${job.name}：只在 place 判定该跑时跑`);
    }
  }
});

// 缺陷 216：暂存 push 上每棵树只跑一套必需测试：触发块写了 clued-train/staging 的只许是这两份工作流（别的工作流再加上即红），
// 四个必需名都由同文件里的 <id>-verdict 汇总作业产出，每一片的终态都接到汇总作业。
test('缺陷 216 暂存上每个必需名只由 clued-required-tests* 的汇总作业产出一次', async () => {
  const { workflowJobs } = await import('./clued-work-admission.mjs');
  const dir = path.join(ROOT, '.github/workflows');
  const onStaging = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).filter((f) => {
    const text = readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
    const on = /^on:\n([\s\S]*?)(?=^\S)/m.exec(text)?.[1] ?? '';
    return /^  push:\n(?:    .*\n)*?    branches: .*clued-train\/staging\b/m.test(on);
  }).sort();
  assert.deepEqual(onStaging, ['whimwren-required-tests-windows.yml', 'whimwren-required-tests.yml']);
  const expected = { 'whimwren-required-tests.yml': { 'clued-cloud-tests': '[1,2]', 'ci-suites': '[1,2,3,4,5,6]', 'migration-verify': '[1,2,3,4,5,6,7]' },
    'whimwren-required-tests-windows.yml': { 'ci-suites-windows': '[1,2,3,4,5,6,7,8]' } };
  for (const [file, heavy] of Object.entries(expected)) {
    const text = readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
    const blocks = new Map(workflowJobs(text).map((job) => [job.name, job.lines.join('\n') + '\n']));
    const route = file.includes('windows') ? 'windows' : 'linux';
    for (const [id, shards] of Object.entries(heavy)) {
      const job = blocks.get(id), verdict = blocks.get(`${id}-verdict`);
      assert.ok(job && verdict, `${file} ${id}`);
      // B4-2：clued-cloud-tests 的检查名换成 whimwren-cloud-tests，作业 id 仍是 clued-cloud-tests（分片名与汇总作业 id 按 id 走）。
      // 临时豁免：Whimwren B8 删旧名后撤。
      const checkName = file === 'whimwren-required-tests.yml' && id === 'clued-cloud-tests' ? 'whimwren-cloud-tests' : id;
      assert.ok(job.includes(`    name: \${{ format('${id}-shard-{0}', matrix.shard) }}\n`), id);
      assert.ok(job.includes(`        shard: \${{ fromJSON(startsWith(needs.place.outputs.${route}, '[') && '[1]' || '${shards}') }}\n`), id);
      assert.ok(job.includes("    needs: place\n    if: needs.place.outputs.run == 'true'\n"), id);
      for (const n of JSON.parse(shards)) assert.ok(job.includes(`      terminal_${n}: \${{ steps.test_verdict.outputs.terminal_${n} }}\n`), `${id} ${n}`);
      assert.ok(job.includes('"terminal_${{ matrix.shard }}=') || job.includes('echo "terminal_${{ matrix.shard }}=$terminal"'), `${id}：每片写自己的终态`);
      assert.ok(verdict.includes(`    name: \${{ (needs.place.outputs.run == 'true' || needs.place.outputs.reuse == 'true') && '${checkName}' || '${checkName}-skipped' }}\n`
        + `    needs: [place, ${id}]\n    if: always() && (needs.place.outputs.run == 'true' || needs.place.outputs.reuse == 'true')\n`
        + '    runs-on: ${{ fromJSON(needs.place.outputs.linux) }}\n'), id);
      assert.ok(verdict.includes(`          RESULT: \${{ needs.${id}.result }}\n          REUSE: \${{ needs.place.outputs.reuse }}\n          REUSE_SOURCE: \${{ needs.place.outputs.reuse_source }}\n          TERMINAL: \${{ contains(needs.${id}.outputs.*, 'true') }}\n`), id);
      assert.ok(verdict.includes(`echo "::error title=Merge train test failure::${checkName} $GITHUB_SHA"`), id);
      assert.equal(verdict.split('      - name: Confirm merge train test failure\n').length - 1, 1, id);
    }
    // B4-2 删掉改名过渡期的新名镜像：除 place、重作业、汇总作业外没有别的作业（必需名不会从别处再出一次）。
    assert.deepEqual([...blocks.keys()].sort(),
      [...Object.keys(heavy), ...Object.keys(heavy).map((id) => `${id}-verdict`), 'place'].sort(), file);
  }
});

// F2（PLAN-train-fail-fast-20261203 第 3、5 节）：暂存批上分片一红，同一矩阵按 GitHub 默认值 fail-fast，失败组的汇总作业随即出带注解的
// 红并派发一拍列车；main 推送不 fail-fast（保留完整报告）。派发权限只给汇总作业：它不检出、不跑候选代码；分片作业跑候选代码，没有
// actions 权限。修前红：四个矩阵都写死 fail-fast: false，汇总作业 permissions: {}、没有派发步骤。
// 托管兜底（PLAN-train-hosted-fallback-20261205 2.3）：两份重套件工作流里凡是认暂存引用的条件，都是同一个两引用表达式。
// Whimwren 改名 B7-1c-a：认暂存引用的条件从两引用（clued-train/*）扩成四引用（加 whimwren-train/staging 与 staging-hosted）。
const STAGING_REFS = "(github.ref == 'refs/heads/clued-train/staging' || github.ref == 'refs/heads/clued-train/staging-hosted'"
  + " || github.ref == 'refs/heads/whimwren-train/staging' || github.ref == 'refs/heads/whimwren-train/staging-hosted')";
const STAGING_REFS_SHELL = '{ [ "$GITHUB_REF" = refs/heads/clued-train/staging ] || [ "$GITHUB_REF" = refs/heads/clued-train/staging-hosted ]'
  + ' || [ "$GITHUB_REF" = refs/heads/whimwren-train/staging ] || [ "$GITHUB_REF" = refs/heads/whimwren-train/staging-hosted ]; }';

test('托管兜底⑥工作流：两份重套件工作流里没有只认 clued-train/staging 一个引用的条件，fail-fast、确认终结红、叫醒一拍、终结红标注全是四引用表达式', () => {
  for (const file of ['whimwren-required-tests.yml', 'whimwren-required-tests-windows.yml']) {
    const text = readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8').replace(/\r\n/g, '\n');
    const single = text.split("github.ref == 'refs/heads/clued-train/staging'").length - 1;
    const both = text.split(STAGING_REFS).length - 1;
    assert.ok(both > 0, `${file}：有四引用表达式`);
    assert.equal(single, both, `${file}：每处认 staging 的表达式条件都同时认 staging-hosted 与两个新名`);
    const shellSingle = text.split('[ "$GITHUB_REF" = refs/heads/clued-train/staging ]').length - 1;
    const shellBoth = text.split(STAGING_REFS_SHELL).length - 1;
    assert.ok(shellBoth > 0, `${file}：终结红标注认四个暂存引用`);
    assert.equal(shellSingle, shellBoth, `${file}：每处认 staging 的 shell 条件都同时认 staging-hosted 与两个新名`);
    assert.doesNotMatch(text, /staging-hosted 不 fail-fast/, `${file}：注释不再说 staging-hosted 不 fail-fast`);
    // 旧的两引用表达式（以旧 staging-hosted 引用收尾）一处都不许留：否则有一处条件只认旧名。
    assert.ok(!text.includes("refs/heads/clued-train/staging-hosted')"), `${file}：没有只认旧两个引用的两引用表达式`);
    assert.ok(!text.includes('[ "$GITHUB_REF" = refs/heads/clued-train/staging-hosted ]; }'), `${file}：没有只认旧两个引用的 shell 两引用表达式`);
  }
});

test('F2 暂存批分片矩阵 fail-fast，汇总作业终结红时派发一拍列车；分片作业没有 actions 权限', async () => {
  const { workflowJobs } = await import('./clued-work-admission.mjs');
  const heavyJobs = { 'whimwren-required-tests.yml': ['clued-cloud-tests', 'ci-suites', 'migration-verify'],
    'whimwren-required-tests-windows.yml': ['ci-suites-windows'] };
  const onStagingTerminal = `\${{ failure() && steps.test_verdict.outputs.terminal == 'true' && github.event_name == 'push' && ${STAGING_REFS} }}`;
  // 一个键下面缩进更深的那几行（键所在行不算）。
  const blockOf = (lines, header) => {
    const at = lines.indexOf(header);
    assert.notEqual(at, -1, header);
    const indent = header.length - header.trimStart().length;
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((line) => line.trim() !== '' && line.length - line.trimStart().length <= indent);
    return rest.slice(0, end === -1 ? rest.length : end);
  };
  for (const [file, ids] of Object.entries(heavyJobs)) {
    const text = readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8').replace(/\r\n/g, '\n');
    const jobs = new Map(workflowJobs(text).map((job) => [job.name, job.lines]));
    assert.match(text, /^permissions:\n  contents: read\n\n/m, `${file}：工作流默认权限仍只有 contents: read`);
    for (const id of ids) {
      const shard = jobs.get(id), verdict = jobs.get(`${id}-verdict`);
      // 矩阵：两个暂存引用（staging、staging-hosted）上取 GitHub 的默认值 true，main 推送为 false。
      assert.deepEqual(blockOf(shard, '    strategy:').filter((line) => line.startsWith('      fail-fast:')),
        [`      fail-fast: \${{ ${STAGING_REFS} }}`], `${file}/${id}`);
      // 分片作业跑候选代码：没有 actions 权限。
      assert.deepEqual(blockOf(shard, '    permissions:'), ['      contents: read', '      pull-requests: read'], `${file}/${id}`);
      // 汇总作业：只有 actions: write，不检出、不用任何 action。
      assert.deepEqual(blockOf(verdict, '    permissions:'), ['      actions: write'], `${file}/${id}-verdict`);
      assert.ok(!verdict.some((line) => /^\s+(?:- )?uses:/.test(line)), `${file}/${id}-verdict：不检出、不跑仓库代码`);
      // 派发是最后一步，排在确认步骤之后，条件与确认步骤相同（暂存引用上的终结红）；出错只是不叫醒（十分钟定时拍兜底），不改结论。
      const names = verdict.filter((line) => line.startsWith('      - name: ')).map((line) => line.slice('      - name: '.length));
      assert.deepEqual(names, ['Every shard succeeded', 'Confirm merge train test failure', 'Wake the merge train'], `${file}/${id}-verdict`);
      const wake = verdict.slice(verdict.indexOf('      - name: Wake the merge train'));
      assert.equal(wake[1], `        if: ${onStagingTerminal}`, `${file}/${id}-verdict`);
      assert.ok(verdict.includes(`        if: ${onStagingTerminal}`) && verdict.filter((line) => line === `        if: ${onStagingTerminal}`).length === 2,
        `${file}/${id}-verdict：派发与确认步骤同一条件`);
      assert.ok(wake.includes('        continue-on-error: true'), `${file}/${id}-verdict`);
      assert.ok(wake.includes('          GH_TOKEN: ${{ github.token }}'), `${file}/${id}-verdict`);
      const run = wake.join('\n');
      assert.match(run, /--request POST/, `${file}/${id}-verdict`);
      assert.ok(run.includes('"$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/workflows/whimwren-train-hosted.yml/dispatches"'), `${file}/${id}-verdict`);
      assert.ok(run.includes(`--data '{"ref":"main"}'`), `${file}/${id}-verdict：拍的代码只从 main 来`);
    }
    assert.doesNotMatch(text, /fail-fast: false/, `${file}：没有写死不 fail-fast 的矩阵`);
    assert.equal(text.split('whimwren-train-hosted.yml/dispatches').length - 1, ids.length, `${file}：只有汇总作业派发`);
  }
});

// C2（任务 a4980576，PLAN-s6v3-ding-followup-20261130 第 3 节）：main 推送时 place 按同一提交在暂存引用上的运行判 run。
// 夹具是丁′ 形状的作业表（place 加各必需名字），GitHub 回复由下面的假 fetch 按 URL 给出，分支过滤照 GitHub 的语义执行。
const STAGING_FIXTURE = JSON.parse(readFileSync(path.join(ROOT, 'scripts/ci/fixtures/place-staging-run-ding.json'), 'utf8'));
const TRAIN_BOT = { login: 'clued-ci-checks-turing-20261018[bot]', type: 'Bot' };
const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
// stagingRun 改暂存那次运行（返回 null 即它不存在），jobs 改它的作业表；routes 可按读哪一步换回复。
function stagingGithub(workflow, { stagingRun = (run) => run, jobs = (list) => list, routes = {} } = {}) {
  const fixture = STAGING_FIXTURE;
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const base = `/repos/${fixture.repository}`;
    if (u.pathname === `${base}/actions/workflows/${workflow}/runs`) {
      if (routes.runs) return routes.runs();
      let runs = fixture.workflows[workflow].runs.workflow_runs
        .map((run) => (run.head_branch === 'main' ? run : stagingRun(structuredClone(run)))).filter(Boolean);
      for (const [key, field] of [['branch', 'head_branch'], ['event', 'event'], ['head_sha', 'head_sha']]) {
        if (u.searchParams.has(key)) runs = runs.filter((run) => run[field] === u.searchParams.get(key));
      }
      return reply(200, { total_count: runs.length, workflow_runs: runs });
    }
    if (/^\/repos\/[^/]+\/[^/]+\/commits\/[0-9a-f]{40}$/.test(u.pathname) && routes.commit) return routes.commit();
    if (/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/\d+\/attempts\/\d+\/jobs$/.test(u.pathname)) {
      if (routes.jobs) return routes.jobs();
      // B4-2：改名过渡期的新名镜像是历史运行的事，测试夹具不再补伪作业；照 fixture 原样回。
      return reply(200, jobs(structuredClone(fixture.workflows[workflow].jobs)));
    }
    return reply(404, {});
  };
  return { fetchImpl, calls };
}
// 跑 place 的入口：事件文件、输出文件都是真文件，日志从 console.log 收；返回输出的 run 与日志里的原因码。
async function runPlace(t, workflow, { ref = 'refs/heads/main', actor = 'clued-admission[bot]', ...github } = {}) {
  const { main } = await import('./clued-place.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'c2-place-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventPath = path.join(dir, 'event.json');
  const outputPath = path.join(dir, 'output');
  writeFileSync(eventPath, JSON.stringify({ repository: { visibility: 'public', default_branch: 'main' } }));
  writeFileSync(outputPath, '');
  const logs = [];
  t.mock.method(console, 'log', (...args) => { logs.push(args.join(' ')); });
  const { fetchImpl, calls } = stagingGithub(workflow, github);
  const repository = STAGING_FIXTURE.repository;
  await main({ GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, GITHUB_EVENT_NAME: 'push', GITHUB_REF: ref, GITHUB_ACTOR: actor,
    GITHUB_SHA: STAGING_FIXTURE.sha, GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_OWNER: repository.split('/')[0],
    GITHUB_TOKEN: 'fixture-token', GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/${workflow}@${ref}` }, fetchImpl);
  t.mock.restoreAll();
  const run = /^run=(.*)$/m.exec(readFileSync(outputPath, 'utf8'))?.[1];
  const reason = logs.map((line) => /按暂存运行判定：(\S+)/.exec(line)?.[1]).find(Boolean) ?? null;
  return { run, reason, calls };
}
// 历史夹具 scripts/ci/fixtures/place-staging-run-ding.json 的运行记录按当时的文件名（旧名）记；双认把旧名归一，
// 所以这里保留旧名只作夹具键用，不读盘。
const LINUX_WF = 'clued-required-tests.yml';
const WINDOWS_WF = 'clued-required-tests-windows.yml';

test('C2①②⑤ main 推送：同一提交在暂存引用上由列车名单里的 bot 跑过且必需名字都成功 → place 输出 run=false', async (t) => {
  for (const workflow of [LINUX_WF, WINDOWS_WF]) {
    const executor = await runPlace(t, workflow);
    assert.deepEqual([executor.run, executor.reason], ['false', 'staging_run_passed'], `①执行者 bot：${workflow}`);
    assert.ok(executor.calls.every((url) => !/[?&]branch=/.test(url)), '查运行列表不带分支过滤');
    const train = await runPlace(t, workflow, { stagingRun: (run) => ({ ...run, actor: TRAIN_BOT, triggering_actor: TRAIN_BOT }) });
    assert.deepEqual([train.run, train.reason], ['false', 'staging_run_passed'], `②列车 App 5368905 的 bot：${workflow}`);
    const hosted = await runPlace(t, workflow, { stagingRun: (run) => ({ ...run, head_branch: 'clued-train/staging-hosted' }) });
    assert.deepEqual([hosted.run, hosted.reason], ['false', 'staging_run_passed'], `⑤clued-train/staging-hosted 同样算：${workflow}`);
  }
  // place 与以后的分片等其余作业不看，只看必需名字。
  const extra = await runPlace(t, WINDOWS_WF, { jobs: (list) => ({ total_count: list.total_count + 1,
    jobs: [...list.jobs, { ...list.jobs[1], id: 1, name: 'ci-suites-windows-shard-2', conclusion: 'skipped' }] }) });
  assert.deepEqual([extra.run, extra.reason], ['false', 'staging_run_passed']);
});

test('C2③ 暂存运行有一个必需名字被跳过、失败、运行没结束或触发者不在名单 → run=true，原因码各不相同', async (t) => {
  const job = (list, name, change) => ({ ...list, jobs: list.jobs.map((j) => (j.name === name ? { ...j, ...change } : j)) });
  const cases = {
    // 被 place 跳过的作业，GitHub 记下的名字是没求值的整段表达式（真实记录见运行 46404988656），也可能就是 -skipped 名字。
    skippedExpression: { jobs: (list) => job(list, 'migration-verify', { name: "needs.place.outputs.run == 'true' && 'migration-verify' || 'migration-verify-skipped'", conclusion: 'skipped' }) },
    skippedName: { jobs: (list) => job(list, 'migration-verify', { name: 'migration-verify-skipped', conclusion: 'skipped' }) },
    failed: { stagingRun: (run) => ({ ...run, conclusion: 'failure' }), jobs: (list) => job(list, 'migration-verify', { conclusion: 'failure' }) },
    inFlight: { stagingRun: (run) => ({ ...run, status: 'in_progress', conclusion: null }), jobs: (list) => job(list, 'migration-verify', { status: 'in_progress', conclusion: null }) },
    actorNotListed: { stagingRun: (run) => ({ ...run, actor: { id: 41898282, login: 'github-actions[bot]', type: 'Bot' } }) },
    actorNotBot: { stagingRun: (run) => ({ ...run, actor: { ...run.actor, type: 'User' } }) },
    jobMissing: { jobs: (list) => ({ total_count: list.total_count - 1, jobs: list.jobs.filter((j) => j.name !== 'migration-verify') }) },
  };
  const want = { skippedExpression: 'staging_required_job_skipped', skippedName: 'staging_required_job_skipped', failed: 'staging_run_not_passed',
    inFlight: 'staging_run_in_flight', actorNotListed: 'staging_run_actor', actorNotBot: 'staging_run_actor', jobMissing: 'staging_required_jobs_not_passed' };
  for (const [name, github] of Object.entries(cases)) {
    const got = await runPlace(t, LINUX_WF, github);
    assert.deepEqual([got.run, got.reason], ['true', want[name]], name);
  }
  assert.equal(new Set(Object.values(want)).size, 5, '跳过、失败、没结束、触发者、缺名字各一个原因码');
  // 推 main 的不是仓库主人或列车名单里的 bot：不读，照跑。
  const stranger = await runPlace(t, LINUX_WF, { actor: 'someone' });
  assert.deepEqual([stranger.run, stranger.reason, stranger.calls.length], ['true', 'push_context_not_eligible', 0]);
});

test('C2④ 读运行列表超时、403 或读作业表失败 → run=true，place 照常写输出、不抛', async (t) => {
  const cases = {
    timeout: [{ routes: { runs: () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); } } }, 'github_request_threw@staging_runs'],
    forbidden: [{ routes: { runs: () => reply(403, { message: 'Resource not accessible by integration' }) } }, 'github_request_failed@staging_runs:403'],
    jobsForbidden: [{ routes: { jobs: () => reply(403, {}) } }, 'github_request_failed@staging_jobs:403'],
    garbled: [{ routes: { runs: () => reply(200, { total_count: 'x' }) } }, 'staging_run_listing_incomplete'],
  };
  for (const [name, [github, reason]] of Object.entries(cases)) {
    const got = await runPlace(t, WINDOWS_WF, github);
    assert.deepEqual([got.run, got.reason], ['true', reason], name);
  }
});

test('C2⑥ 合并提交（不在任何暂存引用上跑过）→ run=true；暂存推送本身不读、照名单判', async (t) => {
  for (const workflow of [LINUX_WF, WINDOWS_WF]) {
    const merged = await runPlace(t, workflow, { stagingRun: () => null });
    assert.deepEqual([merged.run, merged.reason], ['true', 'staging_run_missing'], workflow);
  }
  // 推到 main 以外的分支上的同一提交（比如 PR 分支）不算。
  const elsewhere = await runPlace(t, LINUX_WF, { stagingRun: (run) => ({ ...run, head_branch: 'claude/some-pr' }) });
  assert.deepEqual([elsewhere.run, elsewhere.reason], ['true', 'staging_run_missing']);
  const staging = await runPlace(t, LINUX_WF, { ref: 'refs/heads/clued-train/staging' });
  // K9：暂存推送也问同树复用；这里读不到暂存提交（假 fetch 回 404），照跑，原因码在 STAGING_REASONS 内。
  assert.deepEqual([staging.run, staging.reason, staging.calls.length], ['true', 'github_request_failed@staging_commit:404', 1]);
  const other = await runPlace(t, 'whimwren-targeted-tests.yml');
  assert.deepEqual([other.run, other.reason, other.calls.length], ['true', 'push_context_not_eligible', 0], '表外的工作流不判');
});

test('C2 原因码封闭：暂存判定里写出的每个码都在 STAGING_REASONS，词表里每个码都有用例照着它断言', async (t) => {
  const { STAGING_REASONS, STAGING_STEPS } = await import('./clued-tree-reuse.mjs');
  assert.ok(Object.isFrozen(STAGING_REASONS) && new Set(STAGING_REASONS).size === STAGING_REASONS.length);
  const text = readFileSync(path.join(ROOT, 'scripts/ci/clued-tree-reuse.mjs'), 'utf8');
  const section = text.slice(text.indexOf('const STAGING_BRANCHES'));
  const literal = [...section.matchAll(/\brequireStaging\((?:(?!requireStaging\()[\s\S])*?'([a-z_]+)'\);/g)].map((m) => m[1]);
  assert.equal(literal.length, [...section.matchAll(/\brequireStaging\(/g)].length, '每处 requireStaging 都写字面码');
  const written = new Set([...literal, ...[...section.matchAll(/stagingRefused\('([a-z_]+)'\)/g)].map((m) => m[1]),
    ...[...section.matchAll(/`([a-z_]+)@\$\{/g)].map((m) => m[1])]);
  for (const code of written) assert.ok(STAGING_REASONS.includes(code), `${code} 在 STAGING_REASONS 里`);
  for (const code of STAGING_REASONS) assert.ok(written.has(code), `${code} 还有地方写出`);
  // 上面几条用例没覆盖到的码在这里各断言一次。
  const cases = [
    [{ stagingRun: (run) => ({ ...run, path: '.github/workflows/other.yml' }) }, 'staging_run_identity'],
    // K9：暂存推送读到的提交没有树 → 照跑（树的复用另见 clued-tree-reuse.test.mjs）。
    [{ ref: 'refs/heads/clued-train/staging', routes: { commit: () => reply(200, {}) } }, 'staging_tree_unreadable'],
    [{ routes: { jobs: () => reply(200, { total_count: 9, jobs: [] }) } }, 'staging_job_listing_incomplete'],
    [{ routes: { runs: () => reply(200, null) } }, `unexpected_error@${STAGING_STEPS[0]}`],
  ];
  for (const [github, reason] of cases) {
    const got = await runPlace(t, LINUX_WF, github);
    assert.deepEqual([got.run, got.reason], ['true', reason], reason);
  }
  const testText = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const code of STAGING_REASONS) assert.match(testText, new RegExp(`['\`]${code}[@']`), `${code} 有用例断言`);
});

const LABELS = ['self-hosted', 'Windows', 'X64', 'clued', 'pool-general', 'trust-internal', 'cap-node24', 'cap-python312'];
const runner = (name, site, extra = {}) => ({ name, status: 'online', busy: false,
  labels: [...LABELS, `site-${site}`].map((label) => ({ name: label })), ...extra });
const queued = (labels, extra = {}) => ({ status: 'queued', runner_name: '', labels, ...extra });

test('作业级判断：托管排队只数托管作业；没被接走就结束才算托管未接；能落到目标 runner 的排队作业', async () => {
  const { hostedJobsQueued, neverPickedUp, jobsQueuedFor } = await allocation();
  const jobs = [queued(['ubuntu-24.04']), queued(LABELS), { status: 'in_progress', runner_name: 'GitHub Actions 2', labels: ['windows-2025'] }];
  assert.deepEqual(hostedJobsQueued(jobs), [jobs[0]], '自托管的排队作业和在跑的托管作业都不算');
  assert.deepEqual(hostedJobsQueued([]), []);
  assert.ok(neverPickedUp({ status: 'completed', conclusion: 'failure', runner_name: null, steps: [] }));
  assert.ok(neverPickedUp({ status: 'completed', conclusion: 'failure', runner_name: '' }));
  assert.ok(!neverPickedUp({ status: 'completed', conclusion: 'failure', runner_name: 'GitHub Actions 2', steps: [{ name: 'Set up job' }] }), '分到过 runner 的是测试自己红');
  assert.ok(!neverPickedUp({ status: 'completed', conclusion: 'skipped', runner_name: null, steps: [] }), 'if 不成立的作业是跳过');
  assert.ok(!neverPickedUp({ status: 'completed', conclusion: 'cancelled', runner_name: null, steps: [] }), '被撤的不是没接');
  assert.ok(!neverPickedUp({ status: 'queued', runner_name: null, steps: [] }));
  const own = [...LABELS, 'site-beta'];
  assert.deepEqual(jobsQueuedFor([queued(LABELS)], own).length, 1, '所要标签全部包含在目标 runner 标签里');
  assert.deepEqual(jobsQueuedFor([queued(LABELS.map((label) => label.toUpperCase()))], own).length, 1, '标签不分大小写');
  assert.deepEqual(jobsQueuedFor([queued([...LABELS, 'site-alpha'])], own), [], '指到别的节点的作业落不到它上面');
  assert.deepEqual(jobsQueuedFor([queued(['ubuntu-24.04'])], own), []);
  assert.deepEqual(jobsQueuedFor([{ status: 'in_progress', runner_name: 'x', labels: LABELS }], own), [], '已被接走的不算排队');
});

// 节点登记（node-profiles.json 的形状）：站点标签 site-<site> 与心跳工作流的 site_label、ci_health.py 取自这同一来源。
const host = (name, site, extra = {}) => ({ hostname: `host-${name}`, site, state: 'active', windows_runner: { name: `rn-${name}-win` }, ...extra });
const PROFILES = { hosts: [host('alpha', 'alpha'), host('beta', 'beta'), host('gamma', 'gamma')] };

test('⑤选机：只选别的节点上空闲的 runner，标签只认它所在主机在节点登记里的 site-<site>；换发起节点结果对称', async () => {
  const { spillRunner } = await allocation();
  const alpha = runner('rn-alpha-win', 'alpha');
  const beta = runner('rn-beta-win', 'beta');
  const pick = (options) => spillRunner({ runners: [alpha, beta], jobLabels: LABELS, queuedJobs: [], profiles: PROFILES, ...options });
  const fromAlpha = pick({ ownRunnerNames: ['rn-alpha-win'] });
  assert.deepEqual({ runner: fromAlpha.runner?.name, label: fromAlpha.label }, { runner: 'rn-beta-win', label: 'site-beta' });
  const fromBeta = pick({ ownRunnerNames: ['rn-beta-win'] });
  assert.deepEqual({ runner: fromBeta.runner?.name, label: fromBeta.label }, { runner: 'rn-alpha-win', label: 'site-alpha' }, '对称');
  assert.deepEqual(fromAlpha.labels, [...LABELS, 'site-beta'], '带回目标 runner 的全部标签，供让出判定用');

  const spill = (runners, options = {}) => spillRunner({ runners, ownRunnerNames: ['rn-alpha-win'], jobLabels: LABELS, queuedJobs: [], profiles: PROFILES, ...options });
  const onlyOwn = spill([alpha]);
  assert.equal(onlyOwn.runner, null, '只有发起节点自己的 runner 空闲：不派');
  assert.match(onlyOwn.reason, /没有别的节点/);
  for (const [why, other] of [['忙', { busy: true }], ['离线', { status: 'offline' }]]) {
    assert.equal(spill([alpha, runner('rn-beta-win', 'beta', other)]).runner, null, why);
  }
  const linux = { name: 'rn-beta-linux', status: 'online', busy: false, labels: ['self-hosted', 'Linux', 'X64', 'clued', 'site-beta'].map((name) => ({ name })) };
  assert.equal(spill([alpha, linux]).runner, null, '标签不含作业那一组的不是目标');

  const waiting = pick({ ownRunnerNames: ['rn-alpha-win'], queuedJobs: [queued(LABELS)] });
  assert.equal(waiting.runner, null, '有能落到目标 runner 的作业在排：不派');
  assert.match(waiting.reason, /在排/);
  const elsewhere = pick({ ownRunnerNames: ['rn-alpha-win'], queuedJobs: [queued([...LABELS, 'site-alpha'])] });
  assert.equal(elsewhere.runner?.name, 'rn-beta-win', '只能落到发起节点自己 runner 上的排队作业不挡');

  // 标签只认登记的站点：runner 身上别的标签（哪怕排序在前、发起节点都不带）一律不用。
  const extra = runner('rn-beta-win', 'beta', { labels: [...LABELS, 'a-extra', 'site-beta'].map((name) => ({ name })) });
  assert.deepEqual(spill([alpha, extra]).label, 'site-beta', '不取“排序第一个、发起节点不带的标签”');
  const unregistered = spill([alpha, runner('rn-delta-win', 'delta')]);
  assert.equal(unregistered.runner, null, '节点登记里没有这个 runner：不知道它在哪个站点，不派');
  assert.match(unregistered.reason, /登记/);
  const unlabelled = spill([alpha, runner('rn-beta-win', 'beta', { labels: [...LABELS, 'a-extra'].map((name) => ({ name })) })]);
  assert.equal(unlabelled.runner, null, '登记在 beta 站点、身上却没带 site-beta：按标签派不到它');
  assert.match(unlabelled.reason, /site-beta/);
  const sameSite = spill([alpha, beta], { profiles: { hosts: [...PROFILES.hosts, host('beta2', 'alpha')] }, ownRunnerNames: ['rn-alpha-win'] });
  assert.equal(sameSite.runner?.name, 'rn-beta-win', '别的站点照常');
  const twin = spill([alpha, runner('rn-beta2-win', 'alpha')], { profiles: { hosts: [...PROFILES.hosts, host('beta2', 'alpha')] } });
  assert.equal(twin.runner, null, '与发起节点同站点：site 标签分不开两台，不当溢出目标');
  assert.match(twin.reason, /标签/);

  const gamma = runner('rn-gamma-win', 'gamma');
  const third = spill([alpha, runner('rn-beta-win', 'beta', { busy: true }), gamma]);
  assert.deepEqual({ runner: third.runner?.name, label: third.label }, { runner: 'rn-gamma-win', label: 'site-gamma' }, '登记表里加一行就纳入，不改代码');
});

// 合格节点 runner（PLAN-merge-queue-endstate-20261204 §1.5、§4.2）：runner 在线（忙也算）、带着某一组节点标签的全部标签、所在主机
// （节点登记）对上一台在班节点（服务端节点名，不分大小写，认主机名、主机名首段或 host_id）。列车一拍的托管兜底与 beat 报告共用它；
// placement 只吃它的结论，表本身不变。
test('合格节点 runner：在线、标签合格、主机对上在班节点才算；三组都有才算节点 runner 就绪；placement 表不变', async () => {
  const { qualifiedNodeRunners, nodeRunnersReady, REQUIRED_RUNS_ON, NODE: node, placement } = await allocation();
  const labels = (group) => REQUIRED_RUNS_ON[group][node].map((name) => ({ name }));
  const profiles = { hosts: [
    { host_id: 'id-alpha', hostname: 'host-alpha', site: 'alpha', state: 'active', windows_runner: { name: 'rn-alpha-win' },
      linux_runner: { name: 'rn-alpha-linux' }, additional_linux_runners: [{ name: 'rn-alpha-linux-2' }] },
    { host_id: 'id-beta', hostname: 'BETA-X-1', site: 'beta', state: 'active', windows_runner: { name: 'rn-beta-win' } },
    { host_id: 'id-gamma', hostname: 'host-gamma', site: 'gamma', state: 'retired', windows_runner: { name: 'rn-gamma-win' } },
  ] };
  const runners = [
    { name: 'rn-alpha-win', status: 'online', busy: true, labels: labels('windows') },
    { name: 'rn-alpha-linux', status: 'online', busy: false, labels: labels('linux_docker') },
    { name: 'rn-alpha-linux-2', status: 'offline', busy: false, labels: labels('linux') },
    { name: 'rn-beta-win', status: 'online', busy: false, labels: labels('windows') },
    { name: 'rn-gamma-win', status: 'online', busy: false, labels: labels('windows') },
    { name: 'rn-stray', status: 'online', busy: false, labels: labels('windows') },
    { name: 'rn-alpha-bare', status: 'online', busy: false, labels: [{ name: 'self-hosted' }] },
  ];
  const nodes = [{ name: 'HOST-ALPHA', in_shift: true }, { name: 'beta', in_shift: false }, { name: 'host-gamma', in_shift: true }];
  const qualified = qualifiedNodeRunners({ runners, nodes, profiles });
  assert.deepEqual(qualified, [
    { name: 'rn-alpha-linux', node: 'HOST-ALPHA', groups: ['linux', 'linux_docker'] },
    { name: 'rn-alpha-win', node: 'HOST-ALPHA', groups: ['windows'] },
  ], '离线、标签不全、主机已退役、不在登记、节点不在班的都不算');
  assert.equal(nodeRunnersReady(qualified), true);
  const beta = qualifiedNodeRunners({ runners, nodes: [{ name: 'beta', in_shift: true }], profiles });
  assert.deepEqual(beta.map((each) => each.name), ['rn-beta-win'], '节点名对主机名首段');
  assert.equal(nodeRunnersReady(beta), false, '只有 Windows 组：Linux 两组没有机器接');
  assert.deepEqual(qualifiedNodeRunners({ runners, nodes: [{ name: 'id-alpha', in_shift: true }], profiles }).map((each) => each.node),
    ['id-alpha', 'id-alpha'], '节点名对 host_id');
  assert.deepEqual(qualifiedNodeRunners({ runners, nodes: [], profiles }), []);
  assert.deepEqual(qualifiedNodeRunners({ runners: null, nodes, profiles }), []);
  assert.deepEqual(qualifiedNodeRunners({ runners, nodes, profiles: null }), []);
  assert.equal(nodeRunnersReady([]), false);
  assert.equal(nodeRunnersReady(null), false);
  // placement 照旧只吃一个布尔：同一判定给出的就绪与否，落点与表一致。
  assert.equal(placement({ visibility: 'private', nodeRunnersOnline: nodeRunnersReady(qualified) }).required, 'node');
  assert.equal(placement({ visibility: 'private', nodeRunnersOnline: nodeRunnersReady(beta) }).required, 'hosted');
  assert.equal(placement({ visibility: 'public', nodeRunnersOnline: nodeRunnersReady(qualified) }).required, 'hosted');
});

test('托管兜底①hostedFallback：公开或读不到合格名单不走托管；私有且三组齐不走托管；私有缺任何一组整批走托管', async () => {
  const { hostedFallback } = await allocation();
  assert.equal(typeof hostedFallback, 'function');
  const full = [
    { name: 'rn-linux', node: 'alpha', groups: ['linux', 'linux_docker'] },
    { name: 'rn-win', node: 'alpha', groups: ['windows'] },
  ];
  const noWindows = [{ name: 'rn-linux', node: 'alpha', groups: ['linux', 'linux_docker'] }];
  assert.equal(hostedFallback({ visibility: 'public', qualified: [] }), false, '公开且 0 台：重套件本来就在托管，不走兜底引用');
  assert.equal(hostedFallback({ visibility: 'public', qualified: null }), false);
  assert.equal(hostedFallback({ visibility: 'private', qualified: null }), false, '读不到按节点');
  assert.equal(hostedFallback({ visibility: 'private', qualified: full }), false, '三组齐按节点');
  assert.equal(hostedFallback({ visibility: 'private', qualified: noWindows }), true, '缺 windows 组整批走托管');
  assert.equal(hostedFallback({ visibility: 'private', qualified: [] }), true, '私有 0 台走托管');
  assert.equal(hostedFallback({ visibility: 'internal', qualified: [] }), true, '非公开按私有');
});

// 91800d9f（PLAN-train-node-offline-park-20261205 2.1、3.2 第 1 条）：排队作业的标签恰好是某一组节点标签、而这一组此刻没有合格节点
// runner，就是“没有机器接”；读不到合格名单判不了（null）；托管标签、已结束的作业不收。
test('节点掉线①unservedNodeJobs：排在没有合格 runner 的节点组上的作业才算没人接；名单读不到返回 null', async () => {
  const { unservedNodeJobs, REQUIRED_RUNS_ON, NODE: node, HOSTED: hosted } = await allocation();
  assert.equal(typeof unservedNodeJobs, 'function');
  const labels = (group) => REQUIRED_RUNS_ON[group][node].map((name) => ({ name }));
  const windowsQueued = { id: 31, name: 'place', status: 'queued', runner_name: null, steps: [], labels: labels('windows') };
  const linuxOnly = [{ name: 'rn-linux', node: 'alpha', groups: ['linux', 'linux_docker'] }];
  const all = [...linuxOnly, { name: 'rn-win', node: 'alpha', groups: ['windows'] }];
  assert.deepEqual(unservedNodeJobs({ jobs: [windowsQueued], qualified: linuxOnly }), [windowsQueued], 'Windows 组没有合格 runner');
  assert.deepEqual(unservedNodeJobs({ jobs: [windowsQueued], qualified: all }), [], 'Windows 组有合格 runner（忙也算）');
  assert.equal(unservedNodeJobs({ jobs: [windowsQueued], qualified: null }), null, '读不到判不了');
  const hostedQueued = { id: 32, name: 'place', status: 'queued', runner_name: null, steps: [],
    labels: [REQUIRED_RUNS_ON.linux[hosted]] };
  assert.deepEqual(unservedNodeJobs({ jobs: [hostedQueued], qualified: [] }), [], '托管标签的作业不收');
  const done = { ...windowsQueued, status: 'completed', conclusion: 'success', runner_name: 'rn-win', steps: [{ name: 'x' }] };
  assert.deepEqual(unservedNodeJobs({ jobs: [done], qualified: [] }), [], '已完成的作业不收');
  const odd = { ...windowsQueued, labels: [...labels('windows'), { name: 'extra' }] };
  assert.deepEqual(unservedNodeJobs({ jobs: [odd], qualified: [] }), [], '认不出组的标签不收');
  const linuxQueued = { ...windowsQueued, id: 33, labels: labels('linux') };
  assert.deepEqual(unservedNodeJobs({ jobs: [linuxQueued, windowsQueued], qualified: [] }), [linuxQueued, windowsQueued], '0 台时全收');
});

// 独审返修 2：主机名首段只在未退役主机里恰好一台是它时才参与匹配；两台同首段的主机不能被同一个节点名互相认领。
test('合格节点 runner：两台未退役主机首段相同时，首段不参与匹配，节点名只认全名或 host_id', async () => {
  const { qualifiedNodeRunners, REQUIRED_RUNS_ON, NODE: node } = await allocation();
  const labels = REQUIRED_RUNS_ON.windows[node].map((name) => ({ name }));
  const profiles = { hosts: [
    { host_id: 'id-delta-1', hostname: 'DELTA-W-1', site: 'delta1', state: 'active', windows_runner: { name: 'rn-delta-1' } },
    { host_id: 'id-delta-2', hostname: 'DELTA-W-2', site: 'delta2', state: 'active', windows_runner: { name: 'rn-delta-2' } },
    { host_id: 'id-delta-3', hostname: 'DELTA-W-3', site: 'delta3', state: 'retired', windows_runner: { name: 'rn-delta-3' } },
    { host_id: 'id-omega', hostname: 'OMEGA-W-1', site: 'omega', state: 'active', windows_runner: { name: 'rn-omega' } },
    { host_id: 'id-omega-old', hostname: 'OMEGA-W-0', site: 'omega0', state: 'retired', windows_runner: { name: 'rn-omega-old' } },
  ] };
  const runners = ['rn-delta-1', 'rn-delta-2', 'rn-omega'].map((name) => ({ name, status: 'online', busy: false, labels }));
  const names = (nodes) => qualifiedNodeRunners({ runners, nodes: nodes.map((name) => ({ name, in_shift: true })), profiles })
    .map((each) => [each.name, each.node]);
  assert.deepEqual(names(['delta']), [], '首段 delta 有两台未退役主机：谁也不认');
  assert.deepEqual(names(['DELTA2']), [], '首段不同的节点名也认领不到');
  assert.deepEqual(names(['delta-w-2']), [['rn-delta-2', 'delta-w-2']], '全名只认自己那台');
  assert.deepEqual(names(['id-delta-1']), [['rn-delta-1', 'id-delta-1']]);
  assert.deepEqual(names(['omega']), [['rn-omega', 'omega']], '同首段的另一台已退役：恰好一台，首段照认');
});

test('⑤站点标签与心跳工作流同源：真实节点登记里每台在役主机的 Windows runner 在心跳矩阵里配的 site_label 就是 site-<site>', () => {
  const profiles = JSON.parse(readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
  const heartbeat = readFileSync(path.join(ROOT, '.github/workflows/whimwren-ci-runner-heartbeat.yml'), 'utf8').replace(/\r\n/g, '\n');
  const pairs = new Map([...heartbeat.matchAll(/- runner_name: (\S+)\n\s+site_label: (\S+)/g)].map((match) => [match[1], match[2]]));
  const active = profiles.hosts.filter((each) => each.state === 'active' && each.windows_runner);
  assert.ok(active.length > 0);
  // Whimwren rename (B7): the inventory names the runners whimwren-ci-<slot> before the heartbeat workflow's own change;
  // until then its matrix may still name the same slot clued-ci-<slot>. Either name of the slot must carry site-<site>.
  const pairOf = (name) => pairs.get(name) ?? pairs.get(name.replace(/^whimwren-ci-/, 'clued-ci-'));
  for (const each of active) assert.equal(pairOf(each.windows_runner.name), `site-${each.site}`, each.windows_runner.name);
});

test('⑤源码里没有机器名：分配、派发、工作流都不出现任何登记节点的主机名、站点标签、runner 名', () => {
  const profiles = JSON.parse(readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
  const names = new Set();
  for (const host of profiles.hosts) {
    for (const value of [host.hostname, host.hostname.split('-')[0], host.host_id, `site-${host.site}`]) names.add(value.toLowerCase());
    for (const each of [host.windows_runner, host.linux_runner, ...(host.additional_linux_runners ?? [])].filter(Boolean)) {
      for (const value of [each.name, each.route_label].filter(Boolean)) names.add(value.toLowerCase());
    }
  }
  assert.ok(names.size >= 6, '登记表里读得到名字');
  const findings = [];
  for (const file of ['scripts/ci/allocation.mjs', 'scripts/ci/targeted-remote.mjs', '.github/workflows/whimwren-targeted-tests.yml']) {
    const source = readFileSync(path.join(ROOT, file), 'utf8').toLowerCase();
    for (const name of names) if (new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(source)) findings.push(`${file}: ${name}`);
  }
  assert.deepEqual(findings, []);
});
