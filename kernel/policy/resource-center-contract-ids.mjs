// B8 新旧并存（Whimwren 改名）：协议、记录里的点分标识（contract、schema、policy_version）旧名 clued.<名>、
// 新名 whimwren.<名> 指同一个东西。读侧两个都认。内核写出去的标识（发给云端的请求、交给云端存库的尝试/证明/观察、
// 本机返回值）一律写新名；云端 Worker 和数据库两种都认（apps/whimwren-cloud/worker/contract-id.ts、
// storage_contract_id_v1）。旧名只在两处还要原样写：被哈希的输入（字节不能变），和本机日志（daily runner 的
// jobs.jsonl、恢复日志、尝试日志、续期状态：升级安装会沿用同一个状态目录，回退到改名前的 bundle 时它只认旧名）。
// 这两处一律用 legacyContractId("whimwren.<名>") 拼出旧名，旧字面量只留在本文件。只认这两个前缀，名字其余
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

/** The clued.<x> form of an id. Only for bytes that are hashed or written to a local journal that a pre-rename
 * bundle still reads; never for a value that is only sent or compared. */
export function legacyContractId(id) {
  return contractIdVariants(id)[0];
}

/** True when value is id under either brand prefix. */
export function isContractId(value, id) {
  return typeof value === "string" && contractIdVariants(id).includes(value);
}
