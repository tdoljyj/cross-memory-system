// Task eb3152a9: a test that prints a line starting with Chinese right after one of the runner's V8 frames
// must not crash the test runner. On Node 24.19.0 the parent read the text's bytes as a negative frame
// length and threw "Unable to deserialize cloned data due to invalid or unsupported version", charging an
// uncaughtException to the whole file (production-release-auto.test.mjs, via release-halt.mjs's
// `本次运行：…`). Upstream fixed it from v24.20.0 (nodejs/node#64706); the workflows run 24.21.0.
// The child writes the frame and the text in one write, so this is red on 24.19.0 every time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The child test file is written to a temporary directory at run time, so the repository holds no file
// that imports the test runner without being a test file.
// A test file's child process writes the runner's V8 frames and the tests' own printed text into one stdout
// pipe. Node 24.19.0's parent read the 4 length bytes of whatever followed a frame as a signed length; text
// whose third byte is >= 0x80 made it negative. A single write puts the frame and the text into one pipe
// chunk, so the parent reads them together every time, however busy the machine is.
// The frame's magic is the serializer's own header (its first 2 bytes), not written by hand.
const CHILD = `import test from 'node:test';
import v8 from 'node:v8';

test('a frame followed by Chinese text in one stdout write', () => {
  const serializer = new v8.DefaultSerializer();
  serializer.writeHeader();
  serializer.writeValue({ type: 'test:diagnostic', data: { nesting: 0, message: 'frame' } });
  const payload = serializer.releaseBuffer();
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  process.stdout.write(Buffer.concat([payload.subarray(0, 2), length, payload, Buffer.from('本次运行：rolled_back\\n')]));
});

test('a later test still reports', () => {});
`;

test('text right after a test-runner frame is printed, not deserialized as a frame', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'node-test-stdout-after-frame-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = path.join(dir, 'frame-then-text.mjs');
  writeFileSync(child, CHILD);
  const env = { ...process.env };
  // An independent run, not another file inside this runner's child context (as scripts/run-tests.mjs).
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', child], { encoding: 'utf8', env });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(output, /Unable to deserialize/, output);
  assert.equal(result.status, 0, output);
  assert.match(output, /本次运行/, output);
  assert.match(output, /✔ a later test still reports/, output);
});
