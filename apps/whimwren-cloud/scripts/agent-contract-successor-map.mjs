#!/usr/bin/env node
// Development-only: the v71 -> v72 successor map (a Project is
// created only on the Owner's explicit instruction) is produced here, by comparing the previous
// document line by line with the current source, never written by hand.
// Not part of the Worker build or of a release input: the release generator is
// scripts/generate-agent-contract.mjs.
//   node apps/whimwren-cloud/scripts/agent-contract-successor-map.mjs [ref]
//   node apps/whimwren-cloud/scripts/agent-contract-successor-map.mjs --check [ref]
//   node apps/whimwren-cloud/scripts/agent-contract-successor-map.mjs check [ref]
// ref defaults to HEAD (run before committing the contract change). The first
// form writes tests/fixtures/agent-contract-v71-v72-map.json; the check forms
// compare it with what would be written and exit 1 when it differs.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const source = new URL("../../../protocol/agent/agent-contract.md", import.meta.url);
const successorMapFile = new URL("../tests/fixtures/agent-contract-v71-v72-map.json", import.meta.url);
const SUCCESSOR_MAP_SCHEMA = "whimwren.agent-contract-project-owner-create-successor/1";

export async function renderSuccessorMap(previousText, nextText) {
  const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");
  const before = previousText.split("\n");
  const after = nextText.split("\n");
  if (before.length !== after.length) throw new Error("successor map expects a line-for-line change");
  const occurrences = text => nextText.split(text).length - 1;
  const edits = [];
  let index = 0;
  while (index < before.length) {
    if (before[index] === after[index]) { index += 1; continue; }
    let end = index;
    let successor = after[end];
    while (occurrences(successor) !== 1) {
      end += 1;
      if (end >= before.length) throw new Error(`no unique successor text at line ${index + 1}`);
      successor = after.slice(index, end + 1).join("\n");
    }
    const id = edits.length === 0 && successor.startsWith("Contract version: ") ? "version" : `line-${index + 1}`;
    edits.push({ id, before: before.slice(index, end + 1).join("\n"), after: successor });
    index = end + 1;
  }
  return JSON.stringify({
    schema: SUCCESSOR_MAP_SCHEMA,
    source_version: Number(/^Contract version: (\d+)$/m.exec(previousText)?.[1] ?? NaN),
    target_version: Number(/^Contract version: (\d+)$/m.exec(nextText)?.[1] ?? NaN),
    source_document_normalized_sha256: sha256(previousText),
    target_document_normalized_sha256: sha256(nextText),
    edits,
  }, null, 2) + "\n";
}

async function previousContractText(ref) {
  const { execFileSync } = await import("node:child_process");
  return execFileSync("git", ["show", `${ref}:protocol/agent/agent-contract.md`], {
    cwd: new URL("../../..", import.meta.url), encoding: "utf8",
  }).replace(/\r\n/g, "\n");
}

if (import.meta.main ?? process.argv[1]?.split(/[\\/]/).pop() === decodeURIComponent(import.meta.url.split('/').pop())) {
  const args = process.argv.slice(2);
  const positional = args.filter(arg => !arg.startsWith("--"));
  const named = positional[0] === "check" || positional[0] === "successor-map-check";
  if (named) positional.shift();
  const check = named || args.includes("--check");
  const next = (await readFile(source, "utf8")).replace(/\r\n/g, "\n");
  const rendered = await renderSuccessorMap(await previousContractText(positional[0] ?? "HEAD"), next);
  if (check) {
    const current = await readFile(successorMapFile, "utf8").catch(() => "");
    if (current !== rendered) {
      console.error("tests/fixtures/agent-contract-v71-v72-map.json is out of date; run node apps/whimwren-cloud/scripts/agent-contract-successor-map.mjs");
      process.exit(1);
    }
    console.log("tests/fixtures/agent-contract-v71-v72-map.json is current");
  } else {
    await writeFile(successorMapFile, rendered);
    console.log("wrote tests/fixtures/agent-contract-v71-v72-map.json");
  }
  process.exit(0);
}
