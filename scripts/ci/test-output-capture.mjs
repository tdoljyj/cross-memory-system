// 测试代码里的输出捕获工具（任务 1a4cfd1c，PLAN-1a4cfd1c-entry-runs-all-20261214 §4.1）。
// 测试常把 process.stdout.write / process.stderr.write 换成吞入的函数来截住被测代码的输出；但 node --test
// 的运行器在同一个 stdout 上用 Buffer 向父进程汇报结果，且汇报是异步冲刷的——若替换在一段真实 await 期间
// 保持并吞掉，别的测试的结果就被吞掉，定向入口只报出最后一个测试。
// 规则（参考 apps/whimwren-cloud/tests/migration-ledger.test.mjs 的 quiet()，并多一步）：
// - 字符串：收进缓冲，返回 true（吞下，quiet 的原语义）；
// - Buffer / Uint8Array 等：既收进缓冲，又原样调原函数（带上全部参数、绑定原 this），返回其返回值。
//   收是因为被测代码的兜底管道（child.stdout.pipe(process.stdout)）写的就是 Buffer，M、N 要断言它们；
//   放行是因为运行器的汇报正是 Buffer——放行它就照常送达父进程，吞结果的老毛病不会再犯。
//
//   const { result, text } = await captureOutput(() => main(args));
//
// run 的返回值在 result 里原样返回；finally 里恢复两个原函数。text 是收到的文本（stdout 与 stderr 合在一起）。

export async function captureOutput(run) {
  const chunks = [];
  const collect = (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  const out = process.stdout;
  const err = process.stderr;
  const originalOut = out.write;
  const originalErr = err.write;
  const capturing = (original, self) => (chunk, ...rest) => {
    collect(chunk);
    if (typeof chunk === 'string') return true; // 字符串：吞下
    return original.call(self, chunk, ...rest); // Buffer 等：收下也放行，运行器的汇报由此存活
  };
  out.write = capturing(originalOut, out);
  err.write = capturing(originalErr, err);
  try {
    return { result: await run(), text: Buffer.concat(chunks).toString('utf8') };
  } finally {
    out.write = originalOut;
    err.write = originalErr;
  }
}

