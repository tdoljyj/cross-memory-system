// Runner registration labels come from node-profiles.json only (task 2300bcd8, PLAN B7-4b section 3.4).
// bootstrap-linux-runner.sh and bootstrap-windows-runner.ps1 print the labels their --print-labels/-PrintLabels
// switch derives for a runner name, before any download, token prompt or elevation; validate_node_profiles.py
// refuses a bootstrap that still carries a literal label list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SH = path.join(HERE, 'bootstrap-linux-runner.sh');
const PS1 = path.join(HERE, 'bootstrap-windows-runner.ps1');
const PROFILES = path.join(HERE, 'node-profiles.json');
const VALIDATOR = path.join(HERE, 'validate_node_profiles.py');

const inventory = JSON.parse(readFileSync(PROFILES, 'utf8'));

function residentRunners() {
  const entries = [];
  for (const host of inventory.hosts) {
    for (const runner of [host.windows_runner, host.linux_runner, ...(host.additional_linux_runners ?? [])]) {
      if (!runner || (runner.state ?? host.state) === 'retired') continue;
      entries.push({ host, runner, profile: inventory.runner_profiles[runner.profile] });
    }
  }
  return entries;
}

// The slotTable rule (scripts/ci/runner-jit/worker.ts:48-71): required_custom_labels without the OS label,
// the runner's capabilities, site-<site> and its route label, deduplicated in that order.
function expectedLabels(host, runner, profile) {
  return [...new Set([
    ...profile.required_custom_labels.filter((label) => label !== profile.os),
    ...(runner.capabilities ?? []),
    `site-${host.site}`,
    ...(typeof runner.route_label === 'string' ? [runner.route_label] : []),
  ])];
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', ...options });
}

function bashLabels(script, name) {
  return run('bash', [script, '--print-labels', '--runner-name', name]);
}

function powershellLabels(script, name) {
  return run('powershell', ['-NoProfile', '-File', script, '-PrintLabels', '-RunnerName', name]);
}

function pythonCommand() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const candidate of candidates) {
    const probe = run(candidate, ['--version']);
    if (probe.status === 0) return candidate;
  }
  throw new Error('no python interpreter on PATH');
}

function printedLabels(result) {
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}: ${result.stderr}`);
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  assert.equal(lines.length, 1, `expected exactly one line on stdout, got: ${JSON.stringify(result.stdout)}`);
  return lines[0].split(',');
}

function copyProfiles(dir, mutate) {
  const data = JSON.parse(readFileSync(PROFILES, 'utf8'));
  mutate(data);
  const target = path.join(dir, 'node-profiles.json');
  writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return target;
}

test('linux bootstrap prints node-profiles labels for every resident linux runner', () => {
  const linux = residentRunners().filter(({ profile }) => profile.os === 'Linux');
  assert.ok(linux.length > 0, 'node-profiles.json must list a resident linux runner');
  for (const { host, runner, profile } of linux) {
    const expected = expectedLabels(host, runner, profile);
    const labels = printedLabels(bashLabels(SH, runner.name));
    assert.deepEqual(labels, expected, `labels for ${runner.name}`);
    assert.ok(labels.includes('whimwren') && !labels.includes('whimwren'),
      `${runner.name} carries the whimwren label and not the retired whimwren one: ${labels.join(',')}`);
  }
});

test('windows bootstrap prints node-profiles labels for every resident windows runner', (t) => {
  if (process.platform !== 'win32') {
    t.skip('the Windows bootstrap runs on win32 only');
    return;
  }
  const windows = residentRunners().filter(({ profile }) => profile.os === 'Windows');
  assert.ok(windows.length > 0, 'node-profiles.json must list a resident windows runner');
  for (const { host, runner, profile } of windows) {
    const expected = expectedLabels(host, runner, profile);
    const labels = printedLabels(powershellLabels(PS1, runner.name));
    assert.deepEqual(labels, expected, `labels for ${runner.name}`);
    assert.ok(labels.includes('whimwren') && !labels.includes('whimwren'),
      `${runner.name} carries the whimwren label and not the retired whimwren one: ${labels.join(',')}`);
  }
});

test('a runner name absent from node-profiles is refused without side effects', () => {
  const missing = 'whimwren-ci-other-linux-99';
  const linux = bashLabels(SH, missing);
  assert.notEqual(linux.status, 0, 'bash bootstrap must refuse an unknown runner name');
  if (process.platform === 'win32') {
    const windows = powershellLabels(PS1, missing);
    assert.notEqual(windows.status, 0, 'powershell bootstrap must refuse an unknown runner name');
  }
});

test('a profile carrying whimwren prints it for both bootstraps', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whimwren-bootstrap-labels-'));
  try {
    const linuxScript = path.join(dir, 'bootstrap-linux-runner.sh');
    const windowsScript = path.join(dir, 'bootstrap-windows-runner.ps1');
    copyFileSync(SH, linuxScript);
    copyFileSync(PS1, windowsScript);
    const profilePath = copyProfiles(dir, (data) => {
      for (const profile of Object.values(data.runner_profiles)) {
        if (!profile.required_custom_labels.includes('whimwren')) {
          profile.required_custom_labels = ['whimwren', ...profile.required_custom_labels];
        }
      }
    });
    assert.ok(readFileSync(profilePath, 'utf8').includes('whimwren'));
    for (const { host, runner, profile } of residentRunners()) {
      const expected = expectedLabels(host, runner, { ...profile, required_custom_labels: ['whimwren', ...profile.required_custom_labels.filter((label) => label !== 'whimwren')] });
      assert.ok(expected.includes('whimwren'));
      if (profile.os === 'Linux') {
        const labels = printedLabels(bashLabels(linuxScript, runner.name));
        assert.deepEqual(labels, expected, `labels for ${runner.name}`);
        assert.ok(labels.includes('whimwren'), `${runner.name} must print whimwren`);
      } else if (process.platform === 'win32') {
        const labels = printedLabels(powershellLabels(windowsScript, runner.name));
        assert.deepEqual(labels, expected, `labels for ${runner.name}`);
        assert.ok(labels.includes('whimwren'), `${runner.name} must print whimwren`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validate_node_profiles.py refuses a bootstrap carrying a literal label list', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whimwren-bootstrap-validate-'));
  try {
    const base = path.join(dir, 'scripts', 'ci', 'self-hosted');
    mkdirSync(base, { recursive: true });
    copyFileSync(VALIDATOR, path.join(base, 'validate_node_profiles.py'));
    copyFileSync(PROFILES, path.join(base, 'node-profiles.json'));
    const linuxScript = path.join(base, 'bootstrap-linux-runner.sh');
    const windowsScript = path.join(base, 'bootstrap-windows-runner.ps1');
    copyFileSync(SH, linuxScript);
    copyFileSync(PS1, windowsScript);
    const python = pythonCommand();
    const clean = run(python, ['-I', '-B', path.join(base, 'validate_node_profiles.py')]);
    assert.equal(clean.status, 0, `the copied bootstraps must validate clean: ${clean.stdout}${clean.stderr}`);

    const cases = [
      [linuxScript, '\nlabels="whimwren,pool-general,site-home"\n'],
      [windowsScript, "\n$customLabels = @('whimwren', 'pool-general', 'site-home')\n"],
      [linuxScript, '\nlabels="whimwren,pool-general,site-home"\n'],
      [windowsScript, "\n$customLabels = @('whimwren', 'pool-general', 'site-home')\n"],
    ];
    for (const [file, injected] of cases) {
      const original = readFileSync(file, 'utf8');
      writeFileSync(file, `${original}${injected}`, 'utf8');
      try {
        const result = run(python, ['-I', '-B', path.join(base, 'validate_node_profiles.py')]);
        assert.notEqual(result.status, 0, `${path.basename(file)} with a literal label list must fail`);
        assert.match(result.stdout, /BOOTSTRAP_LABELS_NOT_FROM_PROFILE/,
          `${path.basename(file)}: ${result.stdout}${result.stderr}`);
      } finally {
        writeFileSync(file, original, 'utf8');
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validate_node_profiles.py requires the whimwren label and refuses the retired whimwren label (B7)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whimwren-bootstrap-brand-'));
  try {
    const base = path.join(dir, 'scripts', 'ci', 'self-hosted');
    mkdirSync(base, { recursive: true });
    copyFileSync(VALIDATOR, path.join(base, 'validate_node_profiles.py'));
    copyFileSync(SH, path.join(base, 'bootstrap-linux-runner.sh'));
    copyFileSync(PS1, path.join(base, 'bootstrap-windows-runner.ps1'));
    const python = pythonCommand();
    const validate = () => run(python, ['-I', '-B', path.join(base, 'validate_node_profiles.py')]);
    copyProfiles(base, () => {});
    const clean = validate();
    assert.equal(clean.status, 0, `the current profiles validate clean: ${clean.stdout}${clean.stderr}`);
    const cases = [
      ['whimwren added back', (profile) => profile.required_custom_labels.splice(1, 0, 'whimwren'), /still carries the retired whimwren label/],
      ['whimwren as optional', (profile) => profile.optional_custom_labels.push('whimwren'), /still carries the retired whimwren label/],
      ['whimwren dropped', (profile) => profile.required_custom_labels.splice(profile.required_custom_labels.indexOf('whimwren'), 1), /must require the whimwren label/],
    ];
    for (const [why, mutate, message] of cases) {
      for (const name of Object.keys(inventory.runner_profiles)) {
        copyProfiles(base, (data) => mutate(data.runner_profiles[name]));
        const result = validate();
        assert.notEqual(result.status, 0, `${why} in ${name} must fail`);
        assert.match(result.stdout, message, `${why} in ${name}: ${result.stdout}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Linux bootstrap installs the whimwren containment drop-in and --replace removes both names (B4)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whimwren-bootstrap-dropin-'));
  try {
    const base = path.join(dir, 'scripts', 'ci', 'self-hosted');
    mkdirSync(base, { recursive: true });
    for (const file of [VALIDATOR, PROFILES, PS1]) copyFileSync(file, path.join(base, path.basename(file)));
    const linuxScript = path.join(base, 'bootstrap-linux-runner.sh');
    const source = readFileSync(SH, 'utf8');
    const python = pythonCommand();
    const validate = (text) => {
      writeFileSync(linuxScript, text, 'utf8');
      return run(python, ['-I', '-B', path.join(base, 'validate_node_profiles.py')]);
    };
    const install = 'dropin_path="${dropin_dir}/20-whimwren-process-containment.conf"';
    const removals = ['whimwren', 'whimwren'].map((brand) => `"/etc/systemd/system/\${old_unit}.d/20-${brand}-process-containment.conf"`);
    for (const fragment of [install, ...removals]) {
      assert.equal(source.split(fragment).length, 2, `the bootstrap carries ${fragment} once`);
    }
    const clean = validate(source);
    assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`);
    const broken = [source.replace(install, install.replace('whimwren', 'whimwren')), ...removals.map((path_) => source.replace(path_, ''))];
    for (const text of broken) {
      const result = validate(text);
      assert.notEqual(result.status, 0);
      assert.match(result.stdout, /Linux bootstrap service containment drift/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
