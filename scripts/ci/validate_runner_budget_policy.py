#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

# P10 supersession probe: a newer PR commit must cancel stale validation runs.

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_DIR = ROOT / ".github" / "workflows"

HOSTED_ONLY_ALLOWLIST = {
    "clued-currentness-post-deploy-attestation.yml": (
        "Owner-triggered post-deploy verification uses a clean Ubuntu worker with the ICU runtime and an isolated production database secret."
    ),
    "clued-cloud-production-release.yml": (
        "Owner-dispatched production release uses a clean Ubuntu worker with ICU and isolated database and Cloudflare deployment credentials; it does not run on pull requests."
    ),
    "clued-storage-executor-window.yml": (
        "Owner-dispatched Storage executor gate (on until closed, a five-minute window, or close) uses a clean Ubuntu worker with the isolated Cloudflare deployment credential; it does not run on pull requests or check out code."
    ),
    "clued-storage-read-config.yml": (
        "Owner-dispatched Storage read key provisioning and read-flag switch uses a clean Ubuntu worker with the isolated Cloudflare deployment credential; it does not run on pull requests or check out code."
    ),
    "clued-integration-runtime-config.yml": (
        "Owner-dispatched Integration Runtime flag switch (enable after a read-only check of the production grants, or disable) uses a clean Ubuntu worker with the isolated Cloudflare deployment credential and attestation database URL; it does not run on pull requests or check out code."
    ),
    "clued-information-flow-prod-e2e.yml": (
        "Owner-dispatched production E2E reaches the public Worker with a dedicated test account; it holds no database or deployment credential and does not run on pull requests."
    ),
    "clued-ci-health.yml": (
        "The lightweight monitor must remain independent of the self-hosted pool so it can detect complete Windows/Linux capability-pool loss."
    ),
    "clued-work-admission.yml": (
        "Work Claim Admission L0a: an unfiltered required check that makes one Clued call per pull request and must not wait on self-hosted capacity; it runs base-branch code only (pull_request_target), installs no application dependencies and executes no PR code."
    ),
    "clued-work-admission-dispatch.yml": (
        "Work Claim Admission hand-dispatch check: verifies a claim before a heavy workflow is dispatched; default-branch code only, one Clued call, no application dependency install, no pull request trigger."
    ),
    "clued-work-admission-reverify.yml": (
        "Work Claim Admission hourly re-verification: re-runs a passing admission check whose claim expired or moved; default-branch code only, no application dependency install, no pull request trigger."
    ),
    "clued-merge-slot-ci.yml": (
        "Merge Admission step 3: reports the CI state of the pull requests holding a merge slot to Clued when a pull request's CI run completes, then executes the merge queue head in the same trusted job; default-branch code only, seconds of work, no application dependency install, no pull request trigger."
    ),
    "clued-merge-executor.yml": (
        "Merge Admission step 5: the independent workflow reports CI before bringing the default branch into the merge queue head and turning on auto-merge or merging it as the clued-admission App, on main push and by hand; the slot report invokes the same executor script inline under the shared job lock; default-branch code only, seconds of work, no application dependency install, no pull request trigger."
    ),
    "contract-placement.yml": (
        "Owner Decision 6a66d2fd: unfiltered required placement and actual public-bootstrap budget check on ubuntu-latest; no secrets or application dependency tree, no self-hosted PR execution, five-minute timeout."
    ),
    "clued-ci-usage-report.yml": (
        "Merge Admission §12.1 CI usage measurement: a daily and hand-dispatched read-only report under a 2,000-request budget with the measurement-only read-only App's installation token (200 with the GITHUB_TOKEN fallback; Owner Decision 00b71629), its ID and key only from the main-only clued-admission environment; default-branch code only, no application dependency install, no pull request trigger, and it must not take the self-hosted capacity it measures."
    ),
    "clued-release-tags.yml": (
        "Release tagging (Task 6dfd7560): creates the VERSION and release/<date>-r<run> tags after a VERSION change on main or a successful production deploy; default-branch code only, no application dependency install, no pull request trigger."
    ),
}

CONCURRENCY_EXEMPTIONS = {
    "model-program-m0.yml": (
        "M0 SHA256SUMS binds this workflow as an exact candidate input; changing its bytes invalidates the formal M0 manifest."
    ),
}

# Task 2fb32dc7: a literal concurrency group (one not scoped by ${{ github.workflow }}) belongs to one workflow file. Two
# files sharing one hold each other back: the self-hosted front merge's no-op waited 17 minutes for a Linux node holding
# the group it shared with the hosted copy, and pushed out every hosted run waiting behind it. The only exemption is an
# exact row here: the files using the group must equal the row's set, so adding, removing or renaming one fails until
# the row changes in the same change, and a row cannot outlive its files.
SHARED_CONCURRENCY_GROUPS = {
    "clued-merge-executor": {
        "workflows": ("clued-merge-executor.yml", "clued-merge-reconcile.yml", "clued-merge-slot-ci.yml"),
        "note": (
            "Merge queue mutual-exclusion lock. clued-merge-executor and clued-merge-slot-ci are disabled; to be deleted "
            "per CI/CD framework line 93 (slot-ci) and Q2/G2 (executor), and this row with them."
        ),
    },
}
WORKFLOW_SCOPED_GROUP = re.compile(r"\$\{\{\s*github\.workflow\s*\}\}")
WORKFLOW_FILE = re.compile(r"[A-Za-z0-9_.-]+\.ya?ml")

# Owner Decision 9eb313f8: new execution uses self-hosted machines only.
# Historical explanations above are documentation, never execution permits.
# These exact existing hosted jobs are migration debt, not a renewable allowlist.
# For each migration/delete, remove that job's debt entry in the SAME change;
# delete its workflow entry when empty. A stale entry fails even after migration,
# so deleting a job and later restoring its old name cannot revive hosted usage.
# Never regenerate this baseline wholesale. A reviewed necessary bug fix names
# and updates only its exact old/new job hash; triggers/permissions stay frozen.
LEGACY_HOSTED_DEBT_SOURCE = "062543d943b65be1a88baed653f7999f25649668"
LEGACY_HOSTED_DEBT = {
    "active-doc-links.yml": {
        "control_sha256": "7634659bcf105f4af2477f7027cfe851c421457b5ccd425826bb75271ed554fc",
        "jobs": {
            "links-untrusted-hosted": "9243db8b4e05e66f46d25626efc278147b8fcaa78b3e268d4ea72f2f05dbd70d"
        }
    },
    "clued-capture-guard.yml": {
        "control_sha256": "4e84387189a85632fb502f38eb19a881c6b293750bf32ad9e57a0dd69345fc2a",
        "jobs": {
            "untrusted-hosted": "657a38474657ab293f1eacc160473fa97351453690c422d60585fda6ce0d9ed6"
        }
    },
    "clued-ci-health.yml": {
        "control_sha256": "dc029a094415fa75df866e17c6cdbfbf1ee4615d4dd2f06bf4bd9ea0ce654a7e",
        "jobs": {
            "deterministic-health-check": "3021fc047cdd2e92cc24c82ff6474a8927bda39401a82bde646d99165b232f74"
        }
    },
    "clued-ci-usage-report.yml": {
        "control_sha256": "ed91c4fd6557a88bb954c6ad4eaf3976260e9123c2b9db941ca2f0356280f687",
        "jobs": {
            "report": "6ac8b9c3992c74fa06e8bb3ba1f01206dec58d79e3d8d8b86875961b0ed3fe64"
        }
    },
    "clued-cloud-node22-install.yml": {
        "control_sha256": "020729aefbd20d07fb1f9fd469a42e0c08c5fdd76c5673eeadcfc69654a6cc01",
        "jobs": {
            "untrusted-hosted": "f9c084c82de1ab02bcfff451680b9f562385dba67ea4b53bd1b1b3645029a978"
        }
    },
    "clued-cloud-production-release.yml": {
        # PR #1121 (Fable 1121 rework): release takes no migrations and gains the rollback_drill input.
        "control_sha256": "5fe5907c67e557a5ffdae9ffc7b3da3b724e015ae11b5945a1cb5564d932e58f",
        "jobs": {
            # PR #1121 after Fable 1121 §6 on top of release door v1 (FABLE-release-identity-autonomous-20261119):
            # one-approval release without migrations or wrangler config changes, Worker rollback judged by
            # one final reading, G6 after the rollback step; the grant goes through the database login door.
            # main job da0654044b1ffd68e72ca867a3a8fe462583c2b9caa0cde7205269f77a829fcc, routing unchanged.
            # Review after main: the 165-minute job timeout only for deploy and release (others keep 45),
            # and no rollback before the first deploy step ran.
            # Task 87d330d0 (FABLE-drill-test-project-sync-20261124 §2.1): two last steps export production's
            # applied migration list read-only as its own artifact; routing, triggers and permissions unchanged.
            # B3 (FABLE-prod-db-shrink-v2-20261124 §8, PR #1282): one capacity-gate step before migrate in the
            # existing job; controls (c9cd44da…) and routing unchanged, no new hosted job, independently reviewed.
            # Task 87d330d0 piece A: fleet-accept mode (only opens an Owner request, changes nothing in production).
            "release": "a595f8ca810d915fd2921a6ba43d277f51da0e65b9def36679c0dea3ca120626"
        }
    },
    "clued-currentness-post-deploy-attestation.yml": {
        "control_sha256": "3e5d2cc28b9b03d5a806d76ef8c80175ccbc502da0d6a5ca733c62482fcfb491",
        "jobs": {
            "verify-and-attest": "e0a688288499912e2827283a5f0551ef8de109f5dfc5303b054a55ce852d601f"
        }
    },
    "clued-g4-database.yml": {
        "control_sha256": "87a8650c72f07b769f3b01c699364897eccd68658928ee3f3e6d3534a15a98a7",
        "jobs": {
            # Same exact image pin and coverage test: inspect both caches before
            # network pulls. No trigger, permission, timeout or runner expansion.
            "database-gate-untrusted-hosted": "bd4d401f7c70da3cc222e995ecbfabc724b6939516f8763f64738dd52128adfb"
        }
    },
    "clued-information-flow-prod-e2e.yml": {
        "control_sha256": "96fc9ec774d4036aa6b6f193ee8fd018bdf21cea202abb19bbb1fe5aed824ffc",
        "jobs": {
            "prod-e2e": "2fa9c38cc009657327bc8abd5197867c5985f692baf5083c6ec0169def092a86"
        }
    },
    "clued-integration-runtime-config.yml": {
        "control_sha256": "60cb97eee0f4626df176349b1b82fc6ef4fc9f15558cb0ffeb10a49f17396114",
        "jobs": {
            "configure": "e3e3db055cdff88f387a25a8d582657062a3a87c88dc3e201ac6507b10962e4f"
        }
    },
    "clued-merge-executor.yml": {
        "control_sha256": "ef6ffaeae06adbf1447fe0a74ec7e1673fc23086cdeee48cc8190a3bc9c23448",
        "jobs": {
            "execute": "ac99c44e211fb38f6843ea3d1fa345721843dcb34cfecfd1d3c3a709ba0988d8"
        }
    },
    "clued-merge-slot-ci.yml": {
        "control_sha256": "500da29fb3c1fbe9df2be795e84f92908249a8ee057bef709e17e5aa7c5e341f",
        "jobs": {
            "report": "13d032eddeef15d56c9b98d7e74cc09325e6b40fbbe190820bd9aa86a2f41089"
        }
    },
    "clued-release-tags.yml": {
        "control_sha256": "9b7e2644922cb6ae03d647fdc39b22a80c266a5d3e52856798085539448b5f6c",
        "jobs": {
            "tag": "ad92b07a5be4301e0b66c2d6fabc2721a40836453ab3d2e9899ba96c7d60600c"
        }
    },
    "clued-storage-executor-window.yml": {
        "control_sha256": "a850514ebf24062b46e80cda78e360f86133433ff3b4f69cd49651d828718ad3",
        "jobs": {
            "open-window": "9a31d618435274bf03b1e1f124c2dced55fe6b2e4cf3bda248b357d9722fb45a",
            "open": "91ae039261c9b2e3859197c2e7ecdd46e2ff43b7dd4a33f60f7f567da4192893",
            "close": "7c62fb1eca30e411c7574d80b0c7b941297f5c1d64b097d3ae226b4d5fce23ac"
        }
    },
    "clued-storage-read-config.yml": {
        "control_sha256": "946abfede4bad3c8ae99113b5086e602ae997bc3aff6b0e670993d0e0801cc1e",
        "jobs": {
            "configure": "3eae19b64efda785730509f28bcdd5752a16721f8d2b5eedeb38fa50d3a7375a"
        }
    },
    "clued-work-admission-dispatch.yml": {
        "control_sha256": "98f3b847549d76ff13d9d0db3ddad80dffb14f8a307b66f7ee06b87788780850",
        "jobs": {
            "admit": "fc0a420fe04b4df0e0fdf17101b5b0ef07e0d439f5fbed0500bf6fca73590388"
        }
    },
    "clued-work-admission-reverify.yml": {
        "control_sha256": "82d8df5d5125990053d96d3a652f882dc8ede64571401c115ceb2b4604a72513",
        "jobs": {
            "reverify": "6a903142743c660342678c05237cdeef7861690e6420165e71d389113e1c5be7"
        }
    },
    "clued-work-admission.yml": {
        # K4 (PLAN-pr-to-merge-latency-20261202 §2 D): concurrency moved to the
        # jobs, the admission job skips a rename-only `edited`, and the self-test
        # step is gone (S's admission-self-tests suite carries it).
        "control_sha256": "8d7ea37671938e08612e09ded4a2355ee48f4b6661933fb7cd51721521705367",
        "jobs": {
            "clued-work-admission": "e64e90e4e0aa08e66851ea2dd85bd933a195ed2f0a54ed158089dffc91140538",
            "clued-work-adopt": "6d1f54b7c07d2bf2bff55f1fb46caa611a8dac88691abab373837c0259465dd3"
        }
    },
    "design-refs.yml": {
        "control_sha256": "0791693c1c18971f9b2fc536cabce28d8d69fb6654130946648b3c82bdcaab2c",
        "jobs": {
            "design-refs-untrusted-hosted": "5639d9ad5c5f6181caa118e9c55c6f370b55f442447f9e0685976870eb8ac8d2"
        }
    },
    "information-flow-e2e.yml": {
        "control_sha256": "b371b0f90a477bf7168fc0742d268300e203eef5c6253154f45969995f6059bc",
        "jobs": {
            "e2e-untrusted-hosted": "8d8a3ab34146ff5d1dce2c66a6919b5c6f74207121726c4408e8b6009648d9eb"
        }
    },
    "memory-publication-gate.yml": {
        "control_sha256": "b268b3d9eaf338e5b21844fa880ce6798d4447cb2bb08b18fc1db33fd86649d3",
        "jobs": {
            "untrusted-hosted": "857932fb1712267e116dbe02552fa7242aa1aeedbfee8a758e2ea385cd9a7942"
        }
    },
    "model-program-m0.yml": {
        "control_sha256": "db60f42f44c269aeb91702694f3a11ae2e49a92c6c8739e55887028ea842341a",
        "jobs": {
            "validate-untrusted-hosted": "772a3eb010a62b889d18be7da42b7977415ab9f12d7799199e1700384fc711bc"
        }
    },
    "model-program-m1-entry.yml": {
        "control_sha256": "ff9bfc2d5d6f17c24c43df171cbdb2d4f1a670eabffc434ba0e71b02b25baf0d",
        "jobs": {
            "validate-untrusted-hosted": "1e35ba7c3040ca729c2e4612cc9eab04c3bc6027af92dd322a848b6077b48394"
        }
    },
    "model-program-m1-harness.yml": {
        "control_sha256": "0048735a8017e345c755fcb18dbb469d4224063c049062bcf473bb4e1ba56bc4",
        "jobs": {
            "validate-untrusted-hosted": "49e277ffb578d1d662a5e240dbb56e22189cee7e4f9c4d9de763dde672d03dc7"
        }
    },
    "model-program-m1-package.yml": {
        "control_sha256": "4669434ea23dca2c32c456496dd8cbb33caf7e8402117b217e24b4f14fd9b31b",
        "jobs": {
            "validate-untrusted-hosted": "306e9ad3c4d0f9a5c337c2463af26cdd211ba92f36dc128805bc2317236c7431"
        }
    },
    "model-program-m2-scoped-consumer.yml": {
        "control_sha256": "44b1a8e6de7369071ffa95349f2347bd0fe704334664c947dff58169b5f3613c",
        "jobs": {
            "untrusted-linux": "55c967ce7b401611df6e2673dbf78a4ff883d0d377a52c9e1cb9bc6edc1603fd"
        }
    },
    "multitrack-governance-projection.yml": {
        "control_sha256": "d100a704d9d1545c0e1e8c78e46997ed0da992c344efa41c2a3afe1d13626f6a",
        "jobs": {
            "validate-untrusted-hosted": "be5115297f448fc75299797d3d94e1e82786980a37f6cbc218283baf8736a868"
        }
    },
    "node-profile-policy.yml": {
        "control_sha256": "0ca920fd6f73e76ef6b1b17c21e18d12f2ad6ac78b3fb4c629b58944af461808",
        "jobs": {
            "untrusted-hosted": "e6b8787973d2f48fcb4435b55bb136bfd8a627602acc575dcce25d680bd43452"
        }
    },
    "public-mcp-behavior.yml": {
        "control_sha256": "3cfab33876aec48f8421f98267a400b02f6f7cf7766680aa9627d82dfa2ad344",
        "jobs": {
            "untrusted-hosted": "c8abc2a96948c6f4552e7578aa0bb24565da47aeb3c562db478b725048c20d4e"
        }
    },
    "public-mcp-protocol.yml": {
        "control_sha256": "64e5fdc0e4689afba1dd8fcea722c87464f9b9a990edfc05ccd82bb0c2874a27",
        "jobs": {
            "untrusted-hosted": "8f3caece0a4eaa6eda10802811fc19c074acb2210aeae7000190dd41c0921104"
        }
    },
}

# Owner Decision 325717a6: the gitleaks, trivy and contract-placement work may
# run on GitHub-hosted runners with free Actions minutes under the Owner's $0
# Actions budget cap. Owner Decision 22b0e0ed: these hosted jobs are executors
# only. App 5368905 stays the one publisher of the six required checks; the
# independent CI relays a hosted run it can verify (the final step emits a
# GitHub OIDC identity) and otherwise runs its formal local role, with no
# monthly ruleset switching. Owner Decision bc6fdad1: GitHub counts every check
# run with a required check's name, whatever its integration, so no job here
# is named like a required check. This is the one exception to the
# self-hosted-only rule above: exactly these executors and the admission-gate
# each of them needs, pinned like legacy debt (workflow controls and job
# bytes). It is not an allowlist: no other workflow or job, and no change to
# these bytes, is admitted, and an entry fails once its job leaves hosted
# runners or is gone.
OWNER_DECISION_HOSTED_SOURCE = "325717a6"
# Explicit candidate successor for the two existing executor jobs only. No new
# runner, trigger, timeout, billable store or job is added; push execution is
# narrowed to PRs. Three read permissions let the fresh OIDC/Native start door
# verify actual job/check/PR facts. Exact protected-head Grant is still required
# before merging this Source; this table never activates hosted execution.
HOSTED_SCAN_START_SUCCESSOR = {
    "decision": "41ab823a",
    "frozen_commit": "956078fcec98844ab9be05e857fe4f53b3372fc4",
    "previous_pins": {
        "gitleaks.yml": ["f775a27a4bf06fcff10caf74239c90bd6191fb58e59fcfb67f7141430a35e64b", "c3f023b3f2c312fe54a57394dda161d3fa4ad1e6042f5cdcc758e129830a1d7c"],
        "trivy.yml": ["57f4d26e932037446cc510595b1ba72b819b9b045a4310a589becd2b1686c6f9", "658cfd509399200a62f4493f4830abf1426b5457fd11a9788ec67c8991f2c71e"],
    },
}
OWNER_DECISION_HOSTED_JOBS = {
    "contract-placement.yml": {
        "control_sha256": "9043db3a2c533c54ac60804a543c80ae79f062109d3322e60b58eb50b749542d",
        "jobs": {
            "admission-gate": "52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2",
            "contract-placement": "59ae7ed2ee75cbddf7aa192ec0f4917d049ed6eb624e33c16673be82ed449931"
        }
    },
    "gitleaks.yml": {
        "control_sha256": "f5b93595feb30ef1f9bf436fce82a08e07e0559ea706bc6af60f26c01483f301",
        "jobs": {
            "admission-gate": "52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2",
            "gitleaks-trusted-self-hosted": "b8dac89af1f63b0528c7b2209e071e4f88919f82fb33562591eaf6b50c0186ea"
        }
    },
    "trivy.yml": {
        "control_sha256": "7458d438680dcf24af04e6b0843c6e5efcde6dbdc404ca993df40a1c162704da",
        "jobs": {
            "admission-gate": "52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2",
            "trivy-trusted-self-hosted": "67c881212b4932617134a79cf3e8153de4bf5024b30bbbfa2dd129863b05c9bd"
        }
    }
}

# Owner Decisions 61b65d61 and 494326b5 (FABLE-cicd-framework-v1 §2.3, G7): the
# hosted scaffold. Until the independent CI blocks merges on its own, the seven
# required checks run once more on GitHub-hosted runners under hosted- names
# (hosted-required.yml), which the scaffold ruleset requires. Pinned exactly like
# the tables above (workflow controls and every job's bytes); every check name a
# scaffold job can carry starts with "hosted-", so none can stand in for a
# check of the independent CI. The hosted copy of the front-merge-main workflow
# (clued-front-main-merge-hosted.yml) belongs to the same scaffold under the same
# rule: its two jobs carry hosted- names. Since block F (task 1c677eab) hosted-required.yml keeps only the three light
# scans; the heavy suites run once on the staging batch S. Temporary: at the switch back (stage S8) the
# workflows and these entries are deleted in one change; a stale entry fails. The targeted-test workflow
# (clued-targeted-tests.yml, task d54f6375) runs one hosted- job on the same hosted machine for the same period.
HOSTED_SCAFFOLD_SOURCE = "61b65d61"
HOSTED_SCAFFOLD_PREFIX = "hosted-"
HOSTED_SCAFFOLD_JOBS = {
    "hosted-required.yml": {
        # 缺陷 216：去掉 clued-train/staging push 触发（was 6aef5176…）。
        # 块 D（任务 1c677eab）：重套件 9 个作业 if: false（was 63de8564…）。
        # 块 F（任务 1c677eab，PLAN-train-v3-20261202 §8）：删去重套件 9 个作业与轻三项按协议版本跳过暂存推送的守卫，文件头改写
        # （was caf247d1…；轻三项 was 4aec37f3…、f62038d8…、e1bed7f2…，按下列顺序）。
        "control_sha256": "ddc374fc5c6578a6d6e153c888e4480cef9d4bbd38b86d9e7dcd6d5f56dd42a2",
        "jobs": {
            "gitleaks": "5f197a5db5c018f27fcde2038da4e9d09e0d9595280d7de4ba25060eb1a347f1",
            "trivy": "1626d64a8d44f76845c97fcd57d5b57b536f18f953df50aa1a25e81881971094",
            "contract-placement": "86692591154cc7ce58b9318e5e5ca722f0be8dce26fd03a589e8957af937b98a"
        }
    },
    "clued-front-main-merge-hosted.yml": {
        # Task 3576b29c: on: workflow_run of hosted-required (completed) as well (was 5f732deb…; PLAN-train-held-deadlock §3.3).
        "control_sha256": "32f928fb5cfc4a7bd399013d44f8ccc5ea298810f1b8ef76d4b1f2f2fc09e14a",
        "jobs": {
            "scaffold-phase": "973b475909436bd551f30f1cfc8d64d06178c340d89f4ceeb98725169edac16c",
            # Task 2fb32dc7: its own concurrency group clued-front-main-merge-hosted (was fcaa51b2…, the shared group).
            "merge-main": "71d1b3ec9125e118e5d0aa1f3d3a6a05c6461ffd2e8694a3386886673a34ad2b"
        }
    },
    "clued-migrate-on-main.yml": {
        # Task 7ed7aa16 (PLAN-migrate-on-merge-20261201 §1.1): plan reads production's applied history read-only on
        # the hosted machine the release job runs on, in the clued-release environment; its migrate job is a local call
        # (LOCAL_CALL_JOBS). Framework revision 12: the hosted machines are the standing half of the pool.
        # Addendum §2.1: a push to main is the only trigger, and the halt record counts only from a main run of this
        # repository (was control 84b27ea7…, plan 3bb6f377…).
        "control_sha256": "277e9255f2e31878cee21a8091b913575cde7b240faa39736080acbb5d04e8c3",
        "jobs": {
            "plan": "da61b6858c6bbabd14eb2d91d3bfd26823f70d0b82d51824f223b28e7843e4d4"
        }
    },
    "clued-targeted-tests.yml": {
        # Task d54f6375 (PLAN-agent-tests-all-machines-20261130 §1): an agent's named files on the same hosted
        # windows-2025 as hosted-required's Windows shards. Task 0365176c (PLAN-targeted-balanced-allocation-20261130
        # §3.6): one dispatch runs one job, by its target input (was control 937e5b1a…, hosted 7417e9a7…, when both
        # jobs raced; then c9192f01…, with a node job that skipped the targeted-test admission and was removed until
        # plan steps 8 and 9). Dispatch only, no PR, no ruleset names it.
        "control_sha256": "b76f27612e89dca65e573c3b6fe271ba6817e402a44937c7f01d79284e9f07ac",
        "jobs": {
            "hosted": "43d25ed1b1955ed0957a2aecf2bd518a598129bd94457b723ee09ed39ff3a879"
        }
    }
}

# Owner Decision 3ba39ac0 (PLAN-cicd-endstate-v3-20261130 §1.2, §3): long-term hosted, not scaffold. The merge train's one
# tick (clued-train-hosted.yml, check name clued-train-hosted) is the end state's hosted job: it runs on a hosted
# ubuntu-slim so the train runs whether or not any node is on duty, and stage S8 keeps it. Pinned exactly like the tables
# above (workflow controls and job bytes) and on LONG_TERM_HOSTED_RUNNER only; any change, another label, one more job or
# a removed job fails.
# 戊′ (§1.3 二甲, §2.2): the boarding gate's light checks (clued-boarding.yml: gitleaks, trivy, contract-placement on each
# pull request's head) run on hosted machines for a public repository; gitleaks and trivy run Docker, which ubuntu-slim does
# not have, so that file's jobs run on LONG_TERM_HOSTED_RUNNERS' label, the same as hosted-required.yml's light jobs.
# K7b (PLAN-pr-to-merge-latency-20261202 §2 A1): the affected tests' Windows group (clued-boarding.yml) runs on windows-2025.
LONG_TERM_HOSTED_SOURCE = "3ba39ac0"
LONG_TERM_HOSTED_RUNNER = "ubuntu-slim"
LONG_TERM_HOSTED_RUNNERS = {"clued-boarding.yml": "ubuntu-24.04", "clued-vuln-scan.yml": "ubuntu-24.04"}
# K7b (PLAN-pr-to-merge-latency-20261202 §2 A1): one job of a long-term hosted workflow on another hosted label: the
# affected tests' Windows group is windows-2025. A job this table does not name stays on LONG_TERM_HOSTED_RUNNERS.
LONG_TERM_HOSTED_JOB_RUNNERS = {("clued-boarding.yml", "affected-part-windows"): "windows-2025"}
LONG_TERM_HOSTED_JOBS = {
    "clued-train-hosted.yml": {
        # PR-A（PLAN-ji2-gaps-20261201 §5.1）: actions: write + the tick's own GITHUB_TOKEN (was b62d54bc…/b0c4d631…).
        # C1（PLAN-train-queue-chain-20261202）: schedule every ten minutes, reverify trigger dropped (was f07b150f…).
        # F2（PLAN-train-fail-fast-20261203）: workflow_dispatch so a red verdict dispatches a tick (was 0406e00f…).
        "control_sha256": "928433db3d13680614c08accac77ea47d4e7b7f76c7967ad1d4610b8ac418450",
        "jobs": {
            "tick": "3d34b02f5ae0bd92ba70d5f726cab9252e3a005d583601331b6904bb227e0fa2"
        }
    },
    "clued-boarding.yml": {
        # E1（PLAN-pr-to-merge-latency-20261202 §2）: the trivy job scans the PR's base and head and judges only the new
        # HIGH/CRITICAL findings (was control 9cae55bb…, trivy 8de51f1f…; gitleaks and contract-placement keep their bytes).
        # K7b（PLAN-pr-to-merge-latency-20261202 §2 A1）: the affected tests' four boarding jobs join the pin
        # (control unchanged; gitleaks, trivy and contract-placement keep their bytes).
        # K7b 返修（REVIEW-k7b-20261203 必须改 1–8）: three affected jobs take the fixes — the npm cache path, the
        # declared Git step and the clued-cloud lockfile install, the train-base steps (a step no longer sets
        # CI_BASE_SHA), the plan's origin/main ref and conditional --root hand-off, and the PowerShell plan unpack
        # (was affected-plan 1eef55d9…, affected-part 20b0f518…, affected-part-windows 8dfd0b0e…; control, gitleaks,
        # trivy, contract-placement and affected-tests keep their bytes).
        "control_sha256": "baaac23d2686b95c726369f325cc1221db0096a9413176772209fa384c51a787",
        "jobs": {
            "gitleaks": "500793777df0ebdcd22e47346f930219c106e8908e82dc7cb474a5e84bad20cf",
            "trivy": "8e467e8cc8bd499574916a8c92c2a3a20b0d03efb91da3d0592911abfa299938",
            "contract-placement": "0e6ddfe2a02e48dccc185a2780061c8d448b5b42046853b2a88ddaf8982527ee",
            "affected-plan": "2942608e7808ba9bea44dc172bd7d640c1402766d37afa1f32881f2d0782a4d3",
            "affected-part": "f31f6bbb1a000f1437e33d86995360340eaf22433348d3472dff2a8abe4eb071",
            "affected-part-windows": "8e4b19b16141848110597761ce1798583e99ffdc0b0589ab639d5c450cb7ce81",
            "affected-tests": "7969532682a705680ba18b07bd9debf07c8416748ea883aa7e6913f75b319dc1"
        }
    },
    # E1（PLAN-pr-to-merge-latency-20261202 §2）: the daily whole-tree registration of main's known dependency
    # vulnerabilities (schedule + dispatch, the fixed-title issue "main 依赖漏洞（clued-vuln-scan）").
    "clued-vuln-scan.yml": {
        "control_sha256": "af59ecb4f8d137cdf752ae62fa20e5024462fd3e560e9e3107eef3955dca8e86",
        "jobs": {
            "scan": "5e7f7f963038aae4719ec4200574a74a7be40aeb6ddc4502acea2f6844043ddf"
        }
    }
}

# Task 7ed7aa16 (PLAN-migrate-on-merge-20261201 §1.1): a job that calls a workflow of this repository runs nothing of
# its own; what runs is the called workflow's jobs, routed and pinned in that file. Such a call is admitted only as an
# exact row: the whole workflow controls, the job block and its local target; the target must be in the tree. A changed
# call fails, a row whose job is gone fails, and any other `uses:` job stays an unknown route.
LOCAL_CALL_SOURCE = "7ed7aa16"
LOCAL_CALL_TARGET = re.compile(r"\./\.github/workflows/([A-Za-z0-9_.-]+\.ya?ml)")
LOCAL_CALL_JOBS = {
    "clued-migrate-on-main.yml": {
        "control_sha256": "277e9255f2e31878cee21a8091b913575cde7b240faa39736080acbb5d04e8c3",
        "jobs": {"migrate": "e9685421a0e64e22dfa7b053ad7bdb6bcffec1db908b1f71b086108559b5b881"},
        "calls": {"migrate": "./.github/workflows/clued-cloud-production-release.yml"},
    },
}

# Decision 3ba39ac0 (PLAN-cicd-endstate-v3-20261130 1.4, 2.2, 丁′): single-pool placement. The two required-test
# workflows run on pushes to main and the train's staging refs only; their first job, place, answers, from
# scripts/ci/allocation.mjs on main, where every other job runs: hosted for a public repository, the node runners for a
# private one, hosted on clued-train/staging-hosted (the train beat's "no node runner online" ref). place itself runs
# on exactly SINGLE_POOL_PLACE_RUNS_ON (PLAN-s6v3-ding-followup-20261130 第 2 条): the hosted slim machine for a public
# repository or that ref, the node Linux pool otherwise, so a private repository spends no hosted minute on it. The
# place job is also pinned by its bytes like the tables above; every other job of these files may take its runs-on from
# place and nothing else
# (exactly SINGLE_POOL_ROUTE, needs: place, if: place said run). No other workflow may route by expression. A file
# of the table that no longer has its place job fails.
SINGLE_POOL_SOURCE = "3ba39ac0"
SINGLE_POOL_PLACE_JOB = "place"
SINGLE_POOL_ROUTE = re.compile(r"^\$\{\{ fromJSON\(needs\.place\.outputs\.(?:linux|linux_docker|windows)\) \}\}$")
SINGLE_POOL_CONDITION = "needs.place.outputs.run == 'true'"
# Defect 216: each placed job is a matrix of shards; the required name is carried by <job>-verdict, which waits for place
# and that one job, runs whenever place said run, and takes the Linux route place chose.
SINGLE_POOL_VERDICT_CONDITION = "always() && needs.place.outputs.run == 'true'"
SINGLE_POOL_VERDICT_NEEDS = re.compile(r"^\[place, ([a-z0-9-]+)\]$")
SINGLE_POOL_PLACE_RUNS_ON = ("${{ (github.event.repository.visibility == 'public' || github.ref == "
                             "'refs/heads/clued-train/staging-hosted') && 'ubuntu-slim' || "
                             "fromJSON('[\"self-hosted\",\"Linux\",\"X64\",\"clued\",\"pool-general\",\"trust-internal\"]') }}")
SINGLE_POOL_PLACEMENT = {
    "clued-required-tests.yml": "8358c0eca08676aa1ec085c4513896762c886ef8055486f182348fe55b47ce3f",
    "clued-required-tests-windows.yml": "5bf601a17c36d5e0d4914567d25a1db727fa4ba52fbf1e6d913a4ba199b508c3",
}

# Exact local Source-candidate successors only. The original 42 debt rows,
# six Owner jobs and their historical hashes above remain byte-for-byte intact.
# Matching both the entire workflow and exact predecessor map never activates
# execution; unknown changes still use and fail the original pinned map.
EXACT_SOURCE_CANDIDATE_SUCCESSORS = {'gitleaks.yml': {'kind': 'owner',
                  'source_commit': 'c8c146b4067a32a0ed3a1a6be04dda52a59dd4db',
                  'workflow_sha256': '116e6b201e30251b0f702ff4416dcfd015d2b311cbd2f000cdcd3e81e6d29966',
                  'predecessor': {'control_sha256': 'f5b93595feb30ef1f9bf436fce82a08e07e0559ea706bc6af60f26c01483f301',
                                  'jobs': {'admission-gate': '52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2',
                                           'gitleaks-trusted-self-hosted': 'b8dac89af1f63b0528c7b2209e071e4f88919f82fb33562591eaf6b50c0186ea'}},
                  'successor': {'control_sha256': 'f5b93595feb30ef1f9bf436fce82a08e07e0559ea706bc6af60f26c01483f301',
                                'jobs': {'admission-gate': '52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2',
                                         'gitleaks-trusted-self-hosted': 'ae8cea670f38536ff6f5ef5b5be17cd990b49702a0e18f00fae36b9d3598285a'}}},
 # Task 788c2598：协议 v2 的 execute 只接收 main 首次 push 或 Owner 首次手动派发（was 585a0c85… / ac99c44e…）。
 'clued-merge-executor.yml': {'kind': 'legacy',
                              'source_commit': '54ceda3566e7c0634c29d5ae8fd486184e953780',
                              'workflow_sha256': '2e5b98789514fd58e3697e1b47e574d45f454dad984555fee4c5884e28f99759',
                              'predecessor': {'control_sha256': 'ef6ffaeae06adbf1447fe0a74ec7e1673fc23086cdeee48cc8190a3bc9c23448',
                                              'jobs': {'execute': 'ac99c44e211fb38f6843ea3d1fa345721843dcb34cfecfd1d3c3a709ba0988d8'}},
                              'successor': {'control_sha256': 'ef6ffaeae06adbf1447fe0a74ec7e1673fc23086cdeee48cc8190a3bc9c23448',
                                            'jobs': {'execute': '11892263ce6cea80b2f0a276e8b1c90d912668ed7a221056bd3cdb980c55216b'}}},
 # Task 788c2598：协议 v2 的 report 只接收 main 首次 PR 完成事件或 Owner 首次手动派发（was f8ae06eb… / 9c7974ec… / 13d032ed…）。
 'clued-merge-slot-ci.yml': {'kind': 'legacy',
                             'source_commit': '54ceda3566e7c0634c29d5ae8fd486184e953780',
                             'workflow_sha256': '9bd7d356f834736141f3978d1059775b946eaedc680cd814349f348d38f58376',
                             'predecessor': {'control_sha256': '500da29fb3c1fbe9df2be795e84f92908249a8ee057bef709e17e5aa7c5e341f',
                                             'jobs': {'report': '13d032eddeef15d56c9b98d7e74cc09325e6b40fbbe190820bd9aa86a2f41089'}},
                             'successor': {'control_sha256': '6002ab6e9058f16a2a216be0f10076e2f0c740e8817478d7454f322ae9345a0c',
                                            'jobs': {'report': '4c829014acf6eb4d0e7f829d37e630036e07869cc68f2122f7ce58191e60f0ca'}}},
 # Task 788c2598：从 d7da5f592 接续。兼容回放是 release 作业内的一步。
 # Task 2ca37bb4：回放移到发布预检运行的迁移读取前并落表，确认不再回放、不再延长时限。
 # Task 7ed7aa16：main 上的自动迁移以 workflow_call 调 migrate，同 md5 已应用即跳过，SQL 失败留判停记录
 # （was 359628b3… / 2726af89… / 4437d3fb…）。返修（PLAN-migrate-on-merge-addendum-20261201 §2.1）：放行条件只留
 # Owner 的 workflow_dispatch 与 push 调用的 migrate，判停只认两个正面前缀，并发组挪到 release 作业级
 # （was c3e4d7fb… / beb096e9… / 9014b376…）。PLAN-migrate-assert-halt-20261201 §2.1：ASSERT 失败与延迟约束
 # 失败同样判停（was 38f02eb5… / 控制段不变 / 92a8235d…）。PLAN-migrate-env-secret-20261201 §2：调用方按同名多传两枚
 # 环境凭据，被调方 workflow_call 声明三枚（was 607f24f1… / efd5a834… / release 作业不变）。
 'clued-cloud-production-release.yml': {'kind': 'legacy',
                                       'predecessor_commit': 'd7da5f5926f8720d1c2675c7224f417a1da359c2',
                                       'workflow_sha256': '2911f204561e2a8fe703428524da5e4592ecd5f661dc2f6d366a82fdbcdaf69d',
                                       'predecessor': {'control_sha256': '5fe5907c67e557a5ffdae9ffc7b3da3b724e015ae11b5945a1cb5564d932e58f',
                                                       'jobs': {'release': 'a595f8ca810d915fd2921a6ba43d277f51da0e65b9def36679c0dea3ca120626'}},
                                       'successor': {'control_sha256': '96526ee26337b9971b707dab9fb0c5f0210806820b71bcbd5ae944e4e3c9f609',
                                                     'jobs': {'release': '57ffb1d8998a6311edbdf7a78fe104fa8efa5ae10485bf69586ab8b3548a9073'}}}}

# The preceding clued-merge-slot-ci.yml pin recorded the home-linux-01 retirement
# (Owner Decision 2907d858). That change removed the one "Clued handover hook
# qualification / home-linux-01" workflow_run signal from workflow 670c8e3b...
# (control efbfbb17...), keeping the report job at 13d032ed....

# Owner Decision bc6fdad1: GitHub treats every check run that carries a
# required check's name as that required check, whatever its integration, so a
# failing hosted run blocks the merge although the ruleset pins App 5368905. No
# Owner-decision hosted executor may carry one of these names, in any branch of
# a dynamic name expression; a job without a name is checked by its job ID.
REQUIRED_CHECK_NAMES = frozenset({
    "gitleaks", "trivy", "kooyumi-work-admission", "kooyumi-admission-verified",
    "kooyumi-merge-slot", "contract-placement",
})

# These existing heartbeat arrays contain literal self-hosted/trust-internal
# labels, plus one matrix selector. They cannot fall back to a hosted runner.
# No new dynamic selector or entire expression-based route is admitted.
EXISTING_SELF_HOSTED_MATRIX_ROUTES = {
    "clued-ci-runner-heartbeat.yml/windows-route": "[self-hosted, Windows, X64, clued, pool-general, trust-internal, cap-python312, \"${{ matrix.site_label }}\"]",
    "clued-ci-runner-heartbeat.yml/linux-route": "[self-hosted, Linux, X64, clued, pool-general, trust-internal, cap-docker-linux, runtime-wsl2, \"${{ matrix.route_label }}\"]"
}
STATE_CHANGE_RUNNER = (
    "$" + "{{ inputs.reason == 'state_change' && 'ubuntu-latest' || 'ubuntu-slim' }}"
)
HOSTED_LABEL = re.compile(r"^(?:ubuntu|windows|macos)-[A-Za-z0-9._-]+$", re.I)
LABEL = re.compile(r"^[A-Za-z0-9._-]+$")
JOB_KEY = re.compile(r"^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$")
FIELD_KEY = re.compile(r"^    ([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$")
ROOT_KEY = re.compile(r"^([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$")
SHA256 = re.compile(r"^[a-f0-9]{64}$")
HIDDEN_CHARACTER = re.compile(r"\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]")


def normalized_lf(text: str) -> str:
    """Only CRLF and terminal empty lines are normalized; content stays exact."""
    return text.replace("\r\n", "\n").rstrip("\n") + "\n"


def source_hash(text: str) -> str:
    return hashlib.sha256(normalized_lf(text).encode("utf-8")).hexdigest()


def split_workflow(text: str) -> tuple[str, dict[str, str], dict[str, str]]:
    """Fail-closed canonical subset, matching the repository admission reader.

    No parser dependency is installed in CI. Quoted/flow jobs, duplicate keys,
    aliases/merge keys, hidden line breaks and trailing root sections refuse
    instead of being classified with a permissive text search.
    """
    if HIDDEN_CHARACTER.search(text) or "\t" in text:
        raise ValueError("ambiguous workflow characters")
    lines = normalized_lf(text).split("\n")
    positions = [i for i, line in enumerate(lines) if re.match(r"^(?:['\"]?jobs['\"]?)\s*:", line)]
    if len(positions) != 1 or lines[positions[0]] != "jobs:":
        raise ValueError("jobs must be one bare block")
    start = positions[0]
    top: dict[str, str] = {}
    top_start: int | None = None
    top_name: str | None = None
    for i, line in enumerate(lines[:start]):
        if not line.strip() or line.lstrip().startswith("#") or line.startswith(" "):
            continue
        match = ROOT_KEY.fullmatch(line)
        if not match or match[1] in top:
            raise ValueError("ambiguous or duplicate workflow control")
        if top_name is not None:
            top[top_name] = "\n".join(lines[top_start:i])
        top_name, top_start = match[1], i
        top[top_name] = ""
    if top_name is not None:
        top[top_name] = "\n".join(lines[top_start:start])
    if "on" not in top:
        raise ValueError("workflow trigger missing")
    jobs: dict[str, str] = {}
    current: str | None = None
    block_start = start + 1
    for i in range(start + 1, len(lines)):
        line = lines[i]
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if re.match(r"^\s*<<\s*:", line):
            raise ValueError("YAML merge routes are not supported")
        match = JOB_KEY.fullmatch(line)
        if match:
            if match[1] in jobs:
                raise ValueError("duplicate job")
            if current is not None:
                jobs[current] = normalized_lf("\n".join(lines[block_start:i]))
            current, block_start = match[1], i
            jobs[current] = ""
        elif current is None or not line.startswith("    "):
            raise ValueError("ambiguous job or trailing workflow control")
    if current is None:
        raise ValueError("workflow has no jobs")
    jobs[current] = normalized_lf("\n".join(lines[block_start:]))
    return normalized_lf("\n".join(lines[:start])), jobs, top


def job_fields(block: str) -> dict[str, str]:
    lines = block.splitlines()
    fields: dict[str, str] = {}
    current: str | None = None
    for line in lines[1:]:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if line.startswith("    ") and not line.startswith("     "):
            match = FIELD_KEY.fullmatch(line)
            if not match or match[1] in fields:
                raise ValueError("ambiguous or duplicate job field")
            current = match[1]
            fields[current] = match[2] or ""
        elif current is not None:
            fields[current] += "\n" + line
        else:
            raise ValueError("job field missing")
    return fields


def strip_comment(text: str) -> str:
    quote: str | None = None
    for i, char in enumerate(text):
        if quote:
            if char == quote and (i == 0 or text[i - 1] != "\\"):
                quote = None
        elif char in "'\"":
            quote = char
        elif char == "#" and (i == 0 or text[i - 1].isspace()):
            return text[:i].strip()
    return text.strip()


def scalar(text: str) -> str:
    value = strip_comment(text)
    if len(value) >= 2 and value[0] in "'\"" and value[-1] == value[0]:
        return value[1:-1]
    return value


def concurrency_group(value: str) -> str:
    """The group of a concurrency value (the text after `concurrency:`): its scalar form or the one group key of its
    mapping. A block scalar, flow, anchor or a second group refuses instead of being guessed."""
    first, _, rest = value.partition("\n")
    rest_lines = [line for line in rest.split("\n") if line.strip() and not line.lstrip().startswith("#")]
    head = scalar(first)
    if head:
        if rest_lines or head[0] in "{[|>&*!":
            raise ValueError("ambiguous concurrency group")
        return head
    groups = [scalar(line.split(":", 1)[1]) for line in rest_lines if re.match(r"^\s+group:", line)]
    if len(groups) != 1 or not groups[0] or groups[0][0] in "{[|>&*!":
        raise ValueError("ambiguous concurrency group")
    return groups[0]


def shared_group_findings(exemptions: object) -> list[str]:
    if not isinstance(exemptions, dict):
        return ["invalid shared concurrency group exemption table"]
    findings = []
    names = [group.lower() for group in exemptions if isinstance(group, str)]
    if len(set(names)) != len(names):
        findings.append("invalid shared concurrency group exemption: two rows name one group (names are case-insensitive)")
    for group, entry in exemptions.items():
        if not isinstance(group, str) or not group.strip() or WORKFLOW_SCOPED_GROUP.search(group):
            findings.append("invalid shared concurrency group exemption: the group must be a literal name")
        if (not isinstance(entry, dict) or set(entry) != {"workflows", "note"}
                or not isinstance(entry["note"], str) or not entry["note"].strip()):
            findings.append("invalid shared concurrency group exemption: exactly workflows and a note")
            continue
        files = entry["workflows"]
        if (not isinstance(files, (tuple, list)) or len(files) < 2 or len(set(files)) != len(files)
                or not all(isinstance(file, str) and WORKFLOW_FILE.fullmatch(file) for file in files)):
            findings.append("invalid shared concurrency group exemption: two or more distinct workflow files")
    return findings


def classify_route(filename: str, job_id: str, fields: dict[str, str]) -> tuple[str, list[str]]:
    value = fields.get("runs-on", "")
    if "uses" in fields or not value.strip():
        return "unknown", []
    route = "\n".join(strip_comment(line) for line in value.splitlines()).strip()
    if route == STATE_CHANGE_RUNNER:
        return "legacy-hosted-dynamic", []
    if "\n" not in route and HOSTED_LABEL.fullmatch(scalar(route)):
        return "hosted", []
    if route.startswith("[") and route.endswith("]") and "\n" not in route:
        labels = [scalar(part) for part in route[1:-1].split(",")]
    elif "\n" in value and not strip_comment(value.splitlines()[0]):
        labels = []
        for line in value.splitlines()[1:]:
            cleaned = strip_comment(line)
            if cleaned:
                match = re.fullmatch(r"-\s+(.+)", cleaned)
                if not match:
                    return "unknown", []
                labels.append(scalar(match[1]))
    elif scalar(route) == "self-hosted":
        labels = ["self-hosted"]
    else:
        return "unknown", []
    if "self-hosted" not in labels or any(HOSTED_LABEL.fullmatch(label) for label in labels):
        return "unknown", labels
    if not all(LABEL.fullmatch(label) for label in labels):
        if EXISTING_SELF_HOSTED_MATRIX_ROUTES.get(filename + "/" + job_id) != route:
            return "unknown", labels
    return "self-hosted", labels


def job_check_names(job_id: str, fields: dict[str, str]) -> set[str]:
    """Every name a job's check run can carry: each quoted branch of a dynamic name."""
    if "name" not in fields:
        return {job_id}
    raw = " ".join(strip_comment(line) for line in fields["name"].splitlines()).strip()
    if "${{" in raw:
        return set(re.findall(r"'([^']*)'", raw))
    return {scalar(raw)}


def baseline_findings(baseline: object) -> list[str]:
    if not isinstance(baseline, dict):
        return ["legacy debt baseline is not a mapping"]
    findings = []
    for file, entry in baseline.items():
        if not isinstance(file, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+\.ya?ml", file):
            findings.append("invalid legacy debt workflow identity")
        if not isinstance(entry, dict) or set(entry) != {"control_sha256", "jobs"}:
            findings.append("invalid legacy debt entry schema")
            continue
        if not isinstance(entry["control_sha256"], str) or not SHA256.fullmatch(entry["control_sha256"]):
            findings.append("invalid legacy control hash")
        jobs = entry["jobs"]
        if not isinstance(jobs, dict) or not jobs:
            findings.append("empty legacy workflow entry must be deleted")
            continue
        for job, digest in jobs.items():
            if not isinstance(job, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", job):
                findings.append("invalid legacy job identity")
            if not isinstance(digest, str) or not SHA256.fullmatch(digest):
                findings.append("invalid legacy job hash")
    return findings


def owner_decision_findings(exceptions: object, baseline: dict) -> list[str]:
    """Same exact schema as the debt baseline; never both debt and exception."""
    if not isinstance(exceptions, dict):
        return ["Owner-decision hosted exception is not a mapping"]
    findings = []
    for file, entry in exceptions.items():
        if not isinstance(file, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+\.ya?ml", file):
            findings.append("invalid Owner-decision hosted workflow identity")
        if not isinstance(entry, dict) or set(entry) != {"control_sha256", "jobs"}:
            findings.append("invalid Owner-decision hosted entry schema")
            continue
        if not isinstance(entry["control_sha256"], str) or not SHA256.fullmatch(entry["control_sha256"]):
            findings.append("invalid Owner-decision hosted control hash")
        jobs = entry["jobs"]
        if not isinstance(jobs, dict) or not jobs:
            findings.append("empty Owner-decision hosted workflow entry must be deleted")
            continue
        for job, digest in jobs.items():
            if not isinstance(job, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", job):
                findings.append("invalid Owner-decision hosted job identity")
            if not isinstance(digest, str) or not SHA256.fullmatch(digest):
                findings.append("invalid Owner-decision hosted job hash")
            legacy = baseline.get(file) if isinstance(file, str) else None
            if isinstance(legacy, dict) and isinstance(legacy.get("jobs"), dict) and job in legacy["jobs"]:
                findings.append("a job is either legacy debt or Owner-decision hosted, never both")
    return findings


def local_call_findings(local_calls: object) -> list[str]:
    if not isinstance(local_calls, dict):
        return ["invalid local call table: not a mapping"]
    findings = []
    for file, entry in local_calls.items():
        if not isinstance(file, str) or not WORKFLOW_FILE.fullmatch(file):
            findings.append("invalid local call workflow identity")
        if not isinstance(entry, dict) or set(entry) != {"control_sha256", "jobs", "calls"}:
            findings.append("invalid local call entry schema")
            continue
        if not isinstance(entry["control_sha256"], str) or not SHA256.fullmatch(entry["control_sha256"]):
            findings.append("invalid local call control hash")
        jobs, calls = entry["jobs"], entry["calls"]
        if not isinstance(jobs, dict) or not jobs or not isinstance(calls, dict) or set(calls) != set(jobs):
            findings.append("invalid local call jobs: each registered job names its one target")
            continue
        for job, digest in jobs.items():
            if not isinstance(job, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", job):
                findings.append("invalid local call job identity")
            if not isinstance(digest, str) or not SHA256.fullmatch(digest):
                findings.append("invalid local call job hash")
        for target in calls.values():
            if not isinstance(target, str) or not LOCAL_CALL_TARGET.fullmatch(target):
                findings.append("invalid local call target: only a workflow file of this repository")
    return findings


def evaluate_workflows(texts: dict[str, str], baseline: object = None,
                       owner_hosted: object = None, scaffold: object = None,
                       shared_groups: object = None, long_term: object = None,
                       local_calls: object = None) -> dict[str, object]:
    scaffold = HOSTED_SCAFFOLD_JOBS if scaffold is None else scaffold
    long_term = LONG_TERM_HOSTED_JOBS if long_term is None else long_term
    local_calls = LOCAL_CALL_JOBS if local_calls is None else local_calls
    shared_groups = SHARED_CONCURRENCY_GROUPS if shared_groups is None else shared_groups
    baseline = LEGACY_HOSTED_DEBT if baseline is None else baseline
    owner_hosted = OWNER_DECISION_HOSTED_JOBS if owner_hosted is None else owner_hosted
    violations: list[dict[str, str]] = []
    records = []
    def reject(file: str, reason: str, job: str | None = None) -> None:
        violations.append({"workflow": file, **({"job": job} if job else {}), "reason": reason})
    errors = baseline_findings(baseline)
    for error in errors:
        reject("<embedded-baseline>", error)
    if errors:
        baseline = {}
    owner_errors = owner_decision_findings(owner_hosted, baseline)
    for error in owner_errors:
        reject("<embedded-owner-decision>", error)
    if owner_errors:
        owner_hosted = {}
    scaffold_errors = [error.replace("Owner-decision hosted", "hosted scaffold")
                       for error in owner_decision_findings(scaffold, baseline)]
    for file, entry in (scaffold.items() if isinstance(scaffold, dict) else []):
        if file in owner_hosted:
            scaffold_errors.append("a workflow is either Owner-decision hosted or hosted scaffold, never both")
    for error in scaffold_errors:
        reject("<embedded-hosted-scaffold>", error)
    if scaffold_errors:
        scaffold = {}
    long_term_errors = [error.replace("Owner-decision hosted", "long-term hosted")
                        for error in owner_decision_findings(long_term, baseline)]
    for file in (long_term if isinstance(long_term, dict) else {}):
        if file in owner_hosted or file in scaffold:
            long_term_errors.append("a workflow is either long-term hosted, Owner-decision hosted or hosted scaffold, never both")
    for error in long_term_errors:
        reject("<embedded-long-term-hosted>", error)
    if long_term_errors:
        long_term = {}
    shared_errors = shared_group_findings(shared_groups)
    for error in shared_errors:
        reject("<embedded-shared-concurrency>", error)
    if shared_errors:
        shared_groups = {}
    call_errors = local_call_findings(local_calls)
    for error in call_errors:
        reject("<embedded-local-call>", error)
    if call_errors:
        local_calls = {}
    # GitHub compares concurrency group names case-insensitively: G1 and g1 are one group.
    exempt_groups = {group.lower(): entry for group, entry in shared_groups.items()}
    files_by_group: dict[str, set[str]] = {}
    observed = set()
    observed_owner = set()
    observed_scaffold = set()
    observed_long_term = set()
    observed_calls = set()
    observed_place = set()
    for filename, text in sorted(texts.items()):
        try:
            control, jobs, top = split_workflow(text)
            fields = {job: job_fields(block) for job, block in jobs.items()}
        except ValueError as error:
            reject(filename, str(error))
            continue
        entry = baseline.get(filename)
        owner_entry = owner_hosted.get(filename)
        scaffold_entry = scaffold.get(filename)
        long_term_entry = long_term.get(filename)
        call_entry = local_calls.get(filename)
        successor = EXACT_SOURCE_CANDIDATE_SUCCESSORS.get(filename)
        if successor and source_hash(text) == successor["workflow_sha256"]:
            if successor["kind"] == "legacy" and entry == successor["predecessor"]:
                entry = successor["successor"]
            elif successor["kind"] == "owner" and owner_entry == successor["predecessor"]:
                owner_entry = successor["successor"]
        pr_triggered = bool(re.search(r"\bpull_request(?:_target)?\b", top["on"]))
        concurrency = top.get("concurrency", "")
        values = ([concurrency.split(":", 1)[1]] if concurrency else []) + [
            fields[job_id]["concurrency"] for job_id in jobs if "concurrency" in fields[job_id]]
        for value in values:
            try:
                group = concurrency_group(value)
            except ValueError as error:
                reject(filename, str(error))
                continue
            if not WORKFLOW_SCOPED_GROUP.search(group):
                files_by_group.setdefault(group.lower(), set()).add(filename)
        has_cancel = bool(re.search(r"(?m)^\s+cancel-in-progress\s*:", concurrency))
        routes = []
        for job_id, block in jobs.items():
            kind, labels = classify_route(filename, job_id, fields[job_id])
            place_hash = SINGLE_POOL_PLACEMENT.get(filename) if job_id == SINGLE_POOL_PLACE_JOB else None
            if place_hash:
                observed_place.add(filename)
                if "uses" in fields[job_id] or fields[job_id].get("runs-on", "").strip() != SINGLE_POOL_PLACE_RUNS_ON:
                    reject(filename, "Decision " + SINGLE_POOL_SOURCE + " place job must route by repository visibility "
                           "exactly as SINGLE_POOL_PLACE_RUNS_ON", job_id)
                else:
                    kind = "place"
                if source_hash(block) != place_hash:
                    reject(filename, "Decision " + SINGLE_POOL_SOURCE + " place job changed", job_id)
            elif (filename in SINGLE_POOL_PLACEMENT and kind == "unknown" and "uses" not in fields[job_id]
                    and SINGLE_POOL_ROUTE.fullmatch(fields[job_id].get("runs-on", "").strip())
                    and scalar(fields[job_id].get("needs", "")) == SINGLE_POOL_PLACE_JOB
                    and scalar(fields[job_id].get("if", "")) == SINGLE_POOL_CONDITION):
                kind = "placed"
            elif (filename in SINGLE_POOL_PLACEMENT and kind == "unknown" and "uses" not in fields[job_id]
                    and SINGLE_POOL_ROUTE.fullmatch(fields[job_id].get("runs-on", "").strip())
                    and scalar(fields[job_id].get("if", "")) == SINGLE_POOL_VERDICT_CONDITION
                    and (verdict := SINGLE_POOL_VERDICT_NEEDS.fullmatch(scalar(fields[job_id].get("needs", ""))))
                    and job_id == verdict[1] + "-verdict" and verdict[1] in fields):
                kind = "placed-verdict"
            legacy_hash = entry["jobs"].get(job_id) if entry else None
            if legacy_hash:
                observed.add((filename, job_id))
                if kind == "self-hosted":
                    reject(filename, "migrated hosted debt entry must be deleted; it cannot authorize restoration", job_id)
                else:
                    if source_hash(control) != entry["control_sha256"]:
                        reject(filename, "legacy hosted workflow controls changed", job_id)
                    if source_hash(block) != legacy_hash:
                        reject(filename, "legacy hosted job changed", job_id)
            owner_hash = owner_entry["jobs"].get(job_id) if owner_entry else None
            if owner_hash:
                observed_owner.add((filename, job_id))
                if kind != "hosted":
                    reject(filename, "Owner Decision " + OWNER_DECISION_HOSTED_SOURCE +
                           " hosted exception must be deleted once its job leaves the literal hosted route", job_id)
                else:
                    if source_hash(control) != owner_entry["control_sha256"]:
                        reject(filename, "Owner-decision hosted workflow controls changed", job_id)
                    if source_hash(block) != owner_hash:
                        reject(filename, "Owner-decision hosted job changed", job_id)
                    if job_check_names(job_id, fields[job_id]) & REQUIRED_CHECK_NAMES:
                        reject(filename, "Owner-decision hosted executor carries a required check name "
                               "(Owner Decision bc6fdad1)", job_id)
            scaffold_hash = scaffold_entry["jobs"].get(job_id) if scaffold_entry else None
            if scaffold_hash:
                observed_scaffold.add((filename, job_id))
                if kind != "hosted":
                    reject(filename, "Owner Decision " + HOSTED_SCAFFOLD_SOURCE +
                           " hosted scaffold entry must be deleted once its job leaves the literal hosted route", job_id)
                else:
                    if source_hash(control) != scaffold_entry["control_sha256"]:
                        reject(filename, "hosted scaffold workflow controls changed", job_id)
                    if source_hash(block) != scaffold_hash:
                        reject(filename, "hosted scaffold job changed", job_id)
                    names = job_check_names(job_id, fields[job_id])
                    if not names or any(not name.startswith(HOSTED_SCAFFOLD_PREFIX) for name in names):
                        reject(filename, "hosted scaffold job must carry a " + HOSTED_SCAFFOLD_PREFIX +
                               " check name only (Owner Decision " + HOSTED_SCAFFOLD_SOURCE + ")", job_id)
            long_term_hash =long_term_entry["jobs"].get(job_id) if long_term_entry else None
            if long_term_hash:
                observed_long_term.add((filename, job_id))
                runner = LONG_TERM_HOSTED_JOB_RUNNERS.get((filename, job_id))
                if runner is None:
                    runner = LONG_TERM_HOSTED_RUNNERS.get(filename, LONG_TERM_HOSTED_RUNNER)
                if kind != "hosted" or scalar(fields[job_id].get("runs-on", "")) != runner:
                    reject(filename, "long-term hosted job must run on " + runner +
                           " (Owner Decision " + LONG_TERM_HOSTED_SOURCE + ")", job_id)
                if source_hash(control) != long_term_entry["control_sha256"]:
                    reject(filename, "long-term hosted workflow controls changed", job_id)
                if source_hash(block) != long_term_hash:
                    reject(filename, "long-term hosted job changed", job_id)
            call_hash = call_entry["jobs"].get(job_id) if call_entry else None
            if call_hash:
                observed_calls.add((filename, job_id))
                if "uses" not in fields[job_id] or "runs-on" in fields[job_id]:
                    reject(filename, "Task " + LOCAL_CALL_SOURCE + " local call entry must be deleted once its job "
                           "no longer only calls a workflow", job_id)
                else:
                    kind = "local-call"
                    if source_hash(control) != call_entry["control_sha256"]:
                        reject(filename, "local call workflow controls changed", job_id)
                    if source_hash(block) != call_hash:
                        reject(filename, "local call job changed", job_id)
                    target = call_entry["calls"][job_id]
                    if scalar(fields[job_id]["uses"]) != target or LOCAL_CALL_TARGET.fullmatch(target)[1] not in texts:
                        reject(filename, "local call target is not the job's own workflow file in this tree", job_id)
            if kind == "unknown":
                reject(filename, "unknown, dynamic, reusable or mixed runner route is prohibited", job_id)
            elif kind in {"placed", "placed-verdict", "place", "local-call"}:
                pass
            elif kind != "self-hosted":
                if not legacy_hash and not owner_hash and not scaffold_hash and not place_hash and not long_term_hash:
                    reject(filename, "new GitHub-hosted execution is prohibited; use literal self-hosted routing", job_id)
            else:
                if "trust-internal" not in labels:
                    reject(filename, "self-hosted job is missing literal trust-internal capability boundary", job_id)
                if pr_triggered and filename not in CONCURRENCY_EXEMPTIONS:
                    if not concurrency:
                        reject(filename, "PR-triggered self-hosted workflow is missing top-level concurrency", job_id)
                    elif not has_cancel:
                        reject(filename, "PR-triggered self-hosted workflow is missing cancel-in-progress", job_id)
            routes.append({"job": job_id, "kind": kind, "runs_on": fields[job_id].get("runs-on"),
                           "job_sha256": source_hash(block), "legacy_migration_debt": bool(legacy_hash),
                           "owner_decision_hosted": bool(owner_hash), "hosted_scaffold": bool(scaffold_hash),
                           "long_term_hosted": bool(long_term_hash), "local_call": kind == "local-call"})
        records.append({
            "workflow": filename, "jobs": routes, "control_sha256": source_hash(control),
            "runs_on": [row["runs_on"] for row in routes],
            "hosted": any(row["kind"] in {"hosted", "legacy-hosted-dynamic"} for row in routes),
            "self_hosted": any(row["kind"] == "self-hosted" for row in routes),
            "placed": any(row["kind"] == "placed" for row in routes),
            "historical_hosted_only_note": HOSTED_ONLY_ALLOWLIST.get(filename),
            "hosted_only_allowlisted": False,
            "pr_triggered": pr_triggered, "has_concurrency": bool(concurrency),
            "has_cancel_in_progress": has_cancel,
            "concurrency_exempt": filename in CONCURRENCY_EXEMPTIONS,
        })
    for filename, entry in baseline.items():
        for job_id in entry["jobs"]:
            if (filename, job_id) not in observed:
                reject(filename, "removed hosted debt entry must be deleted; stale permits are prohibited", job_id)
    for filename, entry in owner_hosted.items():
        for job_id in entry["jobs"]:
            if (filename, job_id) not in observed_owner:
                reject(filename, "removed Owner-decision hosted job must be deleted; stale permits are prohibited", job_id)
    for filename, entry in scaffold.items():
        for job_id in entry["jobs"]:
            if (filename, job_id) not in observed_scaffold:
                reject(filename, "removed hosted scaffold job must be deleted; stale permits are prohibited", job_id)
    for filename, entry in long_term.items():
        for job_id in entry["jobs"]:
            if (filename, job_id) not in observed_long_term:
                reject(filename, "removed long-term hosted job must be deleted; stale permits are prohibited", job_id)
    for filename, entry in local_calls.items():
        for job_id in entry["jobs"]:
            if (filename, job_id) not in observed_calls:
                reject(filename, "removed local call job must be deleted; stale permits are prohibited", job_id)
    for filename in SINGLE_POOL_PLACEMENT:
        # A pinned file without its place job: its other jobs must not keep routing by place's outputs.
        if filename in texts and filename not in observed_place:
            reject(filename, "removed Decision " + SINGLE_POOL_SOURCE + " place job must be deleted; stale permits are prohibited",
                   SINGLE_POOL_PLACE_JOB)
    for group, files in sorted(files_by_group.items()):
        if len(files) > 1 and group not in exempt_groups:
            for filename in sorted(files):
                reject(filename, f"literal concurrency group {group!r} is shared by {', '.join(sorted(files))}; "
                                 "a literal group belongs to one workflow file (task 2fb32dc7)")
    for group, entry in sorted(exempt_groups.items()):
        listed, actual = set(entry["workflows"]), files_by_group.get(group, set())
        if actual != listed:
            reject("<embedded-shared-concurrency>",
                   f"shared concurrency group exemption {group!r} lists {', '.join(sorted(listed))} but the workflows "
                   f"using it are {', '.join(sorted(actual)) or 'none'}; change the row with the files")
    return {"schema": "clued.ci-runner-budget-policy/v3", "status": "FAIL" if violations else "PASS",
            "policy": "self-hosted-only-new-execution; exact legacy debt must shrink on migration; "
                      "exact Owner Decision " + OWNER_DECISION_HOSTED_SOURCE + " hosted executor jobs",
            "legacy_debt_source": LEGACY_HOSTED_DEBT_SOURCE,
            "legacy_debt_jobs": sum(len(entry["jobs"]) for entry in baseline.values()),
            "owner_decision_hosted_source": OWNER_DECISION_HOSTED_SOURCE,
            "owner_decision_hosted_jobs": sum(len(entry["jobs"]) for entry in owner_hosted.values()),
            "hosted_scaffold_source": HOSTED_SCAFFOLD_SOURCE,
            "hosted_scaffold_jobs": sum(len(entry["jobs"]) for entry in scaffold.values()),
            "long_term_hosted_source": LONG_TERM_HOSTED_SOURCE,
            "long_term_hosted_jobs": sum(len(entry["jobs"]) for entry in long_term.values()),
            "single_pool_source": SINGLE_POOL_SOURCE,
            "single_pool_place_jobs": len(SINGLE_POOL_PLACEMENT),
            "historical_hosted_only_notes": HOSTED_ONLY_ALLOWLIST,
            "concurrency_exemptions": CONCURRENCY_EXEMPTIONS,
            "shared_concurrency_groups": shared_groups,
            "workflows": records, "violations": violations}


def main() -> int:
    texts = {path.name: path.read_text(encoding="utf-8")
             for path in sorted([*WORKFLOW_DIR.glob("*.yml"), *WORKFLOW_DIR.glob("*.yaml")])}
    if not texts:
        print(json.dumps({"schema": "clued.ci-runner-budget-policy/v3", "status": "FAIL",
                          "violations": [{"workflow": "<directory>", "reason": "workflow directory is empty"}]}))
        return 1
    report = evaluate_workflows(texts)
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
