// B8 新旧并存（Whimwren 改名）：协议、记录里的点分标识（contract、schema、policy_version）旧名 clued.<名>、
// 新名 whimwren.<名> 指同一个东西。读侧两个都认；写侧照旧写 clued.<名>，等云端 Worker、数据库函数和已存的行
// 都认新名后再换（见 config/whimwren-rename-map.json 的 b8-repo-code 行）。只认这两个前缀，名字其余部分一字不差。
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
