// The landing port of push mode (resident ADR 0018). Protocol 1 uses the REST
// methods below. Protocol 2 adds fixed-name atomic ref updates and marker commits:
//   fastForwardMain(S)        PATCH /git/refs/heads/main {sha: S, force: false}    (GitHub only fast-forwards; 422 otherwise)
//   pointRef(ref, sha)        PATCH (or POST when missing) one of the train's own refs heads/whimwren-train/staging[.tmp] (or the old
//                             heads/clued-train/staging[.tmp] during the B7 transition), force true
//   mergeIntoTmp(head, msg)   POST /merges {base: whimwren-train/staging.tmp, head}   (the cumulative merge of a batch)
// Every other ref, a deletion, a force on main, a PR merge: refused before anything is sent (LANDING_REF_REFUSED). Its token is
// minted from the same private-key provider as the checks port (github.mjs: the protected control-service principal's App key;
// no new secret) but asks only for contents write (plus workflows write, so a tested change of .github/workflows can land: ADR 0018 §8
// item 1). The reply's permission set and repository must be exactly that, or no token is used. This token reads back only the
// fixed v2 refs and, after an unclear answer of POST /merges, the tip of the branch merged into. Rules, checks, pull requests and
// all other commits are read through the corresponding read ports.
import { createSign } from 'node:crypto';
import { MAIN_REF, STAGING_REF, STAGING_HOSTED_REF, STAGING_TMP_REF, GENERATION_REF, LEGACY_GENERATION_REF, BATCH_TMP_PREFIX, ABSENT_OID,
  WHIMWREN_STAGING_REF, WHIMWREN_STAGING_HOSTED_REF, WHIMWREN_STAGING_TMP_REF, WHIMWREN_STAGING_TMP_BRANCH, LEGACY_STAGING_FULL_REF,
  STAGING_FULL_REFS } from './train-landing.mjs';
import { READ_RETRY_DELAYS_MS, RETRYABLE_STATUSES } from '../read-retry.mjs';

export const LANDING_PERMISSIONS = Object.freeze({ contents: 'write', workflows: 'write' });
const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const oid = value => typeof value === 'string' && SHA.test(value) && value !== ABSENT_OID;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const positive = v => Number.isSafeInteger(v) && v > 0;
const fail = code => { throw Object.assign(new Error(code), { code }); };
// The two Apps the checks port refuses (whimwren-admission and the hosted relay App): never the landing identity either.
const FORBIDDEN_APPS = Object.freeze([5365273, 5164952]);
// Task 0e4be0ff: the answers of POST /merges that do not say whether it merged. null: no answer; 201 without a usable sha;
// 404: a temporary branch made a moment ago may not be visible yet. Every other status is final.
const UNCLEAR_MERGE = Object.freeze([null, 201, 404, ...RETRYABLE_STATUSES]);
const MERGE_RETRY_DELAYS_MS = Object.freeze(READ_RETRY_DELAYS_MS.slice(0, 3));

function jwt(appId, key, now) {
  const enc = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const input = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 540, iss: String(appId) })}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(key).toString('base64url')}`;
}

// The hosted train entry (scripts/ci/whimwren-train-hosted.mjs) lands as the hosted admission App, and only it, and only when it says so.
const HOSTED_EXECUTOR_APP = 5164952;

export function createLandingPort({ repository, repositoryId, appId, installationId, privateKeyProvider, fetchImpl = globalThis.fetch, clock = Date.now, timeoutMs = 15_000,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), hostedExecutor = false } = {}) {
  if (!REPO.test(repository ?? '') || ![repositoryId, appId, installationId].every(positive) || typeof hostedExecutor !== 'boolean'
    || (hostedExecutor ? appId !== HOSTED_EXECUTOR_APP : FORBIDDEN_APPS.includes(appId))
    || typeof privateKeyProvider !== 'function' || typeof fetchImpl !== 'function' || typeof clock !== 'function' || typeof sleep !== 'function') fail('invalid_landing_configuration');
  const root = `https://api.github.com/repos/${repository}`;
  let token = null;
  async function send(url, method, bearer, body) {
    let response;
    try {
      response = await fetchImpl(url, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${bearer}`, 'x-github-api-version': '2022-11-28',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (e) {
      const connect = ['connect', 'getaddrinfo'].includes(e?.cause?.syscall) || e?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
      return { status: null, body: null, notSent: connect };
    }
    let parsed = null;
    try { const text = await response.text(); parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    return { status: response.status, body: parsed, notSent: false };
  }
  async function mintToken() {
    let appJwt;
    try { appJwt = jwt(appId, await privateKeyProvider(), clock()); } catch { fail('github_credential_unavailable'); }
    const app = await send('https://api.github.com/app', 'GET', appJwt);
    if (app.status !== 200 || app.body?.id !== appId) fail('unexpected_app_identity');
    const minted = await send(`https://api.github.com/app/installations/${installationId}/access_tokens`, 'POST', appJwt,
      { repository_ids: [repositoryId], permissions: LANDING_PERMISSIONS });
    if (minted.status === 422) {
      // 422: the App asked for a permission this installation does not have. Read the installation once with the
      // same JWT and name every landing permission it lacks, so one red tick says what the Owner has to grant.
      const installation = await send(`https://api.github.com/app/installations/${installationId}`, 'GET', appJwt);
      const granted = installation.status === 200 ? installation.body?.permissions ?? {} : {};
      const missing = Object.keys(LANDING_PERMISSIONS).filter(name => !Object.hasOwn(granted, name));
      if (installation.status === 200 && missing.length > 0) fail(`installation_permission_missing:${missing.join(',')}`);
    }
    return minted;
  }
  async function credential() {
    if (token && Date.parse(token.expires_at) > clock() + 60_000) return token.token;
    const minted = await mintToken();
    const p = minted.body?.permissions, allowed = { ...LANDING_PERMISSIONS, metadata: 'read' };
    if (minted.status !== 201 || typeof minted.body?.token !== 'string' || !Number.isFinite(Date.parse(minted.body.expires_at))
      || Date.parse(minted.body.expires_at) <= clock() || Date.parse(minted.body.expires_at) > clock() + 3_660_000
      || !p || Object.entries(p).some(([k, v]) => allowed[k] !== v) || !Object.keys(LANDING_PERMISSIONS).every(k => p[k] === LANDING_PERMISSIONS[k])
      || !Array.isArray(minted.body.repositories) || minted.body.repositories.length !== 1 || minted.body.repositories[0].id !== repositoryId
      || minted.body.repositories[0].full_name !== repository) fail('unexpected_installation_token_scope');
    token = minted.body;
    return token.token;
  }
  // Whimwren rename B7-1d: the old and the new staging ref and staging.tmp, by explicit enumeration.
  // B7: 旧前缀 clued-train/ 过渡期兼容，列车切换后删
  const refOk = ref => [STAGING_REF, STAGING_TMP_REF, WHIMWREN_STAGING_REF, WHIMWREN_STAGING_TMP_REF].includes(ref);
  const update = (name, beforeOid, afterOid, force = false) => ({ name: `refs/${name}`, beforeOid, afterOid, force });
  const tmpRef = (batchId, generation) => {
    if (typeof batchId !== 'string' || !HASH.test(batchId) || !positive(generation)) fail('LANDING_REF_REFUSED');
    return `${BATCH_TMP_PREFIX}${batchId}/${generation}`;
  };
  // B7-2：代次引用。readTrainRefs 先读新名 whimwren-train/generation，没有时读旧名 clued-train/generation，记下这一次读到的是哪条；
  // 之后的 activate / invalidate / land 都落在这条上，所以旧链上没走完的批照旧走完；推下一批暂存（stageIntent）时把链换到新名：同一次
  // 原子更新里以全零原值建新名、删旧名。两条都不在 = 新名（首次推暂存时以全零原值建出）。没读过就写的端口按新名写（原值对不上时
  // GitHub 整体拒，什么都不动）。
  // B7: 旧前缀 clued-train/ 过渡期兼容，列车切换后删
  let generationRef = GENERATION_REF;
  function requireV2() {
    if (hostedExecutor ? appId !== HOSTED_EXECUTOR_APP : appId !== 5368905) fail('LANDING_REF_REFUSED');
  }
  async function atomic(effectId, refUpdates) {
    requireV2();
    if (typeof effectId !== 'string' || !HASH.test(effectId)
      || refUpdates.some(r => !(oid(r.beforeOid) || r.beforeOid === ABSENT_OID) || r.beforeOid === r.afterOid
        // 全零新值 = 删引用；只有换名时的旧代次引用可以删。
        || !(oid(r.afterOid) || (r.afterOid === ABSENT_OID && r.name === `refs/${LEGACY_GENERATION_REF}`))))
      fail('LANDING_REF_REFUSED');
    const bearer = await credential();
    const repositoryId = token.repositories[0].node_id;
    if (typeof repositoryId !== 'string' || !/^[A-Za-z0-9_+=/-]+$/.test(repositoryId)) fail('unexpected_installation_token_scope');
    const r = await send('https://api.github.com/graphql', 'POST', bearer, {
      query: 'mutation TrainUpdateRefs($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }',
      variables: { input: { repositoryId, clientMutationId: effectId, refUpdates } },
    });
    // F: 把 GraphQL 首条错误的类型带回来，不再只回 acknowledged 布尔；调用方（publishTrainStaging）取用。
    const firstError = Array.isArray(r.body?.errors) ? r.body.errors[0] : null;
    return { acknowledged: r.status === 200 && !r.body?.errors && r.body?.data?.updateRefs?.clientMutationId === effectId,
      ...(typeof firstError?.type === 'string' ? { errorType: firstError.type } : {}) };
  }
  // The merge commit of `head` at the tip of `ref`; null when the tip is something else; undefined when it could not be read.
  async function mergedTip(ref, head, bearer) {
    const tip = await send(`${root}/git/ref/heads/${ref}`, 'GET', bearer);
    const sha = tip.body?.object?.sha;
    if (tip.status !== 200 || !oid(sha)) return undefined;
    const commit = await send(`${root}/git/commits/${sha}`, 'GET', bearer);
    if (commit.status !== 200 || !Array.isArray(commit.body?.parents)) return undefined;
    return commit.body.parents.length === 2 && commit.body.parents[1]?.sha === head ? sha : null;
  }
  // An unclear answer is settled by the branch itself: merged already -> that commit; otherwise the merge is sent again, a bounded
  // number of times. A 204 after an unclear answer may be our own earlier merge, so it is checked the same way before it is believed.
  async function mergeInto(ref, head, message) {
    if (!oid(head) || typeof message !== 'string' || message.length > 1000) fail('LANDING_REF_REFUSED');
    for (let attempt = 0; ; attempt++) {
      const bearer = await credential();
      const r = await send(`${root}/merges`, 'POST', bearer, { base: ref, head, commit_message: message });
      if (r.status === 201 && oid(r.body?.sha)) return { status: 201, sha: r.body.sha };
      if (r.status === 409 || (r.status === 204 && attempt === 0)) return { status: r.status, sha: null };
      const refused = `LANDING_MERGE_UNCONFIRMED:${r.status ?? 'network'}`;
      if (r.status !== 204 && !UNCLEAR_MERGE.includes(r.status)) fail(refused);
      const merged = await mergedTip(ref, head, bearer);
      if (merged) return { status: 201, sha: merged };
      if (r.status === 204 && merged === null) return { status: 204, sha: null };
      if (attempt === MERGE_RETRY_DELAYS_MS.length) fail(refused);
      await sleep(MERGE_RETRY_DELAYS_MS[attempt]);
    }
  }
  return Object.freeze({
    appId,
    // PR-A（5.1）：只铸一次落地令牌、不用它。待命时调用，铸不出即这一拍失败并点名缺的权限。
    async probe() {
      await credential();
      return { ok: true };
    },
    async readTrainRefs() {
      requireV2();
      const bearer = await credential();
      const [owner, name] = repository.split('/');
      const { status, body } = await send('https://api.github.com/graphql', 'POST', bearer, {
        query: `query TrainRefs($owner: String!, $name: String!) {
          repository(owner: $owner, name: $name) {
            id
            main: ref(qualifiedName: "refs/${MAIN_REF}") { target { oid } }
            generation: ref(qualifiedName: "refs/${GENERATION_REF}") { target { oid } }
            generationLegacy: ref(qualifiedName: "refs/${LEGACY_GENERATION_REF}") { target { oid } }
            staging: ref(qualifiedName: "refs/${STAGING_REF}") { target { oid } }
            stagingHosted: ref(qualifiedName: "refs/${STAGING_HOSTED_REF}") { target { oid } }
            stagingWhimwren: ref(qualifiedName: "refs/${WHIMWREN_STAGING_REF}") { target { oid } }
            stagingHostedWhimwren: ref(qualifiedName: "refs/${WHIMWREN_STAGING_HOSTED_REF}") { target { oid } }
          }
        }`,
        variables: { owner, name },
      });
      const repo = body?.data?.repository;
      if (status !== 200 || body?.errors || typeof repo?.id !== 'string' || repo.id !== token.repositories[0].node_id
        || !oid(repo.main?.target?.oid) || !(repo.generation === null || oid(repo.generation?.target?.oid))
        || !(repo.generationLegacy === null || oid(repo.generationLegacy?.target?.oid))
        || !(repo.staging === null || oid(repo.staging?.target?.oid))
        || !(repo.stagingHosted === null || oid(repo.stagingHosted?.target?.oid))
        || !(repo.stagingWhimwren === null || oid(repo.stagingWhimwren?.target?.oid))
        || !(repo.stagingHostedWhimwren === null || oid(repo.stagingHostedWhimwren?.target?.oid))) fail('LANDING_REF_UNCONFIRMED');
      // stagingSha / stagingHostedSha stay the old refs (an intent without stagingRef means the old staging ref);
      // stagingShas carries all four staging refs by full name (Whimwren rename B7-1d).
      const at = r => r?.target.oid ?? ABSENT_OID;
      // B7: 旧前缀 clued-train/ 过渡期兼容，列车切换后删
      const legacy = repo.generation === null && repo.generationLegacy !== null;
      generationRef = legacy ? LEGACY_GENERATION_REF : GENERATION_REF;
      const generation = legacy ? repo.generationLegacy : repo.generation;
      const [stagingRef, stagingHostedRef, stagingWhimwrenRef, stagingHostedWhimwrenRef] = STAGING_FULL_REFS;
      return { mainSha: repo.main.target.oid, generationRefOid: at(generation), stagingSha: at(repo.staging),
        stagingHostedSha: at(repo.stagingHosted),
        stagingShas: { [stagingRef]: at(repo.staging), [stagingHostedRef]: at(repo.stagingHosted),
          [stagingWhimwrenRef]: at(repo.stagingWhimwren), [stagingHostedWhimwrenRef]: at(repo.stagingHostedWhimwren) } };
    },
    async createGenerationMarker({ parentOid, treeOid, effectId, transition, createdAt }) {
      requireV2();
      if (!oid(parentOid) || !oid(treeOid) || typeof effectId !== 'string' || !HASH.test(effectId)
        || !['activate', 'stage', 'land', 'invalidate'].includes(transition)
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(createdAt ?? '') || !Number.isFinite(Date.parse(createdAt))) fail('LANDING_REF_REFUSED');
      const bearer = await credential();
      const identity = { name: 'Whimwren Merge Train', email: 'whimwren-merge-train@users.noreply.github.com', date: createdAt };
      const r = await send(`${root}/git/commits`, 'POST', bearer, {
        author: identity, committer: identity, message: `whimwren-train/2 ${transition} ${effectId}`, tree: treeOid, parents: [parentOid],
      });
      if (r.status !== 201 || !oid(r.body?.sha) || r.body?.tree?.sha !== treeOid
        || r.body?.parents?.length !== 1 || r.body.parents[0]?.sha !== parentOid) fail('LANDING_REF_UNCONFIRMED');
      return r.body.sha;
    },
    async activateGeneration({ beforeOid, afterOid, effectId }) {
      return atomic(effectId, [update(generationRef, beforeOid, afterOid)]);
    },
    async invalidateGeneration({ beforeOid, afterOid, effectId }) {
      if (!oid(beforeOid)) fail('LANDING_REF_REFUSED');
      return atomic(effectId, [update(generationRef, beforeOid, afterOid)]);
    },
    async landIntent({ baseSha, testSha, generationRefOid, landedRefOid, effectId }) {
      if (!oid(baseSha) || !oid(generationRefOid)) fail('LANDING_REF_REFUSED');
      return atomic(effectId, [update(MAIN_REF, baseSha, testSha), update(generationRef, generationRefOid, landedRefOid)]);
    },
    async stageIntent({ testSha, stagingBeforeOid, generationRefOid, stagedRefOid, effectId, stagingRef }) {
      // 辛① (A): 代次原值允许全零（引用不存在）——首次推暂存以同一次原子更新建出 staging 与 generation 两条引用。
      if (!oid(generationRefOid) && generationRefOid !== ABSENT_OID) fail('LANDING_REF_REFUSED');
      // 托管兜底（PLAN-train-hosted-fallback-20261205 2.2）：推哪条暂存引用按这批记下的 stagingRef（没有即旧名 clued-train/staging），别的值拒。
      // Whimwren 改名 B7-1d：新旧两套暂存引用（各两条）都收，显式枚举。
      const full = stagingRef === undefined || stagingRef === null ? LEGACY_STAGING_FULL_REF : stagingRef;
      const staging = STAGING_FULL_REFS.includes(full) ? full.slice('refs/'.length) : fail('LANDING_REF_REFUSED');
      // E: S 已在暂存上（stagingBeforeOid === testSha）时只发代次那一条更新，不发空转的暂存更新。
      const stage = generation => atomic(effectId, stagingBeforeOid === testSha
        ? generation : [update(staging, stagingBeforeOid, testSha, true), ...generation]);
      if (generationRef === LEGACY_GENERATION_REF && oid(generationRefOid)) {
        const moved = await stage([update(GENERATION_REF, ABSENT_OID, stagedRefOid), update(LEGACY_GENERATION_REF, generationRefOid, ABSENT_OID)]);
        if (moved.acknowledged) generationRef = GENERATION_REF;
        // 只有 GitHub 明确拒绝（什么都没动）才在旧名上照旧推这一批，换名留给下一批；回答不明时交给调用方回读，不再发第二次。
        if (moved.acknowledged || !moved.errorType) return moved;
      }
      return stage([update(generationRef, generationRefOid, stagedRefOid)]);
    },
    async prepareBatchTmp({ batchId, generation, baseSha }) {
      return atomic(batchId, [update(tmpRef(batchId, generation), ABSENT_OID, baseSha)]);
    },
    async mergeIntoBatchTmp({ batchId, generation, headSha, message }) {
      requireV2();
      return mergeInto(tmpRef(batchId, generation).slice('heads/'.length), headSha, message);
    },
    // -> { status, sha, notSent }: 200 with the new tip; 422 not a fast-forward (or refused by a rule); anything else as GitHub said.
    async fastForwardMain(sha) {
      if (!SHA.test(sha ?? '')) fail('LANDING_REF_REFUSED');
      const bearer = await credential();
      const r = await send(`${root}/git/refs/${MAIN_REF}`, 'PATCH', bearer, { sha, force: false });
      return { status: r.status, sha: r.body?.object?.sha ?? null, notSent: r.notSent };
    },
    async pointRef(ref, sha) {
      if (!refOk(ref) || !SHA.test(sha ?? '')) fail('LANDING_REF_REFUSED');
      const bearer = await credential();
      let r = await send(`${root}/git/refs/${ref}`, 'PATCH', bearer, { sha, force: true });
      if (r.status === 404 || r.status === 422) {
        const created = await send(`${root}/git/refs`, 'POST', bearer, { ref: `refs/${ref}`, sha });
        if (created.status === 201) r = { status: 200, body: created.body };
        else if (r.status === 422) r = created;
      }
      if (r.status !== 200 || r.body?.object?.sha !== sha) fail('LANDING_REF_UNCONFIRMED');
      return { sha };
    },
    // -> { status: 201, sha } a merge commit; 204 nothing to merge (the head is already in the base); 409 a conflict.
    async mergeIntoTmp(head, message) {
      return mergeInto(WHIMWREN_STAGING_TMP_BRANCH, head, message);
    },
  });
}
