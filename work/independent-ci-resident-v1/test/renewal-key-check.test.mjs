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

// 任务 d81efffe：控制器回执（state\v2\receipts\renew-key-controller.json）的唯一写者是旧常驻第 11 段角色探询，瘦身常驻不接角色，
// 那份回执从来不存在；keyCheck 删掉 controller 一项，缺它不得判 FAIL。
test('从未写过 controller 回执时 keyCheck 不得 FAIL', async t => {
  const f=keyGraceFixture(t,10*60_000);
  f.publishSystem(); f.publishCompanion(); // 故意不写 controller 回执
  await f.step();
  const keys=f.book().keys;
  assert.equal(keys.controller,undefined,'keyCheck 不再看控制器观测');
  assert.equal(keys.result,'PASS','缺 controller 回执不得判 FAIL');
});

// 任务 30203186（旧语义，已被 d81efffe 取代）：控制器观测的新鲜度曾对角色探询；现在 keyCheck 根本不看控制器，
// 观测新旧、有无都与结果无关。
test('备班暂停不探询：控制器观测超过 30 分钟不判 FAIL', async t => {
  const f=keyGraceFixture(t,10*60_000);
  f.publish(); f.probedAt=f.now;
  await f.step();
  assert.equal(f.book().keys?.result,'PASS');
  f.now+=4*3_600_000; // 暂停四小时：探询没再跑，Broker 与陪伴的观测照写，控制器那份停在四小时前
  f.publishSystem(); f.publishCompanion();
  await f.step();
  const keys=f.book().keys;
  assert.equal(keys.controller,undefined,'keyCheck 不再报告 controller 一项');
  assert.equal(keys.result,'PASS');
});
test('控制器观测旧或缺失都不判 FAIL：keyCheck 只看 system、resident、companion', async t => {
  // 防放松的反面（d81efffe）：控制器观测再无人刷新，它的缺失或陈旧都不得把节点挂成“续期密钥检查未通过”。
  const f=keyGraceFixture(t,10*60_000);
  f.probedAt=f.now; f.publish();
  await f.step();
  f.now+=4*3_600_000; f.publishSystem(); f.publishCompanion(); // 控制器那份停在四小时前
  await f.step();
  assert.equal(f.book().keys.result,'PASS');
  // 控制器观测整个缺失（瘦身常驻重装后的常态）：同样不判 FAIL。
  const g=keyGraceFixture(t,10*60_000);
  g.publishSystem(); g.publishCompanion();
  await g.step();
  assert.equal(g.book().keys.result,'PASS');
  // 真正会 FAIL 的仍是 system/陪伴观测缺位：陪伴观测缺失、满一个周期，照旧 FAIL。
  const h=keyGraceFixture(t,10*60_000);
  h.publishSystem();
  await h.step();
  assert.equal(h.book().keys.result,'FAIL');
});

// 任务 53326f79（PR-A）：瘦身常驻删了角色探询，控制器观测再无人刷新；d81efffe 后 keyCheck 已不看控制器。
test('瘦身常驻从不探询（probedAt 恒为 null）：四小时前的控制器观测照用，PASS', async t => {
  const f=keyGraceFixture(t,10*60_000);
  f.probedAt=null; f.publish();
  await f.step();
  assert.equal(f.book().keys?.result,'PASS');
  f.now+=4*3_600_000; // 控制器观测停在四小时前，Broker 与陪伴的观测照写
  f.publishSystem(); f.publishCompanion();
  await f.step();
  assert.equal(f.book().keys.controller,undefined);
  assert.equal(f.book().keys.result,'PASS');
});
test('service-main 不再接 probedAt：keyCheck 与角色探询彻底脱钩', () => {
  const here=path.dirname(fileURLToPath(import.meta.url));
  const source=fs.readFileSync(path.join(here,'..','src','service-main.mjs'),'utf8');
  assert.doesNotMatch(source,/probedAt/);
  const renewal=fs.readFileSync(path.join(here,'..','src','connection-renewal.mjs'),'utf8');
  assert.doesNotMatch(renewal,/renew-key-controller\.json/);
});
