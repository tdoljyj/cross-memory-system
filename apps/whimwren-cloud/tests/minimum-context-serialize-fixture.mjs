// Canonical Context Pack serialization the information-flow tests compare against.
// Copied unchanged in behaviour from serialize() in the archived minimum-context
// compiler (archive/scripts/phase2-qualification/minimum-context-compiler/compiler.mjs,
// history, not edited), so current tests no longer import from archive/. Only
// serialize() is used by these tests; the archived compiler's search read is not.
// Keys are sorted at every level, non-safe-integer numbers are refused, and the
// text ends with one newline: the bytes the database's canonical serializer
// (20260924200000_information_flow_context_policy.sql) must reproduce.
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw Error('UNSAFE_NUMBER');
  return value;
}

export const serialize = (value) => JSON.stringify(stable(value)) + '\n';
