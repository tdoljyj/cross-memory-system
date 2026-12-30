import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CONTRACT_PROPAGATION_WINDOW_MS, contractVersionOf, verifyServedAgentContract, waitForServedAgentContract }
  from '../scripts/verify-served-agent-contract.mjs';

const contract = (await readFile(new URL(
  '../../../protocol/agent/agent-contract.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const productionWorkflow = await readFile(new URL(
  '../../../.github/workflows/whimwren-cloud-production-release.yml', import.meta.url), 'utf8');
const version = contractVersionOf(contract);
const served = `${contract}\n---\n\nKernel: 0.4.0\nMCP endpoint: https://clued.pixelgrav.com/mcp\n`;
const sha256 = createHash('sha256').update(contract).digest('hex');
// 489152fa B6 PR-2: the bootstrap advertises the whimwren_ path only; the
// legacy path is still served by the same branch with the same bytes until B8.
const bootstrap = { lifecycle: { contract: { version,
  url: 'https://clued.pixelgrav.com/whimwren-agent.md' } }, agent_contract: { version, sha256 } };

test('the repository contract declares an integer version', () => {
  assert.equal(Number.isInteger(version), true);
  assert.equal(contractVersionOf('# no version here'), null);
});

test('served contract passes when it starts with the repository text and bootstrap agrees', () => {
  assert.deepEqual(verifyServedAgentContract({ contract, served, bootstrap }), []);
  // The bootstrap names the whimwren_ path; the legacy path is no longer accepted there.
  const legacyUrl = { ...bootstrap, lifecycle: { contract: { ...bootstrap.lifecycle.contract,
    url: 'https://clued.pixelgrav.com/clued-agent.md' } } };
  assert.deepEqual(verifyServedAgentContract({ contract, served, bootstrap: legacyUrl }), ['bootstrap_contract_url_invalid']);
});

test('a stale or edited served contract, or a drifted bootstrap version, blocks', () => {
  const stale = served.replace(`Contract version: ${version}`, `Contract version: ${version - 1}`);
  assert.deepEqual(verifyServedAgentContract({ contract, served: stale, bootstrap }),
    ['served_agent_contract_differs_from_repository']);
  assert.deepEqual(verifyServedAgentContract({ contract, served: undefined, bootstrap }),
    ['served_agent_contract_differs_from_repository']);
  const drifted = { ...bootstrap, lifecycle: { contract: { ...bootstrap.lifecycle.contract, version: version + 1 } } };
  assert.deepEqual(verifyServedAgentContract({ contract, served, bootstrap: drifted }),
    ['bootstrap_contract_version_mismatch']);
  assert.deepEqual(verifyServedAgentContract({ contract, served, bootstrap: {} }),
    ['bootstrap_contract_version_mismatch', 'bootstrap_contract_url_invalid',
      'bootstrap_agent_contract_version_mismatch', 'bootstrap_agent_contract_sha256_mismatch']);
  assert.deepEqual(verifyServedAgentContract({ contract: '# none', served: '# none', bootstrap }),
    ['repository_contract_version_missing', 'bootstrap_contract_version_mismatch',
      'bootstrap_agent_contract_version_mismatch', 'bootstrap_agent_contract_sha256_mismatch']);
});

test('source hash is LF-normalized and absent, stale or mismatched delivery metadata blocks', () => {
  assert.deepEqual(verifyServedAgentContract({ contract: contract.replace(/\n/g, '\r\n'), served, bootstrap }), []);
  assert.deepEqual(verifyServedAgentContract({ contract, served, bootstrap: { ...bootstrap, agent_contract: undefined } }),
    ['bootstrap_agent_contract_version_mismatch', 'bootstrap_agent_contract_sha256_mismatch']);
  assert.deepEqual(verifyServedAgentContract({ contract, served, bootstrap: { ...bootstrap,
    agent_contract: { version: version + 1, sha256: '0'.repeat(64) } } }),
    ['bootstrap_agent_contract_version_mismatch', 'bootstrap_agent_contract_sha256_mismatch']);
});

// 32fee3cf: replies[n] is what attempt n+1 reads; the last one repeats. The clock moves only by sleeping.
function liveSite(replies) {
  const state = { clock: 0, reads: [], sleeps: [], logs: [] };
  const current = () => replies[Math.min(state.sleeps.length, replies.length - 1)];
  return { state, options: {
    now: () => state.clock,
    sleep: async (ms) => { state.sleeps.push(ms); state.clock += ms; },
    log: (line) => state.logs.push(line),
    fetchImpl: async (url) => {
      state.reads.push(new URL(url).pathname);
      const reply = current();
      if (reply.status) return new Response('unavailable', { status: reply.status });
      return url.includes('/bootstrap') ? new Response(reply.rawBootstrap ?? JSON.stringify(reply.bootstrap))
        : new Response(reply.served);
    },
  } };
}
const commit = 'a'.repeat(40);
const fresh = { served, bootstrap };
const old = {
  served: served.replace(`Contract version: ${version}`, `Contract version: ${version - 1}`),
  bootstrap: { lifecycle: { contract: { ...bootstrap.lifecycle.contract, version: version - 1 } },
    agent_contract: { version: version - 1, sha256: '0'.repeat(64) } },
};

test('a version still being replaced is read again, both resources each time, until both are current', async () => {
  const { state, options } = liveSite([old, { ...old, served }, { ...fresh, served: old.served }, fresh]);
  assert.deepEqual(await waitForServedAgentContract({ contract, commit }, options), { served, attempts: 4 });
  assert.deepEqual(state.reads, Array(4).fill(['/whimwren-agent.md', '/v1/continuity/bootstrap']).flat());
  assert.equal(state.logs.length, 3);
});

test('a contract that is current at once passes without waiting', async () => {
  const { state, options } = liveSite([fresh]);
  assert.equal((await waitForServedAgentContract({ contract, commit }, options)).attempts, 1);
  assert.deepEqual(state.sleeps, []);
});

test('a contract that never becomes current still blocks, inside the release step limit', async () => {
  const { state, options } = liveSite([old]);
  await assert.rejects(waitForServedAgentContract({ contract, commit }, options),
    /^Error: served_agent_contract_blocked:served_agent_contract_differs_from_repository,bootstrap_contract_version_mismatch/);
  assert.equal(state.clock, CONTRACT_PROPAGATION_WINDOW_MS);
  const step = productionWorkflow.slice(productionWorkflow.indexOf(
    'name: Verify production serves the repository Agent contract'));
  const limitMs = Number(/timeout-minutes: (\d+)/.exec(step)[1]) * 60_000;
  assert.ok(CONTRACT_PROPAGATION_WINDOW_MS + 2 * 10_000 < limitMs);
});

test('an HTTP error, an unreadable bootstrap or a repository contract without a version is not retried', async () => {
  for (const [reply, text, error] of [
    [{ status: 503 }, contract, /served_agent_contract_http_503/],
    [{ served, rawBootstrap: 'not json' }, contract, SyntaxError],
    [fresh, '# none', /repository_contract_version_missing/],
  ]) {
    const { state, options } = liveSite([reply]);
    await assert.rejects(waitForServedAgentContract({ contract: text, commit }, options), error);
    assert.deepEqual(state.sleeps, []);
  }
});

test('the production release checks the served contract after deploy and keeps its evidence', () => {
  const deploy = productionWorkflow.indexOf('name: Deploy Whimwren production Worker');
  const check = productionWorkflow.indexOf('node scripts/verify-served-agent-contract.mjs');
  assert.ok(deploy > 0 && check > deploy);
  assert.match(productionWorkflow, /release-evidence\/served-agent-contract\.json\n/);
});
