#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import whimwren_rename_successor

ROOT=Path(__file__).resolve().parents[2]
M1=ROOT/'development/contracts/model-program/m1'
# B8-A2/A3: m1/evidence/** moved to archive/development/contracts/model-program/m1/evidence/**.
ARCHIVED_M1=ROOT/'archive/development/contracts/model-program/m1'
SCRIPT=ROOT/'scripts/model-program/m1_prepare_package_variants.py'

def load(p): return json.loads(Path(p).read_text(encoding='utf-8'))

# 结果码现名 WHIMWREN_MODEL_M1_*；改名前存档的 closeout 和批准记录写旧前缀（历史不改），读侧按旧前缀也认，名字其余部分一字不差。
LEGACY_RESULT_PREFIX = 'CLUED_MODEL_M1_'
def same_result(actual, expected):
    return actual in (expected, expected.replace('WHIMWREN_MODEL_M1_', LEGACY_RESULT_PREFIX, 1))
def evidence(name):
    for base in (ARCHIVED_M1,M1):
        candidate=base/'evidence'/name
        if candidate.is_file(): return candidate
    return ARCHIVED_M1/'evidence'/name
def fail(m): print('FAIL: '+m,file=sys.stderr); raise SystemExit(1)
def git_blob_sha1(p):
    b=Path(p).read_bytes()
    return hashlib.sha1(b'blob '+str(len(b)).encode()+b'\0'+b).hexdigest()

def main():
    closeout=load(evidence('M1ExperimentProfile003ExecutionCloseout_20260918.json'))
    if not same_result(closeout.get('result'),'PASS / WHIMWREN_MODEL_M1_PROFILE_003_DOWNLOAD_AND_INTEGRITY_ACCEPTED'):
        fail('M1-03 prerequisite not PASS')

    sel=load(M1/'package/RuntimePackageSelection.v1.0.1.json')
    if sel.get('successor_runtime',{}).get('commit')!='8ed1a55efcd7424d2c592f6cbc9f97756db1d74d':
        fail('runtime successor drift')
    asset=sel['successor_runtime']['selected_asset']
    if asset.get('name')!='llama-b11033-bin-win-vulkan-x64.zip' or asset.get('bytes')!=31766410 or asset.get('sha256')!='8ca91d4621fcac8799245f01a6467e9c09eba7b8d3be161a382048dc5c839db2':
        fail('runtime asset binding drift')
    delta=sel.get('successor_delta_review') or {}
    if delta.get('qwen35_conversion_core_changed') is not False or delta.get('qwen35_runtime_core_changed') is not False:
        fail('runtime successor review boundary changed')

    matrix=load(M1/'package/PackageVariantMatrix.v1.0.1.json')
    source=matrix.get('source_snapshot') or {}
    if source.get('revision')!='2fc06364715b967f1860aea9cf38778875588b17' or source.get('weight_sha256')!='04b1c301231dd422b8860db31311ab2721511346a32cb1e079c4c4e5f1fe4696':
        fail('package source lineage drift')
    if [x['variant_id'] for x in matrix.get('variants',[])]!=['bf16','q8_0','q4_0','q4_k_m']:
        fail('variant matrix drift')
    if matrix.get('m1_06_required_before_quality_selection') is not True:
        fail('quality selection moved before M1-06')

    closeout1=load(evidence('M1PackageProfile001PreExecutionCloseout_20260918.json'))
    if not same_result(closeout1.get('result'),'CANCELLED / WHIMWREN_MODEL_M1_PKG_PROFILE_001_PRE_EXECUTION_NETWORK_ACCOUNTING_INCOMPLETE'):
        fail('Profile 001 pre-execution closeout missing')
    if closeout1.get('attempt_accounting',{}).get('attempts_used')!=0 or closeout1.get('execution_observation',{}).get('process_started') is not False:
        fail('Profile 001 closeout effects invalid')

    profile=load(M1/'governance/ExperimentAuthorizationProfile.M1-PKG-QWEN35-08B-002.issued.json')
    if profile.get('status')!='ISSUED' or profile.get('effectful_authority_issued') is not True:
        fail('M1-05 Profile 002 not issued')
    if profile.get('authority_effect')!='M1-05_PACKAGE_CONVERSION_AND_QUANTIZATION_ONLY':
        fail('M1-05 authority effect drift')
    if profile.get('execution_code',{}).get('commit')!='dc59d70a2196708a94d862073b52dd315b2a0c71' or profile.get('execution_code',{}).get('script_git_blob_sha1')!='0f3e59b1c2022d8f298836f4d3c4c26b8e4c7ae5':
        fail('M1-05 Profile 002 execution code binding drift')
    # 改名后脚本只换了名字：要么还是原件，要么是接替记录里登记的新版本，并且换回旧名后等于原件。
    reason=whimwren_rename_successor.check('scripts/model-program/m1_prepare_package_variants.py','0f3e59b1c2022d8f298836f4d3c4c26b8e4c7ae5',ROOT)
    if reason:
        fail('package preparation successor script blob drift: '+reason)
    b=profile.get('budget_ceiling') or {}
    if b.get('max_attempts')!=1 or b.get('max_cost_microunits')!=0 or b.get('max_network_bytes')!=6442450944 or b.get('max_output_storage_bytes')!=12884901888:
        fail('M1-05 budget drift')
    prohibited=set(profile.get('prohibited_operations') or [])
    required={'MODEL_INFERENCE','MODEL_EVALUATION','QUALITY_RANKING','TRAINING','DISTILLATION','SEMANTIC_RECALL_RELEASE','PROMOTION','ACTIVATION','PRODUCTION_DEPLOYMENT'}
    if not required.issubset(prohibited):
        fail('M1-05 authority expansion')

    src=SCRIPT.read_text(encoding='utf-8')
    for forbidden in ('llama-cli','llama-server','llama-bench','--prompt','MODEL_INFERENCE'):
        if forbidden in src:
            fail('package script contains inference/evaluation primitive: '+forbidden)
    for required_text in ('llama-quantize.exe','Q4_K_M','Q4_0','--outtype','bf16','q8_0','"pip", "download"','--no-index','NetworkAccounting.json','git_object_store_bytes','wheelhouse_bytes'):
        if required_text not in src:
            fail('package script missing required operation/accounting control: '+required_text)
    accounting=profile.get('network_budget_accounting') or {}
    if accounting.get('method')!='CONSERVATIVE_AT_REST_UPPER_BOUND' or accounting.get('install_mode')!='PIP_DOWNLOAD_THEN_OFFLINE_NO_INDEX_INSTALL' or accounting.get('fail_closed') is not True:
        fail('Profile 002 network accounting not fail-closed')

    closeout2=load(evidence('M1PackageProfile002ExecutionCloseout_20260918.json'))
    if not same_result(closeout2.get('result'),'PASS / WHIMWREN_MODEL_M1_PKG_PROFILE_002_VARIANTS_PREPARED_AND_INTEGRITY_VERIFIED'):
        fail('Profile 002 PASS closeout missing')
    ex=closeout2.get('execution') or {}
    if ex.get('process_exit_code')!=0 or ex.get('execution_code_commit')!='dc59d70a2196708a94d862073b52dd315b2a0c71' or ex.get('script_git_blob_sha1')!='0f3e59b1c2022d8f298836f4d3c4c26b8e4c7ae5':
        fail('Profile 002 execution closeout binding invalid')
    net=closeout2.get('network_accounting') or {}
    if net.get('network_upper_bound_bytes')!=251454112 or net.get('max_network_bytes')!=6442450944 or net.get('pass') is not True or net.get('evidence_sha256')!='3bb0d40c67a76c1bc0f6e46203133eca5f08c47832e4255d43d7cbb081029a7e':
        fail('Profile 002 network closeout invalid')
    expected_variants={
        'bf16': (1557662720,'fbeda5bd9fa2e8c418cb08df1fa2d06082d2d8ded2728df2d94c9144033f2b73'),
        'q8_0': (833592320,'799482186ea1c91b63bf4eb2999e034330425745496a95f0bffbfe6300a1064d'),
        'q4_0': (512977920,'d9192377b378863e309e5d2faeeea5b0489f385320a8ed281cff9568061577d6'),
        'q4_k_m': (541903872,'2f26e07f5585a0f824edbb62a62c3f571bdbaae58d5f13b99befc6447edce90e'),
    }
    got={x['variant_id']:x for x in closeout2.get('variants',[])}
    if set(got)!=set(expected_variants):
        fail('Profile 002 variant closeout set invalid')
    for vid,(size,digest) in expected_variants.items():
        row=got[vid]
        if row.get('bytes')!=size or row.get('sha256')!=digest or row.get('gguf_magic_verified') is not True or row.get('integrity_status')!='PASS':
            fail('Profile 002 variant integrity invalid: '+vid)
    ext=closeout2.get('external_integrity_verification') or {}
    if not all(ext.get(k) is True for k in ('all_four_variant_bytes_match_manifest','all_four_variant_sha256_match_manifest','all_four_gguf_magic_verified','runtime_asset_sha256_match','quantizer_sha256_match','manifest_hash_match_lock','network_evidence_hash_match_manifest','resolved_environment_hash_match_manifest','local_llama_cpp_head_match')):
        fail('Profile 002 external integrity verification incomplete')
    if ext.get('remaining_package_process_count')!=0:
        fail('Profile 002 package process still running')
    effects=closeout2.get('effects') or {}
    if any(effects.get(k) is not False for k in ('model_inference_performed','model_evaluation_performed','quality_selection_performed','training_performed','semantic_index_written','semantic_recall_released','promotion_or_activation','production_mutation')):
        fail('Profile 002 closeout effect/authority violation')
    acct=closeout2.get('attempt_accounting') or {}
    if acct.get('attempts_used')!=1 or acct.get('profile_status_after_closeout')!='CLOSED_SUCCESS' or acct.get('retry_under_same_profile_allowed') is not False:
        fail('Profile 002 attempt closeout invalid')

    matrix2=load(M1/'package/PackageVariantMatrix.v1.0.2.json')
    if matrix2.get('status')!='GENERATED_AND_INTEGRITY_VERIFIED / QUALITY_UNRANKED':
        fail('current package matrix status invalid')
    pred=matrix2.get('predecessor') or {}
    # v1.0.2 里记的是 v1.0.1 原件的 blob；v1.0.1 改名后按接替记录核对“换回旧名后等于原件”。
    matrix1_reason=whimwren_rename_successor.check('development/contracts/model-program/m1/package/PackageVariantMatrix.v1.0.1.json','4975d05cf21895d9271a82a804bcc3d745997019',ROOT)
    if pred.get('git_blob_sha1')!='4975d05cf21895d9271a82a804bcc3d745997019' or matrix1_reason:
        fail('package matrix predecessor binding drift' + (f': {matrix1_reason}' if matrix1_reason else ''))
    matrix2_reason=whimwren_rename_successor.check('development/contracts/model-program/m1/package/PackageVariantMatrix.v1.0.2.json','f5e94be1befe99526cbd9f0cbb74ec500fc17622',ROOT)
    if matrix2_reason:
        fail(f'current package matrix binding drift: {matrix2_reason}')
    m2={x['variant_id']:x for x in matrix2.get('variants',[])}
    if set(m2)!=set(expected_variants):
        fail('current package matrix variant set invalid')
    for vid,(size,digest) in expected_variants.items():
        row=m2[vid]
        if row.get('bytes')!=size or row.get('sha256')!=digest or row.get('package_status')!='GENERATED_INTEGRITY_VERIFIED' or row.get('quality_status')!='NOT_EVALUATED':
            fail('current package matrix integrity/quality boundary invalid: '+vid)
    qs=matrix2.get('quality_selection') or {}
    if qs.get('performed') is not False or qs.get('winner') is not None or qs.get('required_stage')!='M1-06':
        fail('quality selection occurred before M1-06')

    try:
        compile(src,str(SCRIPT),'exec')
    except SyntaxError:
        fail('package script compile failed')

    spec=importlib.util.spec_from_file_location('pkg',SCRIPT)
    m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    with tempfile.TemporaryDirectory() as td:
        root=Path(td)/'package'
        lock=m.acquire_lock(root)
        if not lock.exists(): fail('package one-shot lock missing')
        try: m.acquire_lock(root)
        except SystemExit: pass
        else: fail('package second lock acquisition did not fail')

    print('PASS: MODEL-PROGRAM-M1 M1-05 Profile 002 closed PASS with four exact-lineage GGUF variants integrity-verified; quality selection remains deferred to M1-06')
    return 0

if __name__=='__main__':
    raise SystemExit(main())
