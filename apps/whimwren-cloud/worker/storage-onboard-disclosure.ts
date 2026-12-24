/** Versioned onboarding disclosures. The original /1 read-only consent is
 * retained byte-for-byte; /2 adds the Owner-approved master default; /3 is /2
 * in the Whimwren wording (20261224232000), and /2 is retained byte-for-byte
 * for the attempts confirmed with it. The page
 * shows exactly this text and
 * the Worker renders it again from the same inputs to compute the SHA-256 the
 * database stores with the attempt and in the Owner's Decision. Any change to
 * the text needs a new disclosure version (database first). The page imports
 * this module; it depends only on the scope module (no runtime services).
 */
import { GOOGLE_DRIVE_FILE_SCOPE } from "./storage-google-scopes";
import { renderMasterDisclosure } from "./storage-master-disclosure";
import { contractIs } from "./contract-id";

export const ONBOARD_LEGACY_DISCLOSURE_VERSION = "whimwren.storage-onboard-disclosure/1";
export const ONBOARD_PREVIOUS_DISCLOSURE_VERSION = "whimwren.storage-onboard-disclosure/2";
export const ONBOARD_DISCLOSURE_VERSION = "whimwren.storage-onboard-disclosure/3";
export const ONBOARD_DEFAULT_ROOT_NAME = "Whimwren_资料中心";
export const ONBOARD_DEFAULT_TRACKS: readonly string[] = Object.freeze(["资料", "项目", "归档"]);

export type OnboardRootChoice = { mode: "new"; name: string } | { mode: "picked"; name: string; folder_id: string };
export type OnboardChoice = {
  root: OnboardRootChoice;
  tracks: readonly string[];
  normal_use: boolean;
  default_refresh: boolean;
};

const control = /[\u0000-\u001f\u007f]/;
/** Root folder name: 1-120 characters, trimmed, no control characters. */
export function onboardRootNameValid(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 120 && value === value.trim() && !control.test(value);
}
/** Track names: the 104436 qualification rule; 1-32 distinct names. */
export function onboardTracksValid(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 32 && new Set(value).size === value.length &&
    value.every(track => typeof track === "string" && track.length >= 1 && track.length <= 160 && track === track.trim() &&
      !/[/\\]/.test(track) && !control.test(track) && ![".", "..", "00_从这里开始"].includes(track));
}
export function onboardFolderIdValid(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
}
export function onboardChoiceValid(value: unknown): value is OnboardChoice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const choice = value as Record<string, unknown>, root = choice.root as Record<string, unknown> | undefined;
  if (Object.keys(choice).sort().join(",") !== "default_refresh,normal_use,root,tracks" ||
    typeof choice.normal_use !== "boolean" || typeof choice.default_refresh !== "boolean" || !onboardTracksValid(choice.tracks) ||
    !root || typeof root !== "object" || Array.isArray(root) || !onboardRootNameValid(root.name)) return false;
  if (root.mode === "new") return Object.keys(root).sort().join(",") === "mode,name";
  return root.mode === "picked" && Object.keys(root).sort().join(",") === "folder_id,mode,name" && onboardFolderIdValid(root.folder_id);
}

/** whimwren.storage-normal-use-disclosure/1 (§8.2), with the actual root name. */
export const normalUseDisclosureText = (root: string) =>
  `开启后，你授权的 Agent 可以读取「${root}」内的全部文件，包括你手动上传的文件：文本、文档、表格、PDF 的文字，图片内容，压缩包的目录和其中单个文件；其他文件可通过几分钟内有效的下载链接取回原始内容。视频和音频只读取时长、分辨率、大小等信息。Agent 还可以按内容搜索文件，并在该目录中新建图片、PDF、压缩包等文件（每个最多 20 MB），不会覆盖或删除已有文件；你手动上传的文件 Agent 不能改名、移动或删除。\n` +
  "读取到的内容会发送给该 Agent 所用的模型服务，已经返回的内容无法收回。\n" +
  "Google 页面会显示“查看你 Google 云端硬盘中的所有文件”。Clued 服务端只允许访问所选目录，这个限制由 Clued 保证，不由 Google 保证。\n" +
  "默认每小时额度：读取 256 MB、上传 256 MB。关闭“正常使用”会立即停止读正文、按内容搜索和上传，但不会收回 Google 授权；“撤回全部文件读取授权”会断开该 Google 账号在 Clued 中的所有连接。";

/** The master disclosure as /2 embedded it, before the Whimwren rename; only /2 uses it. */
const previousMasterDisclosure = (root: string) =>
  renderMasterDisclosure(root).replace("Whimwren 服务端将操作限制在这个目录内", "Clued 服务端将操作限制在这个目录内");

/** The full text the Owner confirms with “确认并连接 Google Drive” (§8.1 step 1). */
export function renderOnboardDisclosure(choice: OnboardChoice, version = ONBOARD_DISCLOSURE_VERSION): string {
  const name = choice.root.name, tracks = choice.tracks.map(track => `「${track}」`).join("");
  const current = contractIs(version, ONBOARD_DISCLOSURE_VERSION);
  if (current || contractIs(version, ONBOARD_PREVIOUS_DISCLOSURE_VERSION)) {
    const brand = current ? "Whimwren" : "Clued";
    return `点击“确认并连接 Google Drive”即表示你确认：${brand} 使用你 Google 云端硬盘中的「${name}」作为资料根目录` +
      (choice.root.mode === "new" ? `，在“我的云端硬盘”下新建该目录及子目录${tracks}` : `，并在该目录下新建子目录${tracks}`) +
      "，并以你的名义记录这一决定。" +
      (choice.normal_use ? "\n" + (current ? renderMasterDisclosure(name) : previousMasterDisclosure(name)) + "\n连接完成并取得完整授权后，总开关默认全开。\n"
        : "\n连接完成后，总开关关闭，全部 Agent 文件操作停止。\n") +
      (choice.default_refresh ? `${brand} 会在后台自动续期 Google 授权，直到你关闭或断开连接。` : "") +
      "你可以随时在连接页关闭总开关或断开连接。";
  }
  if (!contractIs(version, ONBOARD_LEGACY_DISCLOSURE_VERSION)) throw new TypeError("unknown onboard disclosure");
  return `点击“确认并连接 Google Drive”即表示你确认：Clued 使用你 Google 云端硬盘中的「${name}」作为资料根目录` +
    (choice.root.mode === "new" ? `，在“我的云端硬盘”下新建该目录及子目录${tracks}` : `，并在该目录下新建子目录${tracks}`) +
    "，并以你的名义记录这一决定；你授权的 Agent 可以在该目录内查看目录结构、新建文件和子目录。" +
    (choice.normal_use ? "\n" + normalUseDisclosureText(name) + "\n" : "") +
    (choice.default_refresh ? "Clued 会在后台自动续期 Google 授权，直到你关闭或断开连接。" : "") +
    "你可以随时在本页关闭或断开连接。";
}

/** The only scope the browser Picker token may carry (§8.1 step 3, m-a). Not a
 * connection scope set. */
export const DRIVE_FILE_SCOPE = GOOGLE_DRIVE_FILE_SCOPE;
/** A Picker access token is accepted only when its granted scopes are exactly
 * {drive.file}; otherwise it is discarded and never revoked (a revoke would end
 * the whole user x client grant, §2.4 item 4). It stays in page memory only. */
export function acceptPickerToken(response: { access_token?: unknown; scope?: unknown; error?: unknown }): string | null {
  if (response.error || typeof response.access_token !== "string" || typeof response.scope !== "string") return null;
  const scopes = new Set(response.scope.trim().split(/\s+/));
  return scopes.size === 1 && scopes.has(DRIVE_FILE_SCOPE) ? response.access_token : null;
}
