import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { aliasKey, appId, packageName, validatePackage } from "./validate-package.mjs";

const sourceRoot = fileURLToPath(new URL("./", import.meta.url));
const version = JSON.parse(await readFile(join(sourceRoot, ".codex-plugin/plugin.json"), "utf8")).version;
const legacyAppId = "asdk_app_6a9f92f8ec908191a9ef87838c60177f";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "whimwren-package-"));
  t.after(async () => {
    assert(resolve(root).startsWith(resolve(tmpdir()) + "/") || resolve(root).startsWith(resolve(tmpdir()) + "\\"));
    await rm(root, { recursive: true, force: true });
  });
  await cp(sourceRoot, root, { recursive: true });
  return root;
}

test("clean source contains only the registered Whimwren app and retains the local package identity", async () => {
  assert.deepEqual(await validatePackage(sourceRoot, version), {
    version: version, registeredApps: 1, appIds: [appId], mcpServers: [],
  });
  const manifest = JSON.parse(await readFile(join(sourceRoot, ".codex-plugin/plugin.json"), "utf8"));
  assert.equal(manifest.name, packageName);
  assert.equal(manifest.interface.displayName, "Whimwren");
  assert.equal(manifest.apps, "./.app.json");
  assert.equal(Object.hasOwn(manifest, "mcpServers"), false);
  assert.deepEqual(JSON.parse(await readFile(join(sourceRoot, ".app.json"), "utf8")), {
    apps: { [aliasKey]: { id: appId } },
  });
});

test("the old registered Clued app ID is rejected", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, ".app.json"), JSON.stringify({ apps: { [aliasKey]: { id: legacyAppId } } }));
  await assert.rejects(validatePackage(root, version), /only the registered Whimwren app/);
});

test("multiple aliases are rejected even when they reference the same registered app", async (t) => {
  for (const aliasId of [appId, legacyAppId]) {
    const root = await fixture(t);
    await writeFile(join(root, ".app.json"), JSON.stringify({
      apps: { [aliasKey]: { id: appId }, clued: { id: aliasId } },
    }));
    await assert.rejects(validatePackage(root, version), /only the registered Whimwren app/);
  }
});

test("app declarations have no additional fields or alternate aliases", async (t) => {
  for (const declaration of [
    { apps: { [aliasKey]: { id: appId, optional: true } } },
    { apps: { other: { id: appId } } },
    { apps: { whimwren: { id: appId } } },
    { apps: { clued: { id: appId } } },
    { apps: { [aliasKey]: { id: appId } }, mcpServers: {} },
  ]) {
    const root = await fixture(t);
    await writeFile(join(root, ".app.json"), JSON.stringify(declaration));
    await assert.rejects(validatePackage(root, version), /only the registered Whimwren app/);
  }
});

test("residual compatibility or portable MCP files fail the exact inventory", async (t) => {
  for (const filename of [".mcp.json", "mcp.json"]) {
    const root = await fixture(t);
    await writeFile(join(root, filename), JSON.stringify({
      mcpServers: { kooyumi: { type: "http", url: "https://kooyumi.pixelgrav.com/mcp" } },
    }));
    await assert.rejects(validatePackage(root, version), /Package file set/);
  }
});

test("manifest direct MCP and Skill dependencies fail validation", async (t) => {
  for (const extra of [
    { mcpServers: "./.mcp.json" },
    { mcpServers: { kooyumi: { type: "http", url: "https://kooyumi.pixelgrav.com/mcp" } } },
    { skills: "./skills" },
  ]) {
    const root = await fixture(t);
    const path = join(root, ".codex-plugin/plugin.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...manifest, ...extra }));
    await assert.rejects(validatePackage(root, version), /Unexpected plugin fields/);
  }
});

test("an extra bundled Skill fails the exact package inventory", async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, "skills/whimwren"), { recursive: true });
  await writeFile(join(root, "skills/whimwren/SKILL.md"), "---\nname: whimwren\ndescription: Fixture only\n---\n");
  await assert.rejects(validatePackage(root, version), /Package file set/);
});

test("the alias key stays kooyumi until the new Codex app id is registered", () => {
  // Not renamed in B6 PR-5: no Codex device check shows whether the alias key changes tool namespaces.
  // It changes together with the new app id (B6 follow-up).
  assert.equal(aliasKey, "kooyumi");
});

test("no package text file carries the old BeamingFace brand", async () => {
  for (const name of [".codex-plugin/plugin.json", ".app.json", "README.md", "validate-package.mjs"]) {
    assert.doesNotMatch(await readFile(join(sourceRoot, name), "utf8"), /BeamingFace/i, name);
  }
});
