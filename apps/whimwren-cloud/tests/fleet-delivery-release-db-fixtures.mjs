import assert from 'node:assert/strict';
// 共用夹具：从 fleet-delivery-release-db.test.mjs 拆分时挪出（任务 09841669 PR-E）。不是测试文件，不注册任何用例。
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { dbValue, repo } from './fleet-delivery-db-fixture.mjs';
import { installReleaseIdentityFixture } from './release-identity-fixture.mjs';

// raw-binding-grants: installReleaseDoor only runs on schedulingFixture databases (directly or via sharedTrainFixture), which call
// allowRawTestBindings(admin) after applying the migrations; seedPreviousSchema grants in fleet-delivery-db-fixture.mjs.
// The release identity is written directly (20261211120000 retired the release-door role the install read).
export async function installReleaseDoor({ admin, user }) {
  const release = await dbValue(admin,`insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','release fixture',$2,
      array['context:read','context:write'],array['*']) returning id v`,[user,sha('release fixture')]);
  await installReleaseIdentityFixture(admin, release, repo);
}

// 旧探针只认最新文本（b886f783 PR-G）：停在后一条迁移之前的库里，被它改写过的函数还是旧文本，那几个探针读回为假，而账本登记着它们的迁移。
// 对账测试把这几个探针当作已就绪（名字由用例写明，读到别的假探针仍报），其余探针照读。
export function withRewrittenProbesReady(plan, upTo, snapshot, rewritten) {
  const stale = [...new Set(plan.slice(0, upTo).filter(row => snapshot.interfaces[row.probe] === false).map(row => row.probe))].sort();
  assert.deepEqual(stale, [...rewritten].sort(), '停在中途的库里读回为假的探针');
  return { ...snapshot, interfaces: { ...snapshot.interfaces, ...Object.fromEntries(stale.map(probe => [probe, true])) } };
}
