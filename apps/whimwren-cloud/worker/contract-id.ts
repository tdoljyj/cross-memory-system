/** Whimwren rename B8, step 1 ("accept both"): wherever the Worker compares a storage / resource-center contract
 * id it accepts the id in its clued.<x> form and in its whimwren.<x> form (same suffix). Step 2: writers write the
 * whimwren.<x> form (renamedContract), except where the id is a hash / HMAC / AAD input or is checked strictly by a
 * client outside this Worker; the contract step after that drops the old form.
 * `legacy` is the clued.<x> id the call site compared with before. Not for ids that are hash or HMAC inputs.
 */
type Renamed<T extends string> = T extends `clued.${infer S}` ? `whimwren.${S}` : never;

export function contractIs<T extends `clued.${string}`>(value: unknown, legacy: T): value is T | Renamed<T> {
  return typeof value === "string" && (value === legacy || value === `whimwren.${legacy.slice("clued.".length)}`);
}

/** The whimwren.<x> form of a clued.<x> contract id: what a writer emits from step 2 on. */
export function renamedContract<T extends `clued.${string}`>(legacy: T): Renamed<T> {
  return `whimwren.${legacy.slice("clued.".length)}` as Renamed<T>;
}

const RENAMED_ID = /^whimwren\.(?:storage|resource-center)-[a-z0-9.-]+\/[0-9]+$/;

/** A shallow copy of `value` in which each top-level field holding a whimwren.<x> contract id holds clued.<x>, for
 * code that narrows a typed union by comparing those fields with ===. Anything that is not a plain object, and
 * every other field, is returned unchanged. */
export function legacyContractIds<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) =>
    [key, typeof field === "string" && RENAMED_ID.test(field) ? `clued.${field.slice("whimwren.".length)}` : field])) as T;
}
