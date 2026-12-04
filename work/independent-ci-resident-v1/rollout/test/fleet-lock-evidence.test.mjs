import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brokerFixture } from '../fleet/test/fleet-fixtures.mjs';

const exec = promisify(execFile);

test('BrokerPureTests 的既有离线断言通过', { skip: process.platform !== 'win32' }, async t => {
  const broker = await brokerFixture(t);
  const { stdout } = await exec(broker, [], { windowsHide: true });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'BROKER_PURE_PASS');
  assert.ok(result.assertions > 0);
  t.diagnostic(stdout.trim());
});

test('交付证据 T4：Broker 按真实 JSON 数组形状判定锁和清单条目', { skip: process.platform !== 'win32' }, async t => {
  const broker = await brokerFixture(t);
  const manifest = fileURLToPath(new URL('../fleet/test/desk-resident-installed-manifest.fixture.json', import.meta.url));
  const { stdout } = await exec(broker, ['--fleet-lock-json-fixture', manifest], { windowsHide: true });
  assert.match(stdout, /Fleet lock JSON: 9 cases/);
  t.diagnostic(stdout.trim());
});
