import LegalShell, { type Bilingual, type Section } from "./LegalShell";

// Public page: no sign-in, no network. Every statement below is backed by the
// code (see the task report); change the text only together with the code.
// Data only: LegalShell renders the sections itself (server components cannot
// pass functions to client components).

const SECTIONS: Section[] = [
  {
    h: { "zh-CN": "我们是谁", en: "Who we are" },
    p: {
      "zh-CN": ["Whimwren（网址 whimwren.com）是一个让你和你使用的 AI 助手（Agent）共用一份记录与文件资料的服务，由 Chase Chan 运营。本页说明我们处理哪些数据、为什么处理，以及你能怎么控制。"],
      en: ["Whimwren (whimwren.com) lets you and the AI assistants (agents) you use share one set of records and files, and is operated by Chase Chan. This page explains what data we handle, why, and how you stay in control."],
    },
  },
  {
    h: { "zh-CN": "登录与账号信息", en: "Sign-in and account data" },
    p: {
      "zh-CN": [
        "你用电子邮箱和密码注册、登录；注册时需要通过确认邮件验证邮箱。账号认证由 Supabase 认证服务提供，我们收到并保存的账号信息是你的邮箱地址和账号标识。",
        "Claude、ChatGPT 等 Agent 客户端通过 OAuth 连接到本服务，你在授权页确认后，才会获得你授权范围内的访问权；你可以在连接管理页随时撤销。",
      ],
      en: [
        "You register and sign in with an email address and password; registration requires confirming the address through a confirmation email. Authentication is provided by the Supabase authentication service. The account data we receive and keep is your email address and account identifier.",
        "Agent clients such as Claude and ChatGPT connect to this service through OAuth. They get access within the scope you approve on the consent page, and you can revoke it at any time on the connections page.",
      ],
    },
  },
  {
    h: { "zh-CN": "你存入的记录与文件", en: "Records and files you store" },
    p: {
      "zh-CN": [
        "你或你授权的 Agent 写入的记录（决定、任务、笔记、证据等）保存在我们的数据库（Supabase）中，并与你的账号绑定，Agent 只能在你授权的范围内读取。",
        "处理文件任务时，临时文件会放在 Cloudflare 的暂存存储（R2）里，用于完成该任务；登录与授权流程中的临时状态保存在 Cloudflare KV。服务本身运行在 Cloudflare Workers 上。",
      ],
      en: [
        "Records written by you or by an agent you authorize (decisions, tasks, notes, evidence and so on) are stored in our database (Supabase) and tied to your account. Agents can read them only within the scope you authorize.",
        "While a file task is processed, temporary files sit in Cloudflare staging storage (R2) for the purpose of completing that task, and temporary state of sign-in and authorization flows is kept in Cloudflare KV. The service itself runs on Cloudflare Workers.",
      ],
    },
  },
  {
    h: { "zh-CN": "Google Drive 连接", en: "Google Drive connection" },
    p: {
      "zh-CN": [
        "Google Drive 连接是可选的，只在你主动点击连接并在 Google 授权页同意后才建立。我们按你选择的档位向 Google 申请以下权限：drive.file（本服务创建或你用选择器选中的文件）、drive.metadata.readonly（查看文件名和目录结构）、drive.readonly（读取你指定资料目录内的文件内容），以及在你开启修改功能时的 drive（创建、修改、移动、移入回收站）。",
        "服务端把所有操作限制在你选定的资料根目录内；但 Google 授权页显示的范围覆盖整个云端硬盘，这一限制由我们的服务保证，不由 Google 保证。",
        "授权取得的访问凭据以加密形式保存在我们的数据库中，加密密钥保存在部署配置里，不保存在数据库；凭据只在服务端使用，不会返回给浏览器或 Agent。",
        "你授权的 Agent 读取到的文件内容，会被发送给该 Agent 所用的模型服务；已经返回的内容无法收回。",
        "断开：在连接管理页点击“断开网盘连接”，会停止该连接的后续存储操作与后台续签，不删除你 Google Drive 里的文件。你也可以随时在 Google 账号的“第三方应用和服务”中移除本服务，这会收回授权并断开该账号的所有连接。",
      ],
      en: [
        "The Google Drive connection is optional and is only created after you choose to connect and approve it on Google's consent screen. Depending on the level you pick, we request these permissions from Google: drive.file (files this service creates or you select with the picker), drive.metadata.readonly (file names and folder structure), drive.readonly (contents of files inside the data folder you designate), and, only if you turn on editing, drive (create, modify, move, move to trash).",
        "The server restricts every operation to the data root folder you choose. The scope shown on Google's consent screen, however, covers the whole Drive; the restriction is enforced by our service, not by Google.",
        "The access credentials obtained from Google are stored encrypted in our database. The encryption key is held in deployment configuration, not in the database. Credentials are used only on the server and are never returned to the browser or to an agent.",
        "File content read by an agent you authorize is sent to the model service that agent uses; content already returned cannot be taken back.",
        "Disconnecting: choose \"Disconnect\" on the connections page to stop all further storage operations and background renewal for that connection. Your files in Google Drive are not deleted. You can also remove this service at any time under \"Third-party apps and services\" in your Google account, which withdraws the authorization and disconnects every connection of that account.",
      ],
    },
  },
  {
    h: { "zh-CN": "Google 用户数据的使用限制（Limited Use）", en: "Google user data: Limited Use" },
    p: {
      "zh-CN": ["Whimwren 对从 Google API 获得的信息的使用和向其他应用的转移，将遵守 Google API 服务用户数据政策，包括其中的有限使用（Limited Use）要求。我们从 Google API 获得的数据只用于向你提供你所启用的网盘功能（包括按你的指示，经你授权的 Agent 读取并传给其模型服务）；不转让给第三方（为提供该功能所必需、或法律要求的情况除外），不用于投放广告，不出售，也不用于训练通用人工智能或机器学习模型。",
        "除非你明确同意、为安全调查或排障所必需、或法律要求，我们不会人工查看你通过 Google 授权提供的数据。"],
      en: ["Whimwren's use and transfer to any other app of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements. Data obtained from Google APIs is used only to provide the Drive features you enabled (including reads, on your instruction, by an agent you authorize, with the content passed to that agent's model service). It is not transferred to third parties (except as necessary to provide those features or as required by law), not used for advertising, not sold, and not used to train generalized AI or machine-learning models.",
        "We do not let humans read data you provide through Google authorization unless you explicitly consent, it is necessary for security investigation or troubleshooting, or the law requires it."],
    },
  },
  {
    h: { "zh-CN": "统计、广告与出售数据", en: "Analytics, advertising and sale of data" },
    p: {
      "zh-CN": ["本服务页面不嵌入第三方统计、广告或追踪脚本，我们不出售你的数据。浏览器里只保存界面语言偏好和登录会话所需的信息。"],
      en: ["The service's pages embed no third-party analytics, advertising or tracking scripts, and we do not sell your data. Your browser only keeps your interface-language preference and what the sign-in session needs."],
    },
  },
  {
    h: { "zh-CN": "删除与你的选择", en: "Deletion and your choices" },
    p: {
      "zh-CN": [
        "你可以随时在连接管理页撤销 Agent 授权、断开 Google Drive 连接，并停止使用本服务。",
        "我们没有在页面里承诺固定的保留期限。如需删除你的账号或数据、撤销授权，或有任何隐私问题，请发邮件至 support@whimwren.com。",
      ],
      en: [
        "You can revoke agent authorizations, disconnect Google Drive and stop using the service at any time on the connections page.",
        "We do not state a fixed retention period on this page. To have your account or data deleted, to withdraw an authorization, or for any privacy question, email support@whimwren.com.",
      ],
    },
  },
  {
    h: { "zh-CN": "联系我们", en: "Contact" },
    p: {
      "zh-CN": ["本服务由 Chase Chan 运营。数据删除、撤销授权和问题反馈，请联系 support@whimwren.com。"],
      en: ["Whimwren is operated by Chase Chan. For data deletion, withdrawing authorization or any question, contact support@whimwren.com."],
    },
  },
  {
    h: { "zh-CN": "政策更新", en: "Changes" },
    p: {
      "zh-CN": ["本政策可能更新，更新后的版本会发布在本页并修改“最后更新”日期。"],
      en: ["This policy may change; the updated version will be published on this page with a new \"Last updated\" date."],
    },
  },
];

const TITLE: Bilingual<string> = { "zh-CN": "隐私政策", en: "Privacy Policy" };
const UPDATED: Bilingual<string> = { "zh-CN": "最后更新：2026-12-20", en: "Last updated: 2026-12-20" };
const HOME: Bilingual<string> = { "zh-CN": "返回首页", en: "Back to home" };

export default function PrivacyPage() {
  return (
    <LegalShell title={TITLE} updated={UPDATED} home={HOME} sections={SECTIONS} />
  );
}
