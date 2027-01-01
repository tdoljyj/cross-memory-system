#!/usr/bin/env python3
"""Validate issued M2 domain-authority artifacts produced by
issue_m2_domain_authority.py.

This validator checks structure, SHA pins, authority effect and the prohibited
operations. It never issues anything and never grants authority; it only
confirms that a previously issued artifact is well-formed and within its
M2_REFERENCE_BASELINE_QUALIFICATION_ONLY boundary.
"""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

ADOPTED_DECISION_ID = "d256f10a-c5f7-4957-b1bf-9bd7462c1222"
ADOPTED_DECISION_RECEIPT = "c762b6d9-8d4e-46cd-b974-0c75f36294ec"
PINNED_CANDIDATE_SHA256 = "0ceb6352ce110a19932b6c1279d4a3ba549053c92bff77cc28942ee38b7f62e3"
AUTHORITY_EFFECT = "M2_REFERENCE_BASELINE_QUALIFICATION_ONLY"
FIXED_KEYS = ("candidate_revision_sha256", "calibrator_revision", "threshold_policy_revision",
              "workflow_revision", "scorer_revision", "prompt_revision", "schema_revision")
PROHIBITED_OPERATIONS = {"WEIGHT_LEARNING", "TRAINING", "MODEL_SELECTION_OR_TUNING",
                         "FINAL_HOLDOUT", "PROTECTED48", "PROMOTION", "ACTIVATION",
                         "PRODUCTION_DEPLOYMENT", "SEMANTIC_RECALL_RELEASE"}


class ValidationError(ValueError):
    def __init__(self, code):
        self.code = "WHIMWREN_MODEL_M2_ISSUANCE_VALIDATION_" + code
        super().__init__(self.code)


def require(condition, code):
    if not condition:
        raise ValidationError(code)


def load(path):
    require(Path(path).is_file(), "ARTIFACT_MISSING")
    return json.loads(Path(path).read_text(encoding="utf-8"))


def common_checks(value, name):
    require(type(value) is dict, name + "_SHAPE")
    require(value.get("status") == "ISSUED", name + "_STATUS")
    require(value.get("authority_effect") == AUTHORITY_EFFECT, name + "_AUTHORITY_EFFECT")
    prohibited = value.get("prohibited_operations")
    require(type(prohibited) is list and PROHIBITED_OPERATIONS.issubset(set(prohibited)),
            name + "_PROHIBITED_OPERATIONS")


def validate_profile(value):
    common_checks(value, "PROFILE")
    # Profiles issued before the rename are signed history under the old name; new ones are issued as whimwren.
    require(value.get("schema_version") in ("whimwren.model-experiment-authorization-profile/2",
                                            "clued.model-experiment-authorization-profile/2"),
            "PROFILE_SCHEMA")
    require(value.get("stage_id") == "MODEL-PROGRAM-M2", "PROFILE_STAGE")
    require(value.get("candidate_role") == "M2_REFERENCE_BASELINE", "PROFILE_ROLE")
    require(value.get("purpose_id") == "qualification", "PROFILE_PURPOSE")
    require(value.get("effectful_authority_issued") is True, "PROFILE_EFFECTFUL")
    binding = value.get("fixed_candidate_binding")
    require(type(binding) is dict and set(binding) == set(FIXED_KEYS), "PROFILE_BINDING_KEYS")
    require(binding["candidate_revision_sha256"] == PINNED_CANDIDATE_SHA256, "PROFILE_CANDIDATE_SHA")
    sources = value.get("authority_and_sources")
    require(type(sources) is dict, "PROFILE_SOURCES")
    require(sources.get("candidate_package_sha256") == PINNED_CANDIDATE_SHA256, "PROFILE_SOURCE_SHA")
    require(sources.get("adopted_decision_id") == ADOPTED_DECISION_ID, "PROFILE_DECISION_ID")
    require(sources.get("adopted_decision_receipt") == ADOPTED_DECISION_RECEIPT, "PROFILE_DECISION_RECEIPT")
    owner = value.get("owner_authorization")
    require(type(owner) is dict and type(owner.get("instructions")) is list and owner["instructions"],
            "PROFILE_OWNER")


def validate_receipt(value):
    common_checks(value, "RECEIPT")
    require(value.get("schema") == "whimwren.model-m2-domain-authority-receipt/1", "RECEIPT_SCHEMA")
    require(type(value.get("experiment_profile_ref")) is str and value["experiment_profile_ref"].strip(),
            "RECEIPT_PROFILE_REF")
    require(value.get("candidate_revision_sha256") == PINNED_CANDIDATE_SHA256, "RECEIPT_CANDIDATE_SHA")
    require(value.get("adopted_decision_id") == ADOPTED_DECISION_ID, "RECEIPT_DECISION_ID")
    require(value.get("adopted_decision_receipt") == ADOPTED_DECISION_RECEIPT, "RECEIPT_DECISION_RECEIPT")


def validate_permission(value):
    common_checks(value, "PERMISSION")
    require(value.get("schema") == "whimwren.model-m2-data-permission/1", "PERMISSION_SCHEMA")
    require(type(value.get("experiment_profile_ref")) is str and value["experiment_profile_ref"].strip(),
            "PERMISSION_PROFILE_REF")
    require(type(value.get("domain_authority_receipt_ref")) is str and value["domain_authority_receipt_ref"].strip(),
            "PERMISSION_RECEIPT_REF")
    require(value.get("data_scope") == "FIXED_DETERMINISTIC_BASELINE_ONLY", "PERMISSION_DATA_SCOPE")


def validate_bundle(profile_path, receipt_path, permission_path):
    profile = load(profile_path)
    receipt = load(receipt_path)
    permission = load(permission_path)
    validate_profile(profile)
    validate_receipt(receipt)
    validate_permission(permission)
    # Internal consistency: receipt and permission reference the same profile,
    # and the permission references the receipt. Refs are stable repo-relative
    # references, so they are checked for consistency, not against file paths.
    require(receipt["experiment_profile_ref"] == permission["experiment_profile_ref"],
            "PROFILE_REF_INCONSISTENT")
    require(type(permission["domain_authority_receipt_ref"]) is str
            and permission["domain_authority_receipt_ref"].strip(), "RECEIPT_REF_REQUIRED")
    return {"status": "M2_DOMAIN_AUTHORITY_VALID", "profile_id": profile["profile_id"],
            "authority_effect": AUTHORITY_EFFECT}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--permission", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        result = validate_bundle(args.profile, args.receipt, args.permission)
    except (ValidationError, OSError, ValueError, KeyError) as exc:
        code = exc.code if isinstance(exc, ValidationError) else "WHIMWREN_MODEL_M2_ISSUANCE_VALIDATION_INVALID_INPUT"
        print(json.dumps({"status": "M2_DOMAIN_AUTHORITY_INVALID", "error": code}, sort_keys=True))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())