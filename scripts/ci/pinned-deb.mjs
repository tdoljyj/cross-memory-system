#!/usr/bin/env node
// 取 config/ci-toolchain.json 钉住的一个 .deb（linux.debs.<名>：pool 路径与 SHA-256）写到 <输出>（任务 ae9796a9）。
// 按 linux.debSources 顺序取，字节只凭钉住的 SHA-256 认；某处取不到或不符换下一处，都不行时一次列全、退出 1。
// 快照排最后：上游 pool 会删被取代的版本，快照不删（与 fleet prereq-manifest.json 同一原则）。
//   node scripts/ci/pinned-deb.mjs <名> <输出>
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export async function fetchPinnedDeb(policy, name, { fetchImpl = fetch } = {}) {
  const pin = policy?.linux?.debs?.[name];
  const sources = policy?.linux?.debSources;
  if (!/^pool\/\S+\.deb$/.test(pin?.path ?? '') || !/^[0-9a-f]{64}$/.test(pin?.sha256 ?? '')
      || !Array.isArray(sources) || sources.length === 0) {
    throw new Error(`config/ci-toolchain.json 没有钉住 ${name}（linux.debs.${name} 的 path、sha256，linux.debSources）`);
  }
  const failures = [];
  for (const source of sources) {
    const url = `${source}/${pin.path}`;
    try {
      const response = await fetchImpl(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== pin.sha256) throw new Error(`SHA-256 为 ${actual}，与钉住的不符`);
      return { url, bytes };
    } catch (error) {
      failures.push(`${url}：${error.message}`);
    }
  }
  throw new Error(`${name} 各来源都取不到钉住的字节：\n${failures.join('\n')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name, out] = process.argv.slice(2);
  try {
    if (!name || !out) throw new Error('用法：node scripts/ci/pinned-deb.mjs <名> <输出>');
    const policy = JSON.parse(readFileSync(new URL('../../config/ci-toolchain.json', import.meta.url), 'utf8'));
    const { url, bytes } = await fetchPinnedDeb(policy, name);
    writeFileSync(out, bytes);
    console.log(`${name}：${url}`);
  } catch (error) {
    console.log(`::error title=工具准备失败::${error.message.replaceAll('\n', '%0A')}`);
    process.exitCode = 1;
  }
}
