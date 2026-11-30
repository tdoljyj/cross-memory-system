// 算力分配（任务 0365176c，规划 PLAN-targeted-balanced-allocation-20261130 第 2 节）。算力只有两类：节点机（每台有自建
// runner 和自己的剩余内存、CPU）与 GitHub 托管机。哪类需求落在哪类机器上只在这一张表里，状态由调用方读来、从参数传入：
// 这个模块只查表，不读环境、文件、网络，也不认识任何一台机器的名字。
//
// 状态的唯一来源（规划第 2 节状态表）：mode 是服务端单值；visibility 是仓库对象的 .visibility，读不到按公开；
// hostedQueued 是“此刻有没有托管作业在排”（hostedJobsQueued）；hostedRefused 是“托管作业没被接走就结束”（neverPickedUp）。

export const MODES = Object.freeze(['direct', 'hosted-train', 'node-train']);
export const HOSTED = 'hosted';
export const NODE = 'node';

// 挡合入的七项跟着模式走，托管够不够用都不逐作业溢出；托管准入永远在托管机；列车一拍只在托管列车态；
// 节点影子七项在节点还没接手时跑（节点列车态下节点跑的就是正式的）。
const REQUIRED = { direct: HOSTED, 'hosted-train': HOSTED, 'node-train': NODE };
const TRAIN_BEAT = { direct: null, 'hosted-train': HOSTED, 'node-train': null };
const SHADOW = { direct: NODE, 'hosted-train': NODE, 'node-train': null };

// 定向测试先用发起节点的剩余内存和 CPU；发起节点没批下才溢出，并且只溢出一处，去向只跟可见性走：
// 公开 → 托管机（有托管作业在排或托管未接时不溢出，七项先于定向测试）；不是公开 → 别的节点上空闲的 runner。
export function targetedOverflow({ visibility, hostedQueued = false, hostedRefused = false } = {}) {
  const isPublic = visibility === 'public' || visibility === undefined || visibility === null || visibility === '';
  if (!isPublic) return { overflow: NODE, reason: null };
  if (hostedRefused) return { overflow: null, reason: '托管未接（作业没被机器接走就结束）' };
  if (hostedQueued) return { overflow: null, reason: '托管机有作业在排队，不挤占必需检查' };
  return { overflow: HOSTED, reason: null };
}

export function placement({ mode, visibility, hostedQueued = false, hostedRefused = false } = {}) {
  if (!MODES.includes(mode)) throw new Error(`placement: unknown mode ${mode}; one of ${MODES.join(', ')}`);
  return {
    required: REQUIRED[mode],
    admission: HOSTED,
    trainBeat: TRAIN_BEAT[mode],
    shadow: SHADOW[mode],
    // 三态下同一格。
    targeted: targetedOverflow({ visibility, hostedQueued, hostedRefused }),
  };
}

const labelsOf = (item) => (item?.labels ?? []).map((label) => String(label?.name ?? label).toLowerCase());
const isQueued = (job) => job?.status === 'queued';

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
