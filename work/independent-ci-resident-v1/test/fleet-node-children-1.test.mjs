// The universal node package's Windows tests in resident-node. The three fleet-node-children files run the sorted
// rollout/fleet/test files modulo three, each in a child Node process. The offline first-install PowerShell checks
// are still in fleet-node-powershell.test.mjs (task 3435f8bf, block 2).
import assert from 'node:assert/strict';
import test from 'node:test';
import { fleetChildFiles, runFleetChildren } from './fleet-node-children.test.mjs';
import { childEnv, skip } from './fleet-node-fixtures.mjs';

// Every child carries the test marker itself (Fable "补：发布工具测试入套件"; ruling 11-20 "补：止血 PR 第四轮" §4), also when
// this file is started without the one entry.
// Whimwren 改名 B4：两个名字都带（新名 WHIMWREN_UNDER_TEST，旧名 CLUED_UNDER_TEST 留给改名前的脚本）。
test('the fleet children carry the test markers WHIMWREN_UNDER_TEST=1 and CLUED_UNDER_TEST=1 whatever this process has', () => {
  const saved = [process.env.WHIMWREN_UNDER_TEST, process.env.CLUED_UNDER_TEST];
  delete process.env.WHIMWREN_UNDER_TEST; delete process.env.CLUED_UNDER_TEST;
  try {
    assert.equal(childEnv().WHIMWREN_UNDER_TEST, '1');
    assert.equal(childEnv().CLUED_UNDER_TEST, '1');
  } finally {
    if (saved[0] !== undefined) process.env.WHIMWREN_UNDER_TEST = saved[0];
    if (saved[1] !== undefined) process.env.CLUED_UNDER_TEST = saved[1];
  }
});

const files = fleetChildFiles();
test('rollout/fleet/test holds the fleet tests this file runs', { skip }, () => {
  assert.ok(files.includes('first-install.test.mjs') && files.includes('install.test.mjs'), files.join(','));
});
runFleetChildren(files, 0);
