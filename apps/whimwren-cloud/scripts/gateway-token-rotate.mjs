// Whimwren rename B8: move the Worker's database gateway token to the role whimwren_worker_gateway.
//
// The release job runs this before the Worker deploy. When the whimwren-release environment holds
// WHIMWREN_DB_GATEWAY_TOKEN_NEXT (minted on the Owner's host and stored there through stdin), it
//   1. reads the token's claims (role whimwren_worker_gateway, or the old role to go back; at least 30 days left);
//   2. calls one gateway-only RPC with it the way the Worker does (the token's sha256 as p_token_hash): only HTTP 200
//      with status "ok" shows that the Data API took the signing key, switched to the role and the function let it in;
//      anything else means it could break the Worker;
//   3. puts it into the Worker secret WHIMWREN_DB_GATEWAY_TOKEN through stdin.
// Any failure leaves the Worker on its current token and only warns. The token is never printed, written to disk,
// GITHUB_OUTPUT or GITHUB_ENV; only this step's own codes are logged.
// Without the environment secret it does nothing, so it can stay in the workflow after the switch.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readWranglerConfig } from './projection-postflight.mjs';

export const GATEWAY_SECRET = 'WHIMWREN_DB_GATEWAY_TOKEN';
export const GATEWAY_ROLE = 'whimwren_worker_gateway';
// The old role is accepted too, so a token for it is the way back (B8 rollback), through this same step.
export const GATEWAY_ROLES = [GATEWAY_ROLE, 'clued_worker_gateway'];
export const PROBE_RPC = 'whimwren_worker_due_v1';
// The workflow step stops after two minutes; a Data API that does not answer must end as a warning before that.
export const PROBE_TIMEOUT_MS = 10_000;
const PROJECT_REF = 'ccxsikzwxlolxqlosril';
const MIN_LEFT_SECONDS = 30 * 24 * 3600;

export class GatewayTokenError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function tokenClaims(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new GatewayTokenError('not_a_jwt');
  try {
    return { header: JSON.parse(Buffer.from(parts[0], 'base64url')), claims: JSON.parse(Buffer.from(parts[1], 'base64url')) };
  } catch {
    throw new GatewayTokenError('not_a_jwt');
  }
}

export async function rotateGatewayToken({ config, mode, token, apikey, deps }) {
  const { exec, fetch, log, now } = deps;
  if (!['deploy', 'release'].includes(mode)) throw new GatewayTokenError('mode_invalid');
  if (!token) { log('网关令牌：环境里没有新令牌，不换'); return { changed: false }; }
  try {
    const { header, claims } = tokenClaims(token);
    if (header.alg !== 'ES256' || typeof header.kid !== 'string') throw new GatewayTokenError('header_unexpected');
    if (!GATEWAY_ROLES.includes(claims.role)) throw new GatewayTokenError('role_unexpected');
    if (!Number.isInteger(claims.exp) || claims.exp - now() < MIN_LEFT_SECONDS) throw new GatewayTokenError('expires_too_soon');
    if (!apikey) throw new GatewayTokenError('apikey_missing');
    const res = await fetch(`https://${PROJECT_REF}.supabase.co/rest/v1/rpc/${PROBE_RPC}`, {
      method: 'POST',
      headers: { apikey, authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ p_token_hash: createHash('sha256').update(token, 'utf8').digest('hex') }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const answer = await res.json().catch((error) => { if (error?.name === 'TimeoutError') throw error; return {}; });
    if (res.status !== 200 || answer?.status !== 'ok') throw new GatewayTokenError(`probe_${String(answer?.code ?? res.status).replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`);
    const put = await exec('wrangler', ['secret', 'put', GATEWAY_SECRET, '--name', config.name], { input: token });
    if (put.code !== 0) throw new GatewayTokenError('wrangler_failed');
    log(`网关令牌：已换成 ${claims.role}（密钥 ${header.kid}），可以删掉环境里的 WHIMWREN_DB_GATEWAY_TOKEN_NEXT`);
    return { changed: true };
  } catch (error) {
    log(`::warning title=网关令牌::没有换，线上仍用原令牌：${error instanceof GatewayTokenError ? error.code : error?.name === 'TimeoutError' ? 'probe_timeout' : 'unexpected'}`);
    return { changed: false };
  }
}

function realExecutor() {
  const wranglerCli = process.env.WHIMWREN_WRANGLER_CLI;
  return (command, args, { input } = {}) => new Promise((done) => {
    if (command !== 'wrangler' || !wranglerCli) { done({ code: 1 }); return; }
    // stdout and stderr are dropped: wrangler could repeat its input.
    const child = spawn(process.execPath, [wranglerCli, ...args], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => done({ code: 1 }));
    child.on('close', (code) => done({ code }));
    child.stdin.end(input ?? '');
  });
}

// The Worker and the app use the publishable key committed in app/supabase-public-config.ts when no build sets one;
// the probe sends the same key, so it needs no new repository variable.
export async function committedPublishableKey(file = resolve('app/supabase-public-config.ts')) {
  const source = await readFile(file, 'utf8').catch(() => '');
  return /key: "(sb_publishable_[A-Za-z0-9_-]+)"/.exec(source)?.[1] ?? '';
}

async function main(args) {
  if (args.length !== 3 || args[0] !== 'rotate' || args[1] !== '--mode') throw new GatewayTokenError('usage');
  const config = await readWranglerConfig(resolve('wrangler.production.jsonc'));
  await rotateGatewayToken({
    config, mode: args[2],
    token: process.env.WHIMWREN_DB_GATEWAY_TOKEN_NEXT ?? '',
    apikey: await committedPublishableKey(),
    deps: { exec: realExecutor(), fetch: globalThis.fetch, log: (line) => process.stdout.write(line + '\n'), now: () => Math.floor(Date.now() / 1000) },
  });
}

if (import.meta.main ?? process.argv[1]?.split(/[\\/]/).pop() === decodeURIComponent(import.meta.url.split('/').pop())) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`::error title=网关令牌::${error instanceof GatewayTokenError ? error.code : 'gateway_token_step_failed'}\n`);
    process.exitCode = 1;
  });
}
