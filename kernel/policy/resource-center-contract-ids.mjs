// B8 新旧并存（Whimwren 改名）：协议、记录里的点分标识（contract、schema、policy_version）旧名 clued.<名>、
// 新名 whimwren.<名> 指同一个东西。读侧两个都认。发给云端、云端已两种都认的请求标识（authority、write、renewal
// 请求，存储客户端来源快照）写新名；本机日志、哈希输入和云端 Worker 打包进去的模块照旧写 clued.<名>，等所有装着的
// 节点和已存的行都认新名后再换（见 config/whimwren-rename-map.json 的 b8-repo-code 行）。只认这两个前缀，名字其余
// 部分一字不差。
const OLD_PREFIX = "clued.";
const NEW_PREFIX = "whimwren.";

/** The two spellings of one dotted identifier: [old, new]. */
export function contractIdVariants(id) {
  const rest = typeof id !== "string" ? null
    : id.startsWith(OLD_PREFIX) ? id.slice(OLD_PREFIX.length)
    : id.startsWith(NEW_PREFIX) ? id.slice(NEW_PREFIX.length) : null;
  if (!rest) throw new TypeError("contract id must start with clued. or whimwren.");
  return Object.freeze([OLD_PREFIX + rest, NEW_PREFIX + rest]);
}

/** True when value is id under either brand prefix. */
export function isContractId(value, id) {
  return typeof value === "string" && contractIdVariants(id).includes(value);
}
