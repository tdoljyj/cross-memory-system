// The companion WSL record (install\companion-wsl.json) of a companion-account node (M5-b), judged once (25282558 PR-B,
// PLAN-25282558-gate-fix-20261211 section 3 (b)): install.mjs judgeNode calls judgeCompanionWslRecord on what readNode read; the delivery
// gate (delivery-preflight.mjs pwshRingwalkJudge) imports this file from the candidate commit and calls judgeCompanionWslRecordFacts on
// the node's facts (src/fleet-facts.mjs). A leaf: node built-ins only, nothing imported, so the gate can load it alone.

export const USER_SID = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/;
// The stages the companion writer can leave in the record (companion-headless.ps1). Anything else is not a
// record this product wrote.
export const COMPANION_WSL_STAGES = Object.freeze(['new', 'exported', 'archive-ready', 'copied', 'moved', 'imported', 'forgotten', 'qualified', 'restored']);
export const COMPANION_TARGET = /^([A-Z]:(?:\\(?!\.\.)[A-Za-z0-9._-]{0,63}[A-Za-z0-9_-]){1,7})\\ext4\.vhdx$/;

// The same judgement as Get-FleetCompanionWslRecordMismatch: the items that do not fit, in that order, so a
// rule changed on one side alone turns rollout/fleet/test/companion-wsl-record-cases.json red on both.
// requireQualified: the installed node's own record is its runtime qualification (readNode); the cleanup and
// first-install readings take any stage the writer can leave as a location hint.
export function companionWslMismatches(record, sid, distribution, { requireQualified = false } = {}) {
  const items = [];
  if (record?.contract !== 'whimwren.independent-ci.companion-wsl/1') items.push('contract');
  if (typeof record?.stage !== 'string' || !COMPANION_WSL_STAGES.includes(record.stage) || (requireQualified && record.stage !== 'qualified')) items.push('stage');
  if (record?.companionSid !== sid) items.push('companionSid');
  if (typeof distribution !== 'string' || !distribution || record?.distro !== distribution) items.push('distro');
  const target = typeof record?.target === 'string' ? COMPANION_TARGET.exec(record.target) : null;
  if (!target) items.push('target');
  if (!USER_SID.test(sid ?? '')) items.push('sid');
  return items;
}

const NO_RECORD = 'no install\\companion-wsl.json, live or kept';

// account: install\companion-account.json parsed (null: unreadable). ownerSid: the installed record's profile ownerSid (undefined: not
// known). recordState: 'found' (record is the live one, else the newest kept root's), 'none' (neither), 'unknown' (only a listing this
// reader may not make shows one). record: the parsed record (null: unreadable; undefined: its content is not known). distribution: the
// installed policy's linux.distribution (undefined: not known).
// Returns every refusal ({code, detail, items?}, the order judgeNode always had), what could not be judged, and, when it all fits and
// everything was known, the configuration's companionAccount.
export function judgeCompanionWslRecord({ account, ownerSid, recordState, record, distribution }) {
  const refusals = [], notEvaluated = [];
  if (ownerSid === undefined) notEvaluated.push('COMPANION_ACCOUNT_OWNER_SID');
  if (!(account?.contract === 'whimwren.independent-ci.companion-account/1' && (ownerSid === undefined || account.companionSid === ownerSid)
    && USER_SID.test(account.companionSid ?? '') && USER_SID.test(account.operatorSid ?? '') && account.operatorSid !== account.companionSid)) {
    refusals.push({ code: 'NODE_COMPANION_ACCOUNT_REFUSED', detail: undefined });
    return { refusals, notEvaluated, companionAccount: null };
  }
  if (recordState === 'none') {
    refusals.push({ code: 'NODE_COMPANION_WSL_RECORD_REFUSED', detail: NO_RECORD });
    return { refusals, notEvaluated, companionAccount: null };
  }
  if (recordState !== 'found') { notEvaluated.push('COMPANION_WSL_RECORD_KEPT_LISTING_ONLY'); return { refusals, notEvaluated, companionAccount: null }; }
  if (record === undefined) { notEvaluated.push('COMPANION_WSL_RECORD_CONTENT'); return { refusals, notEvaluated, companionAccount: null }; }
  let items = companionWslMismatches(record, account.companionSid, distribution, { requireQualified: true });
  if (distribution === undefined) { items = items.filter(item => item !== 'distro'); notEvaluated.push('COMPANION_WSL_RECORD_DISTRIBUTION'); }
  if (items.length) {
    refusals.push({ code: 'NODE_COMPANION_WSL_RECORD_REFUSED', detail: 'companionWsl', items });
    return { refusals, notEvaluated, companionAccount: null };
  }
  return { refusals, notEvaluated, companionAccount: notEvaluated.length ? null
    : { companionSid: account.companionSid, operatorSid: account.operatorSid, wslVhdxDirectory: COMPANION_TARGET.exec(record.target)[1] } };
}

// The same inputs read from the node's facts (src/fleet-facts.mjs install and keptRoots): null when the node is not a companion-account
// node (no install\companion-account.json), { unknown } when the install directory could not be listed. Facts carry neither the record's
// profile nor the policy, so ownerSid and distribution are undefined. readNode takes the live record, else the newest kept root's that it
// can see: a kept root only the SYSTEM listing shows (source 'listing') may be one readNode, not elevated, cannot list; a kept record's
// content is not in the facts (its hash only).
export function companionWslRecordInputFromFacts(facts) {
  const install = facts?.install;
  if (install?.listable !== true) return { unknown: 'COMPANION_WSL_RECORD_INSTALL_UNLISTABLE' };
  const names = new Set((install.files ?? []).map(f => f?.name));
  if (!names.has('companion-account.json')) return null;
  const records = install.records ?? {};
  const input = { account: records['companion-account.json'] ?? null, ownerSid: undefined, distribution: undefined };
  if (names.has('companion-wsl.json')) return { ...input, recordState: 'found', record: records['companion-wsl.json'] ?? null };
  const kept = (facts.keptRoots?.roots ?? []).find(root => root?.companionWsl?.exists === true);
  if (!kept) return { ...input, recordState: 'none' };
  return { ...input, recordState: kept.source === 'listing' ? 'unknown' : 'found', record: undefined };
}

// What the gate calls: every refusal and what could not be judged, from the node's facts alone.
export function judgeCompanionWslRecordFacts(facts) {
  const input = companionWslRecordInputFromFacts(facts);
  if (input === null) return { refusals: [], notEvaluated: [] };
  if (input.unknown) return { refusals: [], notEvaluated: [input.unknown] };
  const { refusals, notEvaluated } = judgeCompanionWslRecord(input);
  return { refusals, notEvaluated };
}
