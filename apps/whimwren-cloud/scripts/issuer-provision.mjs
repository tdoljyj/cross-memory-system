// Release-workflow issuer step (framework revision 43): before the production deploy, check every OAuth
// issuer that wrangler.production.jsonc declares against production and add what is missing. Idempotent; a
// complete production is a no-op. Everything that touches the outside (wrangler, psql) goes through an
// injected executor, so the decisions below are unit-tested without a network.
//
//   node scripts/issuer-provision.mjs ensure --mode deploy|release
//
// Per declared issuer (table: ISSUERS in kooyumi-issuer-provision.mjs, keyed by resource):
//   KV        the declared namespace id must exist; the config writes the id, so a missing one is a failure, never an
//             edit of the repository.
//   secret    `wrangler secret list` decides. A missing Worker secret is generated here (CSPRNG), masked, put into
//             Cloudflare through stdin and then dropped: never on disk, in an argument, GITHUB_OUTPUT or GITHUB_ENV.
//   database  only the verifier ("cv1:" + sha256("clued.credential-verifier.v1:" + sha256hex(secret))) is stored.
// Order for a new credential: stage in the database (inactive) -> put the Worker secret -> activate. A crash
// before the put leaves only an inactive staged row (the next run retires it and stages a fresh one); the one
// state that cannot heal itself, a secret that exists while the database holds no active verifier (or the
// reverse), stops the release with instructions and never rotates anything.
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { readWranglerConfig } from './projection-postflight.mjs';
import { ISSUERS, PREFLIGHT, verifierOf } from './kooyumi-issuer-provision.mjs';

// The release path reads wrangler configurations only through readWranglerConfig (production-release-gate guard):
// the constant is a path definition and reaches readWranglerConfig as its argument.
const CONFIG = 'wrangler.production.jsonc';
const HEX64 = /^[0-9a-f]{64}$/;

export class IssuerStepError extends Error {
  constructor(code, detail = '') { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

// ---- configuration -------------------------------------------------------------------------------------------

export function declaredIssuers(config) {
  if (!config || typeof config !== 'object' || typeof config.name !== 'string' || !config.name) throw new IssuerStepError('wrangler_config_invalid');
  const vars = config.vars && typeof config.vars === 'object' ? config.vars : {};
  const kv = Array.isArray(config.kv_namespaces) ? config.kv_namespaces : [];
  return ISSUERS.filter(row => Object.hasOwn(vars, row.origin_var)).map(row => {
    const binding = kv.find(item => item && item.binding === row.kv_binding);
    if (!binding) throw new IssuerStepError('kv_binding_not_declared', row.kv_binding);
    if (typeof binding.id !== 'string' || !/^[0-9a-f]{32}$/.test(binding.id)) {
      throw new IssuerStepError('kv_id_not_declared', `${row.kv_binding} has no namespace id in the production configuration; the id is written in the file, this step never edits it`);
    }
    return { row, kvId: binding.id };
  });
}

// ---- verifier, SQL -------------------------------------------------------------------------------------------

export const proofOf = secret => createHash('sha256').update(secret, 'utf8').digest('hex');
export { verifierOf };

const sqlHex = (value, shape) => { if (typeof value !== 'string' || !shape.test(value)) throw new IssuerStepError('sql_input_invalid'); return value; };
const rowOf = resource => { const row = ISSUERS.find(item => item.resource === resource); if (!row) throw new IssuerStepError('sql_input_invalid'); return row; };
const HEAD = `BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
`;

export function buildStateSql(resource) {
  const row = rowOf(resource);
  return `BEGIN READ ONLY;
WITH a AS (SELECT token_hash, revoked_at FROM clued_private.authorization_issuers_v12 WHERE resource='${row.resource}')
SELECT json_build_object(
  'registrations', (SELECT count(*) FROM a),
  'identity_key', (SELECT min(token_hash) FROM a),
  'revoked', (SELECT coalesce(bool_or(revoked_at IS NOT NULL),false) FROM a),
  'active', (SELECT count(*) FROM a
      JOIN clued_private.issuer_identities_v1 i ON i.kind='authorization' AND i.legacy_key=a.token_hash
      JOIN clued_private.issuer_credentials_v1 c ON c.issuer_id=i.id
      WHERE c.state='active' AND (c.valid_until IS NULL OR c.valid_until>clock_timestamp())))::text;
COMMIT;
`;
}

// Register (once) and stage one inactive generation; prints its number. Same checks as the manual transaction.
export function buildStageSql({ resource, identityKey, verifier }) {
  const row = rowOf(resource);
  sqlHex(identityKey, HEX64); sqlHex(verifier, /^cv1:[0-9a-f]{64}$/);
  return `${HEAD}DO $issuer_stage$
DECLARE
  identity_key constant text := '${identityKey}';
  expected_verifier constant text := '${verifier}';
  target_resource constant text := '${row.resource}';
  v_issuer_id uuid;
  stale bigint;
  registered clued_private.authorization_issuers_v12;
BEGIN
${PREFLIGHT}
  LOCK TABLE clued_private.authorization_issuers_v12 IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM clued_private.authorization_issuers_v12
      WHERE resource=target_resource AND token_hash<>identity_key) THEN
    RAISE EXCEPTION 'issuer_step_resource_already_registered' USING ERRCODE='40001';
  END IF;
  SELECT * INTO registered FROM clued_private.authorization_issuers_v12
    WHERE token_hash=identity_key FOR UPDATE;
  IF FOUND THEN
    IF registered.resource<>target_resource OR registered.name<>'${row.name}'
      OR registered.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'issuer_step_existing_identity_conflict' USING ERRCODE='40001';
    END IF;
    SELECT id INTO STRICT v_issuer_id FROM clued_private.issuer_identities_v1
      WHERE kind='authorization' AND legacy_key=identity_key;
    IF EXISTS (SELECT 1 FROM clued_private.issuer_credentials_v1 c WHERE c.issuer_id=v_issuer_id
        AND c.state='active' AND (c.valid_until IS NULL OR c.valid_until>clock_timestamp())) THEN
      RAISE EXCEPTION 'issuer_step_active_credential_exists' USING ERRCODE='40001';
    END IF;
    -- A staged generation left by a run that stopped before its secret was written can never be activated.
    FOR stale IN SELECT c.generation FROM clued_private.issuer_credentials_v1 c
        WHERE c.issuer_id=v_issuer_id AND c.state='staged' LOOP
      PERFORM clued_private.issuer_credential_retire_v1(v_issuer_id,stale);
    END LOOP;
  ELSE
    IF EXISTS (SELECT 1 FROM clued_private.issuer_identities_v1
        WHERE kind='authorization' AND legacy_key=identity_key) THEN
      RAISE EXCEPTION 'issuer_step_orphan_identity_conflict' USING ERRCODE='40001';
    END IF;
    INSERT INTO clued_private.authorization_issuers_v12(token_hash,resource,name)
      VALUES(identity_key,target_resource,'${row.name}');
    SELECT id INTO STRICT v_issuer_id FROM clued_private.issuer_identities_v1
      WHERE kind='authorization' AND legacy_key=identity_key;
    IF EXISTS (SELECT 1 FROM clued_private.issuer_credentials_v1 c WHERE c.issuer_id=v_issuer_id) THEN
      RAISE EXCEPTION 'issuer_step_implicit_credential_forbidden' USING ERRCODE='55000';
    END IF;
  END IF;
  PERFORM clued_private.issuer_credential_stage_v1(v_issuer_id,expected_verifier);
END
$issuer_stage$;
SELECT c.generation FROM clued_private.issuer_credentials_v1 c
  JOIN clued_private.issuer_identities_v1 i ON i.id=c.issuer_id
  WHERE i.kind='authorization' AND i.legacy_key='${identityKey}' AND c.verifier='${verifier}' AND c.state='staged';
COMMIT;
`;
}

// Activate the generation stage returned, once the Worker secret is in Cloudflare. Replaying it is a no-op.
export function buildActivateSql({ resource, identityKey, verifier, generation }) {
  const row = rowOf(resource);
  sqlHex(identityKey, HEX64); sqlHex(verifier, /^cv1:[0-9a-f]{64}$/);
  if (!Number.isSafeInteger(generation) || generation < 1) throw new IssuerStepError('sql_input_invalid');
  return `${HEAD}DO $issuer_activate$
DECLARE v_issuer_id uuid;
BEGIN
  SELECT i.id INTO STRICT v_issuer_id FROM clued_private.issuer_identities_v1 i
    JOIN clued_private.authorization_issuers_v12 a ON a.token_hash=i.legacy_key
    WHERE i.kind='authorization' AND i.legacy_key='${identityKey}'
      AND a.resource='${row.resource}' AND a.revoked_at IS NULL;
  IF EXISTS (SELECT 1 FROM clued_private.issuer_credentials_v1 c WHERE c.issuer_id=v_issuer_id
      AND c.generation=${generation} AND c.verifier='${verifier}' AND c.state='active') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM clued_private.issuer_credentials_v1 c WHERE c.issuer_id=v_issuer_id
      AND c.generation=${generation} AND c.verifier='${verifier}' AND c.state='staged') THEN
    RAISE EXCEPTION 'issuer_step_stage_missing' USING ERRCODE='40001';
  END IF;
  PERFORM clued_private.issuer_credential_activate_v1(v_issuer_id,${generation});
END
$issuer_activate$;
COMMIT;
`;
}

// ---- the step ------------------------------------------------------------------------------------------------

// deps: { exec(command, args, {input}) -> {code, stdout, stderr}   (command: 'wrangler' | 'psql'),
//         log(line), mask(value), random(bytes) -> Buffer }
// config: the parsed production configuration, read through readWranglerConfig by the caller.
export async function ensureIssuers({ config, mode, deps }) {
  const { exec, log, mask, random = randomBytes } = deps;
  if (!['deploy', 'release'].includes(mode)) throw new IssuerStepError('mode_invalid');
  const declared = declaredIssuers(config);
  if (!declared.length) { log('签发步骤：无缺项（配置未声明需签发的 issuer）'); return { changed: [] }; }

  const redactions = new Set();
  const safe = text => { let out = String(text ?? ''); for (const value of redactions) out = out.split(value).join('***'); return out.slice(0, 600); };
  const wrangler = async (args, input) => {
    const result = await exec('wrangler', args, { input });
    if (result.code !== 0) throw new IssuerStepError('wrangler_failed', `${args.slice(0, 3).join(' ')} exit ${result.code}: ${safe(result.stderr)}`);
    return result.stdout;
  };
  const psql = async (sql, expect) => {
    const result = await exec('psql', [], { input: sql });
    if (result.code !== 0) {
      // psql echoes statement text; only our own error codes are repeated.
      const codes = [...new Set(String(result.stderr ?? '').match(/(?:issuer_step|kooyumi_issuer)_[a-z_]+/g) ?? [])];
      throw new IssuerStepError('database_failed', `${expect} exit ${result.code}${codes.length ? ` ${codes.join(',')}` : ''}`);
    }
    return String(result.stdout ?? '').trim();
  };
  const json = (text, what) => { try { return JSON.parse(text); } catch { throw new IssuerStepError('unreadable_output', what); } };

  // 1. KV: every declared id must exist.
  const namespaces = json(await wrangler(['kv', 'namespace', 'list']), 'kv namespace list');
  if (!Array.isArray(namespaces)) throw new IssuerStepError('unreadable_output', 'kv namespace list');
  const kvMissing = declared.filter(({ kvId }) => !namespaces.some(item => item?.id === kvId));
  if (kvMissing.length) {
    throw new IssuerStepError('kv_missing', kvMissing.map(({ row, kvId }) => `${row.kv_binding} ${kvId}`).join('; ') +
      ' - the id is written in the production configuration; create the namespace or correct the id there, this step does not edit the repository');
  }

  // 2. Secrets and database, read only, for every declared issuer before anything is written.
  const secrets = json(await wrangler(['secret', 'list', '--format', 'json', '--name', config.name]), 'secret list');
  if (!Array.isArray(secrets)) throw new IssuerStepError('unreadable_output', 'secret list');
  const plans = [];
  for (const { row } of declared) {
    const hasSecret = secrets.some(item => item?.name === row.secret_name);
    const state = json(await psql(buildStateSql(row.resource), 'state read').then(text => text.split('\n').filter(Boolean).at(-1) ?? ''), 'state');
    if (!Number.isSafeInteger(state.registrations) || !Number.isSafeInteger(state.active)) throw new IssuerStepError('unreadable_output', 'state');
    if (state.registrations > 1 || state.revoked === true) {
      throw new IssuerStepError('issuer_state_conflict', `${row.resource}: ${state.registrations} registrations, revoked=${state.revoked}; needs the database operator`);
    }
    if (hasSecret && state.active > 0) { plans.push({ row, action: 'none' }); continue; }
    if (hasSecret) {
      throw new IssuerStepError('secret_without_verifier', `${row.secret_name} exists in Cloudflare but the database has no active verifier for ${row.resource}. ` +
        'The secret value is not recoverable and this step never rotates or overwrites it. Operator: confirm the Worker secret was never used, delete it ' +
        `(wrangler secret delete ${row.secret_name}) and rerun the release, which generates and registers a fresh pair.`);
    }
    if (state.active > 0) {
      throw new IssuerStepError('verifier_without_secret', `the database has an active verifier for ${row.resource} but ${row.secret_name} is missing in Cloudflare. ` +
        'The proof is not recoverable and this step never rotates an active credential. Operator: retire the active generation with issuer_credential_retire_v1 and rerun the release.');
    }
    plans.push({ row, action: 'create', identityKey: state.registrations === 1 ? state.identity_key : null });
  }

  const todo = plans.filter(plan => plan.action === 'create');
  if (!todo.length) { log('签发步骤：无缺项'); return { changed: [] }; }
  if (mode === 'release') {
    throw new IssuerStepError('release_creates_nothing', `${todo.map(plan => plan.row.secret_name).join(', ')} missing; release creates nothing a rollback cannot undo (use deploy)`);
  }

  // 3. Create: stage in the database -> put the Worker secret -> activate.
  const changed = [];
  for (const plan of todo) {
    const { row } = plan;
    let secret; let proof; let identityKey;
    do {
      secret = random(32).toString('hex'); proof = proofOf(secret);
      identityKey = plan.identityKey ?? random(32).toString('hex');
    } while (identityKey === proof);
    const verifier = verifierOf(proof);
    for (const value of [secret, proof, verifier]) { mask(value); redactions.add(value); }

    const staged = await psql(buildStageSql({ resource: row.resource, identityKey, verifier }), 'stage');
    const generation = Number(staged.split('\n').filter(Boolean).at(-1));
    if (!Number.isSafeInteger(generation) || generation < 1) throw new IssuerStepError('unreadable_output', 'stage generation');
    log(`issuer step: ${row.slot} staged (generation ${generation})`);

    await wrangler(['secret', 'put', row.secret_name, '--name', config.name], secret);
    log(`issuer step: ${row.secret_name} written to Cloudflare`);

    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try { await psql(buildActivateSql({ resource: row.resource, identityKey, verifier, generation }), 'activate'); lastError = null; break; }
      catch (error) { lastError = error; }
    }
    if (lastError) {
      throw new IssuerStepError('activate_failed', `${row.secret_name} is in Cloudflare but generation ${generation} is not active (${lastError.message}). ` +
        'The next run will stop at secret_without_verifier; the operator can activate the staged generation with issuer_credential_activate_v1.');
    }
    log(`issuer step: ${row.slot} active`);
    changed.push(row.slot);
  }
  return { changed };
}

// ---- the projection builder's token (Task ac375020, Owner 2026-12-24: every old-prefix token is replaced now) --------

// The Worker's scheduled projection refresh presents one Binding token that no OAuth client or web page can renew. It was
// issued before Binding tokens took the whimwren_ prefix (20261219020000, live 2026-12-20 11:43 UTC), and only this step
// can replace it: it alone reaches both the database and the Worker secret. Order: register a second Binding with the same
// scopes and grants -> put the Worker secret. The old Binding stays valid, so a Worker rollback, which brings the old
// secret back, still refreshes; that is why it also runs in release mode. A later migration revokes the old one. Once the
// new Binding has refreshed, or no old one is left, this does nothing. A run whose put failed leaves a Binding whose token
// nobody has; the next run registers another.
export const PROJECTION_BUILDER_SECRET = 'WHIMWREN_PROJECTION_BUILDER_TOKEN';
const PREFIX_CUTOVER = '2026-12-20 11:43:00+00';
const BUILDERS = `SELECT b.id, b.created_at < '${PREFIX_CUTOVER}'::timestamptz AS old_prefix FROM public.whimwren_agent_bindings b
    WHERE b.revoked_at IS NULL AND b.oauth_client_id IS NULL AND b.vendor='system'
      AND EXISTS (SELECT 1 FROM whimwren_private.projection_builder_grants g WHERE g.binding_id=b.id AND g.active)`;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function buildProjectionBuilderStateSql() {
  return `BEGIN READ ONLY;
WITH builders AS (${BUILDERS})
SELECT json_build_object(
  'old', (SELECT coalesce(json_agg(id),'[]') FROM builders WHERE old_prefix),
  'refreshed', (SELECT EXISTS (SELECT 1 FROM builders b JOIN whimwren_private.projection_refresh_attempts a
    ON a.builder_binding_id=b.id WHERE NOT b.old_prefix)))::text;
COMMIT;
`;
}

export function buildProjectionBuilderRegisterSql({ oldId, verifier }) {
  sqlHex(oldId, UUID); sqlHex(verifier, /^cv1:[0-9a-f]{64}$/);
  return `${HEAD}WITH fresh AS (
  INSERT INTO public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    SELECT b.user_id,b.vendor,b.agent_name,'${verifier}',b.scopes,b.context_keys FROM public.whimwren_agent_bindings b
      WHERE b.id='${oldId}' AND b.revoked_at IS NULL
    RETURNING id
), grants AS (
  INSERT INTO whimwren_private.projection_builder_grants(binding_id,user_id,target_scope,projection_key,granted_by,active)
    SELECT fresh.id,g.user_id,g.target_scope,g.projection_key,'Owner instruction 2026-12-24: replace old-prefix tokens',true
      FROM fresh CROSS JOIN whimwren_private.projection_builder_grants g WHERE g.binding_id='${oldId}' AND g.active
    RETURNING binding_id
), entry AS (
  -- A Binding issued outside OAuth passes the authorization check only with this row (20261009050000).
  INSERT INTO whimwren_private.raw_binding_grants_v1(binding_id,context_key,actions,reason)
    SELECT fresh.id,r.context_key,r.actions,'Replaces old-prefix projection builder ${oldId}'
      FROM fresh CROSS JOIN whimwren_private.raw_binding_grants_v1 r WHERE r.binding_id='${oldId}'
    RETURNING binding_id
)
SELECT entry.binding_id FROM entry JOIN grants USING (binding_id) LIMIT 1;
COMMIT;
`;
}

// Never fails a release: until the put succeeds the Worker keeps its working token.
export async function renewProjectionBuilder({ config, mode, deps }) {
  const { exec, log, mask, random = randomBytes } = deps;
  if (!['deploy', 'release'].includes(mode)) throw new IssuerStepError('mode_invalid');
  const psql = async sql => {
    const result = await exec('psql', [], { input: sql });
    if (result.code !== 0) throw new IssuerStepError('database_failed');
    return String(result.stdout ?? '').trim().split('\n').filter(Boolean).at(-1) ?? '';
  };
  try {
    const state = JSON.parse(await psql(buildProjectionBuilderStateSql()));
    if (!Array.isArray(state?.old) || typeof state.refreshed !== 'boolean') throw new IssuerStepError('unreadable_output');
    if (!state.old.length || state.refreshed) { log('投影令牌：无需更换'); return { changed: false }; }
    if (state.old.length > 1) throw new IssuerStepError('several_old_builders');
    const token = `whimwren_bnd_${random(32).toString('base64url')}`;
    const proof = proofOf(token); const verifier = verifierOf(proof);
    for (const value of [token, proof, verifier]) mask(value);
    const fresh = await psql(buildProjectionBuilderRegisterSql({ oldId: state.old[0], verifier }));
    if (!UUID.test(fresh)) throw new IssuerStepError('not_registered');
    const put = await exec('wrangler', ['secret', 'put', PROJECTION_BUILDER_SECRET, '--name', config.name], { input: token });
    if (put.code !== 0) throw new IssuerStepError('wrangler_failed');
    log(`投影令牌：已换成新前缀，新连接 ${fresh}，旧连接 ${state.old[0]} 仍有效`);
    return { changed: true };
  } catch (error) {
    // Only this step's own codes are printed; psql and wrangler text could repeat an input.
    log(`::warning title=投影令牌::没有换成，线上仍用旧令牌：${error instanceof IssuerStepError ? error.code : 'unexpected'}`);
    return { changed: false };
  }
}

// ---- real executors ------------------------------------------------------------------------------------------

function run(command, args, { input, env } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolveRun({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

export function databaseUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new IssuerStepError('database_url_invalid'); }
  url.searchParams.delete('uselibpqcompat');
  if (url.searchParams.get('sslmode') === 'no-verify') url.searchParams.set('sslmode', 'require');
  return url.toString();
}

export function realExecutor(env = process.env) {
  // Whimwren rename: each WHIMWREN_* name first, the old CLUED_* one while callers still set it.
  const node = env.WHIMWREN_NODE_BIN || env.CLUED_NODE_BIN || process.execPath;
  // The workflow pins wrangler to the lockfile-installed CLI and hands it here (WHIMWREN_WRANGLER_CLI); the default is the
  // same file resolved from this script, so nothing resolves through npx or PATH.
  const cli = env.WHIMWREN_WRANGLER_CLI || env.CLUED_WRANGLER_CLI || resolve('node_modules/wrangler/wrangler-dist/cli.js');
  const url = databaseUrl((env.WHIMWREN_MIGRATION_DATABASE_URL || env.CLUED_MIGRATION_DATABASE_URL) ?? '');
  const uid = process.getuid?.(); const gid = process.getgid?.();
  return (command, args, options = {}) => {
    if (command === 'wrangler') return run(node, [cli, ...args], options);
    if (command === 'psql') {
      const user = uid === undefined ? [] : ['--user', `${uid}:${gid}`];
      return run('docker', ['run', '--rm', '-i', ...user, '-e', 'DATABASE_URL', '--entrypoint', 'sh', 'postgres:17-alpine', '-c',
        'exec psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X -q -tA'], { ...options, env: { ...env, DATABASE_URL: url } });
    }
    throw new IssuerStepError('executor_unknown');
  };
}

async function main(args) {
  if (args.length !== 3 || args[0] !== 'ensure' || args[1] !== '--mode') {
    throw new IssuerStepError('usage', 'issuer-provision.mjs ensure --mode deploy|release');
  }
  // The release path reads wrangler configurations only through readWranglerConfig (the production-release-gate guard).
  const config = await readWranglerConfig(resolve(CONFIG));
  const deps = {
    exec: realExecutor(), log: line => process.stdout.write(line + '\n'),
    mask: value => process.stdout.write(`::add-mask::${value}\n`),
  };
  await ensureIssuers({ config, mode: args[2], deps });
  await renewProjectionBuilder({ config, mode: args[2], deps });
}

if (import.meta.main ?? process.argv[1]?.split(/[\\/]/).pop() === decodeURIComponent(import.meta.url.split('/').pop())) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`::error title=签发步骤::${error instanceof IssuerStepError ? error.message : 'issuer_step_failed'}\n`);
    process.exitCode = 1;
  });
}
