/** Whimwren rename B8, step 4 ("contract"): code names storage / resource-center contract ids only in their
 * whimwren.<x> form. The clued.<x> spelling survives only here, as the translation that reads historical values the
 * Owner chose to keep (old job snapshots, receipts, logs) and spells ids whose old bytes a hash, HMAC, AAD or key
 * derivation still depends on, like the database's storage_contract_id_v1 / storage_contract_id_legacy_v1.
 */
const CURRENT = "whimwren.";
const LEGACY = "clued.";
const LEGACY_ID = /^clued\.(?:storage|resource-center)-[a-z0-9.-]+\/[0-9]+$/;

type Legacy<T extends string> = T extends `whimwren.${infer S}` ? `clued.${S}` : never;

/** The clued.<x> form of a whimwren.<x> id. Only for a value that is hashed, signed, encrypted or derived from and
 * must keep the bytes it had before the rename; never for a value the code writes or compares. */
export function legacyContractId<T extends `whimwren.${string}`>(id: T): Legacy<T> {
  return `${LEGACY}${id.slice(CURRENT.length)}` as Legacy<T>;
}

/** Whether `value` is the contract id `id`, as written now or as a historical value under its old name. */
export function contractIs<T extends `whimwren.${string}`>(value: unknown, id: T): value is T | Legacy<T> {
  return typeof value === "string" && (value === id || value === legacyContractId(id));
}

/** The whimwren.<x> form of a contract id read from a historical value or from code outside this app that still
 * spells clued.<x> (the node kernel's constants); any other value is returned unchanged. */
export function currentContractId<T>(value: T): T {
  return (typeof value === "string" && LEGACY_ID.test(value) ? `${CURRENT}${value.slice(LEGACY.length)}` : value) as T;
}

/** A shallow copy of `value` in which each top-level field holding a historical clued.<x> contract id holds its
 * whimwren.<x> form, for code that narrows a typed union by comparing those fields with ===. Anything that is not a
 * plain object, and every other field, is returned unchanged. */
export function currentContractIds<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) =>
    [key, currentContractId(field)])) as T;
}
