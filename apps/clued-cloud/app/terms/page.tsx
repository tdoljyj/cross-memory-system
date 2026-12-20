import LegalShell, { Para, type Bilingual, type Locale } from "../privacy/LegalShell";

// Public page: no sign-in, no network.
type Section = { h: Bilingual<string>; p: Bilingual<string[]> };

const SECTIONS: Section[] = [
  {
    h: { "zh-CN": "使用本服务", en: "Using the service" },
    p: {
      "zh-CN": ["使用 Whimwren（whimwren.com）即表示你同意本条款；本服务由 Chase Chan 运营。如果不同意，请不要使用本服务。"],
      en: ["By using Whimwren (whimwren.com) you agree to these terms; Whimwren is operated by Chase Chan. If you do not agree, please do not use the service."],
    },
  },
  {
    h: { "zh-CN": "按现状提供", en: "Provided as is" },
    p: {
      "zh-CN": ["本服务按“现状”和“可用”状态提供，不附带任何明示或暗示的保证。服务可能中断、变更或停止，我们不保证它始终可用或没有错误。"],
      en: ["The service is provided \"as is\" and \"as available\", without warranties of any kind, express or implied. It may be interrupted, changed or discontinued, and we do not guarantee that it is always available or error-free."],
    },
  },
  {
    h: { "zh-CN": "你的内容与责任", en: "Your content and responsibility" },
    p: {
      "zh-CN": ["你对自己存入的记录和文件，以及你授权的 Agent 代你执行的操作负责。请只存入你有权存放的内容，并妥善管理你的账号、密码与授权。你的内容仍归你所有。"],
      en: ["You are responsible for the records and files you store and for actions an agent takes on your behalf under your authorization. Store only content you have the right to store, and keep your account, password and authorizations safe. Your content remains yours."],
    },
  },
  {
    h: { "zh-CN": "停止使用与删除", en: "Stopping and deletion" },
    p: {
      "zh-CN": ["你可以随时停止使用本服务并断开连接。数据处理的细节见隐私政策。"],
      en: ["You may stop using the service and disconnect integrations at any time. See the Privacy Policy for how data is handled."],
    },
  },
  {
    h: { "zh-CN": "联系我们", en: "Contact" },
    p: {
      "zh-CN": ["本服务由 Chase Chan 运营。对本条款或服务有任何问题，请联系 support@whimwren.com。"],
      en: ["Whimwren is operated by Chase Chan. For any question about these terms or the service, contact support@whimwren.com."],
    },
  },
  {
    h: { "zh-CN": "条款更新", en: "Changes to these terms" },
    p: {
      "zh-CN": ["本条款可能更新，更新后的版本会发布在本页并修改“最后更新”日期；更新后继续使用即视为接受。"],
      en: ["These terms may change. The updated version will be published on this page with a new \"Last updated\" date, and continued use means you accept it."],
    },
  },
];

const TITLE: Bilingual<string> = { "zh-CN": "服务条款", en: "Terms of Service" };
const UPDATED: Bilingual<string> = { "zh-CN": "最后更新：2026-12-20", en: "Last updated: 2026-12-20" };
const HOME: Bilingual<string> = { "zh-CN": "返回首页", en: "Back to home" };

export default function TermsPage() {
  return (
    <LegalShell title={TITLE} updated={UPDATED} home={HOME}>
      {(locale: Locale) => SECTIONS.map(section => (
        <section key={section.h.en}>
          <h2>{section.h[locale]}</h2>
          {section.p[locale].map(text => <Para key={text} text={text} />)}
        </section>
      ))}
    </LegalShell>
  );
}
