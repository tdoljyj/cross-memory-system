// readBounded (store.mjs) allocates `maximum + 1` bytes whatever the file holds. store.mjs is in the upgrader's frozen copy
// (tools/build-package.mjs upgraderCopy; test/package.test.mjs pins its manifest), so it stays byte for byte. A caller with a
// large bound reads through here: readBounded gets the file's own size, never more than `maximum`, and keeps all its checks.
import fs from 'node:fs/promises';
import { readBounded } from './store.mjs';
export const readSized = async (file, maximum, code) => readBounded(file, Math.min((await fs.lstat(file)).size, maximum), code);
