"""Tests for the M2 domain-authority issuer and validator.

The issuer pins the candidate SHA to the adopted decision; tests patch that
pin to a temp package so they never depend on files outside the repo.
"""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts/model-program"))
import issue_m2_domain_authority as issuer
import validate_m2_domain_authority as validator


def make_request(candidate_sha):
    return {
        "schema": "whimwren.model-program.m2-stage-binding-request/1",
        "status": "PREPARATION_ONLY",
        "purpose_id": "qualification",
        "parent_boundary": "QUALIFICATION",
        "stage_id": "M2",
        "fixed_candidate_binding": {
            "candidate_revision_sha256": candidate_sha,
            "calibrator_revision": "m2-ref-baseline-fixed-calibrator-v1",
            "threshold_policy_revision": "m2-ref-baseline-fixed-threshold-policy-v1",
            "workflow_revision": "m2-ref-baseline-qualification-workflow-v1",
            "scorer_revision": "m2-ref-baseline-fixed-scorer-v1",
            "prompt_revision": "m1-structured-generate-json-v1",
            "schema_revision": "DatasetSplit.v0.1",
        },
    }


class IssuanceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pkg = Path(self.tmp.name) / "candidate.json"
        self.pkg.write_text(json.dumps({"baseline": "fixed-deterministic"}), encoding="utf-8")
        self.sha = hashlib.sha256(self.pkg.read_bytes()).hexdigest()
        self._orig_issuer_pin = issuer.PINNED_CANDIDATE_SHA256
        self._orig_validator_pin = validator.PINNED_CANDIDATE_SHA256
        issuer.PINNED_CANDIDATE_SHA256 = self.sha
        validator.PINNED_CANDIDATE_SHA256 = self.sha
        self.out = Path(self.tmp.name) / "out"

    def tearDown(self):
        issuer.PINNED_CANDIDATE_SHA256 = self._orig_issuer_pin
        validator.PINNED_CANDIDATE_SHA256 = self._orig_validator_pin

    def test_issue_and_validate(self):
        result = issuer.issue(make_request(self.sha), self.pkg, "要", output_dir=self.out)
        self.assertEqual(result["status"], "M2_DOMAIN_AUTHORITY_ISSUED")
        self.assertEqual(result["authority_effect"], "M2_REFERENCE_BASELINE_QUALIFICATION_ONLY")
        profile = self.out / ("ExperimentAuthorizationProfile." + result["profile_id"] + ".issued.json")
        receipt = self.out / ("M2DomainAuthorityReceipt." + result["profile_id"] + ".issued.json")
        permission = self.out / ("M2DataPermissionGrant." + result["profile_id"] + ".issued.json")
        self.assertTrue(profile.is_file() and receipt.is_file() and permission.is_file())
        check = validator.validate_bundle(profile, receipt, permission)
        self.assertEqual(check["status"], "M2_DOMAIN_AUTHORITY_VALID")

    def test_rejects_wrong_candidate_sha(self):
        with self.assertRaises(issuer.IssuanceError) as ctx:
            issuer.issue(make_request("0" * 64), self.pkg, "要", output_dir=self.out)
        self.assertIn("CANDIDATE_SHA_NOT_ADOPTED", ctx.exception.code)

    def test_rejects_candidate_package_drift(self):
        other = Path(self.tmp.name) / "other.json"
        other.write_text(json.dumps({"baseline": "different"}), encoding="utf-8")
        with self.assertRaises(issuer.IssuanceError) as ctx:
            issuer.issue(make_request(self.sha), other, "要", output_dir=self.out)
        self.assertIn("CANDIDATE_PACKAGE_SHA_DRIFT", ctx.exception.code)

    def test_rejects_missing_owner_instruction(self):
        with self.assertRaises(issuer.IssuanceError) as ctx:
            issuer.issue(make_request(self.sha), self.pkg, "  ", output_dir=self.out)
        self.assertIn("OWNER_AUTHORIZATION_REQUIRED", ctx.exception.code)

    def test_rejects_non_qualification_purpose(self):
        request = make_request(self.sha)
        request["purpose_id"] = "training"
        with self.assertRaises(issuer.IssuanceError) as ctx:
            issuer.issue(request, self.pkg, "要", output_dir=self.out)
        self.assertIn("PURPOSE_NOT_QUALIFICATION", ctx.exception.code)

    def test_issued_profile_forbids_training_and_holdout(self):
        result = issuer.issue(make_request(self.sha), self.pkg, "要", output_dir=self.out)
        profile = json.loads((self.out / ("ExperimentAuthorizationProfile." + result["profile_id"] + ".issued.json")).read_text())
        for op in ("TRAINING", "WEIGHT_LEARNING", "FINAL_HOLDOUT", "PRODUCTION_DEPLOYMENT"):
            self.assertIn(op, profile["prohibited_operations"])


if __name__ == "__main__":
    unittest.main()