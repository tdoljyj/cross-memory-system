import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FLEET_FACTS_CONTRACT } from '../../src/fleet-facts.mjs';
import { versionOrderOf } from '../../src/selfcheck.mjs';

const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const eligible = new Set(['pending', 'active', 'draining']);
const inactive = new Set(['retired', 'revoked']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const inactiveReason = 'FLEET_RECIPIENT_INACTIVE';
const recipientReasons = new Set([inactiveReason, 'FLEET_RECIPIENT_REBIND_PENDING',
  'FLEET_RECIPIENT_BINDING_NOT_LIVE', 'FLEET_RECIPIENT_BINDING_UNCONFIRMED']);
const positive = n => Number.isSafeInteger(n) && n >= 1;

// Compatibility with registry snapshots written before the SQL classification was added.
function legacyExclusion(row) {
  if (!eligible.has(row.state)) return inactiveReason;
  if (row.rebindPending === true) return 'FLEET_RECIPIENT_REBIND_PENDING';
  if (row.bindingLive === false) return 'FLEET_RECIPIENT_BINDING_NOT_LIVE';
  if (!positive(row.registrationVersion) || !positive(row.bindingGeneration) ||
      !hex.test(row.identityFingerprint ?? '') || row.bindingLive !== true || row.rebindPending !== false) {
    return 'FLEET_RECIPIENT_BINDING_UNCONFIRMED';
  }
  return null;
}

export function deliverySubject(request, requestSha256) {
  return Object.freeze({ repository: request.repository, scope: 'global', version: request.version, commit: request.commit,
    archiveSha256: request.archive_sha256, sourceSha256: request.ciSourceManifestSha256,
    requestSha256, kitSha256: request.firstInstallKitSha256 });
}

export const deliveryBound = (observed, expected) => observed && Object.entries(expected).every(([key, value]) => observed[key] === value);

// A registry the check refuses comes back as `problems`: every bad row at once (its id and name as given, and why), and every
// whole-snapshot problem at once (id and node null): not complete, an unreadable clock, another scope's, a clock more than the
// tolerance in the future or stale, bad nodes, or a candidate binding that differs field by field (53326f79).
const CANDIDATE_FIELDS = ['version', 'commit', 'archiveSha256', 'sourceSha256', 'requestSha256', 'kitSha256'];
// observedAt is the database clock (statement_timestamp()); the runner clock may differ by up to a minute — the same tolerance the
// SQL of fleet_require_previous_interface_v1 uses (now_ms+60000).
const OBSERVED_AT_TOLERANCE_MS = 60_000;
const STALE_AFTER_MS = 15 * 60_000;
function readRegistration(doc, candidate, now) {
  const problems = [];
  const whole = (reason, extra) => problems.push({ id: null, node: null, reason, ...extra });
  const observedAt = Date.parse(doc?.observedAt);
  if (doc?.complete !== true) whole('FLEET_REGISTRY_NOT_COMPLETE');
  if (typeof doc?.observedAt !== 'string' || !Number.isFinite(observedAt)) whole('FLEET_REGISTRY_OBSERVED_AT_INVALID');
  else {
    if (observedAt > now + OBSERVED_AT_TOLERANCE_MS) whole('FLEET_REGISTRY_FROM_FUTURE', { detail: `+${observedAt - now}ms` });
    if (now - observedAt > STALE_AFTER_MS) whole('FLEET_REGISTRY_STALE', { detail: `${now - observedAt}ms` });
  }
  // 53326f79 审查第 7 条：repository 与 scope 逐个比较、逐个记录，两项同时不符时两项都报。
  for (const field of ['repository', 'scope']) {
    if (doc?.[field] !== candidate[field]) {
      whole('FLEET_REGISTRY_SCOPE_MISMATCH', { field, actual: doc?.[field] ?? null, expected: candidate[field] });
    }
  }
  if (!Array.isArray(doc?.nodes)) whole('FLEET_REGISTRY_NODES_INVALID');
  // The candidate binding (task 53326f79): the snapshot echoes its input; a field that differs is named, all fields at once.
  const echoed = doc?.candidate;
  if (echoed && typeof echoed === 'object' && !Array.isArray(echoed)) {
    for (const field of CANDIDATE_FIELDS) {
      if (!(field in candidate)) continue;
      if (echoed[field] !== candidate[field]) {
        whole('FLEET_REGISTRY_CANDIDATE_MISMATCH', { field, actual: echoed[field] ?? null, expected: candidate[field] });
      }
    }
  } else {
    // 53326f79 审查第 4、5 条：null 文档不得在这里抛 TypeError（会误报成 READ_FAILED）；缺 candidate 键
    // 与绑定不符同样对待：记 FLEET_REGISTRY_CANDIDATE_MISMATCH（field candidate，actual null）。
    whole('FLEET_REGISTRY_CANDIDATE_MISMATCH', { field: 'candidate', actual: null });
  }
  if (problems.length || !Array.isArray(doc?.nodes)) return { problems };
  const rows = new Map(), names = new Set(), residents = new Map();
  for (const row of doc.nodes) {
    const problem = reason => problems.push({ id: typeof row?.id === 'string' ? row.id : null, node: typeof row?.name === 'string' ? row.name : null, reason });
    if (!uuid.test(row?.id ?? '')) { problem('FLEET_REGISTRY_ID_INVALID'); continue; }
    if (typeof row.name !== 'string' || !row.name) { problem('FLEET_REGISTRY_NAME_INVALID'); continue; }
    if (!(eligible.has(row.state) || inactive.has(row.state))) { problem('FLEET_REGISTRY_STATE_UNKNOWN'); continue; }
    const { id, name, state, registrationVersion, bindingGeneration, identityFingerprint, bindingLive, rebindPending } = row;
    const registration = { id, name, state, registrationVersion, bindingGeneration, identityFingerprint, bindingLive, rebindPending };
    if (Object.hasOwn(row, 'recipientExclusion')) {
      const reason = row.recipientExclusion;
      if (reason !== null && !recipientReasons.has(reason)) { problem('FLEET_REGISTRY_EXCLUSION_UNKNOWN'); continue; }
      registration.recipientExclusion = reason;
    }
    if (rows.has(id)) { problem('FLEET_REGISTRY_ID_DUPLICATE'); continue; }
    if (eligible.has(state)) {
      if (names.has(name.toUpperCase())) { problem('FLEET_REGISTRY_NAME_DUPLICATE'); continue; }
      names.add(name.toUpperCase());
    }
    rows.set(id, registration);
    // What the node's resident last reported, kept outside the registration and its digest. A missing field reads as "not known":
    // the resident counts as seen and its package as unnamed.
    residents.set(id, { seen: row.residentSeen !== false, version: typeof row.packageVersion === 'string' ? row.packageVersion : null });
  }
  if (problems.length) return { problems };
  return { rows: [...rows.values()].sort((a, b) => a.id.localeCompare(b.id)), snapshotToken: doc.snapshotToken ?? null, residents };
}

// The classification of a failed registry read (task 53326f79): fixed tokens only — the error code (ETIMEDOUT, a SQLSTATE such as
// 42883), the exit status or signal of the call, and a class of the failure's own text (the three the design adds: an invalid
// delivery subject, a missing function, an image pull failure). No connection string, host name or command text: the detail reaches
// the run log and the DESK's one-line journal.
const READ_FAILURE_CLASSES = [
  [/fleet_delivery_subject_invalid/, 'fleet_delivery_subject_invalid'],
  [/\b42883\b|function .* does not exist/i, 'function_missing'],
  [/pull access denied|failed to resolve image|unable to find image|error pulling|failed to pull/i, 'image_pull_failed'],
  [/psql: error|connection to server|password authentication failed|could not translate host name|connection refused/i, 'database_unreachable'],
  // 53326f79 审查第 6 条：现有 REFUSALS 的这三类各映射一个固定词。
  [/release_door_identity_(missing|invalid)/, 'release_door_identity_missing_or_invalid'],
  [/\baccount_not_available\b/, 'account_not_available'],
  [/permission denied for (function|schema)/, 'permission_denied'],
];
export function readFailureDetail(error) {
  const parts = [];
  const code = typeof error?.code === 'string' ? error.code : null;
  if (code && !parts.includes(code)) parts.push(code);
  if (Number.isInteger(error?.status)) parts.push(`exit ${error.status}`);
  if (typeof error?.signal === 'string' && error.signal !== '') parts.push(error.signal);
  const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  for (const [pattern, name] of READ_FAILURE_CLASSES) if (pattern.test(text) && !parts.includes(name)) parts.push(name);
  if (typeof error?.detail === 'string' && error.detail !== '' && !parts.includes(error.detail)) parts.push(error.detail);
  // 53326f79 审查第 2 条：镜像拉取的拒绝码单独认出；detail 已带分类词时不重复加。
  if (String(error?.message ?? '').startsWith('FLEET_DELIVERY_DB_IMAGE_UNAVAILABLE') &&
      !parts.some(part => part.includes('image_pull_failed'))) parts.push('image_pull_failed');
  return parts.join(' ') || 'read_failed';
}

export async function fleetDeliveryPreflight({ candidate, readFleetRegistry, clock = Date.now, signal }) {
  const refused = reason => ({ status: 'UNKNOWN', reason });
  if (typeof readFleetRegistry !== 'function') return refused('FLEET_REGISTRY_READ_UNAVAILABLE');
  const readFailure = detail => ({ ...refused('FLEET_REGISTRY_READ_FAILED'),
    problems: [{ id: null, node: null, reason: 'FLEET_REGISTRY_READ_FAILED', detail }] });
  const read = async () => {
    try {
      signal?.throwIfAborted();
      const doc = await readFleetRegistry(candidate, { signal });
      signal?.throwIfAborted();
      return readRegistration(doc, candidate, clock());
    } catch (error) {
      // 53326f79: a read that threw is reported as FLEET_REGISTRY_READ_FAILED with its classification, not swallowed into INCOMPLETE.
      if (error?.name === 'AbortError') throw error;
      return { failed: true, detail: readFailureDetail(error) };
    }
  };
  const first = await read();
  if (first.failed) return readFailure(first.detail);
  if (!first.rows) return { ...refused('FLEET_REGISTRY_INCOMPLETE'), ...(first.problems.length ? { problems: first.problems } : {}) };
  const last = await read();
  // The second read reports its own failure: a read that threw or was refused is not "the registry changed" (53326f79).
  if (last.failed) return readFailure(last.detail);
  if (!last.rows) return { ...refused('FLEET_REGISTRY_INCOMPLETE'), ...(last.problems.length ? { problems: last.problems } : {}) };
  const registrySha256 = digest(first.rows);
  if (first.snapshotToken !== last.snapshotToken || digest(last.rows) !== registrySha256) return refused('FLEET_REGISTRY_CHANGED');
  const nodes = [], excludedNodes = [], residents = [];
  for (const row of last.rows) {
    const { id, name: node, state } = row;
    const reason = Object.hasOwn(row, 'recipientExclusion') ? row.recipientExclusion : legacyExclusion(row);
    if (reason === inactiveReason) continue;
    const resident = last.residents.get(id);
    if (resident.seen) residents.push({ id, node, version: resident.version });
    if (reason) excludedNodes.push({ id, node, state, reason });
    else nodes.push({ id, node, state });
  }
  return { status: 'PASS', observedAt: new Date(clock()).toISOString(), registrySha256, nodes, excludedNodes, residents };
}

// 25282558 出包前逐环演算（D:/w/tmp/PLAN-ringwalk-20261210.md §1、§3、§5）：名册行带出的节点 facts（src/fleet-facts.mjs 采集、心跳上报）
// 喂给候选包里同一份判定（package-lifecycle.ps1 的 Test-*，pwsh dot-source），逐节点演算，多项不符一次报全。
// 按节点判，不按名册整体（任务 25282558 返修）：节点自己在 ≤g20261211130659（没有采集器）的代、或交上来的 facts 是 v1 采集器的，
// 都交不出可信的事实，记未演算、不拒——按名册整体的上一封印强制，会把给没升上去的节点升级的那个包也拒掉。
const RINGWALK_LAST_COLLECTORLESS_GENERATION = 20261211130659n;
// v1 采集器读的是 SYSTEM 的 hive（OPERATOR_WSL 是假象），v2 起读操作者的；写字面常量，不跟当前采集器版本号走。
const RINGWALK_MIN_COLLECTOR = 2;

// 判定脚本：只补 bootstrap.ps1 里判定用到的三个函数（不 dot-source bootstrap：它顶层改 PSModulePath、开 StrictMode），再 dot-source 候选的
// package-lifecycle.ps1，只调 Invoke-FleetCleanupPreflight 自己调的同一个纯函数 Test-FleetCleanupPreflightFacts（25282558 PR-B (c)：顺序、
// 过滤、拒绝码都在它里面，与节点本地一字不差）。这里只把 facts 摆成它的入参。
// facts 里没有的事实（swap.vhdx 的占用、gh 可否搬、受保护副本读法）按不拒的一边代入并记入 notEvaluated，留给节点真跑时的首个动作前判定；
// 探针没拿到操作者（inventory.operatorSid 不是 S-1-5-21 用户 SID：SYSTEM 自己）时读的不是操作者的 WSL，OPERATOR_WSL 记未演算、不拒。
export const RINGWALK_JUDGE_PS = String.raw`param([Parameter(Mandatory=$true)][string]$Lifecycle, [Parameter(Mandatory=$true)][string]$InputPath)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Get-Key($d, [string]$k) { if ($d -is [Collections.IDictionary] -and ([Collections.IDictionary]$d).Contains($k)) { $d[$k] } else { $null } }
function Stop-StageWithCause([string]$code, [string]$cause) {
  if ($cause) { $code += ':' + $cause }
  $exception = [InvalidOperationException]::new($code)
  $exception.Data['StageFailureCode'] = $code
  throw $exception
}
function Protect-FleetDebugText([string]$text) { '[redacted]' }
. $Lifecycle
function Get-RingwalkSection($facts, [string]$name) { $section = Get-Key $facts $name; if ($section -is [Collections.IDictionary]) { $section } else { @{ ok = $false } } }
$verdicts = foreach ($node in @(Get-Content -LiteralPath $InputPath -Raw -Encoding utf8 | ConvertFrom-Json -AsHashtable)) {
  $refusals = [Collections.Generic.List[object]]::new()
  $notEvaluated = [Collections.Generic.List[string]]::new()
  try {
    $facts = $node.facts
    $inventory = Get-RingwalkSection $facts 'inventory'
    $judged = @{ complete = [bool]$inventory['complete']; unknown = @($inventory['unknown'] | Where-Object { $_ }); companionWslFailure = $inventory['companionWslFailure']
      operatorWslFailure = $inventory['operatorWslFailure']; companionSid = $inventory['companionSid']; wsl = @($inventory['wsl'] | Where-Object { $_ }) }
    if ([string]$inventory['operatorSid'] -cnotmatch '^S-1-5-21-' -and $judged.unknown -ccontains 'OPERATOR_WSL') {
      $notEvaluated.Add('OPERATOR_WSL')
      $judged.unknown = @($judged.unknown | Where-Object { $_ -cne 'OPERATOR_WSL' })
      $judged.complete = $judged.unknown.Count -eq 0
    }
    if (@($judged.wsl | Where-Object { $_['kind'] -ceq 'dedicated' -and $_['ownerSid'] -ceq $judged.companionSid }).Count) { $notEvaluated.Add('COMPANION_HIVE_COPY_READ') }
    $rebuild = $null
    $sid = [string]$judged.companionSid
    if ($sid -and $inventory['companionHiveUnloadable']) {
      $hive = Get-RingwalkSection $facts 'hive'
      $profile = $(if ($hive['ok'] -and [string]$hive['sid'] -ceq $sid) { [string]$hive['profileDirectory'] } else { '' })
      $account = Get-RingwalkSection $facts 'companionAccount'
      $pin = Get-RingwalkSection $facts 'profilePin'
      $loaded = Get-RingwalkSection $facts 'hiveLoaded'
      $scan = Get-RingwalkSection $facts 'profileVhdx'
      $entries = @(@($scan['paths']) | Where-Object { $_ } | ForEach-Object {
        $swap = [bool](Test-FleetStaleSwapVhdx ([string]$_) $profile)
        if ($swap) { $notEvaluated.Add('VHDX_SWAP_STATE:' + $_) }
        [ordered]@{ path = [string]$_; swap = $swap; state = $(if ($swap) { 'free' } else { $null }) } })
      $rebuild = [ordered]@{ seamsMissing = @(); profile = $profile; record = $false; rebuilt = $false
        companionAccount = $(if ($account['ok']) { [ordered]@{ ok = $true; comment = [string]$account['comment']; commentPrefix = (Get-FleetCompanionPrepareCommentPrefix ([string]$account['comment']))
          administrator = [bool]$account['administrator']; caller = [bool]$account['caller']; local = [bool]$account['local'] } } else { [ordered]@{ ok = $false } })
        profilePin = $(if ($pin['ok']) { [ordered]@{ ok = $true; profileDirectory = [string]$pin['profileDirectory'] } } else { [ordered]@{ ok = $false } })
        hiveLoaded = $(if ($loaded['ok']) { [ordered]@{ ok = $true; loaded = [bool]$loaded['loaded'] } } else { [ordered]@{ ok = $false } })
        profileVhdx = [ordered]@{ complete = [bool]($scan['ok'] -and $scan['complete']); entries = $entries }
        ghCarriable = $true }
      if ($profile) { $notEvaluated.Add('COMPANION_GH_NOT_CARRIABLE') }
    }
    foreach ($r in @(Test-FleetCleanupPreflightFacts $judged $false $rebuild)) { $refusals.Add([ordered]@{ code = [string]$r.code; items = @($r.items) }) }
    [ordered]@{ id = $node.id; refusals = $refusals.ToArray(); notEvaluated = $notEvaluated.ToArray() }
  } catch {
    [ordered]@{ id = $node.id; failed = [string]$_.Exception.GetType().Name }
  }
}
[Console]::Out.Write((ConvertTo-Json -InputObject @($verdicts) -Depth 8 -Compress))
`;

// 候选包的判定文件：Get-FleetCompanionPrepareCommentPrefix 按 $PSScriptRoot\..\..\windows 读，故照原相对位置摆。
// companion-wsl-record.mjs：伴随 WSL 记录的同一份纯判定（25282558 PR-B (b)，install.mjs judgeNode 调的那份），叶子模块，单独 import。
const RINGWALK_FILES = ['rollout/fleet/package-lifecycle.ps1', 'windows/CompanionTaskRegistrar.cs', 'rollout/fleet/companion-wsl-record.mjs'];
// 判定执行：一次 pwsh 判全部节点，再用候选的 judgeCompanionWslRecordFacts 判各节点的伴随 WSL 记录（拒绝接在清理前置之后，与 readNode 在
// 清理前置之后读记录同序）。readCandidateFile(rel) 给候选提交里 work/independent-ci-resident-v1/<rel> 的字节。超时沿用 execFile 默认。
export function pwshRingwalkJudge({ readCandidateFile, pwsh = 'pwsh', tempDir = os.tmpdir(), execFileImpl = execFile } = {}) {
  return async nodes => {
    const dir = await fs.mkdtemp(path.join(tempDir, 'fleet-ringwalk-'));
    try {
      for (const rel of RINGWALK_FILES) {
        const target = path.join(dir, ...rel.split('/'));
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, await readCandidateFile(rel));
      }
      const script = path.join(dir, 'ringwalk.ps1'), input = path.join(dir, 'facts.json');
      await fs.writeFile(script, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(RINGWALK_JUDGE_PS, 'utf8')]));
      await fs.writeFile(input, JSON.stringify(nodes.map(({ id, facts }) => ({ id, facts }))));
      const stdout = await new Promise((resolve, reject) => execFileImpl(pwsh,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Lifecycle', path.join(dir, ...RINGWALK_FILES[0].split('/')), '-InputPath', input],
        { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, out) => (error ? reject(error) : resolve(out))));
      const verdicts = JSON.parse(String(stdout).replace(/^\uFEFF/, ''));
      const { judgeCompanionWslRecordFacts } = await import(pathToFileURL(path.join(dir, ...RINGWALK_FILES[2].split('/'))).href);
      const factsOf = new Map(nodes.map(({ id, facts }) => [id, facts]));
      for (const verdict of Array.isArray(verdicts) ? verdicts : []) {
        if (!verdict || verdict.failed || !Array.isArray(verdict.refusals)) continue;
        const { refusals, notEvaluated } = judgeCompanionWslRecordFacts(factsOf.get(verdict.id));
        for (const { code, items } of refusals) verdict.refusals.push({ code, items: items ?? [] });
        verdict.notEvaluated = [...(Array.isArray(verdict.notEvaluated) ? verdict.notEvaluated : []), ...notEvaluated];
      }
      return verdicts;
    } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  };
}

const RINGWALK_MISSING = 'FLEET_RINGWALK_FACTS_MISSING';
const RINGWALK_JUDGE_FAILED = 'FLEET_RINGWALK_JUDGE_FAILED';
// registry：名册快照（qualifyDelivery 的 last，带 nodes 与 observedAt）；recipients：fleetDeliveryPreflight 放行的收件节点 {id, node}。
// 每台节点一个去处，先判心跳、再看 facts（心跳时刻 lastHeartbeatAt 与名册 observedAt 同取自库时钟，不跟 runner 时钟比）：
// 1. 常驻从没上报（residentSeen=false），或最后心跳比名册早过 STALE_AFTER_MS → unjudged（NO_HEARTBEAT / HEARTBEAT_STALE），不论有没有 facts；
// 2. 名册节点行根本不带 lastHeartbeatAt 键（库在 20261212010000 之前，节点行没有这一投影）→ unjudged（HEARTBEAT_NOT_PROJECTED）：
//    门没有心跳输入，与“从没上报”同类只能真跑（readRegistration 同一约定：缺的字段读作“不知道”，不拒）；库带不带这一投影
//    由发布门接口探针 residentHeartbeat 判（缺即拒发布，由同一流水线补迁移），这里不重复拒。
//    带了键、心跳新鲜但时刻读不出 → FLEET_RINGWALK_FACTS_MISSING（HEARTBEAT_AT_UNKNOWN）；
// 3. 心跳新鲜、没有 facts：节点自己的代没有采集器（packageVersion 空或 ≤g20261211130659）→ unjudged（NO_COLLECTOR），更新的代 → FACTS_MISSING；
// 4. 有 facts：不是最新一拍、契约不对、清单读不出 → FACTS_MISSING；采集器低于 RINGWALK_MIN_COLLECTOR → unjudged（COLLECTOR_OUTDATED）；其余交 judge 一次判完。
// 返回 PASS（无项）或 REFUSED，problems 是全部节点的全部项；判出来的项一律拒。now 不再用（心跳新旧只认库时钟）。
export async function fleetRingwalk({ registry, recipients, judge }) {
  const rows = new Map((Array.isArray(registry?.nodes) ? registry.nodes : []).map(row => [row?.id, row]));
  const observedAt = Date.parse(registry?.observedAt);
  const problems = [], unjudged = [], toJudge = [];
  for (const { id, node } of recipients) {
    const row = rows.get(id);
    const missing = detail => problems.push({ id, node, reason: RINGWALK_MISSING, detail });
    const skip = detail => unjudged.push({ id, node, detail });
    if (row?.residentSeen === false) { skip('NO_HEARTBEAT'); continue; }
    if (row && typeof row === 'object' && !Object.hasOwn(row, 'lastHeartbeatAt')) { skip('HEARTBEAT_NOT_PROJECTED'); continue; }
    const heartbeatAt = Date.parse(row?.lastHeartbeatAt);
    if (!Number.isFinite(heartbeatAt) || !Number.isFinite(observedAt)) { missing('HEARTBEAT_AT_UNKNOWN'); continue; }
    if (observedAt - heartbeatAt > STALE_AFTER_MS) { skip('HEARTBEAT_STALE'); continue; }
    const facts = row.facts ?? null;
    if (!facts) {
      const generation = versionOrderOf(row.packageVersion);
      if (generation === null || generation === undefined || generation <= RINGWALK_LAST_COLLECTORLESS_GENERATION) skip('NO_COLLECTOR');
      else missing('NO_FACTS');
      continue;
    }
    if (facts.currentHeartbeat !== true) { missing('NOT_IN_LATEST_HEARTBEAT'); continue; }
    if (facts.value?.contract !== FLEET_FACTS_CONTRACT) { missing('CONTRACT'); continue; }
    if (!(facts.value.collectorVersion >= RINGWALK_MIN_COLLECTOR)) { skip('COLLECTOR_OUTDATED'); continue; }
    if (facts.value.inventory?.ok !== true) { missing(`INVENTORY_UNREADABLE:${facts.value.inventory?.code ?? 'null'}`); continue; }
    toJudge.push({ id, node, facts: facts.value });
  }
  const verdicts = [];
  if (toJudge.length) {
    let answered = [];
    try { answered = await judge(toJudge); } catch (error) { answered = toJudge.map(({ id }) => ({ id, failed: readFailureDetail(error) })); }
    const byId = new Map((Array.isArray(answered) ? answered : []).map(verdict => [verdict?.id, verdict]));
    for (const { id, node } of toJudge) {
      const verdict = byId.get(id);
      if (!verdict || verdict.failed || !Array.isArray(verdict.refusals)) {
        problems.push({ id, node, reason: RINGWALK_JUDGE_FAILED, detail: verdict?.failed ?? 'NO_VERDICT' });
        continue;
      }
      verdicts.push(verdict);
      for (const { code, items } of verdict.refusals) {
        const [reason, rest = ''] = String(code).split(/:(.*)/s);
        if (Array.isArray(items) && items.length) for (const item of items) problems.push({ id, node, reason, detail: String(item) });
        else problems.push({ id, node, reason, detail: rest });
      }
    }
  }
  return { status: problems.length ? 'REFUSED' : 'PASS', problems, unjudged, verdicts };
}
