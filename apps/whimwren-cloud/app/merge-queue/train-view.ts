// 合并排队页“列车”“算力”两段的读数与判定（PLAN-merge-queue-endstate-20261204 §二）。纯函数：输入
// whimwren_merge_train_view_v1 的答复，输出解析好的视图与红、黄两组文字；页面只渲染。同一套判定，不设开关、不分模式：
// 可见性取列车一拍报来的 .visibility，读不到按公开（与 scripts/ci/allocation.mjs 同一读法）。

// 一拍停摆阈值 = whimwren-train-hosted.yml 的 cron 间隔 + 作业时限；tests/merge-train-queue-ui.test.mjs 从工作流读这两个数比对。
export const TRAIN_CRON_MINUTES = 10;
export const TRAIN_TIMEOUT_MINUTES = 10;
export const BEAT_STALL_MINUTES = TRAIN_CRON_MINUTES + TRAIN_TIMEOUT_MINUTES;
const MINUTE = 60_000;

export type Side = "hosted" | "node";
export type Placement = { admission: string; trainBeat: string; boarding: string; required: string; targeted: string | null };
export type Beat = {
  at: number; outcome: string; visibility: string | null; placement: Placement | null;
  runnersRead: boolean; runnersReason: string | null; hostedRefused: boolean | null; park: string | null;
};
// testSha 是 PR 上给人看的 S；batch_id 是服务端哈希，不是 git sha，不进页面。组批中 S 未定为 null。
export type Batch = { id: string; testSha: string | null; state: string; members: number[]; since: number };
export type Member = { pr: number };
// members 是列车一拍随报告报来的“每个排队 PR 此刻的状态与一句话”（title 就是 PR 上列车状态检查的标题）；老报告没有，为 null。
export type ReportedMember = { pr: number; state: string; title: string };
// 近 24 小时随批落地的成员；testSha 是那一批的 S。
export type Landed = { pr: number; testSha: string | null; at: number };
export type Train = {
  repository: string; branch: string; beat: Beat | null; batches: Batch[]; queue: Member[];
  members: ReportedMember[] | null; landed: Landed[];
};
export type NodeStatus = "in_shift" | "not_installed" | "delisted" | "off";
export type FleetNode = {
  name: string; status: NodeStatus; heartbeatAt: number; silent: boolean; packageVersion: string | null;
  selfcheckAt: number; runnerOnline: boolean | null; qualified: boolean;
};
export type TrainView = { observedAt: number; qualified: number | null; trains: Train[]; nodes: FleetNode[] };

export class TrainViewInvalid extends Error {}

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
const STATUSES: NodeStatus[] = ["in_shift", "not_installed", "delisted", "off"];

export function timestamp(value: unknown): number {
  return typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
}

export function minutesSince(at: number, now: number): number {
  return Math.max(0, Math.floor((now - at) / MINUTE));
}

export function isPublic(visibility: string | null): boolean {
  return visibility === null || visibility === "" || visibility === "public";
}

function parsePlacement(value: unknown): Placement | null {
  if (!object(value)) return null;
  const side = (key: string) => text(value[key]) ?? "unknown";
  const targeted = object(value.targeted) ? text(value.targeted.overflow) : null;
  return { admission: side("admission"), trainBeat: side("trainBeat"), boarding: side("boarding"), required: side("required"), targeted };
}

function parseBeat(value: unknown): Beat | null {
  if (value === null || value === undefined) return null;
  if (!object(value) || !Number.isFinite(timestamp(value.at)) || !text(value.outcome)) throw new TrainViewInvalid();
  return {
    at: timestamp(value.at), outcome: String(value.outcome), visibility: text(value.visibility), placement: parsePlacement(value.placement),
    runnersRead: value.runners_read === true, runnersReason: text(value.runners_reason),
    hostedRefused: typeof value.hosted_refused === "boolean" ? value.hosted_refused : null, park: text(value.park),
  };
}

function parseTrain(value: unknown): Train {
  if (!object(value) || !text(value.repository) || !text(value.target_branch)) throw new TrainViewInvalid();
  const batches = Array.isArray(value.batches) ? value.batches.filter(object).map((batch) => ({
    id: String(batch.batch_id ?? ""), testSha: text(batch.test_sha), state: String(batch.state ?? ""),
    members: Array.isArray(batch.members) ? batch.members.filter(object).map((member) => Number(member.pr)).filter(Number.isFinite) : [],
    since: timestamp(batch.checks_started_at),
  })) : [];
  const queue = Array.isArray(value.queue) ? value.queue.filter(object).map((member) => ({ pr: Number(member.pr) }))
    .filter((member) => Number.isFinite(member.pr)) : [];
  const members = Array.isArray(value.members) ? value.members.filter(object).map((member) => ({
    pr: Number(member.pr), state: String(member.state ?? ""), title: text(member.title) ?? "",
  })).filter((member) => Number.isFinite(member.pr)) : null;
  const landed = Array.isArray(value.landed) ? value.landed.filter(object).map((member) => ({
    pr: Number(member.pr), testSha: text(member.test_sha), at: timestamp(member.at),
  })).filter((member) => Number.isFinite(member.pr)) : [];
  return { repository: String(value.repository), branch: String(value.target_branch), beat: parseBeat(value.beat), batches, queue, members, landed };
}

// 待上车 = 排队里不在任何开着的批里的成员，每个一行；文字取列车一拍报来的 title，没报（老报告、或这个 PR 不在报来的名单里）为 null。
export function waitingToBoard(train: Train): { pr: number; title: string | null }[] {
  const onBoard = new Set(train.batches.flatMap((batch) => batch.members));
  return train.queue.filter((member) => !onBoard.has(member.pr)).map((member) => ({
    pr: member.pr, title: text(train.members?.find((reported) => reported.pr === member.pr)?.title) }));
}

function parseNode(value: unknown): FleetNode {
  if (!object(value) || !text(value.name) || typeof value.silent !== "boolean") throw new TrainViewInvalid();
  const status = STATUSES.find((each) => each === value.status) ?? "off";
  return {
    name: String(value.name), status, heartbeatAt: timestamp(value.heartbeat_at), silent: value.silent,
    packageVersion: text(value.version), selfcheckAt: timestamp(value.selfcheck_at),
    runnerOnline: typeof value.runner_online === "boolean" ? value.runner_online : null, qualified: value.qualified === true,
  };
}

export function parseTrainView(value: unknown): TrainView {
  if (!object(value) || !Number.isFinite(timestamp(value.observed_at)) || !Array.isArray(value.trains) || !Array.isArray(value.nodes))
    throw new TrainViewInvalid();
  return {
    observedAt: timestamp(value.observed_at),
    qualified: typeof value.qualified_nodes === "number" ? value.qualified_nodes : null,
    trains: value.trains.map(parseTrain), nodes: value.nodes.map(parseNode),
  };
}

// 任一列车目标报的是不是公开仓库：私有时在班合格节点 N 是合入硬前提。
export function privateRepository(view: TrainView): boolean {
  return view.trains.some((train) => train.beat !== null && !isPublic(train.beat.visibility));
}

// 红（§二）：一拍停摆；有成员在等而列车停放或一拍失败；私有时在班合格节点 0 台（读不到也红）、托管兜底被拒。
export function trainAlerts(view: TrainView): string[] {
  const out: string[] = [];
  const push = (line: string) => { if (!out.includes(line)) out.push(line); };
  for (const train of view.trains) {
    const beat = train.beat;
    if (!beat) continue;
    const age = minutesSince(beat.at, view.observedAt);
    if (age > BEAT_STALL_MINUTES)
      push("列车一拍 " + age + " 分钟没来（超过 cron " + TRAIN_CRON_MINUTES + " 分钟加作业时限 " + TRAIN_TIMEOUT_MINUTES + " 分钟）");
    if (train.queue.length > 0) {
      if (beat.park) push("有 " + train.queue.length + " 个成员在等，列车停放：" + beat.park);
      else if (beat.outcome !== "ok" && beat.outcome !== "standby")
        push("有 " + train.queue.length + " 个成员在等，列车一拍失败：" + beat.outcome);
    }
    if (isPublic(beat.visibility)) continue;
    if (!beat.runnersRead || view.qualified === null)
      push("在班合格节点台数读不到（" + (beat.runnersReason ?? "原因未报") + "）：上车门轻三项可能没有机器跑");
    else if (view.qualified === 0) push("在班合格节点 0 台：上车门轻三项没有机器跑");
    if (beat.hostedRefused === true) push("重套件已停放（免费额度用完或托管未接）");
  }
  return out;
}

// 黄（§二，只在私有时）：在班节点静默，但 N 不为 0。未装、摘牌、不在班的节点静默只是节点行上的事实。
export function trainWarnings(view: TrainView): string[] {
  if (!privateRepository(view) || view.qualified === null || view.qualified === 0) return [];
  return view.nodes.filter((node) => node.status === "in_shift" && node.silent).map((node) => "在班节点 " + node.name
    + (Number.isFinite(node.heartbeatAt) ? " 已 " + minutesSince(node.heartbeatAt, view.observedAt) + " 分钟没有心跳" : " 尚无心跳"));
}
