// 共用夹具：从 fleet-delivery-release-db.test.mjs 拆分时挪出（任务 09841669 PR-E）。不是测试文件，不注册任何用例。
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { fixtureId as id } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/delivery-release-fixture.mjs';
import { dbValue, repo, scope } from './fleet-delivery-db-fixture.mjs';
import { installReleaseIdentityFixture } from './release-identity-fixture.mjs';

// raw-binding-grants: installReleaseDoor only runs on schedulingFixture databases (directly or via sharedTrainFixture), which call
// allowRawTestBindings(admin) after applying the migrations; seedPreviousSchema grants in fleet-delivery-db-fixture.mjs.
// The release identity is written directly (20261211120000 retired the release-door role the install read).
export async function installReleaseDoor({ admin, user }) {
  const release = await dbValue(admin,`insert into public.clued_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','release fixture',$2,
      array['context:read','context:write'],array['*']) returning id v`,[user,sha('release fixture')]);
  await installReleaseIdentityFixture(admin, release, repo);
}
