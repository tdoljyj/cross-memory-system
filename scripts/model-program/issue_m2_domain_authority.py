#!/usr/bin/env python3
"""Issue the M2 qualification experiment profile, domain authority receipt and
data permission grant for the fixed deterministic reference baseline.

The M2 scoped successor validator refuses domain authority
(WHIMWREN_MODEL_M2_SCOPED_DOMAIN_AUTHORITY_CAPABILITY_UNAVAILABLE); this issuer
is the separate, owner-gated mechanism that produces the issued artifacts the
M2 stage binding request references through experiment_profile_ref,
domain_authority_receipt_ref and data_permission_ref.

Every issuance is gated on all of:
- the fixed deterministic candidate package whose SHA256 is pinned by the
  adopted decision d256f10a-c5f7-4957-b1bf-9bd7462c1222@1;
- an explicit owner authorization instruction carried in by the caller;
- the adopted-decision identity (decision id + receipt id) below.

The issued authority is M2_REFERENCE_BASELINE_QUALIFICATION_ONLY. It never
grants weight learning, training, model selection or tuning, final holdout,
protected48, promotion, activation, production deployment or semantic recall.
This script writes files only; it never loads a model, generates questions,
calls a provider or mutates any live backend.
"""
from __future__ import annotations
import argparse
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
OUTPUT_RELATIVE = "development/contracts/model-program/stage-admission/m2-domain-authority"

# Pinned by the adopted decision d256f10a-c5f7-4957-b1bf-9bd7462c1222@1
# (receipt c762b6d9-8d4e-46cd-b974-0c75f36294ec). Drift here is a hard stop.
ADOPTED_DECISION_ID = "d256f10a-c5f7-4957-b1bf-9bd7462c1222"
ADOPTED_DECISION_RECEIPT = "c762b6d9-8d4e-46cd-b974-0c75f36294ec"
PINNED_CANDIDATE_SHA256 = "0ceb6352ce110a19932b6c1279d4a3ba549053c92bff77cc28942ee38b7f62e3"
FIXED_KEYS = ("candidate_revision_sha256", "calibrator_revision", "threshold_policy_revision",
              "workflow_revision", "scorer_revision", "prompt_revision", "schema_revision")
AUTHORITY_EFFECT = "M2_REFERENCE_BASELINE_QUALIFICATION_ONLY"
DOMAIN_AUTHORITY = "M2_REFERENCE_BASELINE_QUALIFICATION"
DATA_SCOPE = "FIXED_DETERMINISTIC_BASELINE_ONLY"
REQUEST_SCHEMAS = ("whimwren.model-program.m2-stage-binding-request/1",
                   "clued.model-program.m2-stage-binding-request/1")
PROHIBITED_OPERATIONS = ["WEIGHT_LEARNING", "TRAINING", "MODEL_SELECTION_OR_TUNING",
                         "FINAL_HOLDOUT", "PROTECTED48", "PROMOTION", "ACTIVATION",
                         "PRODUCTION_DEPLOYMENT", "SEMANTIC_RECALL_RELEASE"]
ALLOWED_OPERATIONS = ["M2_REFERENCE_BASELINE_QUALIFICATION_INFERENCE",
                      "M2_REFERENCE_BASELINE_QUALIFICATION_SCORING",
                      "M2_REFERENCE_BASELINE_QUALIFICATION_REPORTING"]


class IssuanceError(ValueError):
    def __init__(self, code):
        self.code = "WHIMWREN_MODEL_M2_ISSUANCE_" + code
        super().__init__(self.code)


def require(condition, code):
    if not condition:
        raise IssuanceError(code)


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def utc_now():
    return datetime.now(timezone.utc)


def iso(value):
    return value.isoformat().replace("+00:00", "Z")


def validate_request(request):
    require(type(request) is dict, "REQUEST_SHAPE")
    require(request.get("schema") in REQUEST_SCHEMAS, "REQUEST_SCHEMA")
    require(request.get("purpose_id") == "qualification", "PURPOSE_NOT_QUALIFICATION")
    require(request.get("stage_id") == "M2", "STAGE_NOT_M2")
    require(request.get("parent_boundary") == "QUALIFICATION", "PARENT_BOUNDARY_NOT_QUALIFICATION")
    binding = request.get("fixed_candidate_binding")
    require(type(binding) is dict, "FIXED_CANDIDATE_BINDING_REQUIRED")
    for key in FIXED_KEYS:
        require(type(binding.get(key)) is str and binding[key].strip(),
                "FIXED_CANDIDATE_REFERENCE_REQUIRED:" + key)
    require(binding["candidate_revision_sha256"] == PINNED_CANDIDATE_SHA256,
            "CANDIDATE_SHA_NOT_ADOPTED")
    return binding


def validate_candidate_package(candidate_package_path):
    require(Path(candidate_package_path).is_file(), "CANDIDATE_PACKAGE_MISSING")
    require(sha256_file(candidate_package_path) == PINNED_CANDIDATE_SHA256,
            "CANDIDATE_PACKAGE_SHA_DRIFT")


def validate_owner_authorization(owner_instruction):
    require(type(owner_instruction) is str and owner_instruction.strip(),
            "OWNER_AUTHORIZATION_REQUIRED")


def build_profile(binding, owner_instruction, issued_at, expiry_at, profile_id):
    return {
        "schema_version": "clued.model-experiment-authorization-profile/2",
        "profile_id": profile_id,
        "stage_id": "MODEL-PROGRAM-M2",
        "status": "ISSUED",
        "issued_at_utc": iso(issued_at),
        "expiry_utc": iso(expiry_at),
        "objective": ("M2 qualification of the fixed deterministic reference baseline. "
                      "No weight learning, training, model selection or tuning, final holdout, "
                      "protected48, promotion, activation, production deployment or semantic "
                      "recall is authorized."),
        "owner_authorization": {
            "holder": "OWNER",
            "source": "CURRENT_CONVERSATION",
            "instructions": [owner_instruction.strip()],
            "scope": ("Issue the M2 qualification experiment profile, domain authority receipt "
                      "and data permission grant for the fixed deterministic reference baseline."),
        },
        "candidate_role": "M2_REFERENCE_BASELINE",
        "purpose_id": "qualification",
        "fixed_candidate_binding": {key: binding[key] for key in FIXED_KEYS},
        "allowed_operations": list(ALLOWED_OPERATIONS),
        "prohibited_operations": list(PROHIBITED_OPERATIONS),
        "authority_and_sources": {
            "candidate_package_sha256": PINNED_CANDIDATE_SHA256,
            "adopted_decision_id": ADOPTED_DECISION_ID,
            "adopted_decision_receipt": ADOPTED_DECISION_RECEIPT,
        },
        "effectful_authority_issued": True,
        "authority_effect": AUTHORITY_EFFECT,
    }


def build_receipt(profile_ref, binding, owner_instruction, issued_at):
    return {
        "schema": "whimwren.model-m2-domain-authority-receipt/1",
        "status": "ISSUED",
        "issued_at_utc": iso(issued_at),
        "experiment_profile_ref": profile_ref,
        "candidate_revision_sha256": binding["candidate_revision_sha256"],
        "domain_authority": DOMAIN_AUTHORITY,
        "authority_effect": AUTHORITY_EFFECT,
        "owner_authorization": {
            "holder": "OWNER",
            "source": "CURRENT_CONVERSATION",
            "instructions": [owner_instruction.strip()],
            "scope": "Domain authority for M2 reference-baseline qualification only.",
        },
        "adopted_decision_id": ADOPTED_DECISION_ID,
        "adopted_decision_receipt": ADOPTED_DECISION_RECEIPT,
        "prohibited_operations": list(PROHIBITED_OPERATIONS),
    }


def build_data_permission(profile_ref, receipt_ref, issued_at):
    return {
        "schema": "whimwren.model-m2-data-permission/1",
        "status": "ISSUED",
        "issued_at_utc": iso(issued_at),
        "experiment_profile_ref": profile_ref,
        "domain_authority_receipt_ref": receipt_ref,
        "data_scope": DATA_SCOPE,
        "authority_effect": AUTHORITY_EFFECT,
        "prohibited_operations": list(PROHIBITED_OPERATIONS),
    }


def issue(request, candidate_package_path, owner_instruction, output_dir=None,
          issued_at=None):
    binding = validate_request(request)
    validate_candidate_package(candidate_package_path)
    validate_owner_authorization(owner_instruction)
    issued_at = issued_at or utc_now()
    expiry_at = issued_at + timedelta(days=30)
    short = PINNED_CANDIDATE_SHA256[:12]
    profile_id = "M2-QUALIFICATION-REFERENCE-BASELINE-" + short
    out = Path(output_dir) if output_dir else (REPO_ROOT / OUTPUT_RELATIVE)
    out.mkdir(parents=True, exist_ok=True)
    profile_ref = (OUTPUT_RELATIVE + "/ExperimentAuthorizationProfile." + profile_id + ".issued.json")
    receipt_ref = (OUTPUT_RELATIVE + "/M2DomainAuthorityReceipt." + profile_id + ".issued.json")
    permission_ref = (OUTPUT_RELATIVE + "/M2DataPermissionGrant." + profile_id + ".issued.json")
    profile = build_profile(binding, owner_instruction, issued_at, expiry_at, profile_id)
    receipt = build_receipt(profile_ref, binding, owner_instruction, issued_at)
    permission = build_data_permission(profile_ref, receipt_ref, issued_at)
    (out / ("ExperimentAuthorizationProfile." + profile_id + ".issued.json")).write_text(
        json.dumps(profile, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    (out / ("M2DomainAuthorityReceipt." + profile_id + ".issued.json")).write_text(
        json.dumps(receipt, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    (out / ("M2DataPermissionGrant." + profile_id + ".issued.json")).write_text(
        json.dumps(permission, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    return {
        "status": "M2_DOMAIN_AUTHORITY_ISSUED",
        "profile_id": profile_id,
        "experiment_profile_ref": profile_ref,
        "domain_authority_receipt_ref": receipt_ref,
        "data_permission_ref": permission_ref,
        "candidate_revision_sha256": PINNED_CANDIDATE_SHA256,
        "authority_effect": AUTHORITY_EFFECT,
        "issued_at_utc": iso(issued_at),
        "expiry_utc": iso(expiry_at),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--request", type=Path, required=True)
    parser.add_argument("--candidate-package", type=Path, required=True)
    parser.add_argument("--owner-instruction", required=True)
    parser.add_argument("--output-dir", type=Path, default=None)
    args = parser.parse_args(argv)
    try:
        request = json.loads(args.request.read_text(encoding="utf-8"))
        result = issue(request, args.candidate_package, args.owner_instruction, args.output_dir)
    except (IssuanceError, OSError, ValueError, KeyError) as exc:
        code = exc.code if isinstance(exc, IssuanceError) else "WHIMWREN_MODEL_M2_ISSUANCE_INVALID_INPUT"
        print(json.dumps({"status": "M2_DOMAIN_AUTHORITY_REJECTED", "error": code,
                          "authority_effect": "NONE"}, sort_keys=True))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())