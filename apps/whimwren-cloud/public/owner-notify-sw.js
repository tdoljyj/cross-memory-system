// Owner 确认通知的 service worker（任务 76b9825e；设计 D:/w/tmp/PLAN-owner-confirm-notify-20261205.md §2.3）。
// Worker 推来的载荷是 {request_id, notice}，notice 由库里 owner_request_notice_v1 一处算出
// （what、why、if_approved、if_ignored、confirm_path、expires_at、expires_text）。
// 点通知只打开本站的 /confirm/<请求号>：请求号先校验成小写 UUID，载荷里的任何网址（含 confirm_path）都不用。
// 由 /grants 页以 scope /owner-notify/ 注册：不接管任何页面，只收推送。
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FALLBACK_TAG = "owner-notify";
function text(value) { return typeof value === "string" ? value : ""; }
function read(event) {
  try {
    const value = event.data ? event.data.json() : null;
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}
self.addEventListener("push", (event) => {
  const payload = read(event);
  const id = REQUEST_ID.test(text(payload.request_id)) ? payload.request_id : null;
  const notice = payload.notice && typeof payload.notice === "object" ? payload.notice : {};
  const lines = [
    text(notice.why) && "为什么只能你点：" + text(notice.why),
    text(notice.if_approved) && "点了会怎样：" + text(notice.if_approved),
    text(notice.if_ignored) && "不点会怎样：" + text(notice.if_ignored),
    text(notice.expires_text),
  ].filter(Boolean);
  // 每条推送都要弹出来（userVisibleOnly）：载荷读不出时也弹一条，点开去“我的授权”。
  event.waitUntil(self.registration.showNotification(text(notice.what) || "有一条请求等你确认", {
    body: lines.join("\n"), tag: id ?? FALLBACK_TAG, requireInteraction: true,
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const tag = text(event.notification.tag);
  const path = REQUEST_ID.test(tag) ? "/confirm/" + tag : "/grants";
  event.waitUntil(self.clients.openWindow(self.location.origin + path));
});
