// Task eb3152a9: a test that prints a line starting with Chinese right after one of the runner's V8 frames
// must not crash the test runner. On Node 24.19.0 the parent read the text's bytes as a negative frame
// length and threw "Unable to deserialize cloned data due to invalid or unsupported version", charging an
// uncaughtException to the whole file (production-release-auto.test.mjs, via release-halt.mjs's
// `本次运行：…`). Upstream fixed it from v24.20.0 (nodejs/node#64706); the workflows run 24.21.0.
// The fixture writes the frame and the text in one write, so this is red on 24.19.0 every time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const fixture = fileURLToPath(new URL('./fixtures/node-test-stdout-after-frame.mjs', import.meta.url));

test('text right after a test-runner frame is printed, not deserialized as a frame', () => {
  const env = { ...process.env };
  // An independent run, not another file inside this runner's child context (as scripts/run-tests.mjs).
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', fixture], { encoding: 'utf8', env });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(output, /Unable to deserialize/, output);
  assert.equal(result.status, 0, output);
  assert.match(output, /本次运行/, output);
  assert.match(output, /✔ a later test still reports/, output);
});
