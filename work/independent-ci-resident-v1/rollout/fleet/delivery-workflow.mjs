import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { deliveryBound } from './delivery-preflight.mjs';
import { runFailureAnnotations } from './accept-door.mjs';
import { DISPATCH_READY_MS, dispatchReleaseRun, isDispatchKey, refusedNow, STATUS_POLL_MS, workflowUnavailable } from './gh-retry.mjs';

const WORKFLOW = 'whimwren-cloud-production-release.yml';
const KEY = /^[A-Za-z0-9_-]{59}$/;
const PACKET = 'WHIMWREN_FLEET_DELIVERY_V1';
const LIMIT = 256 * 1024;
export const STAGED_REQUEST_MAX_BYTES = 12 * 1024;
export const STAGED_PAYLOAD_MAX_LENGTH = 24 * 1024;
const aad = requestSha256 => Buffer.from(requestSha256, 'hex');
const publicBytes = key => key.export({ type: 'spki', format: 'der' }).toString('base64url');

function derive(privateKey, publicText, requestSha256) {
  if (!KEY.test(publicText)) throw new Error('FLEET_DELIVERY_KEY_REFUSED');
  const publicKey = createPublicKey({ key: Buffer.from(publicText, 'base64url'), type: 'spki', format: 'der' });
  if (publicKey.asymmetricKeyType !== 'x25519') throw new Error('FLEET_DELIVERY_KEY_REFUSED');
  return hkdfSync('sha256', diffieHellman({ privateKey, publicKey }), aad(requestSha256), PACKET, 32);
}

export function deliveryWorkflowPacket(value, publicText, requestSha256) {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > LIMIT) throw new Error('FLEET_DELIVERY_RESULT_TOO_LARGE');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(privateKey, publicText, requestSha256), iv);
  cipher.setAAD(aad(requestSha256));
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return [PACKET, publicBytes(publicKey), Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url')].join(' ');
}

export function openPacket(log, privateKey, requestSha256) {
  const lines = log.split(/\r?\n/).flatMap(line => {
    const match = new RegExp(PACKET + ' ([A-Za-z0-9_-]{59}) ([A-Za-z0-9_-]+)$').exec(line);
    return match ? [match] : [];
  });
  if (lines.length !== 1 || lines[0][2].length > (LIMIT + 28) * 2) throw new Error('FLEET_DELIVERY_LOG_REFUSED');
  const [, sender, payload] = lines[0];
  const bytes = Buffer.from(payload, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', derive(privateKey, sender, requestSha256), bytes.subarray(0, 12));
  cipher.setAAD(aad(requestSha256));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
}

// The run is main's own (headBranch below) and may start past the candidate when main has moved on (task 976a131c). The run itself
// refuses a candidate that is not its checkout's ancestor (whimwren-fleet-accept.mjs), and its reply is held to the candidate (deliveryBound).
// A read has no side effect, so a failed one is "this poll read nothing" (§4.1): it is taken again on the next poll within the caller's
// own deadline, unless gh refused explicitly (HTTP 401/403/422; 404 only after the run's readiness window has passed).
function deliveryWorkflowRun(runGh, repository, runId, { sleep, signal, now = Date.now, readyUntil = 0 }) {
  if (!/^[1-9][0-9]*$/.test(runId)) throw new Error('FLEET_DELIVERY_WORKFLOW_RUN_UNKNOWN');
  const run = ['run', 'view', runId, '--repo', repository, '--attempt', '1'];
  const read = async args => {
    const step = args.includes('--log') ? 'log' : 'status';
    let lastFailure = null;
    for (;;) {
      try { signal?.throwIfAborted(); } catch (aborted) { if (lastFailure) throw lastFailure; throw aborted; }
      const result = await runGh([...run, ...args]);
      if (result?.status === 0) return result.stdout;
      lastFailure = workflowUnavailable({ step, stderr: result?.stderr, exit: result?.status ?? null, runId });
      if (refusedNow(result?.stderr, { ready: now() >= readyUntil })) throw lastFailure;
      await sleep(STATUS_POLL_MS);
    }
  };
  return {
    status: async () => {
      const state = JSON.parse(await read(['--json', 'status,conclusion,attempt,event,headBranch,headSha']));
      if (state.attempt !== 1 || state.event !== 'workflow_dispatch' || state.headBranch !== 'main') {
        throw new Error('FLEET_DELIVERY_WORKFLOW_RUN_UNKNOWN');
      }
      return state;
    },
    log: () => read(['--log']),
  };
}

export function deliveryWorkflowClient({ runGh, sleep, now = Date.now }) {
  return async (operation, candidate, details, { signal, onDispatch, onIntent, key: resumedKey }) => {
    const { repository, version, requestSha256 } = candidate;
    const { publicKey, privateKey } = generateKeyPairSync('x25519');
    // 暂存登记核对使用现有 project 输入，只传回包公钥和待发布请求。
    const deliveryKey = publicBytes(publicKey);
    let deliveryInput = deliveryKey;
    if (operation === 'preflight') {
      const { requestBytes } = details;
      if (requestBytes.length > STAGED_REQUEST_MAX_BYTES) throw new Error('FLEET_DELIVERY_STAGED_INPUT_TOO_LARGE');
      const payload = Buffer.from(JSON.stringify({ request: requestBytes.toString('base64url') })).toString('base64url');
      if (payload.length > STAGED_PAYLOAD_MAX_LENGTH) throw new Error('FLEET_DELIVERY_STAGED_INPUT_TOO_LARGE');
      deliveryInput = `${deliveryKey}.${payload}`;
    }
    // 每次派出一个运行键：写进 run-name，派出结果不明时按它查回（§4.2）。续跑时用调用方落盘的同一个键。
    if (resumedKey !== undefined && !isDispatchKey(resumedKey)) throw new Error('FLEET_DELIVERY_WORKFLOW_RUN_UNKNOWN');
    const key = resumedKey ?? randomUUID();
    await onIntent?.(key);
    const dispatched = await dispatchReleaseRun({ runGh, sleep, signal, now, repository, workflow: WORKFLOW, key,
      fields: ['-f', 'mode=fleet-accept',
        '-f', 'fleet_operation=' + (operation === 'preflight' ? 'project' : operation),
        '-f', 'fleet_version=' + version, '-f', 'fleet_request_sha256=' + requestSha256,
        '-f', 'fleet_delivery_key=' + deliveryInput,
        ...(operation === 'confirm' ? ['-f', 'fleet_acceptance_sha256=' + details.acceptanceSha256] : [])] });
    await onDispatch?.(dispatched.runId);
    const run = deliveryWorkflowRun(runGh, repository, dispatched.runId, { sleep, signal, now, readyUntil: dispatched.at + DISPATCH_READY_MS });
    for (;;) {
      const state = await run.status();
      if (state.status === 'completed') {
        if (state.conclusion !== 'success') {
          // 53326f79：终态失败时带上失败 job 的 error 级注解；读不到只是没有，判定不变。
          const annotation = await runFailureAnnotations({ runGh, repository, runId: dispatched.runId });
          throw Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_REFUSED'),
            { workflowCompleted: true, ...(annotation ? { annotation } : {}) });
        }
        const value = openPacket(await run.log(), privateKey, requestSha256);
        if (value.operation !== operation || !deliveryBound(value.candidate, candidate)) throw new Error('FLEET_DELIVERY_SUBJECT_CHANGED');
        return value.result;
      }
      await sleep(STATUS_POLL_MS);
    }
  };
}
