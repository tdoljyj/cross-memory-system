import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceRoot = fileURLToPath(new URL("./", import.meta.url));
export const appId = "asdk_app_6ad0cb1db0c48191a97bd2bd158836e3";
export const packageName = "dev-6a9f92f8ec908191a9ef87838c60177f";
// Alias key of the registered app. Kept as kooyumi until the new Codex app id is registered: no device check shows
// whether the key changes tool namespaces, so it changes together with the new app id (B6 follow-up).
export const aliasKey = "kooyumi";
const files = [
  ".codex-plugin/plugin.json",
  ".app.json",
  "README.md",
  "validate-package.mjs",
  "validate-package.test.mjs",
].sort();

async function inventory(root, prefix = "") {
  const found = [];
  for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    assert(!entry.isSymbolicLink(), `Symbolic links are not package files: ${relative}`);
    if (entry.isDirectory()) {
      assert.equal(relative, ".codex-plugin", `Package file set contains an unexpected directory: ${relative}`);
      found.push(...await inventory(root, relative));
    } else {
      assert(entry.isFile(), `Unsupported package entry: ${relative}`);
      found.push(relative);
    }
  }
  return found.sort();
}

export async function validatePackage(root, expectedVersion) {
  assert.deepEqual(await inventory(root), files, "Package file set must match the clean source; remove direct MCP configuration and other extra files");
  const manifest = JSON.parse(await readFile(resolve(root, ".codex-plugin/plugin.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest).sort(), ["apps", "author", "description", "interface", "name", "version"], "Unexpected plugin fields, including direct MCP or Skill dependencies");
  assert.equal(manifest.name, packageName);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  if (expectedVersion !== undefined) assert.equal(manifest.version, expectedVersion, "Installed version differs from the source version");
  assert.equal(manifest.apps, "./.app.json");
  assert.equal(manifest.interface.displayName, "Whimwren");
  const app = JSON.parse(await readFile(resolve(root, ".app.json"), "utf8"));
  assert.deepEqual(app, { apps: { [aliasKey]: { id: appId } } }, "Package must contain only the registered Whimwren app");
  return { version: manifest.version, registeredApps: 1, appIds: [appId], mcpServers: [] };
}

if (import.meta.main ?? process.argv[1]?.split(/[\\/]/).pop() === decodeURIComponent(import.meta.url.split('/').pop())) {
  try {
    const source = JSON.parse(await readFile(new URL("./.codex-plugin/plugin.json", import.meta.url), "utf8"));
    const result = await validatePackage(resolve(process.argv[2] ?? sourceRoot), source.version);
    console.log(`Whimwren package valid: ${JSON.stringify(result)}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
