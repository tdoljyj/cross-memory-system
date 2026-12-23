// 算力分配（任务 0365176c，规划 PLAN-targeted-balanced-allocation-20261130 第 2 节；丁′，PLAN-cicd-endstate-v3-20261130 1.4）。
// 算力只有一个池子：节点机（每台有自建 runner 和自己的剩余内存、CPU）与 GitHub 托管机。哪类作业落在哪类机器上只在这一张
// 表里，只跟仓库可见性走；状态由调用方读来、从参数传入：这个模块只查表，不读环境、文件、网络，也不认识任何一台机器的名字。
//
// 状态的唯一来源：visibility 是仓库对象的 .visibility，读不到按公开；nodeRunnersOnline 是“三组都有合格节点 runner”
// （nodeRunnersReady(qualifiedNodeRunners(...))）；hostedQueued 是“此刻有没有托管作业在排”（hostedJobsQueued）；hostedRefused 是“托管作业没被
// 接走就结束”（neverPickedUp）。发布（生产）作业照旧，不在表里。

export const HOSTED = 'hosted';
export const NODE = 'node';
// 五类作业：准入、列车一拍、上车门轻三项、S 上重套件、定向测试。
export const JOBS = Object.freeze(['admission', 'trainBeat', 'boarding', 'required', 'targeted']);

const isPublic = (visibility) => visibility === 'public' || visibility === undefined || visibility === null || visibility === '';

// 定向测试先用发起节点的剩余内存和 CPU；发起节点没批下才溢出，并且只溢出一处，去向只跟可见性走：
// 公开 → 托管机（有托管作业在排或托管未接时不溢出，列车作业先于定向测试）；不是公开 → 别的节点上空闲的 runner。
export function targetedOverflow({ visibility, hostedQueued = false, hostedRefused = false } = {}) {
  if (!isPublic(visibility)) return { overflow: NODE, reason: null };
  if (hostedRefused) return { overflow: null, reason: '托管未接（作业没被机器接走就结束）' };
  if (hostedQueued) return { overflow: null, reason: '托管机有作业在排队，不挤占必需检查' };
  return { overflow: HOSTED, reason: null };
}

// 准入、列车一拍永远在托管机；上车门轻三项与 S 上重套件公开在托管机、私有在节点 runner；私有而没有任何在线合格的节点
// runner 时，只有重套件落托管机兜底（列车不能停在没有机器会接的作业上）。
export function placement({ visibility, nodeRunnersOnline = true, hostedQueued = false, hostedRefused = false } = {}) {
  const open = isPublic(visibility);
  return {
    admission: HOSTED,
    trainBeat: HOSTED,
    boarding: open ? HOSTED : NODE,
    required: open || !nodeRunnersOnline ? HOSTED : NODE,
    targeted: targetedOverflow({ visibility, hostedQueued, hostedRefused }),
  };
}

// S 上重套件的 runs-on，各组一份：托管机标签与节点 runner 标签组。
export const REQUIRED_RUNS_ON = Object.freeze({
  linux: Object.freeze({ [HOSTED]: 'ubuntu-24.04',
    [NODE]: Object.freeze(['self-hosted', 'Linux', 'X64', 'whimwren', 'pool-general', 'trust-internal']) }),
  linux_docker: Object.freeze({ [HOSTED]: 'ubuntu-24.04',
    [NODE]: Object.freeze(['self-hosted', 'Linux', 'X64', 'whimwren', 'pool-general', 'trust-internal', 'cap-docker-linux']) }),
  windows: Object.freeze({ [HOSTED]: 'windows-2025',
    [NODE]: Object.freeze(['self-hosted', 'Windows', 'X64', 'whimwren', 'pool-general', 'trust-internal', 'cap-node24', 'cap-python312']) }),
});

// 三组标签按同一个判定落点。hosted 是“这次走托管兜底”：私有且没有在线合格节点 runner，由列车一拍在推 S 之前判（读 runner
// 列表、调 placement），结果是它推的引用（暂存托管引用：clued-train/staging-hosted，改名窗口内也认 whimwren-train/staging-hosted），place 只读引用（PLAN-s6v3-ding-followup-20261130 第 2 条）。
export function requiredRunsOn({ visibility, hosted = false } = {}) {
  const side = placement({ visibility, nodeRunnersOnline: !hosted }).required;
  const result = {};
  for (const [group, labels] of Object.entries(REQUIRED_RUNS_ON)) result[group] = labels[side];
  return result;
}

const labelsOf = (item) => (item?.labels ?? []).map((label) => String(label?.name ?? label).toLowerCase());
const isQueued = (job) => job?.status === 'queued';

// “被接走、没有排队”的读法：排队中和进行中的运行（进行中的运行也会有还在排的作业）各自的作业里状态为 queued 的。
// exceptPaths 里的工作流自己的运行不算。读不全返回 null（不当成“没有”）。api(route) 返回解析好的对象，读不到返回 null。
export async function queuedJobsElsewhere(api, { repository, exceptPaths = [] }) {
  if (typeof repository !== 'string' || !repository || !Array.isArray(exceptPaths)) return null;
  const runs = [];
  for (const status of ['queued', 'in_progress']) {
    const listed = await api(`repos/${repository}/actions/runs?status=${status}&per_page=100`);
    if (!listed) return null;
    runs.push(...(listed.workflow_runs ?? []));
  }
  const jobs = [];
  for (const id of new Set(runs.filter((run) => !exceptPaths.includes(run.path)).map((run) => run.id))) {
    const read = await api(`repos/${repository}/actions/runs/${id}/jobs?per_page=100`);
    if (!read) return null;
    jobs.push(...(read.jobs ?? []).filter((job) => job.status === 'queued'));
  }
  return jobs;
}

// 托管并发读不到数字，读现象：有没有“标签不含 self-hosted、状态 queued”的作业。
export function hostedJobsQueued(jobs) {
  return (jobs ?? []).filter((job) => isQueued(job) && !labelsOf(job).includes('self-hosted'));
}

// 托管额度用尽或托管不可用的现象：作业从未分到 runner 就以失败结束。跳过（if 不成立）和被撤的不算。
export function neverPickedUp(job) {
  return job?.status === 'completed' && !job.runner_name && (job.steps ?? []).length === 0
    && !['skipped', 'cancelled'].includes(job.conclusion);
}

// 让出判定：排着的作业里，所要标签全部包含在这组 runner 标签里的那些（它们能落到这个 runner 上）。
export function jobsQueuedFor(jobs, runnerLabels) {
  const has = new Set((runnerLabels ?? []).map((label) => String(label).toLowerCase()));
  return (jobs ?? []).filter((job) => isQueued(job) && labelsOf(job).length > 0 && labelsOf(job).every((label) => has.has(label)));
}

// 有没有在线、身上带着这组全部标签的 runner（忙也算：作业排着等它）。
export function onlineRunnerFor(runners, labels) {
  const wanted = (labels ?? []).map((label) => String(label).toLowerCase());
  return (runners ?? []).some((each) => each?.status === 'online' && wanted.every((label) => labelsOf(each).includes(label)));
}

// 选机（规划 12.3）：在线、空闲、标签含作业那一组、不属于发起节点；没有能落到它上面的作业在排；
// 定向用的标签只认它所在主机在节点登记里的 site-<site>（与心跳工作流的 site_label、ci_health.py 同一来源），
// 不从 runner 身上挑：没登记、身上没带这个标签、或与发起节点同站点（标签分不开两台）的都不当目标。
// runners：GET /actions/runners 的对象；ownRunnerNames：发起节点自己的 runner 名（调用方从节点登记读）；
// queuedJobs：别的工作流此刻排着的作业；profiles：节点登记（node-profiles.json 的对象）。
// 返回 { runner, label, labels } 或 { runner: null, reason }。
const runnersOfHost = (host) => [host.windows_runner, host.linux_runner, ...(host.additional_linux_runners ?? [])].filter(Boolean);
function registeredHost(profiles, name) {
  const wanted = String(name).toLowerCase();
  return (profiles?.hosts ?? []).find((host) => host.state !== 'retired'
    && runnersOfHost(host).some((each) => String(each.name).toLowerCase() === wanted)) ?? null;
}

// 合格节点 runner（PLAN-merge-queue-endstate-20261204 §1.5、§4.2）：在线（忙也算）、身上带着某一组节点标签的全部标签、
// 在节点登记里（未退役）、且所在主机对上一台在班节点。在班由服务端判（ci_nodes_v1 已核验、未摘牌），从 nodes[].in_shift 传入；
// 节点名对主机：不分大小写，认登记的 hostname、host_id，或 hostname 的首段（只在未退役主机里恰好一台是这个首段时才认）。列车一拍的托管兜底与 beat 报告共用这一个判定。
// 返回按 runner 名排好的 [{ name, node, groups }]，groups 是它接得了的 REQUIRED_RUNS_ON 组。
const firstSegmentOf = (host) => String(host?.hostname ?? '').split('-')[0].toLowerCase();
export function qualifiedNodeRunners({ runners, nodes, profiles } = {}) {
  const inShift = (nodes ?? []).filter((each) => each?.in_shift === true && each.name);
  const live = (profiles?.hosts ?? []).filter((host) => host.state !== 'retired');
  const nodeNamesOf = (host) => {
    const first = firstSegmentOf(host);
    const unique = first !== '' && live.filter((other) => firstSegmentOf(other) === first).length === 1;
    return [host.hostname, host.host_id, unique ? first : null].filter(Boolean).map((value) => String(value).toLowerCase());
  };
  const out = [];
  for (const each of runners ?? []) {
    if (each?.status !== 'online') continue;
    const host = registeredHost(profiles, each.name);
    if (!host) continue;
    const names = nodeNamesOf(host);
    const node = inShift.find((candidate) => names.includes(String(candidate.name).toLowerCase()));
    if (!node) continue;
    const groups = Object.keys(REQUIRED_RUNS_ON).filter((group) => onlineRunnerFor([each], REQUIRED_RUNS_ON[group][NODE]));
    if (groups.length) out.push({ name: String(each.name), node: String(node.name), groups });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// 节点 runner 就绪：三组（linux、linux_docker、windows）各有至少一个合格节点 runner。placement 的 nodeRunnersOnline 只吃它。
export function nodeRunnersReady(qualified) {
  const covered = new Set((qualified ?? []).flatMap((each) => each?.groups ?? []));
  return Object.keys(REQUIRED_RUNS_ON).every((group) => covered.has(group));
}

// 托管兜底（PLAN-train-hosted-fallback-20261205 2.1）：这一批的 S 推不推暂存托管引用（clued-train/staging-hosted，改名窗口内也认 whimwren-train/staging-hosted）。只是套 placement：私有、合格节点
// runner 读得到（qualified 是数组）而三组没齐 → 真。公开、或 qualified 读不到（null）→ 假，S 照常推暂存引用（clued-train/staging，改名窗口内也认 whimwren-train/staging）。
export function hostedFallback({ visibility, qualified } = {}) {
  if (!Array.isArray(qualified)) return false;
  return placement({ visibility, nodeRunnersOnline: nodeRunnersReady(qualified) }).required === HOSTED && !isPublic(visibility);
}

// 节点掉线停放（PLAN-train-node-offline-park-20261205 2.1）：排队（queued）、标签恰好是某一组节点标签、而这一组此刻没有合格节点
// runner 的作业——排在那里没有机器会接。qualified 读不到（null）→ null（判不了）；托管标签、认不出组的标签、不在排队的作业不收。
// 与 hostedFallback 读同一份 qualified，两者对“哪组缺合格 runner”的判断一致。
export function unservedNodeJobs({ jobs, qualified } = {}) {
  if (!Array.isArray(qualified)) return null;
  const covered = new Set(qualified.flatMap((each) => each?.groups ?? []));
  const groupOf = (job) => {
    const mine = new Set(labelsOf(job));
    return Object.keys(REQUIRED_RUNS_ON).find((group) => {
      const wanted = REQUIRED_RUNS_ON[group][NODE].map((label) => label.toLowerCase());
      return wanted.length === mine.size && wanted.every((label) => mine.has(label));
    }) ?? null;
  };
  return (jobs ?? []).filter((job) => {
    if (!isQueued(job)) return false;
    const group = groupOf(job);
    return group !== null && !covered.has(group);
  });
}

export function spillRunner({ runners, ownRunnerNames, jobLabels, queuedJobs, profiles } = {}) {
  const own = new Set((ownRunnerNames ?? []).map((name) => String(name).toLowerCase()));
  const wanted = (jobLabels ?? []).map((label) => String(label).toLowerCase());
  const mine = (runners ?? []).filter((each) => own.has(String(each.name).toLowerCase()));
  const ownLabels = new Set(mine.flatMap(labelsOf));
  const ownSites = new Set([...own].map((name) => registeredHost(profiles, name)?.site).filter(Boolean));
  const idle = (runners ?? []).filter((each) => !own.has(String(each.name).toLowerCase()) && each.status === 'online' && each.busy === false
    && wanted.every((label) => labelsOf(each).includes(label)));
  if (idle.length === 0) return { runner: null, reason: '没有别的节点的空闲 runner' };
  const reasons = [];
  for (const each of [...idle].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    const names = (each.labels ?? []).map((label) => String(label?.name ?? label));
    const waiting = jobsQueuedFor(queuedJobs, names);
    if (waiting.length) {
      reasons.push(`${each.name} 上有 ${waiting.length} 个作业在排`);
      continue;
    }
    const host = registeredHost(profiles, each.name);
    if (!host?.site) {
      reasons.push(`${each.name} 不在节点登记里，不知道它的站点`);
      continue;
    }
    const label = `site-${host.site}`;
    if (!names.some((name) => name.toLowerCase() === label.toLowerCase())) {
      reasons.push(`${each.name} 没带登记站点的标签 ${label}`);
      continue;
    }
    if (ownLabels.has(label.toLowerCase()) || ownSites.has(host.site)) {
      reasons.push(`${each.name} 与发起节点同站点，标签 ${label} 分不开两台`);
      continue;
    }
    return { runner: each, label, labels: names };
  }
  return { runner: null, reason: reasons.join('；') };
}
