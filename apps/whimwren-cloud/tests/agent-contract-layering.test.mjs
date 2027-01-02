import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = (await readFile(new URL('../../../protocol/agent/agent-contract.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const map = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v46-v47-map.json', import.meta.url), 'utf8'));
const successor = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v47-v48-map.json', import.meta.url), 'utf8'));
const review = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v48-v49-map.json', import.meta.url), 'utf8'));
const autonomy = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v49-v50-map.json', import.meta.url), 'utf8'));
const claimRenewal = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v50-v51-map.json', import.meta.url), 'utf8'));
const sessionTitle = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v51-v52-map.json', import.meta.url), 'utf8'));
const branding = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v52-v53-map.json', import.meta.url), 'utf8'));
const ciQueueAssist = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v53-v54-map.json', import.meta.url), 'utf8'));
const ciQueueParticipation = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v54-v55-map.json', import.meta.url), 'utf8'));
const prTaskBinding = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v55-v56-map.json', import.meta.url), 'utf8'));
const terminalRelease = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v56-v57-map.json', import.meta.url), 'utf8'));
const leasePin = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v57-v58-map.json', import.meta.url), 'utf8'));
const prEndRelease = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v58-v59-map.json', import.meta.url), 'utf8'));
const holderPreflight = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v59-v60-map.json', import.meta.url), 'utf8'));
const servedTarget = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v60-v61-map.json', import.meta.url), 'utf8'));
const sessionCapInHand = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v61-v62-map.json', import.meta.url), 'utf8'));
const ciJoinOnly = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v62-v63-map.json', import.meta.url), 'utf8'));
const sessionCapOpenBinding = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v63-v64-map.json', import.meta.url), 'utf8'));
const mainMergeDiscovery = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v64-v65-map.json', import.meta.url), 'utf8'));
const prEndReleaseServedOnly = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v65-v66-map.json', import.meta.url), 'utf8'));
const releasePrOpen = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v66-v67-map.json', import.meta.url), 'utf8'));
const whimwrenNames = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v67-v68-map.json', import.meta.url), 'utf8'));
const projectOwnerCreate = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v71-v72-map.json', import.meta.url), 'utf8'));
const leaseKeyRenewal = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v75-v76-map.json', import.meta.url), 'utf8'));
const claimParty = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v76-v77-map.json', import.meta.url), 'utf8'));
const nextStepDetail = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v77-v78-map.json', import.meta.url), 'utf8'));
const keyAckShorten = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v78-v79-map.json', import.meta.url), 'utf8'));
const priorityWording = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v79-v80-map.json', import.meta.url), 'utf8'));
const keyConfirm = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v80-v81-map.json', import.meta.url), 'utf8'));
const taskBoard = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v81-v82-map.json', import.meta.url), 'utf8'));
const leadRoles = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v82-v83-map.json', import.meta.url), 'utf8'));
const taskUnpause = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v83-v84-map.json', import.meta.url), 'utf8'));
const retiredKeySpelling = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v84-v85-map.json', import.meta.url), 'utf8'));
const currentNames = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v85-v86-map.json', import.meta.url), 'utf8'));
const reviewGate = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v86-v87-map.json', import.meta.url), 'utf8'));
const clientAdvisories = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v87-v88-map.json', import.meta.url), 'utf8'));
const keySentOnce = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v88-v89-map.json', import.meta.url), 'utf8'));
const adapterRegistry = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v89-v90-map.json', import.meta.url), 'utf8'));
const prWatch = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v90-v91-map.json', import.meta.url), 'utf8'));
const oneOrder = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v91-v92-map.json', import.meta.url), 'utf8'));
const releaseBeforeClose = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v74-v75-map.json', import.meta.url), 'utf8'));
const projectOwnerOps = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v73-v74-map.json', import.meta.url), 'utf8'));
const retainedWords = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v72-v73-map.json', import.meta.url), 'utf8'));
const profileScope = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v69-v70-map.json', import.meta.url), 'utf8'));
const brandName = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v70-v71-map.json', import.meta.url), 'utf8'));
const projectDeleteMerge = JSON.parse(await readFile(new URL('./fixtures/agent-contract-v68-v69-map.json', import.meta.url), 'utf8'));
const sha256 = text => createHash('sha256').update(text).digest('hex');

// Keep the v46→v47 movement proof unchanged. The v48 successor declares its
// three scoped replacements separately, followed by exact v49 review and v50
// runtime additions, the v51 claim-renewal clarification, the v52 title
// metadata correction, the v53 display-name changes, the v54 resident CI queue assist,
// the v55 queue participation and explicit holder removal, and the v56 Native
// PR/Task identity successor, the v57 holder-edit/terminal successor, then the v58 lease pin by authorize_head, and the v59 PR-end release that
// replaces holder readiness and terminal admission. The v60 successor corrects
// only the existing A.4 holder preflight and its retired readiness wording. The v61 successor lets a pull-request
// authorize_head omit the target branch the service decides (Task 0ca0479d). The v62 successor says the session
// cap counts only claims in hand (Task e642d087). The v63 successor makes the resident CI the only way into a served
// repository's merge queue (Task 05ff5174). The v64 successor says a claim whose Task's pull request is open
// counts as delivered whether the CI confirmed it or the holder's authorize_head named it (Task e642d087).
// The v65 successor adds the verified main merge source to PR discovery in A.5.
// The v66 successor narrows the A.5 release guard to open PRs served by the same claim.
// The v67 successor uses the same served PR evidence for manual release and exposes it in open_prs.
// The v68 successor renames every tool name in the contract to whimwren_* and serves the
// contract at /whimwren-agent.md (489152fa B6 PR-2); its map is generated line by line.
// Undo only these declared
// successors before checking all 24 original normative blocks against the unchanged frozen proof.
// The v63 successor makes the resident CI the only way into a served repository's merge queue (A.6): the holder no
// longer joins by renewing with the merge ref, and no longer renews hourly to keep a place. The three other places that
// said a merge ref "joins" or "queues" (§1.7, the refusal table of §4, A.1) now only say that it never conflicts.
// 489152fa B6 PR-2: v68 renames the contract's tool names to whimwren_* and moves
// the served path to /whimwren-agent.md, nothing else. Its map is one whole-line
// replacement per changed line, each successor line unique in the served text.
// ad79a32e: v69 makes Project delete and merge public writes; only the version line and the §4 write list move.
// 0b47b996: v72 creates a Project only on the Owner's explicit instruction; only the version line and §6.4 move.
// 277c6fd7: v73 lets a checked retained Owner message of another session count as the Owner's words; only
// the version line, the §3.1 authority rule and the authority_escalation_forbidden row move.
// 96b52978: v74 runs Project operations on the Owner's explicit instruction and merge through the confirm page.
// c9b20c37, f0be28e2: v75 releases a claim before its Task is closed and says how to read and report a rejection.
// ec97b244: v76 says where a claim's private key is kept (Owner decision 26837596) and states the renewal rules in A.4.
// 573d5dce: v79 adds the key receipt ack (ack_key, key_unconfirmed) and holder lease shortening (shorten_lease) (proposal 08e0e633 layer 2 items 1+2).
// a8bc51fa: v81 makes a claim count only once its key is confirmed, and adds the new-decision answers (plans aca0ac76, 1d5b5a54).
// 4a303e9d: v82 adds §3 rule 11, the task board an Owner can switch a project to.
// 503ec706: v83 makes every Agent the Owner talks to a lead and says what a lead and a member do (decision 8becb993).
// d5376717: v84 lets an Agent clear a Task's pause only on the Owner's words, sent with the write (decision 651d1322).
// v86 writes the workflow names, the auto-merge line and the migrations path as
// the repository and the server use them today.
// v87 adds the independent review gate: \u00a78 rules 5-9 (gate modes, receipts,
// separation, sticky fail, honest boundary), the A.5 admission verdicts,
// mechanical exemption, carry-over and the three Owner doors, and the A.6
// train re-check against the verdict recorded at queue join.
// v89 sends a claim's key once: no replay returns it, and the key_unconfirmed flag is gone (decision 83b88841).
// v90 adds section 9, the generic-core and host-adapter rule with its registry.
// v91 makes opening a pull request a watched duty: watch to a result, handle red checks first, or declare "这个 PR 没人盯" (task 2a539176).
function v90Source() {
  const source = v91Source();
  assert.equal(prWatch.schema, 'whimwren.agent-contract-pr-watch-successor/1');
  assert.equal(prWatch.source_version, 90);
  assert.equal(prWatch.target_version, 91);
  assert.deepEqual(prWatch.edits.map(({ id }) => id), ['version', 'pr-watch']);
  assert.equal(sha256(source), prWatch.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...prWatch.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, id);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), prWatch.source_document_normalized_sha256);
  return restored;
}
// v92 states the one priority order: rules 10 and 11 of section 3.
function v91Source() {
  assert.equal(oneOrder.schema, 'whimwren.agent-contract-one-priority-order-successor/1');
  assert.equal(oneOrder.source_version, 91);
  assert.equal(oneOrder.target_version, 92);
  assert.equal(oneOrder.edits[0].id, 'version');
  assert.equal(oneOrder.edits.length, 3);
  assert.equal(sha256(source), oneOrder.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...oneOrder.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, id);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), oneOrder.source_document_normalized_sha256);
  return restored;
}
function v89Source() {
  const source = v90Source();
  assert.equal(adapterRegistry.schema, 'whimwren.agent-contract-adapter-registry-successor/1');
  assert.equal(adapterRegistry.source_version, 89);
  assert.equal(adapterRegistry.target_version, 90);
  assert.deepEqual(adapterRegistry.edits.map(({ id }) => id),
    ['version', 'generic-core-and-host-adapters']);
  assert.equal(sha256(source), adapterRegistry.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...adapterRegistry.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, id);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), adapterRegistry.source_document_normalized_sha256);
  return restored;
}
function v88Source() {
  const source = v89Source();
  assert.equal(keySentOnce.schema, 'whimwren.agent-contract-key-sent-once-successor/1');
  assert.equal(keySentOnce.source_version, 88);
  assert.equal(keySentOnce.target_version, 89);
  assert.deepEqual(keySentOnce.edits.map(({ id }) => id),
    ['version', 'lost-claim-answer', 'handover-repeat', 'lost-key', 'unconfirmed-flag']);
  assert.equal(sha256(source), keySentOnce.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...keySentOnce.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, id);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), keySentOnce.source_document_normalized_sha256);
  return restored;
}
function v87Source() {
  const source = v88Source();
  assert.equal(clientAdvisories.schema, 'whimwren.agent-contract-client-advisories-successor/1');
  assert.equal(clientAdvisories.source_version, 87);
  assert.equal(clientAdvisories.target_version, 88);
  assert.equal(clientAdvisories.edits.length, 2);
  assert.equal(sha256(source), clientAdvisories.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...clientAdvisories.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, id);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), clientAdvisories.source_document_normalized_sha256);
  return restored;
}
function v86Source() {
  const source = v87Source();
  assert.equal(reviewGate.schema, 'whimwren.agent-contract-independent-review-gate-successor/1');
  assert.equal(reviewGate.source_version, 86);
  assert.equal(reviewGate.target_version, 87);
  assert.deepEqual(reviewGate.edits[0], { id: 'version', before: 'Contract version: 86', after: 'Contract version: 87' });
  assert.equal(reviewGate.edits.length, 4);
  assert.equal(sha256(source), reviewGate.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...reviewGate.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact independent-review-gate successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), reviewGate.source_document_normalized_sha256);
  return restored;
}
function v85Source() {
  const source = v86Source();
  assert.equal(currentNames.schema, 'whimwren.agent-contract-current-names-successor/1');
  assert.equal(currentNames.source_version, 85);
  assert.equal(currentNames.target_version, 86);
  assert.deepEqual(currentNames.edits[0], { id: 'version', before: 'Contract version: 85', after: 'Contract version: 86' });
  assert.equal(currentNames.edits.length, 5);
  assert.equal(sha256(source), currentNames.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...currentNames.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact current-names successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), currentNames.source_document_normalized_sha256);
  return restored;
}
function v84Source() {
  const source = v85Source();
  assert.equal(retiredKeySpelling.schema, 'whimwren.agent-contract-retired-key-spelling-successor/1');
  assert.equal(retiredKeySpelling.source_version, 84);
  assert.equal(retiredKeySpelling.target_version, 85);
  assert.deepEqual(retiredKeySpelling.edits[0], { id: 'version', before: 'Contract version: 84', after: 'Contract version: 85' });
  assert.equal(retiredKeySpelling.edits.length, 2);
  assert.equal(sha256(source), retiredKeySpelling.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...retiredKeySpelling.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact retired-key-spelling successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), retiredKeySpelling.source_document_normalized_sha256);
  return restored;
}
function v83Source() {
  const source = v84Source();
  assert.equal(taskUnpause.schema, 'whimwren.agent-contract-task-unpause-successor/1');
  assert.equal(taskUnpause.source_version, 83);
  assert.equal(taskUnpause.target_version, 84);
  assert.deepEqual(taskUnpause.edits[0], { id: 'version', before: 'Contract version: 83', after: 'Contract version: 84' });
  assert.equal(taskUnpause.edits.length, 2);
  assert.equal(sha256(source), taskUnpause.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...taskUnpause.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact task-unpause successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), taskUnpause.source_document_normalized_sha256);
  return restored;
}
function v82Source() {
  const source = v83Source();
  assert.equal(leadRoles.schema, 'whimwren.agent-contract-lead-roles-successor/1');
  assert.equal(leadRoles.source_version, 82);
  assert.equal(leadRoles.target_version, 83);
  assert.deepEqual(leadRoles.edits[0], { id: 'version', before: 'Contract version: 82', after: 'Contract version: 83' });
  assert.equal(leadRoles.edits.length, 4);
  assert.equal(sha256(source), leadRoles.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...leadRoles.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact lead-roles successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), leadRoles.source_document_normalized_sha256);
  return restored;
}
function v81Source() {
  const source = v82Source();
  assert.equal(taskBoard.schema, 'whimwren.agent-contract-task-board-successor/1');
  assert.equal(taskBoard.source_version, 81);
  assert.equal(taskBoard.target_version, 82);
  assert.deepEqual(taskBoard.edits[0], { id: 'version', before: 'Contract version: 81', after: 'Contract version: 82' });
  assert.equal(taskBoard.edits.length, 2);
  assert.equal(sha256(source), taskBoard.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...taskBoard.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact task-board successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), taskBoard.source_document_normalized_sha256);
  return restored;
}
function v80Source() {
  const source = v81Source();
  assert.equal(keyConfirm.schema, 'whimwren.agent-contract-key-confirm-successor/1');
  assert.equal(keyConfirm.source_version, 80);
  assert.equal(keyConfirm.target_version, 81);
  assert.deepEqual(keyConfirm.edits[0], { id: 'version', before: 'Contract version: 80', after: 'Contract version: 81' });
  assert.equal(keyConfirm.edits.length, 29);
  assert.equal(sha256(source), keyConfirm.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...keyConfirm.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact key-confirm successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), keyConfirm.source_document_normalized_sha256);
  return restored;
}
function v79Source() {
  const source = v80Source();
  assert.equal(priorityWording.schema, 'whimwren.agent-contract-priority-wording-successor/1');
  assert.equal(priorityWording.source_version, 79);
  assert.equal(priorityWording.target_version, 80);
  assert.deepEqual(priorityWording.edits[0], { id: 'version', before: 'Contract version: 79', after: 'Contract version: 80' });
  assert.equal(priorityWording.edits.length, 2);
  assert.equal(sha256(source), priorityWording.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...priorityWording.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact priority-wording successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), priorityWording.source_document_normalized_sha256);
  return restored;
}
function v78Source() {
  const source = v79Source();
  assert.equal(keyAckShorten.schema, 'whimwren.agent-contract-key-ack-and-lease-shorten-successor/1');
  assert.equal(keyAckShorten.source_version, 78);
  assert.equal(keyAckShorten.target_version, 79);
  assert.deepEqual(keyAckShorten.edits[0], { id: 'version', before: 'Contract version: 78', after: 'Contract version: 79' });
  assert.equal(keyAckShorten.edits.length, 2);
  assert.equal(sha256(source), keyAckShorten.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...keyAckShorten.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact key-ack-and-lease-shorten successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), keyAckShorten.source_document_normalized_sha256);
  return restored;
}

// v78 states structured next_step_detail on work-claim refusals (proposal 08e0e633 layer 2).
// 048289a0: v77 names the claiming session as the claim's only party and bounds sub-session claims by lifetime (proposal 08e0e633 layer 1).
function v77Source() {
  const served = v78Source();
  assert.equal(nextStepDetail.schema, 'whimwren.agent-contract-next-step-detail-successor/1');
  assert.equal(nextStepDetail.source_version, 77);
  assert.equal(nextStepDetail.target_version, 78);
  assert.deepEqual(nextStepDetail.edits[0], { id: 'version', before: 'Contract version: 77', after: 'Contract version: 78' });
  assert.equal(nextStepDetail.edits.length, 2);
  assert.equal(sha256(served), nextStepDetail.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...nextStepDetail.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact next-step-detail successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), nextStepDetail.source_document_normalized_sha256);
  return restored;
}

function v76Source() {
  const served = v77Source();
  assert.equal(claimParty.schema, 'whimwren.agent-contract-claim-party-successor/1');
  assert.equal(claimParty.source_version, 76);
  assert.equal(claimParty.target_version, 77);
  assert.deepEqual(claimParty.edits[0], { id: 'version', before: 'Contract version: 76', after: 'Contract version: 77' });
  assert.equal(claimParty.edits.length, 2);
  assert.equal(sha256(served), claimParty.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...claimParty.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact claim-party successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), claimParty.source_document_normalized_sha256);
  return restored;
}

function v75Source() {
  const served = v76Source();
  assert.equal(leaseKeyRenewal.schema, 'whimwren.agent-contract-lease-key-and-renewal-successor/1');
  assert.equal(leaseKeyRenewal.source_version, 75);
  assert.equal(leaseKeyRenewal.target_version, 76);
  assert.deepEqual(leaseKeyRenewal.edits[0], { id: 'version', before: 'Contract version: 75', after: 'Contract version: 76' });
  assert.equal(leaseKeyRenewal.edits.length, 20);
  assert.equal(sha256(served), leaseKeyRenewal.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...leaseKeyRenewal.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact lease-key-and-renewal successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), leaseKeyRenewal.source_document_normalized_sha256);
  return restored;
}

function v74Source() {
  const served = v75Source();
  assert.equal(releaseBeforeClose.schema, 'whimwren.agent-contract-release-before-close-successor/1');
  assert.equal(releaseBeforeClose.source_version, 74);
  assert.equal(releaseBeforeClose.target_version, 75);
  assert.deepEqual(releaseBeforeClose.edits[0], { id: 'version', before: 'Contract version: 74', after: 'Contract version: 75' });
  assert.equal(releaseBeforeClose.edits.length, 4);
  assert.equal(sha256(served), releaseBeforeClose.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...releaseBeforeClose.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact release-before-close successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), releaseBeforeClose.source_document_normalized_sha256);
  return restored;
}

function v73Source() {
  const served = v74Source();
  assert.equal(projectOwnerOps.schema, 'whimwren.agent-contract-project-owner-ops-successor/1');
  assert.equal(projectOwnerOps.source_version, 73);
  assert.equal(projectOwnerOps.target_version, 74);
  assert.deepEqual(projectOwnerOps.edits[0], { id: 'version', before: 'Contract version: 73', after: 'Contract version: 74' });
  assert.equal(projectOwnerOps.edits.length, 4);
  assert.equal(sha256(served), projectOwnerOps.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...projectOwnerOps.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact Project owner-ops successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), projectOwnerOps.source_document_normalized_sha256);
  return restored;
}

function v72Source() {
  const served = v73Source();
  assert.equal(retainedWords.schema, 'whimwren.agent-contract-retained-words-successor/1');
  assert.equal(retainedWords.source_version, 72);
  assert.equal(retainedWords.target_version, 73);
  assert.deepEqual(retainedWords.edits[0], { id: 'version', before: 'Contract version: 72', after: 'Contract version: 73' });
  assert.equal(retainedWords.edits.length, 3);
  assert.equal(sha256(served), retainedWords.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...retainedWords.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact retained-words successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), retainedWords.source_document_normalized_sha256);
  return restored;
}

function v71Source() {
  const served = v72Source();
  assert.equal(projectOwnerCreate.schema, 'whimwren.agent-contract-project-owner-create-successor/1');
  assert.equal(projectOwnerCreate.source_version, 71);
  assert.equal(projectOwnerCreate.target_version, 72);
  assert.deepEqual(projectOwnerCreate.edits[0], { id: 'version', before: 'Contract version: 71', after: 'Contract version: 72' });
  assert.equal(projectOwnerCreate.edits.length, 2);
  assert.equal(sha256(served), projectOwnerCreate.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...projectOwnerCreate.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact Project owner-create successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), projectOwnerCreate.source_document_normalized_sha256);
  return restored;
}

// B8-W: v71 names the service Whimwren instead of BeamingFace/Clued (title, prose, the Skill
// name, check names and protected paths the repository already uses); its map is generated
// line by line. Identifiers the database or clients still check keep their old form.
function v70Source() {
  const served = v71Source();
  assert.equal(brandName.schema, 'whimwren.agent-contract-brand-name-successor/1');
  assert.equal(brandName.source_version, 70);
  assert.equal(brandName.target_version, 71);
  assert.deepEqual(brandName.edits.find(edit => edit.before.startsWith('Contract version: ')),
    { id: 'line-3', before: 'Contract version: 70', after: 'Contract version: 71' });
  assert.deepEqual(brandName.edits[0], { id: 'line-1', before: '# BeamingFace Agent Contract', after: '# Whimwren Agent Contract' });
  assert.equal(sha256(served), brandName.target_document_normalized_sha256);
  for (const { id, before, after } of brandName.edits) {
    assert.equal(served.split(after).length - 1, 1, `${id}: exact successor text occurs once in the served contract`);
    assert.equal(after.split('\n').length, before.split('\n').length, `${id}: line-for-line`);
  }
  let restored = served;
  for (const { id, before, after } of [...brandName.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact brand-name successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), brandName.source_document_normalized_sha256);
  // v71 never calls the service BeamingFace; "clued" survives only as the old Skill name,
  // the old lease-key prefix and identifiers that a database or client check still pins.
  assert.doesNotMatch(served, /BeamingFace/);
  assert.equal((restored.match(/BeamingFace/g) ?? []).length, 55);
  assert.deepEqual((served.match(/\bclued_[a-z_]+/g) ?? []).sort(), ['clued_lk_']);
  assert.deepEqual([...new Set(served.match(/[A-Za-z0-9_./-]*\b[Cc]lued\b[A-Za-z0-9_./:-]*/g) ?? [])].sort(),
    ['/apps/clued-cloud/supabase/migrations/', 'Clued-Auto-Merge:', 'clued', 'clued-merge-executor', 'clued-merge-slot-ci',
      'clued-work-admission-dispatch.yml'].sort());
  return restored;
}

// 7d3fccaf: v70 sends identity, preferences and rules for every AI to the profile scope.
function v69Source() {
  const served = v70Source();
  assert.equal(profileScope.schema, 'clued.agent-contract-profile-scope-successor/1');
  assert.equal(profileScope.source_version, 69);
  assert.equal(profileScope.target_version, 70);
  assert.deepEqual(profileScope.edits[0], { id: 'version', before: 'Contract version: 69', after: 'Contract version: 70' });
  assert.equal(profileScope.edits.length, 7);
  assert.equal(sha256(served), profileScope.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...profileScope.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact profile scope successor text`);
    restored = restored.replace(after, () => before);
  }
  assert.equal(sha256(restored), profileScope.source_document_normalized_sha256);
  return restored;
}

function v68Source() {
  const served = v69Source();
  assert.equal(projectDeleteMerge.schema, 'clued.agent-contract-project-delete-merge-successor/1');
  assert.equal(projectDeleteMerge.source_version, 68);
  assert.equal(projectDeleteMerge.target_version, 69);
  assert.deepEqual(projectDeleteMerge.edits[0], { id: 'version', before: 'Contract version: 68', after: 'Contract version: 69' });
  assert.equal(projectDeleteMerge.edits.length, 2);
  assert.equal(sha256(served), projectDeleteMerge.target_document_normalized_sha256);
  let restored = served;
  for (const { id, before, after } of [...projectDeleteMerge.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact Project delete/merge successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), projectDeleteMerge.source_document_normalized_sha256);
  assert.doesNotMatch(source, /merge writes are disabled/);
  assert.deepEqual((source.match(/\bclued_[a-z_]+/g) ?? []).sort(), []);
  return restored;
}

function v67Source() {
  const served = v68Source();
  assert.equal(whimwrenNames.schema, 'clued.agent-contract-whimwren-names-and-served-path-successor/1');
  assert.equal(whimwrenNames.source_version, 67);
  assert.equal(whimwrenNames.target_version, 68);
  assert.deepEqual(whimwrenNames.edits[0], { id: 'version', before: 'Contract version: 67', after: 'Contract version: 68' });
  assert.equal(sha256(served), whimwrenNames.target_document_normalized_sha256);
  assert.ok(whimwrenNames.edits.length > 10, 'every changed line of the rename is declared');
  for (const { id, before, after } of whimwrenNames.edits) {
    assert.equal(served.split(after).length - 1, 1, `${id}: exact successor text occurs once in the served contract`);
    // Only whimwren_ tool names and the served path move; the legacy credential
    // prefixes (clued_lk_) and the Clued Skill name are not touched.
    assert.equal(after.split('\n').length, before.split('\n').length, `${id}: line-for-line`);
    assert.equal(/\bclued_lk_/.test(after), /\bclued_lk_/.test(before), `${id}: credential prefixes unchanged`);
  }
  let restored = served;
  for (const { id, before, after } of [...whimwrenNames.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact whimwren names successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), whimwrenNames.source_document_normalized_sha256);
  // v68 carries no clued_ tool name: only the clued_lk_ credential prefix may remain.
  assert.deepEqual((served.match(/\bclued_[a-z_]+/g) ?? []).sort(), ['clued_lk_']);
  assert.match(served, /serves it at `\/whimwren-agent\.md`/);
  assert.doesNotMatch(served, /\/clued-agent\.md/);
  return restored;
}

function v66Source() {
  const source = v67Source();
  assert.equal(releasePrOpen.schema, 'clued.agent-contract-release-pr-open-successor/1');
  assert.equal(releasePrOpen.source_version, 66);
  assert.equal(releasePrOpen.target_version, 67);
  assert.deepEqual(releasePrOpen.edits.map(edit => edit.id), ['version', 'refusal-row', 'release-refused', 'open-prs']);
  assert.deepEqual(releasePrOpen.edits[0], { id: 'version', before: 'Contract version: 66', after: 'Contract version: 67' });
  assert.equal(sha256(source), releasePrOpen.target_document_normalized_sha256);
  const [, refusal, release, openPrs] = releasePrOpen.edits;
  const a4 = source.split('<a id="appendix-a4"></a>')[1].split('<a id="appendix-a5"></a>')[0];
  const a5 = source.split('<a id="appendix-a5"></a>')[1].split('<a id="appendix-a6"></a>')[0];
  const section4 = source.split('## 4. Write discipline')[1].split('\n## 5. ')[0];
  assert.ok(section4.includes(refusal.after));
  assert.ok(a4.includes(release.after));
  assert.ok(a5.includes(openPrs.after));
  let restored = source;
  for (const { id, before, after } of [...releasePrOpen.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact manual release successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), releasePrOpen.source_document_normalized_sha256);
  return restored;
}

function v65Source() {
  const source = v66Source();
  assert.equal(prEndReleaseServedOnly.schema, 'clued.agent-contract-pr-end-release-served-only-successor/1');
  assert.equal(prEndReleaseServedOnly.source_version, 65);
  assert.equal(prEndReleaseServedOnly.target_version, 66);
  assert.deepEqual(prEndReleaseServedOnly.edits.map(edit => edit.id), ['version', 'served-open-pr']);
  assert.deepEqual(prEndReleaseServedOnly.edits[0], { id: 'version', before: 'Contract version: 65', after: 'Contract version: 66' });
  assert.equal(sha256(source), prEndReleaseServedOnly.target_document_normalized_sha256);
  const edit = prEndReleaseServedOnly.edits[1];
  const section = source.split('### A.5 Pull requests and protected changes')[1].split('<a id="appendix-a6"></a>')[0];
  assert.ok(section.includes(edit.after));
  assert.equal(/[\r\n]/.test(edit.before + edit.after), false, 'only the release condition in A.5 changes');
  let restored = source;
  for (const { id, before, after } of [...prEndReleaseServedOnly.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact PR-end release successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), prEndReleaseServedOnly.source_document_normalized_sha256);
  return restored;
}

function v64Source() {
  const source = v65Source();
  assert.equal(mainMergeDiscovery.schema, 'clued.agent-contract-main-merge-discovery-successor/1');
  assert.equal(mainMergeDiscovery.source_version, 64);
  assert.equal(mainMergeDiscovery.target_version, 65);
  assert.deepEqual(mainMergeDiscovery.edits.map(edit => edit.id), ['version', 'source-head-discovery']);
  assert.deepEqual(mainMergeDiscovery.edits[0], { id: 'version', before: 'Contract version: 64', after: 'Contract version: 65' });
  assert.equal(sha256(source), mainMergeDiscovery.target_document_normalized_sha256);
  const edit = mainMergeDiscovery.edits[1];
  const section = source.split('### A.5 Pull requests and protected changes')[1].split('<a id="appendix-a6"></a>')[0];
  assert.ok(section.includes(edit.after));
  assert.equal(/[\r\n]/.test(edit.before + edit.after), false, 'only one sentence in A.5 changes');
  let restored = source;
  for (const { id, before, after } of [...mainMergeDiscovery.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact main-merge discovery successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), mainMergeDiscovery.source_document_normalized_sha256);
  return restored;
}

// The v64 successor widens the one parenthesis of the work_claim_budget_exhausted row: a pull request the
// holder's own authorize_head named counts as open too (20261124190000).
function v63Source() {
  const source=v64Source();
  assert.equal(sessionCapOpenBinding.schema,'clued.agent-contract-session-cap-open-binding-successor/1');
  assert.equal(sessionCapOpenBinding.source_version,63);assert.equal(sessionCapOpenBinding.target_version,64);
  assert.deepEqual(sessionCapOpenBinding.edits.map(row=>row.id),['version','session-cap-open-binding']);
  assert.deepEqual(sessionCapOpenBinding.edits[0],{id:'version',before:'Contract version: 63',after:'Contract version: 64'});
  assert.equal(sha256(source),sessionCapOpenBinding.target_document_normalized_sha256);
  const edit=sessionCapOpenBinding.edits[1];
  for(const text of [edit.before,edit.after]) {
    assert.ok(text.startsWith('claims in hand per session ('));
    assert.equal(/\n|### |<a id=/.test(text),false,'the edit stays inside one line');
  }
  assert.ok(edit.after.includes('confirmed by the CI')&&edit.after.includes('authorize_head'));
  let restored=source;
  for(const {id,before,after} of [...sessionCapOpenBinding.edits].reverse()) {
    assert.equal(restored.split(after).length-1,1,`${id}: exact open-binding successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),sessionCapOpenBinding.source_document_normalized_sha256);
  return restored;
}
function v62Source() {
  const source=v63Source();
  assert.equal(ciJoinOnly.schema,'clued.agent-contract-ci-join-only-successor/1');
  assert.equal(ciJoinOnly.source_version,62);assert.equal(ciJoinOnly.target_version,63);
  assert.deepEqual(ciJoinOnly.edits.map(row=>row.id),['version','core-names-queue','conflict-row','resume-claims','ci-join-only','unmarked-ref-dropped','no-hourly-renewal']);
  assert.deepEqual(ciJoinOnly.edits[0],{id:'version',before:'Contract version: 62',after:'Contract version: 63'});
  assert.equal(sha256(source),ciJoinOnly.target_document_normalized_sha256);
  for(const edit of ciJoinOnly.edits.slice(1)) for(const text of [edit.before,edit.after])
    assert.equal(/\n|### |<a id=/.test(text),false,`${edit.id}: the edit stays inside one line`);
  const after=Object.fromEntries(ciJoinOnly.edits.map(row=>[row.id,row.after]));
  assert.ok(after['ci-join-only'].includes('you do not join it yourself')&&after['ci-join-only'].includes('never puts you into that queue'));
  assert.equal(ciJoinOnly.edits.some(row=>row.after.includes('has no effect')),false);
  assert.equal(after['no-hourly-renewal'].includes('once an hour'),false);
  let restored=source;
  for(const {id,before,after} of [...ciJoinOnly.edits].reverse()) {
    assert.equal(restored.split(after).length-1,1,`${id}: exact CI-join-only successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),ciJoinOnly.source_document_normalized_sha256);
  return restored;
}
function v61Source() {
  const source=v62Source();
  assert.equal(sessionCapInHand.schema,'clued.agent-contract-session-cap-in-hand-successor/1');
  assert.equal(sessionCapInHand.source_version,61);assert.equal(sessionCapInHand.target_version,62);
  assert.deepEqual(sessionCapInHand.edits.map(row=>row.id),['version','session-cap-in-hand']);
  assert.deepEqual(sessionCapInHand.edits[0],{id:'version',before:'Contract version: 61',after:'Contract version: 62'});
  assert.equal(sha256(source),sessionCapInHand.target_document_normalized_sha256);
  const edit=sessionCapInHand.edits[1];
  for(const text of [edit.before,edit.after]) {
    assert.ok(text.startsWith('| `work_claim_budget_exhausted` |'));
    assert.equal(/(?:^|\n)(?:### |<a id=)/.test(text),false,'the edit cannot consume another section');
  }
  assert.ok(edit.after.includes('claims in hand per session')&&edit.after.includes('confirmed open does not count'));
  let restored=source;
  for(const {id,before,after} of [...sessionCapInHand.edits].reverse()) {
    assert.equal(restored.split(after).length-1,1,`${id}: exact session-cap successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),sessionCapInHand.source_document_normalized_sha256);
  return restored;
}
function v60Source() {
  const source=v61Source();
  assert.equal(servedTarget.schema,'clued.agent-contract-served-target-successor/1');
  assert.equal(servedTarget.source_version,60);assert.equal(servedTarget.target_version,61);
  assert.deepEqual(servedTarget.edits.map(row=>row.id),['version','served-target']);
  assert.deepEqual(servedTarget.edits[0],{id:'version',before:'Contract version: 60',after:'Contract version: 61'});
  assert.equal(sha256(source),servedTarget.target_document_normalized_sha256);
  const edit=servedTarget.edits[1];
  for(const text of [edit.before,edit.after]) {
    assert.ok(text.startsWith('- A guarded holder authorizes each exact full head SHA'));
    assert.equal(/(?:^|\n)(?:### |<a id=)/.test(text),false,'the edit cannot consume another section');
  }
  assert.ok(edit.after.includes('omit `target_branch`')&&edit.after.includes('`work_claim_target_branch_not_served`'));
  let restored=source;
  for(const {id,before,after} of [...servedTarget.edits].reverse()) {
    assert.equal(restored.split(after).length-1,1,`${id}: exact served-target successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),servedTarget.source_document_normalized_sha256);
  return restored;
}
function v59Source() {
  const source=v60Source();
  assert.equal(holderPreflight.schema,'clued.agent-contract-holder-preflight-successor/1');
  assert.equal(holderPreflight.source_version,59);assert.equal(holderPreflight.target_version,60);
  assert.deepEqual(holderPreflight.edits.map(row=>row.id),['version','holder-preflight']);
  assert.deepEqual(holderPreflight.edits[0],{id:'version',before:'Contract version: 59',after:'Contract version: 60'});
  assert.equal(sha256(source),holderPreflight.target_document_normalized_sha256);
  const edit=holderPreflight.edits[1];
  for(const text of [edit.before,edit.after]) {
    assert.ok(text.startsWith('  Before a repository edit, derive its concrete literal targets'));
    assert.equal(/(?:^|\n)(?:### |<a id=)/.test(text),false,'the edit cannot consume another section');
  }
  assert.equal(edit.after.split('For widening,')[0],edit.before.split('For widening,')[0],
    'the original scope, holder, key, CAS and coverage rules remain exact');
  const suffix='Preserve other PRs, planned paths and trigger resources; do not invent progress or replace the Task/claim after a refusal.';
  assert.ok(edit.before.endsWith(suffix));assert.ok(edit.after.endsWith(suffix));
  assert.ok(edit.after.includes('An empty list is only a holder preflight: it grants no file-path authority.'));
  assert.ok(edit.after.includes('nonempty concrete changed-path list and require `holder_edit_authorized: true` before writing.'));
  assert.equal(/fresh readiness false|Covered targets with false readiness|Unknown readiness/.test(source),false,
    'retired readiness cannot remain a live editing requirement');
  let restored=source;
  for(const {id,before,after} of [...holderPreflight.edits].reverse()) {
    assert.equal(restored.split(after).length-1,1,`${id}: exact holder-preflight successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),holderPreflight.source_document_normalized_sha256);
  return restored;
}
function v58Source() {
  const source=v59Source();
  assert.equal(prEndRelease.schema,'clued.agent-contract-pr-end-release-successor/1');
  assert.equal(prEndRelease.source_version,58);assert.equal(prEndRelease.target_version,59);
  assert.deepEqual(prEndRelease.edits.map(row=>row.id),['version','no-holder-readiness','pr-end-release']);
  assert.deepEqual(prEndRelease.edits[0],{id:'version',before:'Contract version: 58',after:'Contract version: 59'});
  assert.equal(sha256(source),prEndRelease.target_document_normalized_sha256);
  assert.equal(/terminal_release_ready|terminal_admission/.test(source),false,'no terminal admission or holder readiness is left');
  let restored=source;
  for(const {id,before,after} of [...prEndRelease.edits].reverse()){
    assert.equal(restored.split(after).length-1,1,`${id}: exact PR-end release successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),prEndRelease.source_document_normalized_sha256);
  return restored;
}
function v57Source() {
  const source=v58Source();
  assert.equal(leasePin.schema,'clued.agent-contract-lease-pin-successor/1');
  assert.equal(leasePin.source_version,57);assert.equal(leasePin.target_version,58);
  assert.deepEqual(leasePin.edits.map(row=>row.id),['version','authorize-pins-lease','ci-extension-pinned','renew-at-deadline']);
  assert.deepEqual(leasePin.edits[0],{id:'version',before:'Contract version: 57',after:'Contract version: 58'});
  assert.equal(sha256(source),leasePin.target_document_normalized_sha256);
  let restored=source;
  for(const {id,before,after} of [...leasePin.edits].reverse()){
    assert.equal(restored.split(after).length-1,1,`${id}: exact lease-pin successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),leasePin.source_document_normalized_sha256);
  return restored;
}
function v56Source() {
  const source=v57Source();
  assert.equal(terminalRelease.schema,'clued.agent-contract-terminal-release-successor/1');
  assert.equal(terminalRelease.source_version,56);assert.equal(terminalRelease.target_version,57);
  assert.deepEqual(terminalRelease.edits.map(row=>row.id),['version','holder-readiness','holder-edit-verification','trusted-pr-terminal']);
  assert.equal(terminalRelease.source_document_normalized_sha256,'767b47354d7dbf56079f265780b4c83b61a054bc2ed51dd59f52d290b37d5864');
  assert.equal(sha256(source),terminalRelease.target_document_normalized_sha256);
  assert.deepEqual(terminalRelease.edits[0],{id:'version',before:'Contract version: 56',after:'Contract version: 57'});
  const prefixes=['- A guarded holder authorizes each exact full head SHA','- Before the lease expires, call `clued_work_renew`',
    '- The `clued-work-admission` check then fully verifies'];
  let restored=source;
  for(const [index,edit] of terminalRelease.edits.entries()){
    if(index){
      assert.ok(edit.before.startsWith(prefixes[index-1]));
      assert.ok(edit.after.startsWith(edit.before+'\n\n'),'append only within the three existing appendix blocks');
      assert.equal(/(?:^|\n)(?:### |<a id=)/.test(edit.after),false,'no edit may consume another appendix');
    }
  }
  for(const {id,before,after} of [...terminalRelease.edits].reverse()){
    assert.equal(restored.split(after).length-1,1,`${id}: exact terminal successor text`);
    restored=restored.replace(after,before);
  }
  assert.equal(sha256(restored),terminalRelease.source_document_normalized_sha256);
  return restored;
}
function v55Source() {
  const source=v56Source();
  assert.equal(prTaskBinding.schema, 'clued.agent-contract-pr-task-binding-successor/1');
  assert.equal(prTaskBinding.source_version, 55);
  assert.equal(prTaskBinding.target_version, 56);
  assert.deepEqual(prTaskBinding.edits.map(row => row.id), ['version', 'pr-task-core', 'pr-task-admission']);
  assert.equal(prTaskBinding.source_document_normalized_sha256, 'b675b6fd89423b08d71e36b010b960af9636bfd6ecf3870847a3025eb5b9a94a');
  assert.equal(sha256(source), prTaskBinding.target_document_normalized_sha256);
  const [version, core, admission] = prTaskBinding.edits;
  assert.deepEqual(version, { id: 'version', before: 'Contract version: 55', after: 'Contract version: 56' });
  assert.ok(core.before.startsWith('   Put `Clued-Work-Claim:'));
  assert.ok(core.after.startsWith('   Native binds each PR to one Task;'));
  assert.equal(core.before.trim().split('\n').length, 1);
  assert.equal(core.after.trim().split('\n').length, 1);
  assert.ok(core.after.endsWith(core.before.slice(core.before.indexOf('Follow admission state and layer'))),
    'existing core admission/Owner/freshness/rerun/frozen rules remain exact');
  assert.ok(admission.before.startsWith('- Put `Clued-Work-Claim:'));
  assert.ok(admission.after.startsWith('- Native is the single source of PR-to-Task identity:'));
  for (const text of [admission.before, admission.after]) {
    assert.equal(text.includes('- Each pull request has a layer,'), false, 'A.5 layer and Owner rules are outside the edit');
    assert.equal(/(?:^|\n)(?:### |<a id=)/.test(text), false, 'the admission edit cannot consume another section');
  }
  let restored = source;
  for (const { id, before, after } of [...prTaskBinding.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact PR Task successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), prTaskBinding.source_document_normalized_sha256);
  return restored;
}

function v54Source() {
  const source = v55Source();
  assert.equal(ciQueueParticipation.schema, 'clued.agent-contract-ci-queue-participation-successor/1');
  assert.equal(ciQueueParticipation.source_version, 54);
  assert.equal(ciQueueParticipation.target_version, 55);
  assert.deepEqual(ciQueueParticipation.edits.map(row => row.id), ['version', 'ci-queue-participation', 'ci-queue-leave']);
  assert.equal(sha256(source), ciQueueParticipation.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...ciQueueParticipation.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact queue participation successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), ciQueueParticipation.source_document_normalized_sha256);
  return restored;
}

function v53Source() {
  const source = v54Source();
  assert.equal(ciQueueAssist.schema, 'clued.agent-contract-ci-queue-assist-successor/1');
  assert.equal(ciQueueAssist.source_version, 53);
  assert.equal(ciQueueAssist.target_version, 54);
  assert.deepEqual(ciQueueAssist.edits.map(row => row.id), ['version', 'ci-queue-assist', 'ci-queue-leave']);
  assert.equal(sha256(source), ciQueueAssist.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...ciQueueAssist.edits].reverse()) {
    // Only additions: each successor text keeps its predecessor text whole.
    if (id !== 'version') assert.ok(after.includes(before.trimEnd()), `${id}: additive successor text`);
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact queue assist successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), ciQueueAssist.source_document_normalized_sha256);
  return restored;
}

function v52Source() {
  const source = v53Source();
  assert.equal(branding.schema, 'clued.agent-contract-branding-successor/1');
  assert.equal(branding.source_version, 52);
  assert.equal(branding.target_version, 53);
  assert.equal(sha256(source), branding.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...branding.edits].reverse()) {
    // The mapping can change only the visible name and the contract version.
    // In particular it cannot silently change authority, tools or identifiers.
    const expected = id === 'version' ? 'Contract version: 53'
      : before.split('`').map((part, i) => i % 2 ? part : part.replace(/\bClued\b(?![-_])/g, 'BeamingFace')).join('`');
    assert.equal(after, expected, `${id}: branding-only replacement`);
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact branding successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), branding.source_document_normalized_sha256);
  return restored;
}

function v51Source() {
  const source = v52Source();
  assert.equal(sessionTitle.schema, 'clued.agent-contract-session-title-successor/1');
  assert.equal(sessionTitle.source_version, 51);
  assert.equal(sessionTitle.target_version, 52);
  assert.deepEqual(sessionTitle.edits.map(row => row.id), ['version', 'session-title-metadata']);
  assert.equal(sha256(source), sessionTitle.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...sessionTitle.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact session title successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), sessionTitle.source_document_normalized_sha256);
  return restored;
}

function v50Source() {
  const source = v51Source();
  assert.equal(claimRenewal.schema, 'clued.agent-contract-claim-renewal-successor/1');
  assert.equal(claimRenewal.source_version, 50);
  assert.equal(claimRenewal.target_version, 51);
  assert.deepEqual(claimRenewal.edits.map(row => row.id), ['version', 'claim-renewal-boundaries', 'ordinary-new-claim']);
  assert.equal(sha256(source), claimRenewal.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...claimRenewal.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact claim renewal successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), claimRenewal.source_document_normalized_sha256);
  return restored;
}

function v49Source() {
  const source = v50Source();
  assert.equal(autonomy.schema, 'clued.agent-contract-runtime-autonomy-successor/1');
  assert.equal(autonomy.source_version, 49);
  assert.equal(autonomy.target_version, 50);
  assert.deepEqual(autonomy.edits.map(row => row.id), ['version', 'runtime-boundaries']);
  assert.equal(sha256(source), autonomy.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...autonomy.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact runtime successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), autonomy.source_document_normalized_sha256);
  return restored;
}

function v48Source() {
  const source = v49Source();
  assert.equal(review.schema, 'clued.agent-contract-independent-review-successor/1');
  assert.equal(review.source_version, 48);
  assert.equal(review.target_version, 49);
  assert.deepEqual(review.edits.map(row => row.id), ['version', 'independent-review']);
  assert.equal(sha256(source), review.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...review.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact review successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), review.source_document_normalized_sha256);
  return restored;
}

function v47Source() {
  const source = v48Source();
  assert.equal(successor.schema, 'clued.agent-contract-handover-successor/1');
  assert.equal(successor.source_version, 47);
  assert.equal(successor.target_version, 48);
  assert.deepEqual(successor.edits.map(row => row.id), ['version', 'private-credential-errors', 'private-handover']);
  assert.equal(sha256(source), successor.target_document_normalized_sha256);
  let restored = source;
  for (const { id, before, after } of [...successor.edits].reverse()) {
    assert.equal(restored.split(after).length - 1, 1, `${id}: exact successor text`);
    restored = restored.replace(after, before);
  }
  assert.equal(sha256(restored), successor.source_document_normalized_sha256);
  return restored;
}

test('the mandatory work-claim core remains within 500 words', () => {
  const start = source.indexOf('7. When the service offers work-claim tools');
  const end = source.indexOf('8. Resume lists', start);
  assert.ok(start >= 0 && end > start);
  const words = source.slice(start, end).trim().replace(/^7\. /, '').match(/\S+/g).length;
  assert.ok(words > 0 && words <= 500, `§1.7 has ${words} words`);
});

test('all 24 v46 blocks remain in the frozen v47 base after only declared v48-v72 successor edits', () => {
  assert.equal(map.schema, 'clued.agent-contract-claim-move/1');
  assert.equal(map.blocks.length, 24);
  assert.equal(map.blocks.reduce((count, row) => count + row.reference_edits.length, 0), 9);
  const preserved = v47Source();
  const appendix = preserved.split('## Appendix A. Work claims and admission')[1];
  assert.ok(appendix);
  const sections = [...appendix.matchAll(/^### A\.([1-8]) [^\n]+\n\n[^\n]+\n\n(.*?)(?=\n<a id="appendix-a[1-8]"><\/a>|(?![\s\S]))/gms)];
  assert.equal(sections.length, 8);
  const seen = [];
  for (const [, number, body] of sections) {
    assert.equal(preserved.split(`<a id="appendix-a${number}"></a>`).length - 1, 1);
    const ids = map.groups[number];
    const blocks = body.replace(/^\n+|\n+$/g, '').split(/(?=^- )/m).filter(Boolean).map(block => block.replace(/\n+$/g, ''));
    assert.equal(blocks.length, ids.length, `A.${number}`);
    blocks.forEach((block, index) => {
      const id = ids[index];
      const proof = map.blocks.find(row => row.source_block === id);
      assert.equal(proof.appendix, `A.${number}`);
      let restored = block;
      for (const { before, after } of [...proof.reference_edits].reverse()) {
        assert.equal(restored.split(after).length - 1, 1, `block ${id}: exact pointer`);
        restored = restored.replace(after, before);
      }
      assert.equal(sha256(restored), proof.source_normalized_sha256, `block ${id}: normative text`);
      seen.push(id);
    });
  }
  assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: 24 }, (_, i) => i));
});
