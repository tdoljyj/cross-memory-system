// 续期密钥检查：启动宽限（任务 87d330d0）与控制器观测对角色探询的新鲜度（任务 30203186），从已删的 self-renewal.test.mjs 原样移来。
// PR-A（任务 53326f79）后常驻不再跑角色探询，service-main 把 probedAt 接成恒 null；末两条用例钉住这一点。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { parseRenewalStatus, renewalWatch } from '../src/connection-renewal.mjs';
import { CI_SOURCE } from './helpers.mjs';

const sidHash=createHash('sha1').update(Buffer.from('CLUEDCIRESIDENT','utf16le')).digest();

// 任务 87d330d0（Fable 11-25 第 3 节）：启动宽限内陪伴观测未到，密钥检查的 FAIL 不落账，下一拍再查；满一个周期后照旧落账。
function keyGraceFixture(t, uptimeMs) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'renew-grace-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const root=path.join(directory,'resident');
  for (const dir of ['resident/state','resident/broker/requests','resident/mailbox/responses','state/v2/receipts'])
    fs.mkdirSync(path.join(directory,dir),{recursive:true});
  const service='S-1-5-80-'+Array.from({length:5},(_,i)=>sidHash.readUInt32LE(4*i)).join('-');
  const profile={ownerSid:'companion',controllerSid:'controller'};
  const f={directory,root,now:Date.parse('2026-11-25T00:00:00.000Z'),uptime:uptimeMs};
  const iso=()=>new Date(f.now).toISOString();
  const row=sid=>({at:iso(),sid,tpm:'DENIED',software:'ABSENT'});
  const put=(file,value)=>fs.writeFileSync(path.join(directory,file),JSON.stringify(value));
  // 三份观测分开写（任务 30203186）：Broker 与陪伴的观测在暂停、HALT 下照写，控制器那份只有角色探询跑完才动。
  f.publishSystem=()=>put('resident/broker/renew-key.json',{at:iso(),sid:'S-1-5-18',provider:'Microsoft Platform Crypto Provider',code:null});
  f.publishController=()=>put('state/v2/receipts/renew-key-controller.json',row(profile.controllerSid));
  f.publishCompanion=()=>put('resident/mailbox/responses/renew-key.json',{...row(profile.ownerSid),'ci-admission.token':'DENIED','ci-admission.connection.json':'DENIED'});
  f.publish=()=>{ f.publishSystem(); f.publishController(); f.publishCompanion(); };
  // probedAt：本进程最近一次角色探询的时刻（毫秒），不设即不传（旧用例的行为不变）。
  f.step=renewalWatch({root,profile,mode:()=>'STANDBY',clock:()=>f.now,source:CI_SOURCE,uptime:()=>f.uptime,
    observe:async()=>row(service),probedAt:()=>f.probedAt});
  f.book=()=>{ try { return JSON.parse(fs.readFileSync(path.join(root,'state','connection-renewal.json'),'utf8')); } catch { return {}; } };
  return f;
}
test('启动宽限内无陪伴观测：FAIL 不落账，renewalStatus 不给出 FAIL', async t => {
  const f=keyGraceFixture(t,15_000);
  await f.step();
  const book=f.book();
  assert.equal(book.keys,undefined);
  assert.equal(book.checkedAt,undefined);
  assert.notEqual(parseRenewalStatus({keyCheck:book.keys?.result,checkedAt:book.checkedAt})?.keyCheck,'FAIL');
});
test('启动宽限内陪伴观测晚到：下一拍即落账 PASS，不等十分钟', async t => {
  const f=keyGraceFixture(t,15_000);
  await f.step();
  f.now+=15_000; f.uptime+=15_000; f.publish();
  await f.step();
  assert.equal(f.book().keys?.result,'PASS');
  assert.equal(f.book().checkedAt,new Date(f.now).toISOString());
});
test('启动已满一个检查周期且无陪伴观测：FAIL 照旧落账', async t => {
  const f=keyGraceFixture(t,10*60_000);
  await f.step();
  assert.equal(f.book().keys?.result,'FAIL');
});

// 任务 30203186：控制器观测的新鲜度对角色探询，不对墙上时钟。角色探询在暂停、HALT 下不跑，控制器那份观测
// 没人刷新；要它 30 分钟内新鲜，等于让一个停着没动的节点报“续期密钥检查未通过”（12-04 那次误报）。
test('备班暂停不探询：控制器观测超过 30 分钟不判 FAIL', async t => {
  const f=keyGraceFixture(t,10*60_000);
  f.publish(); f.probedAt=f.now;
  await f.step();
  assert.equal(f.book().keys?.result,'PASS');
  f.now+=4*3_600_000; // 暂停四小时：探询没再跑，Broker 与陪伴的观测照写，控制器那份停在四小时前
  f.publishSystem(); f.publishCompanion();
  await f.step();
  const keys=f.book().keys;
  assert.equal(keys.controller,true,'控制器观测是最近一次探询写的，暂停期间照用');
  assert.equal(keys.result,'PASS');
});
test('探询在跑就仍要新鲜观测：旧的控制器观测不覆盖，观测缺失照旧判 FAIL', async t => {
  // 防放松：探询恢复后，四小时前的那份观测不能再当“暂停期间的旧观测”沿用。
  const f=keyGraceFixture(t,10*60_000);
  f.publish(); f.probedAt=f.now;
  await f.step();
  f.now+=4*3_600_000; f.publishSystem(); f.publishCompanion();
  await f.step(); // 暂停期照用四小时前那次探询写的观测（结果不在本用例断言）
  f.probedAt=f.now; f.now+=10*60_000; f.publishSystem(); f.publishCompanion();
  await f.step();
  assert.equal(f.book().keys.controller,false);
  assert.equal(f.book().keys.result,'FAIL');
  // 探询记录为 null（本进程还没探过）：没有更新的观测可要，控制器观测缺失仍判 FAIL。
  const g=keyGraceFixture(t,10*60_000);
  g.publishSystem(); g.publishCompanion(); g.probedAt=null;
  await g.step();
  assert.equal(g.book().keys.controller,false);
  assert.equal(g.book().keys.result,'FAIL');
});

// 任务 53326f79（PR-A）：瘦身常驻删了角色探询，控制器观测再无人刷新；probedAt 恒为 null＝没有更新的观测可要，已有那份照用。
test('瘦身常驻从不探询（probedAt 恒为 null）：四小时前的控制器观测照用，PASS', async t => {
  const f=keyGraceFixture(t,10*60_000);
  f.probedAt=null; f.publish();
  await f.step();
  assert.equal(f.book().keys?.result,'PASS');
  f.now+=4*3_600_000; // 控制器观测停在四小时前，Broker 与陪伴的观测照写
  f.publishSystem(); f.publishCompanion();
  await f.step();
  assert.equal(f.book().keys.controller,true);
  assert.equal(f.book().keys.result,'PASS');
});
test('service-main 把 probedAt 接成恒 null：瘦身常驻不跑角色探询', () => {
  const here=path.dirname(fileURLToPath(import.meta.url));
  const source=fs.readFileSync(path.join(here,'..','src','service-main.mjs'),'utf8');
  assert.match(source,/probedAt:\s*\(\)\s*=>\s*null/);
});
