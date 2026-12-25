// B7-4b (beta): Linux installed node names. Every installed name is written as the new brand (Whimwren/whimwren/WHIMWREN)
// and the old one (Clued/clued/CLUED) is derived by the one rule nodeName(name, brand); the brand is read from the object
// itself (this file under /opt/whimwren-independent-ci/ is whimwren, otherwise clued), never from a switch. Until the install
// root moves (PR-delta) every node is clued, so the installed names are byte for byte what they are today.
// This file scans the Linux side only (linux/, reinstall/linux/, reinstall/rehearse.py, reinstall/tools/): an old installed
// name may appear only in the exception table below (the C-class items: package-internal paths, install roots, runner names)
// or come out of nodeName. A hand-written old name anywhere else turns CI red.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const WORK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(WORK, rel), "utf8");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(WORK, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

// Every non-test file of the Linux side this PR owns.
const SCANNED = [
  ...walk("linux"),
  ...walk("reinstall/linux"),
  "reinstall/rehearse.py",
  ...walk("reinstall/tools"),
].filter((rel) => !/(^|\/)(test|tests)\//.test(rel) && !/\.test\.[cm]?[jt]s$/.test(rel) && !/(^|\/)test_[^/]*\.py$/.test(rel)
  && !/(^|\/)__pycache__\//.test(rel) && !/\.pyc$/.test(rel));

// C-class exceptions (PLAN-489152fa B7-4b section 2.2 table C; brief item 6): these old names are NOT installed node names
// of the Linux side, or they are package-internal / install-root / runner names that this PR must not touch.
const ALLOWED = [
  /\/opt\/clued-independent-ci(?![a-z0-9-])/g, // install root (delta)
  /\/etc\/clued-independent-ci(?![a-z0-9-])/g, // install root (delta)
  /\/var\/lib\/clued-independent-ci(?![a-z0-9-])/g, // state root (delta)
  /whimwren-independent-ci-trivy-cache/g, // StateDirectory of the worker unit (delta)
  /CluedIndependentCI/g, // Windows install root (C:\ProgramData\CluedIndependentCI; not the Linux side)
  /whimwren-ci-\*/g, // the unit glob as the plans and the docs spell it (F5: both names are listed)
  /whimwren-ci-(?:worker|wsprep|archive)@<jobId>\.service/g, // a comment naming a package-internal unit file
  /whimwren-ci-\[a-z0-9\]\+\(\?:-\[a-z0-9\]\+\)\*-linux-\[0-9\]\{2\}/g, // the runner name pattern, as source text (GitHub registration)
  /(?<![a-z])whimwren-ci-(?:resident-linux|upgrade-linux|sign-qualification-v2\.mjs|install-source-v2)/g, // package file names
  /(?:linux|upgrade-v2|systemd|bin|tools)\/whimwren-ci-/g, // package-internal paths
  /whimwren-ci-(?:worker|wsprep|archive)@\.service/g, // package-internal unit file names (linux/systemd/whimwren-ci-*.service)
  /whimwren-ci-\{worker,wsprep,archive\}@\.service/g, // docs of the package-internal names
  /whimwren-ci-(?:first-install|reinstall)-/g, // staging directories under /root
  /whimwren-ci-[a-z0-9]+(?:-[a-z0-9]+)*-linux-[0-9]{2}/g, // runner name (GitHub registration)
  /whimwren-ci-home-linux-01/g, // an old runner service name in the host checks
  /whimwren-ci-hvsock-memory/g, // package file name of the sysctl drop-in
  /whimwren-ci-\*\@\*\.service/g, // the comment that describes the unit glob in the checks
  /whimwren-runner(?:-slots)?/g, // runner account, distro, its state root
  /CLUED_RUNNER_HOOK/g, // runner hook environment variables of the host runner
  /WhimwrenRunnerSlots/g, // the Windows helper's class name
  /WhimwrenCI(?:Resident|SwapBroker|Upgrader|Linux)?/g, // Windows-side service/class names, and WhimwrenCI-Linux (runner distro)
];

const OLD = /(whimwren-ci-|clued-independent-ci|CluedIndependentCI|whimwren-runner|WhimwrenRunner|WhimwrenCI)/;

function uncovered(line) {
  let rest = line;
  for (const allowed of ALLOWED) rest = rest.replace(allowed, "\u0000");
  const m = rest.match(OLD);
  return m ? m[0] : null;
}

test("Linux side: an old installed node name appears only in the C-class exception table or comes out of nodeName", () => {
  assert.ok(SCANNED.length > 10, "the scan walks the Linux files");
  const hits = [];
  for (const rel of SCANNED) {
    const text = read(rel);
    text.split("\n").forEach((line, i) => {
      const found = uncovered(line);
      // the nodeName definition itself writes the old names: Whimwren->Clued, whimwren->clued, WHIMWREN->CLUED
      if (found && !/node_name|nodeName/.test(line) && !/NODE_BRAND/.test(line)) hits.push(`${rel}:${i + 1}: ${found}: ${line.trim().slice(0, 140)}`);
    });
  }
  assert.deepEqual(hits, [], `old installed names outside the C-class exceptions:\n${hits.join("\n")}`);
});

// The one rule, inline in every bash and python script that writes an installed name: the copies must agree on every input.
const INPUTS = ["whimwren-ci-worker@.service", "whimwren-ci-wsprep@.service", "whimwren-ci-archive@.service", "whimwren-ci-registry-mirror.service", "WhimwrenCI", "whimwren-runner-slots", "WHIMWREN_CI", "no-brand-here"];
const EXPECT_WHIMWREN = ["clued-ci-worker@.service", "clued-ci-wsprep@.service", "clued-ci-archive@.service", "clued-ci-registry-mirror.service", "CluedCI", "clued-runner-slots", "CLUED_CI", "no-brand-here"];

test("nodeName: every python copy gives the old name for the old brand and the name as written for the new one", async () => {
  const py = ["linux/bin/whimwren-ci-resident-linux", "linux/bin/whimwren-ci-upgrade-linux", "linux/bin/whimwren-runner-slots", "linux/host-tuning/whimwren-wsl-host-tuning",
    "linux/host-tuning/whimwren-wsl-memguard", "reinstall/linux/first-install.py", "reinstall/linux/prep.py", "reinstall/rehearse.py"];
  for (const rel of py) {
    const src = read(rel);
    assert.match(src, /^def node_name\(name, brand\)/m, `${rel} carries the inline node_name(name, brand)`);
    const dir = path.join(WORK, path.dirname(rel));
    const base = path.basename(rel);
    const script = [
      "import importlib.machinery, importlib.util, json, sys",
      `loader = importlib.machinery.SourceFileLoader('nm', ${JSON.stringify(path.join(dir, base))})`,
      "spec = importlib.util.spec_from_loader('nm', loader)",
      "m = importlib.util.module_from_spec(spec); loader.exec_module(m)",
      `print(json.dumps([[m.node_name(n, 'clued'), m.node_name(n, 'whimwren')] for n in ${JSON.stringify(INPUTS)}]))`,
    ].join("\n");
    // python3 on Linux, python on Windows (the repo's spelling, ci-required-selection.mjs); a host without one skips
    // this half (the python-test suites import the same copies).
    const r = [process.env.PYTHON, process.platform === "win32" ? "python" : "python3", "python3", "python"].filter(Boolean)
      .map((exe) => spawnSync(exe, ["-I", "-c", script], { encoding: "utf8" })).find((x) => !x.error && x.status === 0);
    if (!r) continue;
    assert.equal(r.status, 0, `${rel}: ${r.stderr}`);
    const got = JSON.parse(r.stdout);
    assert.deepEqual(got.map((x) => x[0]), EXPECT_WHIMWREN, `${rel} node_name(name, 'clued')`);
    assert.deepEqual(got.map((x) => x[1]), INPUTS, `${rel} node_name(name, 'whimwren')`);
  }
});

test("nodeName: every bash copy gives the same answers as the python copies", () => {
  const bashFiles = ["linux/install-resident-linux.sh", "linux/verify-resident-linux.sh", "linux/first-host-prep.sh"];
  for (const rel of bashFiles) {
    const text = read(rel);
    const m = text.match(/(?:^|\n)(nodeName\(\) \{[\s\S]*?\n\})/);
    assert.ok(m, `${rel} carries the inline nodeName function`);
    const body = m[1];
    assert.ok(/s\/Whimwren\/Clued\//.test(body), `${rel} derives the old name from the new one`);
    const script = `set -eu\nNODE_BRAND=clued\n${body}\nfor n in ${INPUTS.map((x) => `'${x}'`).join(" ")}; do printf '%s\\n' "$(nodeName "$n" clued)|$(nodeName "$n" whimwren)"; done`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    if (r.error) continue; // no bash on this host
    assert.equal(r.status, 0, `${rel}: ${r.stderr}`);
    const rows = r.stdout.trim().split("\n").map((l) => l.split("|"));
    assert.deepEqual(rows.map((x) => x[0]), EXPECT_WHIMWREN, `${rel} nodeName(name, clued)`);
    assert.deepEqual(rows.map((x) => x[1]), INPUTS, `${rel} nodeName(name, whimwren)`);
  }
});
