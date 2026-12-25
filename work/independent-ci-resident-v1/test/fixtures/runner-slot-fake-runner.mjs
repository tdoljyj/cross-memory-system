// A stand-in for Runner.Listener.exe (test/runner-slot.test.mjs): the fake runner body's bin\Runner.Listener.exe is a copy of
// node.exe, so "Runner.Listener.exe run" starts this file as <job root>\run.js (an ES module: the fake
// body carries package.json "type": "module"). Its JIT config (base64 JSON, as the real one is base64) says which job it is. Job 1 leaves what a job could leave behind: a marker in the work root, the profile and TEMP, a
// detached background process and (only as the slot account on a node) a stored credential. Job 2 reports what of it is left.
// One JSON line on stdout, which the slot host writes to the slot's job.log.
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const raw = process.env.ACTIONS_RUNNER_INPUT_JITCONFIG || '';
let config = {};
try { config = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { config = {}; }
const slotAccount = String(process.env.USERNAME || '').toLowerCase() === 'whimwren-runner';
const out = {
  job: config.job ?? null, script: path.basename(process.argv[1] ?? ''), args: process.argv.slice(2), cwd: process.cwd(), envKeys: Object.keys(process.env).sort(),
  jitInEnvironment: raw.length > 0, userProfile: process.env.USERPROFILE || null, temp: process.env.TEMP || null, tmp: process.env.TMP || null,
  hooks: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(ACTIONS_RUNNER_HOOK_|CLUED_RUNNER_HOOK_|WHIMWREN_RUNNER_HOOK_)/i.test(k))),
};
const markers = () => [path.join(process.cwd(), '_work', 'marker-1.txt'), path.join(process.env.USERPROFILE || '', 'marker-1.txt'),
  path.join(process.env.TEMP || '', 'marker-1.txt')];
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

if (config.job === 1) {
  out.markers = markers();
  for (const file of out.markers) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'job 1 was here'); }
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  out.childPid = child.pid;
  if (slotAccount) {
    cp.execFileSync('cmdkey.exe', ['/generic:whimwren-runner-slot-probe', '/user:probe', '/pass:' + crypto.randomBytes(18).toString('base64')], { windowsHide: true });
    out.cmdkey = 'stored';
  } else out.cmdkey = 'not the slot account';
}
if (config.job === 2) {
  const look = [...(Array.isArray(config.look) ? config.look : []), ...markers()];
  out.seen = look.filter(file => fs.existsSync(file));
  out.childAlive = Number.isInteger(config.childPid) ? alive(config.childPid) : null;
  if (slotAccount) {
    const list = cp.execFileSync('cmdkey.exe', ['/list'], { windowsHide: true }).toString('utf8');
    out.cmdkeySeen = list.includes('whimwren-runner-slot-probe');
  }
}
fs.writeSync(1, JSON.stringify(out) + '\n');
