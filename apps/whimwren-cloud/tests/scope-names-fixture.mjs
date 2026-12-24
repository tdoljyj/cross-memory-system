import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// Page tests run each page in its own vm with a hand-written require; they all get the real
// lib/scope-names.ts from here, so a page's scope names are never re-typed in a stub.
const exports = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../lib/scope-names.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports });
export const SCOPE_NAMES_MODULE = exports;
export const isScopeNames = name => name.endsWith('/scope-names');
export function requireScopeNames(name) {
  if (isScopeNames(name)) return SCOPE_NAMES_MODULE;
  throw Error(`unexpected import ${name}`);
}
