// 7ff8a2d7：B8-M 删除旧 schema clued_private，fleet-accept 的直连 SQL 改调 whimwren_private。
// 这里只看脚本源码里写死的 SQL 名字：旧名一个字都不该留，三处调用点都是新名。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { explain } from './whimwren-fleet-accept.mjs';

const SOURCE = fs.readFileSync(path.join(import.meta.dirname, 'whimwren-fleet-accept.mjs'), 'utf8');

test('fleet-accept 源码不再直连 whimwren_private', () => {
  assert.ok(!SOURCE.includes('clued_private'), '源码里仍写着 clued_private（B8-M 会删掉旧 schema 的函数）');
});

test('fleet-accept 的接受门与接口记录函数是新 schema 的新名', () => {
  assert.ok(SOURCE.includes('export const DOOR_FUNCTION = "whimwren_private.fleet_accept_door_v1(jsonb)";'), 'DOOR_FUNCTION 不是 whimwren_private.fleet_accept_door_v1(jsonb)');
  assert.ok(SOURCE.includes("const RECORD_FUNCTION = 'whimwren_private.fleet_previous_interface_record_v1(jsonb)';"), 'RECORD_FUNCTION 不是 whimwren_private.fleet_previous_interface_record_v1(jsonb)');
  assert.ok(SOURCE.includes('select whimwren_private.${fn}(line::jsonb)::text from door_input'), '库调用的 SQL 前缀不是 whimwren_private');
});

test('fleet-accept 缺函数的判读对新名与旧名的 stderr 都给“先迁移”的指引', () => {
  for (const name of ['whimwren_private', 'clued_private']) {
    const refused = explain({ answerText: '', errorText: `ERROR:  function ${name}.fleet_accept_door_v1(jsonb) does not exist`, env: {} });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /mode=migrate.*20261125100000_fleet_accept_door_v1\.sql/, name);
  }
});
