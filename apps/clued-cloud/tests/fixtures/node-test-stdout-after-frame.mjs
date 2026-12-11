// Fixture for node-test-stdout-after-frame.test.mjs (task eb3152a9). Not a *.test.mjs file, so no suite lists it.
//
// A test file's child process writes the runner's V8 frames and the tests' own printed text into one stdout
// pipe. Node 24.19.0's parent read the 4 length bytes of whatever followed a frame as a signed length; text
// whose third byte is >= 0x80 (a line starting with Chinese, as release-halt.mjs's `本次运行：…`) made it
// negative and the parent deserialized garbage: "Unable to deserialize cloned data …", charged to the file
// as an uncaughtException. A single write puts the frame and the text into one pipe chunk, so the parent
// reads them together every time, however busy the machine is.
import test from 'node:test';
import v8 from 'node:v8';

test('a frame followed by Chinese text in one stdout write', () => {
  const serializer = new v8.DefaultSerializer();
  serializer.writeHeader();
  serializer.writeValue({ type: 'test:diagnostic', data: { nesting: 0, message: 'frame' } });
  const payload = serializer.releaseBuffer();
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  // The frame's magic is the serializer's own header (its first 2 bytes), not written by hand.
  process.stdout.write(Buffer.concat([payload.subarray(0, 2), length, payload, Buffer.from('本次运行：rolled_back\n')]));
});

test('a later test still reports', () => {});
