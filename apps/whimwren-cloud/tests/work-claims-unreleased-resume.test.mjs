// Worker fold-in: unreleased_work_claims must reach the resume answer
// (task 2f860ac8). The SQL fold has carried it since 20261229200000,
// but withWorkClaimContext dropped it, so no Agent ever saw it.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, stop } from "esbuild";

const directory = await mkdtemp(path.join(os.tmpdir(), "whimwren-work-claims-"));
const output = path.join(directory, "work-claims.mjs");
await build({
  entryPoints: [fileURLToPath(new URL("../worker/work-claims.ts", import.meta.url))],
  outfile: output,
  bundle: true,
  platform: "node",
  format: "esm",
});
stop();
const { withWorkClaimContext } = await import(pathToFileURL(output).href);

test("resume fold-in passes unreleased_work_claims through with next_step", () => {
  const flagged = [{ claim_id: "c1", task_id: "t1", severity: "hard",
    reasons: ["task_closed_not_released"] }];
  const out = withWorkClaimContext({ status: "restored" }, 80, {
    status: "ok", active_work_claims: [], work_claim_profile: {},
    unreleased_work_claims: flagged,
  });
  assert.deepEqual(out.unreleased_work_claims, flagged);
  assert.match(out.unreleased_work_claims_next_step, /whimwren_work_release/);
});

test("empty or missing unreleased list adds no fields", () => {
  for (const claims of [
    { status: "ok", active_work_claims: [], work_claim_profile: {}, unreleased_work_claims: [] },
    { status: "ok", active_work_claims: [], work_claim_profile: {} },
  ]) {
    const out = withWorkClaimContext({ status: "restored" }, 80, claims);
    assert.equal("unreleased_work_claims" in out, false);
    assert.equal("unreleased_work_claims_next_step" in out, false);
  }
});
