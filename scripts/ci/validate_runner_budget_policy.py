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

# 方案甲 (PLAN-9ed84866-release-pins-20261214): a registered workflow's hash pins live only in the publisher source
# registry (re-pinned by scripts/ci/whimwren-publisher-source-pins.mjs --write). This validator is a pure consumer: it
# reads the registry's final source at runtime — a byte-identity gate, then control/job hashes derived from the
# registered source_yaml — and holds no hardcoded hashes for those files. The constant is a module attribute so the
# tests can point it at a fixture registry.
PUBLISHER_SOURCE_REGISTRY = Path(__file__).with_name("whimwren-production-publisher-sources.json")
PUBLISHER_SOURCE_REPIN_COMMAND = "node scripts/ci/whimwren-publisher-source-pins.mjs --write"


def publisher_sources() -> dict[str, dict] | None:
    """The final registered source of every workflow of the publisher registry, keyed by bare file name.
    None when the registry is unreadable or malformed: the caller fails closed."""
    try:
        registry = json.loads(PUBLISHER_SOURCE_REGISTRY.read_text(encoding="utf-8"))
        workflows = registry["workflows"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(workflows, dict):
        return None
    sources: dict[str, dict] = {}
    for key, entry in workflows.items():
        if not isinstance(key, str) or not isinstance(entry, dict):
            return None
        registered = entry.get("sources")
        if not isinstance(registered, list) or not registered or not isinstance(registered[-1], dict):
            return None
        sources[key.rsplit("/", 1)[-1]] = registered[-1]
    return sources

HOSTED_ONLY_ALLOWLIST = {
    "whimwren-currentness-post-deploy-attestation.yml": (
        "Owner-triggered post-deploy verification uses a clean Ubuntu worker with the ICU runtime and an isolated production database secret."
    ),
    "whimwren-cloud-production-release.yml": (
        "Owner-dispatched production release uses a clean Ubuntu worker with ICU and isolated database and Cloudflare deployment credentials; it does not run on pull requests."
    ),
    "whimwren-storage-executor-window.yml": (
        "Owner-dispatched Storage executor gate (on until closed, a five-minute window, or close) uses a clean Ubuntu worker with the isolated Cloudflare deployment credential; it does not run on pull requests or check out code."
    ),
    "whimwren-storage-read-config.yml": (
        "Owner-dispatched Storage read key provisioning and read-flag switch uses a clean Ubuntu worker with the isolated Cloudflare deployment credential; it does not run on pull requests or check out code."
    ),
    "whimwren-integration-runtime-config.yml": (
        "Owner-dispatched Integration Runtime flag switch (enable after a read-only check of the production grants, or disable) uses a clean Ubuntu worker with the isolated Cloudflare deployment credential and attestation database URL; it does not run on pull requests or check out code."
    ),
    "whimwren-information-flow-prod-e2e.yml": (
        "Owner-dispatched production E2E reaches the public Worker with a dedicated test account; it holds no database or deployment credential and does not run on pull requests."
    ),
    "whimwren-ci-health.yml": (
        "The lightweight monitor must remain independent of the self-hosted pool so it can detect complete Windows/Linux capability-pool loss."
    ),
    "whimwren-work-admission.yml": (
        "Work Claim Admission L0a: an unfiltered required check that makes one Clued call per pull request and must not wait on self-hosted capacity; it runs base-branch code only (pull_request_target), installs no application dependencies and executes no PR code."
    ),
    "contract-placement.yml": (
        "Owner Decision 6a66d2fd: unfiltered required placement and actual public-bootstrap budget check on ubuntu-latest; no secrets or application dependency tree, no self-hosted PR execution, five-minute timeout."
    ),
    "whimwren-ci-usage-report.yml": (
        "Merge Admission §12.1 CI usage measurement: a daily and hand-dispatched read-only report under a 2,000-request budget with the measurement-only read-only App's installation token (200 with the GITHUB_TOKEN fallback; Owner Decision 00b71629), its ID and key only from the main-only clued-admission environment; default-branch code only, no application dependency install, no pull request trigger, and it must not take the self-hosted capacity it measures."
    ),
    "whimwren-release-tags.yml": (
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
# Whimwren 改名 B4（PR-2）：十个门控工作流换成 PR-1 预登记的终版字节，其余工作流改 clued-pycache / clued-wrangler-logs、
# 去掉 WHIMWREN_ADMISSION_CLUED_TOKEN 回退、改指向改名后的 scripts/ci 文件；下面各表按新字节重钉（原值）：
#   design-refs.yml：control 0791693c…
#   information-flow-e2e.yml：control 43ad6f08…、e2e-untrusted-hosted 5e48d370…
#   model-program-m2-scoped-consumer.yml：untrusted-linux 55c967ce…
#   public-mcp-behavior.yml：control 9c2b51b1…、untrusted-hosted 09876805…
#   public-mcp-protocol.yml：control 5f688237…、untrusted-hosted 94bba35c…
#   whimwren-boarding.yml：control 94d753e4…、gitleaks 5812e3a7…、contract-placement 0fd22faa…、affected-part 104e671a…、affected-part-windows be7a44c4…、affected-tests 21932cf4…
#   whimwren-cloud-node22-install.yml：control 638cf26e…、untrusted-hosted 3440b73b…
#   whimwren-currentness-post-deploy-attestation.yml：verify-and-attest 392c810d…
#   whimwren-g4-database.yml：control f5cb3dda…、database-gate-untrusted-hosted fad2b820…
#   whimwren-information-flow-prod-e2e.yml：prod-e2e ced0bdc0…
#   whimwren-integration-runtime-config.yml：configure 60b1417f…
#   whimwren-release-tags.yml：tag 03992583…
#   whimwren-required-tests-windows.yml：place e81154ef…
#   whimwren-required-tests.yml：place 3ef46cbc…
#   whimwren-storage-executor-window.yml：open-window f3ff694c…、open 2d21c76d…、close 1177b691…
#   whimwren-storage-read-config.yml：configure f1cc06af…
#   whimwren-train-hosted.yml：control 1ec02d2c…、tick 8ccc9f11…
LEGACY_HOSTED_DEBT_SOURCE = "062543d943b65be1a88baed653f7999f25649668"
LEGACY_HOSTED_DEBT = {
    "active-doc-links.yml": {
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：paths 也列 apps/whimwren-cloud/**（was control 7634659b…；作业不变）。
        # Whimwren 改名 B7：paths 去掉 apps/clued-cloud 两行和重复的新名行（was control 5f5cf7ff…；作业不变）。
        "control_sha256": "73e62e6633fa8f2529ff2bda034e938721523bc806c7655fdb67554d77a3602a",
        "jobs": {
            "links-untrusted-hosted": "9243db8b4e05e66f46d25626efc278147b8fcaa78b3e268d4ea72f2f05dbd70d"
        }
    },
    "whimwren-capture-guard.yml": {
        # Whimwren rename B4-1: clued-capture-guard.yml -> whimwren-capture-guard.yml; control 4e843871… -> 1c52c572….
        # Whimwren rename B7 follow-up: the path filter names tests/test_whimwren_{capture,work_claim}_guard.py
        # (were test_clued_*); control 1c52c572… -> e6439a72….
        "control_sha256": "e6439a72dc1e2d96b6af7063e69437b939d65a55a43d305299d5e714bb50348f",
        "jobs": {
            # Whimwren rename B7 step 2: job names clued-capture-guard* -> whimwren-capture-guard* (was 657a3847…).
            # Whimwren rename B7 follow-up: the unittest step runs tests.test_whimwren_* (was f5bf88ef…).
            "untrusted-hosted": "84ab74d45954718df566073d2132b13b0a077e3309eb7f70af37fca6281967ce"
        }
    },
    "whimwren-ci-health.yml": {
        # Whimwren rename B4-1: clued-ci-health.yml -> whimwren-ci-health.yml; control dc029a09… -> fd6d0797….
        # Whimwren rename B4-2: the analysis-mode variable reads vars.WHIMWREN_CI_HEALTH_ANALYSIS_MODE (was
        # vars.CLUED_CI_HEALTH_ANALYSIS_MODE). The control digest is unchanged (still dc029a09…); it is the job
        # deterministic-health-check whose fingerprint changed (job was 3021fc04…).
        # Whimwren rename, CI-health transport step 1: the job's temporary report and analysis files are
        # $RUNNER_TEMP/whimwren-ci-health.json / whimwren-ci-health-analysis.md (were clued-ci-health*;
        # job was 4d520541…). Triggers, permissions and the control digest are unchanged.
        "control_sha256": "fd6d0797ec00507991b53e5c0825356566f8d3400495da42d0c2090707f09854",
        "jobs": {
            "deterministic-health-check": "4318740bfef0f69d2a9250967df33274438f3065efc2f341b865ba15d0f56eda"
        }
    },
    "whimwren-ci-usage-report.yml": {
        # Whimwren rename B4-1: clued-ci-usage-report.yml -> whimwren-ci-usage-report.yml; control dc9dc527… -> 23656855….
        # Task f44b11aa: the operation input and the R9 steps are gone; narrowing only (was ed91c4fd… / 6ac8b9c3…).
        # Whimwren rename B4-2: environment whimwren-admission and secrets WHIMWREN_MEASURE_APP_ID / _KEY (was clued-admission /
        # CLUED_MEASURE_APP_ID / _KEY; was 65fbc398…). Controls unchanged.
        "control_sha256": "1f4c11c9b6091de7dc644b9902c99c32198eb81d48eb78c209d4ee23df97ca07",
        "jobs": {
            # Whimwren rename B7 step 2: job name clued-ci-usage-report -> whimwren-ci-usage-report (was b145a12b…).
            "report": "d79dc8e6d11c8f0403baabc834e3465c21afcefaabcd299331dca1e0944e44f7"
        }
    },
    "whimwren-cloud-node22-install.yml": {
        # Whimwren 改名 B7：作业发出的检查名 clued-cloud-node22-install* 改 whimwren-cloud-node22-install*（was untrusted-hosted 66588db0…；control 不变）。
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：paths 也列 apps/whimwren-cloud/**，作业先定 CLOUD_APP 再按它进应用目录（was control aceb3a75…、untrusted-hosted f9c084c8…）。
        # Whimwren rename B4-1: clued-cloud-node22-install.yml -> whimwren-cloud-node22-install.yml; control 020729ae… -> aceb3a75….
        "control_sha256": "e791dce25990efe21a78f0fc6dd8830a73c5922b14555ece38113fbec4344038",
        "jobs": {
            "untrusted-hosted": "c5a4a44d06eb5eff77655ed1993f7b6707e4be05cdfb55b32e0f9cbf6ec11a8f"
        }
    },
    "whimwren-currentness-post-deploy-attestation.yml": {
        "control_sha256": "6b6a8410fa42d5a6dea0d53564fc412df8ff592c8f43fb06407b27b1dc0d6ffb",
        "jobs": {
            "verify-and-attest": "ca675a581bf820d12c632a8fb8fcbcf5090183798276ed2e9d7261e87c0b4cd3"
        }
    },
    "whimwren-g4-database.yml": {
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：paths 也列 apps/whimwren-cloud/**，作业先定 CLOUD_APP 再按它进应用目录（was control 4d42d815…、database-gate-untrusted-hosted d48b7510…）。
        # Whimwren rename B4-1: clued-g4-database.yml -> clued-g4-database.yml; control 87a8650c… -> dd3e14eb… (paths name the renamed release workflow; the file itself is renamed in B7).
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-g4-database（was control ccf1a9dc…；作业字节不变）。
        # Whimwren 改名 B7（G4 docker 前缀）：并发组 clued-g4-database-… 改成 whimwren-g4-database-…（was control 1d825624…），
        # 触发、权限不变。
        "control_sha256": "f8cc998f69f0467ba9af61d37573e4b2092f1d0a43931f2343ad024999a8e543",
        "jobs": {
            # Same exact image pin and coverage test: inspect both caches before
            # network pulls. No trigger, permission, timeout or runner expansion.
            # Task eb3152a9: this branch's Node upgrade changed the job's bytes; the digest below is
            # the new block hash (source_hash of the job block), controls and job count unchanged.
            # Whimwren 改名 B7（G4 docker 前缀）：作业变量 CLUED_G4_* 改成 WHIMWREN_G4_*、项目名前缀 clued-g4- 改成 whimwren-g4-、
            # 诊断文件 clued-g4-fresh-….json 改成 whimwren-g4-fresh-….json，别的不变（was 437c4996…）。
            # Whimwren 改名 B8：db lint 的私有模式名换成 whimwren_private，别的不变（was 981eade0…）。
            "database-gate-untrusted-hosted": "702a44132f14c27b4c6444da4fca85964bd6e95ae91bffb37da4c6abbe446c62"
        }
    },
    "whimwren-information-flow-prod-e2e.yml": {
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：作业先定 CLOUD_APP 再按它进应用目录、取证据文件；控制段不变（was prod-e2e 4eda9500…）。
        # Whimwren rename B4-1: clued-information-flow-prod-e2e.yml -> whimwren-information-flow-prod-e2e.yml; control 96fc9ec7… -> 2c448b5c….
        # Whimwren rename B4-2: repository secrets WHIMWREN_E2E_EMAIL / WHIMWREN_E2E_PASSWORD (was CLUED_E2E_EMAIL /
        # CLUED_E2E_PASSWORD; was 2fa9c38c…); controls unchanged.
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-information-flow-prod-e2e（was control 2c448b5c…；作业字节不变）。
        "control_sha256": "f6f03b3f55d0d33457118955ed908afb1da99cef7d528996de91012173ab12d5",
        "jobs": {
            # Whimwren 改名 B7：证据工件名改成 whimwren-information-flow-prod-e2e-…（was prod-e2e efe781fa…）。
            "prod-e2e": "c05e8b8d30ec46725bafb31a5631951d34d80351f41906913066314f2cc82bd4"
        }
    },
    "whimwren-integration-runtime-config.yml": {
        # Whimwren rename B4-1: clued-integration-runtime-config.yml -> whimwren-integration-runtime-config.yml; control 60cb97ee… -> 2896d8b7…, configure 7aa2b814… -> e32c09d3….
        # Whimwren rename B4-2: environment whimwren-release with WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 /
        # WHIMWREN_CLOUDFLARE_ACCOUNT_ID / WHIMWREN_ATTESTATION_DATABASE_URL_V2 (was clued-release / CLUED_*; was e3e3db05…);
        # controls unchanged.
        # Whimwren rename B8-I: WORKER_NAME whimwren-cloud (was clued-cloud) and the Worker secret
        # WHIMWREN_INTEGRATION_RUNTIME_V1 (was CLUED_INTEGRATION_RUNTIME_V1); no trigger, permission, runner or job
        # change; control 2896d8b7… -> e7b4da92…, configure e32c09d3… -> ee2ea017….
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-integration-runtime-config（was control e7b4da92…；作业字节不变）。
        "control_sha256": "f0ac00892992c8ad83b7e2845962e3252c6160d11d716a19d5ce55b81cd03f4d",
        "jobs": {
            "configure": "b5f748c76c87810693896b9f6cea7e5ce442567fb4cea1795d13d4104a552037"
        }
    },
    "whimwren-release-tags.yml": {
        # Whimwren rename B4-1: clued-release-tags.yml -> whimwren-release-tags.yml; control 9b7e2644… -> 27dc665f….
        # Whimwren rename B4-2: environment whimwren-release and secret WHIMWREN_RELEASE_TAG_TOKEN (was clued-release /
        # CLUED_RELEASE_TAG_TOKEN; was ad92b07a…); controls unchanged.
        # Whimwren 改名 B7 第 3 步：工作流显示名统一成小写（显示名本身不变），workflow_run.workflows 跟着写 whimwren-cloud-production-release（was control 27dc665f…；作业字节不变）。
        "control_sha256": "82706deb64ddcd7e6a14e27a31185a5b495478bce1a3b568545c091ed96b3765",
        "jobs": {
            "tag": "9354d3387cbc0d63fa3f76de95ba5c53c1de6c78b4b83ce47ef8964943b1d92a"
        }
    },
    "whimwren-storage-executor-window.yml": {
        # Whimwren rename B4-1: clued-storage-executor-window.yml -> whimwren-storage-executor-window.yml; control a850514e… -> 570cb272…, open-window f985fecb… -> f3ff694c…, open 4714fa06… -> 2d21c76d…, close f4136972… -> 1177b691….
        # Whimwren rename B4-2: the three jobs run in whimwren-release with WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 and
        # vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID (was clued-release / CLUED_*; was 9a31d618… / 91ae0392… / 7c62fb1e…);
        # controls unchanged.
        # Whimwren rename B8-I: WORKER_NAME whimwren-cloud (was clued-cloud) and SECRET_NAME
        # WHIMWREN_STORAGE_EXECUTOR_V1 (was CLUED_STORAGE_EXECUTOR_V1), both in the workflow env; no trigger,
        # permission, runner or job change; control 570cb272… -> e7720393…, the three job digests unchanged.
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-storage-executor-window（was control e7720393…；作业字节不变）。
        "control_sha256": "12b44534d3ba12d32ccbb02c6d301b47a2a6d9b8380ac31a65fdcc702de201d4",
        "jobs": {
            "open-window": "9c434d14622240439c1f130639dd7d181443737f42028fc154c55eee9743be5f",
            "open": "5c5acae4185f099b4098b284597cc277802fb4fe70b3d718018e201b6af18890",
            "close": "d8f62e9f00159c832d34b8922448d96f5b4e78b50d046bc3a76405d5a3255e95"
        }
    },
    "whimwren-storage-read-config.yml": {
        # Whimwren rename B4-1: clued-storage-read-config.yml -> whimwren-storage-read-config.yml; control 946abfed… -> 731a3234…, configure e35ba851… -> c22e1735….
        # Whimwren rename B4-2: configure runs in whimwren-release with WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 and
        # vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID (was clued-release / CLUED_*; was 3eae19b6…); controls unchanged.
        # Whimwren rename B8-I: WORKER_NAME whimwren-cloud (was clued-cloud) and the Worker secrets
        # WHIMWREN_STORAGE_READ_V1 / _RECEIPT_KEYS / _CURSOR_KEY (was CLUED_STORAGE_READ_*); no trigger, permission,
        # runner or job change; control 731a3234… -> 98b88a66…, configure c22e1735… -> f1cc06af….
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-storage-read-config（was control 98b88a66…；作业字节不变）。
        "control_sha256": "52611312e1273355f8cb236d361d469e315643190da57b3f043518ea553dc63c",
        "jobs": {
            "configure": "96dbaaa4e5b79ecf570426db49acdf629ad6c8c42a2deae9379df39fb32a430d"
        }
    },
    "whimwren-work-admission.yml": {
        # K4 (PLAN-pr-to-merge-latency-20261202 §2 D): concurrency moved to the
        # jobs, the admission job skips a rename-only `edited`, and the self-test
        # step is gone (S's admission-self-tests suite carries it).
        # Task f44b11aa: the admission job no longer passes the merge-slot state (#1493 stopped posting
        # kooyumi-merge-slot; was e64e90e4…). R9 drop: the admission export and natural-source steps are gone
        # (was 8d7ea376… / 5f8c484a…).
        "control_sha256": "73dc199492758640c3acbd617248ab849e25c352c34ff2398ecf3f85208ce60f",
        "jobs": {
            # Task a42e0150: the clued-work-adopt job is deleted (merge settlement is the train's claim_adopt and
            # the webhook's pr_end only); legacy debt only shrinks (was 6d1f54b7…).
            "clued-work-admission": "250ee13be77005bc712a753f380ba8a1a58394b39dfdb368e6fa971341e6b392"
        }
    },
    "design-refs.yml": {
        "control_sha256": "74ccf1888ecb9ef59516bc397e6f28f2d0e8b633246b2a80921f5c757bb9d0f4",
        "jobs": {
            "design-refs-untrusted-hosted": "5639d9ad5c5f6181caa118e9c55c6f370b55f442447f9e0685976870eb8ac8d2"
        }
    },
    "information-flow-e2e.yml": {
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：paths 也列 apps/whimwren-cloud/**，作业先定 CLOUD_APP 再按它进应用目录（was control b371b0f9…、e2e-untrusted-hosted 8d8a3ab3…）。
        "control_sha256": "6241050981238fb56d8708cef6f1c6a4924de2c262e86c1bdca0304a8bf221e6",
        "jobs": {
            "e2e-untrusted-hosted": "a850647dd6360c151ccc57153da3f84d0934f5ee83614b514380abb0b1adf665"
        }
    },
    "memory-publication-gate.yml": {
        "control_sha256": "b268b3d9eaf338e5b21844fa880ce6798d4447cb2bb08b18fc1db33fd86649d3",
        "jobs": {
            "untrusted-hosted": "857932fb1712267e116dbe02552fa7242aa1aeedbfee8a758e2ea385cd9a7942"
        }
    },
    "model-program-m0.yml": {
        "control_sha256": "a00f38c26a6990451875752edcbaed7d558483d5f4947655a4db89319a5c3527",  # A2/A3 归档挪动后补 paths 过滤项
        "jobs": {
            "validate-untrusted-hosted": "772a3eb010a62b889d18be7da42b7977415ab9f12d7799199e1700384fc711bc"
        }
    },
    "model-program-m1-entry.yml": {
        "control_sha256": "3c4db4cbfef30a17153f3ea69085ec8a5e4fc4f35f7f02d61f58fd20524365ca",  # A2/A3 归档挪动后补 paths 过滤项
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
        "control_sha256": "0afdf4b47cf808edd5bafc4a50e257c4612c60e80cd1c94d6807eae0f767fc9d",  # A2/A3 归档挪动后补 paths 过滤项
        "jobs": {
            "validate-untrusted-hosted": "306e9ad3c4d0f9a5c337c2463af26cdd211ba92f36dc128805bc2317236c7431"
        }
    },
    "model-program-m2-scoped-consumer.yml": {
        "control_sha256": "44b1a8e6de7369071ffa95349f2347bd0fe704334664c947dff58169b5f3613c",
        "jobs": {
            "untrusted-linux": "da23929e2e6b50efa6f827ef6bdb7e62e641404175330af17dc1a38ecc04fa05"
        }
    },
    "multitrack-governance-projection.yml": {
        "control_sha256": "d100a704d9d1545c0e1e8c78e46997ed0da992c344efa41c2a3afe1d13626f6a",
        "jobs": {
            "validate-untrusted-hosted": "be5115297f448fc75299797d3d94e1e82786980a37f6cbc218283baf8736a868"
        }
    },
    "node-profile-policy.yml": {
        # Whimwren rename B4-1: node-profile-policy.yml -> node-profile-policy.yml; control 0ca920fd… -> 09e403c6… (paths name the renamed workflows).
        "control_sha256": "09e403c6eb622c952eb0a6b10f8383a0fcac78df49731f27ec468c36f8c4bbbc",
        "jobs": {
            "untrusted-hosted": "e6b8787973d2f48fcb4435b55bb136bfd8a627602acc575dcce25d680bd43452"
        }
    },
    "public-mcp-behavior.yml": {
        # Whimwren 改名 B8-J: the fixture tokens use the whimwren_ prefixes (was untrusted-hosted 6ec4efb4…; control unchanged).
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：paths 也列 apps/whimwren-cloud/**，作业先定 CLOUD_APP 再按它进应用目录（was control 3cfab338…、untrusted-hosted c8abc2a9…）。
        "control_sha256": "01c05d467fb3abe554e0f47a6e3d49a55717969888c2e1a414a8a5ed23ac6c2c",
        "jobs": {
            "untrusted-hosted": "741b9f7fee7d91644ff8a31e88e7d55a6fa3023967962d0d17746da9fa72b869"
        }
    },
    "public-mcp-protocol.yml": {
        # Whimwren 改名 B4（第三轮）：wrangler 在旧的 __CLUED_BUILD_SHA__ 之外再定义 __WHIMWREN_BUILD_SHA__（was untrusted-hosted 6a10a5d8…；control unchanged）。
        # Whimwren 改名 B8-J: the fixture tokens use the whimwren_ prefixes (was untrusted-hosted 6b78baea…; control unchanged).
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：paths 也列 apps/whimwren-cloud/**，作业先定 CLOUD_APP 再按它进应用目录（was control 64e5fdc0…、untrusted-hosted 4eb7e6e6…）。
        # Whimwren rename B8-H: the job probes /.well-known/whimwren-continuity (was clued-continuity, removed);
        # control unchanged (64e5fdc0…); job 8f3caece… -> 4eb7e6e6….
        "control_sha256": "462cfa95f878bf672155af3f58b1df9f16b21344b03eaeff7be3afecb0b6595e",
        "jobs": {
            "untrusted-hosted": "7b7ca97e53db86cb5c9fac74fdd1798ae1f5a67c7d5b4fbeb3ab3175bddc77be"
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

# Owner Decisions 61b65d61 and 494326b5 (FABLE-cicd-framework-v1 §2.3, G7): jobs on
# GitHub-hosted runners under hosted- names. The scaffold workflow that ran the required
# checks once more under those names is deleted (task 1a84f92a, PLAN-cicd-endstate-v3-20261130 §4.3);
# what stays is pinned exactly like the tables above (workflow controls and every job's bytes), and
# every check name such a job can carry starts with "hosted-", so none can stand in for a
# check of the independent CI: the migrate-on-main plan job (task 7ed7aa16) and its release halt job (task 57445713),
# and the targeted-test workflow's one job (clued-targeted-tests.yml, task d54f6375). A stale entry fails.
HOSTED_SCAFFOLD_SOURCE = "61b65d61"
HOSTED_SCAFFOLD_PREFIX = "hosted-"
HOSTED_SCAFFOLD_JOBS = {
    "whimwren-migrate-on-main.yml": {
        # Whimwren rename B4-1: clued-migrate-on-main.yml -> whimwren-migrate-on-main.yml; control 0213bae5… -> 80f12fe3…; local calls migrate 7ea29d45… -> ea630b40…, fleet ae5da251… -> d374059f… (release keeps its bytes here).
        # Task 7ed7aa16 (PLAN-migrate-on-merge-20261201 §1.1): plan reads production's applied history read-only on
        # the hosted machine the release job runs on, in the clued-release environment; its migrate job is a local call
        # (LOCAL_CALL_JOBS). Framework revision 12: the hosted machines are the standing half of the pool.
        # Addendum §2.1: a push to main is the only trigger, and the halt record counts only from a main run of this
        # repository (was control 84b27ea7…, plan 3bb6f377…).
        # 任务 57445713（PLAN-57445713-3c-open §B3）：同一运行在迁移之后自动发布 Worker。plan 加一步无凭据的发布计划与
        # 全量历史（fetch-depth: 0）；新托管作业 halt（hosted-release-halt）只读 Actions API 判停，判停时停用本工作流、
        # 写状态 issue，不带 environment、不碰凭据；新 release 作业是本地调用（LOCAL_CALL_JOBS）
        # （was control 277e9255…, plan da61b685…）。
        # 任务 51776de0：加 fleet 调用（LOCAL_CALL_JOBS），控制段变（was control 30c1de07…）。
        # Whimwren rename B4-2: plan reads WHIMWREN_ATTESTATION_DATABASE_URL_V2 in whimwren-release (was
        # CLUED_ATTESTATION_DATABASE_URL_V2 in clued-release; was plan 1f92fab3…); controls and halt keep their bytes.
        # 任务 c7f69a04：应用目录 apps/clued-cloud 改成 apps/whimwren-cloud（was plan a8037c57…, halt f379a694…；control 段字节不变）。
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-migrate-on-main（was control 80f12fe3…；作业字节不变）。
        # Whimwren 改名 B7：plan 读停机记录先认 whimwren-migrate-halt、再认旧名 clued-migrate-halt（was control a2924c57…、plan f1b27465…）。
        "control_sha256": "9b97217249755e9fef92b28e4e2c7a0755fb40a1ab2abc8cd712e0e6b7d4b5db",
        "jobs": {
            "plan": "a0104836444111e25a5a1130ced600f202747fa1c4e8a80d7c6f8c557bda76ac",
            "halt": "fa9699f9e6378765883a1ded1625816027ac5630c16479ee8f43fd28c308c84c"
        }
    },
    "whimwren-targeted-tests.yml": {
        # Task d54f6375 (PLAN-agent-tests-all-machines-20261130 §1): an agent's named files on the same hosted
        # windows-2025 as the required tests' Windows shards. Task 0365176c (PLAN-targeted-balanced-allocation-20261130
        # §3.6): one dispatch runs one job, by its target input (was control 937e5b1a…, hosted 7417e9a7…, when both
        # jobs raced; then c9192f01…, with a node job that skipped the targeted-test admission and was removed until
        # plan steps 8 and 9). Dispatch only, no PR, no ruleset names it.
        # Task 242c07a6: hosted takes clued-boarding.yml affected-part-windows' two application-dependency steps for the
        # dispatched suite (fleet-contract needs apps/clued-cloud) (was hosted 43d25ed1…; control keeps its bytes).
        # S8 癸′-1 (task 1a84f92a): the job's comment no longer points at the deleted scaffold test (was hosted 9a43c3ff…).
        # 任务 eb3152a9：hosted 的 setup-node 从 24.19.0 升到 24.21.0，修测试运行器帧后文本反序列化崩 (was hosted f78203d6…).
        # Whimwren 改名 B7：run-name 前缀 clued-targeted-tests 改成 whimwren-targeted-tests（was control 8129d4bc…；作业字节不变）。
        # Whimwren 改名 B7：MinGit 缓存键、压缩包和安装目录 clued-ci-mingit 改成 whimwren-ci-mingit（was hosted 6e658e23…；control 字节不变）。
        # Whimwren 改名 B7-3a：输入 sha 的说明改成 refs/heads/whimwren-test/<sha>（was control 9c330f3e…；作业字节不变）。
        # Whimwren 改名 B4：hosted 作业变量先设新名 WHIMWREN_UNDER_TEST / _CI_TARGETED_REMOTE / _CI_HOST_LACKS，旧名过渡期并存
        # （was hosted 4fd11381…；control 字节不变）。
        "control_sha256": "682cc5b2400326e639b046d50b0ccc5dfebba0efcb8eb9dbfde532d9569e8a4c",
        "jobs": {
            # Whimwren 改名 B4：应用依赖标记新旧两个名字都设（was 94c5f9fc…）。
            "hosted": "243ee3b8a8b3173ea090a9250dc733f755ef5cfe132e1bb97b5138a84b6ca864"
        }
    }
}

# Owner Decision 3ba39ac0 (PLAN-cicd-endstate-v3-20261130 §1.2, §3): long-term hosted, not scaffold. The merge train's one
# tick (whimwren-train-hosted.yml, check name whimwren-train-hosted) is the end state's hosted job: it runs on a hosted
# ubuntu-slim so the train runs whether or not any node is on duty, and stage S8 keeps it. Pinned exactly like the tables
# above (workflow controls and job bytes) and on LONG_TERM_HOSTED_RUNNER only; any change, another label, one more job or
# a removed job fails.
# 戊′ (§1.3 二甲, §2.2): the boarding gate's light checks (clued-boarding.yml: gitleaks, trivy, contract-placement on each
# pull request's head) run on hosted machines for a public repository; gitleaks and trivy run Docker, which ubuntu-slim does
# not have, so that file's jobs run on LONG_TERM_HOSTED_RUNNERS' label.
# K7b (PLAN-pr-to-merge-latency-20261202 §2 A1): the affected tests' Windows group (clued-boarding.yml) runs on windows-2025.
LONG_TERM_HOSTED_SOURCE = "3ba39ac0"
LONG_TERM_HOSTED_RUNNER = "ubuntu-slim"
# Task 6794b63f (PLAN-6794b63f-runner-loss-rollback-20261211 2.2): the release recovery workflow runs on the release job's
# hosted image, so it runs whether or not any node is on duty.
LONG_TERM_HOSTED_RUNNERS = {"whimwren-boarding.yml": "ubuntu-24.04", "whimwren-vuln-scan.yml": "ubuntu-24.04",
                            "whimwren-cloud-release-recover.yml": "ubuntu-24.04",
                            # Task 51776de0 (PLAN-51776de0-prB-20261214 1): the fleet publish called workflow, on the release job's image.
                            "whimwren-fleet-publish.yml": "ubuntu-24.04"}
# K7b (PLAN-pr-to-merge-latency-20261202 §2 A1): one job of a long-term hosted workflow on another hosted label: the
# affected tests' Windows group is windows-2025. A job this table does not name stays on LONG_TERM_HOSTED_RUNNERS.
# Task 976a131c PR-2 (PLAN-replay-contract-placement-20261204 §2): the production release's preflight replay job runs the
# previous sealed generation's node contract on windows-2025, the same hosted Windows image as the required Windows tests.
LONG_TERM_HOSTED_JOB_RUNNERS = {("whimwren-boarding.yml", "affected-part-windows"): "windows-2025",
                                ("whimwren-cloud-production-release.yml", "previous-interfaces"): "windows-2025",
                                # Task 57445713 (PLAN-57445713-cancel-grace-20261211 甲 2): the Worker rollback job runs on
                                # the release job's hosted image.
                                ("whimwren-cloud-production-release.yml", "rollback"): "ubuntu-24.04",
                                # Task 51776de0: the fleet publish's previous-interface replay, the release replay job's twin.
                                ("whimwren-fleet-publish.yml", "previous-interfaces"): "windows-2025"}
LONG_TERM_HOSTED_JOBS = {
    # Task 51776de0 (PLAN-51776de0-prB-20261214 1, framework revision 38): the fleet package publish is a called workflow of
    # whimwren-migrate-on-main.yml (the fleet job, LOCAL_CALL_JOBS): plan decides, previous-interfaces replays, fleet-publish
    # builds, tags, uploads and seals in the clued-release environment.
    "whimwren-fleet-publish.yml": {
        # Whimwren rename B4-1: clued-fleet-publish.yml -> whimwren-fleet-publish.yml; control deac1b68… -> e59fcaef….
        # Whimwren rename B4-2: the called workflow declares the WHIMWREN_* secret keys and its jobs run in
        # whimwren-release (was control 4c06011d…, plan 10633820…, fleet-publish 1bcae28c…; previous-interfaces keeps its bytes).
        # 任务 c7f69a04：应用目录 apps/clued-cloud 改成 apps/whimwren-cloud（was previous-interfaces 4cd59b6e…；control 与其余作业字节不变）。
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-fleet-publish（was control e59fcaef…；作业字节不变）。
        "control_sha256": "bccce4e299d9d4b5b1894a7f96aac9808923fa9bd082ce9cb2290466ae22f667",
        "jobs": {
            "plan": "1864f8d27a8c5c0b92cba4088d5e9ecc4062921a6b25fa0e65bd83a686ec7fc7",
            # Whimwren 改名 B4（第三轮）：scripts/ci/clued-fleet-accept.mjs 改名 whimwren-fleet-accept.mjs（was c587fab8…）。
            "previous-interfaces": "581887edaa523a2805dfc792dd589860348d019556eb51ea03efe30a8a4e5ef1",
            # Whimwren 改名 B4：交付库地址新旧两个名字都设（was 48633064…）。
            # Whimwren 改名 B4（第三轮）：同上，fleet-accept 脚本改新名（was 1d484448…）。
            "fleet-publish": "66f24ef4d098382c5c8ec8e0803936860e225b613bafccb3478d41054ff0805a"
        }
    },
    "whimwren-train-hosted.yml": {
        # Whimwren rename B4-1: clued-train-hosted.yml -> whimwren-train-hosted.yml; control dc44e31e… -> 87f731cd….
        # PR-A（PLAN-ji2-gaps-20261201 §5.1）: actions: write + the tick's own GITHUB_TOKEN (was b62d54bc…/b0c4d631…).
        # C1（PLAN-train-queue-chain-20261202）: schedule every ten minutes, reverify trigger dropped (was f07b150f…).
        # F2（PLAN-train-fail-fast-20261203）: workflow_dispatch so a red verdict dispatches a tick (was 0406e00f…).
        # Task 73ec65dd（PLAN-train-executor-credential-20261205 块 C）: id-token: write for the GitHub identity proof (was 928433db…).
        # 癸′（任务 1a84f92a，PLAN-cicd-endstate-v3-20261130 §4.3）: the deleted scaffold workflow leaves the workflow_run triggers.
        # B4 批三 PR-α（task f8f08b9f）: workflow_run.workflows lists the three whimwren-* names next to the old ones (was 87f731cd…).
        # Whimwren rename B7 (readers accept both names): workflow_run.workflows lists whimwren-work-admission too (was 565648b3…).
        "control_sha256": "e71aea5f5f594c44a947806c1890e5458aa21360619dbb70098e21a325c851b0",
        # f6c8dcd7（PLAN-f6c8dcd7-A2 §3.4b）: revoke 作业已删（交接当场发钥匙，新路不再写撤销待办），长期托管作业只剩 tick。
        # Whimwren rename B4-2: tick 在 whimwren-admission 环境、读 WHIMWREN_ADMISSION_* 密钥（was clued-admission /
        # CLUED_ADMISSION_*；was 3d34b02f…）；控制段不变。
        "jobs": {
            # Whimwren rename B7 step 2: job name clued-train-hosted -> whimwren-train-hosted (was 0274fb53…).
            # Whimwren rename B4 (admission token): the tick reads secrets.WHIMWREN_ADMISSION_TOKEN, falling back to
            # WHIMWREN_ADMISSION_CLUED_TOKEN for one release (was 682a0277…); control unchanged.
            # Whimwren rename B4 (env names, batch 3): both ticks also set WHIMWREN_CONTEXT_READ_TOKEN and
            # WHIMWREN_ADMISSION_APP_ID / _PRIVATE_KEY next to the old CLUED_* names (was cee9825a…); control unchanged.
            "tick": "f937e8150703420991a5b0d6d716caffe3ea2c8486da5a32ea10604832c90b7f"
        }
    },
    "whimwren-boarding.yml": {
        # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：contract-placement 与 affected-part 先定 CLOUD_APP 再按它进应用目录（control 与其余作业字节不变）（was contract-placement 47ff0769…、affected-part 73077ee4…）。
        # E1（PLAN-pr-to-merge-latency-20261202 §2）: the trivy job scans the PR's base and head and judges only the new
        # HIGH/CRITICAL findings (was control 9cae55bb…, trivy 8de51f1f…; gitleaks and contract-placement keep their bytes).
        # K7b（PLAN-pr-to-merge-latency-20261202 §2 A1）: the affected tests' four boarding jobs join the pin
        # (control unchanged; gitleaks, trivy and contract-placement keep their bytes).
        # K7b 返修（REVIEW-k7b-20261203 必须改 1–8）: three affected jobs take the fixes — the npm cache path, the
        # declared Git step and the clued-cloud lockfile install, the train-base steps (a step no longer sets
        # CI_BASE_SHA), the plan's origin/main ref and conditional --root hand-off, and the PowerShell plan unpack
        # (was affected-plan 1eef55d9…, affected-part 20b0f518…, affected-part-windows 8dfd0b0e…; control, gitleaks,
        # trivy, contract-placement and affected-tests keep their bytes).
        # 整跑分片（PLAN-affected-whole-suite-timeout-20261203 §二 7、§三）: affected-part and affected-part-windows drop their
        # job timeout-minutes (GitHub's default) and pass a whole-suite entry's shard to --run <suite> --shard i/n
        # (was affected-part 9181c9d5…, affected-part-windows 3e3d143a…; control and the other jobs keep their bytes).
        # Task 15a422bb: affected-part-windows takes affected-part's two application-dependency steps for its plan
        # (fleet-contract needs apps/clued-cloud) (was affected-part-windows fba3fbfc…; control and the other jobs keep their bytes).
        # 癸′（任务 1a84f92a）: comments only, the header and the gitleaks job no longer name the deleted scaffold workflow.
        # Task ae9796a9（PLAN-ae9796a9-pinned-deb-20261210）: affected-part's declared Git step takes the pinned .deb through
        # scripts/ci/pinned-deb.mjs instead of apt (was affected-part 5120b5cc…; control and the other jobs keep their bytes).
        # 任务 eb3152a9：五个作业的 setup-node 从 24.19.0 升到 24.21.0，修测试运行器帧后文本反序列化崩（was gitleaks d3c02db7…, contract-placement 0e6ddfe2…, affected-plan ed8fa1ef…, affected-part bbd7e9f3…, affected-part-windows e28aacea…; control, trivy and affected-tests keep their bytes).
        # 任务 33670baf（PLAN-33670baf-shard-critical-path-20261211 块 A+B）：affected-plan 输出 <平台>_seconds，affected-part 与
        # affected-part-windows 带 CLUED_SHARD_SECONDS_JSON（原 affected-plan ed8fa1ef…、affected-part bbd7e9f3…、
        # affected-part-windows e28aacea…；control 与其余作业字节不变）。
        # 任务 d23c91c7（块 C）：affected-plan 的 summary 步列组级原因（整跑组、定向组），其余作业不变（原 affected-plan 7a80f194…）。
        # Whimwren 改名 B7：affected-part-windows 的 MinGit 缓存键、压缩包和安装目录 clued-ci-mingit 改成 whimwren-ci-mingit
        # （was affected-part-windows 2fc6e218…；control 与其余作业字节不变）。
        # Whimwren 改名 B4：三个作业的作业变量先设新名 WHIMWREN_SHARD_WORKFLOW / _SHARD_SECONDS_JSON / _UNDER_TEST /
        # _CI_TARGETED_REMOTE / _CI_HOST_LACKS，旧 CLUED_ 名过渡期并存（was affected-plan c5dabab4…、affected-part e4e0384f…、
        # affected-part-windows 4112f7aa…；control 与其余作业字节不变）。
        "control_sha256": "24573275fc1df572ed84d47c01fae4f7a0ed610d750c52b7a42789b5ecc44dbd",
        "jobs": {
            "gitleaks": "692506b07d7daa05573668c58aefad5b0dba1ce3aa672af961d386d4c4225b4d",
            # Whimwren 改名 B4：trivy 库和策略的作业变量改叫 WHIMWREN_TRIVY_*（was 8e467e8c…）；affected-part 两个作业的
            # 应用依赖标记新旧两个名字都设（was 6421cf56…、9c140ad8…）。
            "trivy": "21140b58abd44f93456815067ea5bfe6b761cd4c8445a955e73fbae912cb8e79",
            # Whimwren 改名 B4（第三轮）：构建常量改定义新名 __WHIMWREN_BUILD_SHA__（continuity.ts 先读新名、再认旧名）（was b66d15d5…）。
            "contract-placement": "52f5cb5f4d162b67d2a835434637d9b3761a22beef1a65c5f2c5f235f3f88049",
            "affected-plan": "b51f16478488f24941bee3dd8b438734fe7858d7af998a8d1b07f74acac78213",
            # Task 1829cb40: affected-part and affected-part-windows bound with timeout-minutes 90 (Prepare declared Git step 10)
            # (was affected-part 807add13…, affected-part-windows 9759997c…; control and the other jobs keep their bytes).
            "affected-part": "458ef65ce06fcd361b38a04945dd86537a3bd532d7b39cca864041290600c9bd",
            "affected-part-windows": "17a4cb22ba350189a31f25c0665248e8061c64dcb10d5a080d46fc48dbf67fa2",
            "affected-tests": "9d9fbd0c30af4af0808332f4ba7b8be50b6e3e1080602081132e7692f6c63cd8"
        }
    },
    # 方案甲 (PLAN-9ed84866-release-pins-20261214): whimwren-cloud-production-release.yml is no longer pinned here.
    # Its controls and job bytes (previous-interfaces, rollback long-term hosted; release legacy debt) are derived at
    # runtime from the publisher source registry's final source (PUBLISHER_SOURCE_REGISTRY); its runner structure stays
    # in LONG_TERM_HOSTED_JOB_RUNNERS above. Re-pin only via `node scripts/ci/whimwren-publisher-source-pins.mjs --write`.
    # Task 6794b63f（PLAN-6794b63f-runner-loss-rollback-20261211 2.2）：发布运行结束而不成功（含 runner 丢失、强制取消）时，
    # workflow_run 触发的恢复工作流：decide 只读 Actions 判要不要恢复（无环境、无凭据）；recover 在 clued-release 环境、
    # 与发布同一并发组，把生产 Worker 恢复到最新记录；recover 失败时 halt 停自动发布并告知 Owner。
    "whimwren-cloud-release-recover.yml": {
        # Whimwren rename B4-1: clued-cloud-release-recover.yml -> whimwren-cloud-release-recover.yml; control d6e79bbf… -> 090744bb…, recover 5ac67118… -> 7f78e33c…, halt a27d1865… -> d13efb6e….
        # 任务 c7f69a04：应用目录 apps/clued-cloud 改成 apps/whimwren-cloud（was decide 55f16337…, recover 7f78e33c…, halt d13efb6e…；control 段字节不变）。
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-cloud-release-recover，workflow_run.workflows 跟着写两个新显示名（was control 090744bb…；作业字节不变）。
        # Whimwren 改名 B7：证据工件名改成 whimwren-cloud-release-recover-…，头注释写新旧两个记录工件名（was control 632e32dd…、recover 8c32fa42…）。
        "control_sha256": "86bf5d4b03e90aef752b1706da236a8d6e31ba469c0dc5a196f8c290ce4e4983",
        "jobs": {
            # Whimwren rename B4-2: recover runs in whimwren-release with secrets WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 and
            # vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID (was clued-release / CLUED_*; was ef039510…); controls, decide and halt
            # keep their bytes.
            "decide": "e86f6e457c2049c683eebcd8a6ebba6692df8601462d81bcdbe924a6b8c2597a",
            "recover": "6981f3ff88314609aacae9b095e346279414fa2bba2985bbcf79ae44747b700f",
            "halt": "c969a97547379b0a381753f84719c8dca69eae398af51e22b7a9c4fab6f9ad53"
        }
    },
    # E1（PLAN-pr-to-merge-latency-20261202 §2）: the daily whole-tree registration of main's known dependency
    # vulnerabilities (schedule + dispatch, the fixed-title issue "main 依赖漏洞（clued-vuln-scan）").
    "whimwren-vuln-scan.yml": {
        # Whimwren rename B4-1: clued-vuln-scan.yml -> whimwren-vuln-scan.yml; control af59ecb4… -> 85a8ab78….
        "control_sha256": "1a2805c357af38ae80e9114ec9d3e4c86f31ba7607409f3fd3bdde7ab6be3f60",
        "jobs": {
            # Whimwren 改名 B4：trivy 库和策略的作业变量改叫 WHIMWREN_TRIVY_*（was 5e7f7f96…）。
            "scan": "fd5da6852f8e5546c4f73e7ee3db79dfcbda1a040614b0cfcb4d38e9ba75dbaf"
        }
    },
    # Task 489152fa (PLAN-489152fa-B5a §七 PR-C) 的一次性 Whimwren bootstrap 登记已随工作流文件删除（B5 收尾）。
}

# Task 7ed7aa16 (PLAN-migrate-on-merge-20261201 §1.1): a job that calls a workflow of this repository runs nothing of
# its own; what runs is the called workflow's jobs, routed and pinned in that file. Such a call is admitted only as an
# exact row: the whole workflow controls, the job block and its local target; the target must be in the tree. A changed
# call fails, a row whose job is gone fails, and any other `uses:` job stays an unknown route.
LOCAL_CALL_SOURCE = "7ed7aa16"
LOCAL_CALL_TARGET = re.compile(r"\./\.github/workflows/([A-Za-z0-9_.-]+\.ya?ml)")
LOCAL_CALL_JOBS = {
    # 任务 57445713（PLAN-57445713-3c-open §B3）：加 release 调用（按计划的 deploy 或 release 模式，在 migrate 成功或
    # 跳过之后）；migrate 一字不改（was control 277e9255…）。
    # Task 6794b63f：被调的 release 作业要读 Actions（取上一次发布的版本记录），migrate、release 两个调用加
    # actions: read，控制段不变（was migrate e9685421… / release 3866910b…）。
    "whimwren-migrate-on-main.yml": {
        # Whimwren rename B4-1: clued-migrate-on-main.yml -> whimwren-migrate-on-main.yml; control 0213bae5… -> 80f12fe3…; local calls migrate 7ea29d45… -> ea630b40…, fleet ae5da251… -> d374059f… (release keeps its bytes here).
        # Whimwren rename B4-2: the three calls pass the WHIMWREN_* secret keys (was migrate ac83f2dc…, release 633a5b68…,
        # fleet 36604c9a…); the control section keeps its bytes.
        # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-migrate-on-main（was control 80f12fe3…；作业字节不变）。
        # Whimwren 改名 B7：plan 读停机记录先认 whimwren-migrate-halt、再认旧名 clued-migrate-halt（was control a2924c57…、plan f1b27465…）。
        # Whimwren 改名 B8：release 调用多传一个可选的 WHIMWREN_DB_GATEWAY_TOKEN_NEXT（网关令牌换新角色；was release e2605371…）。
        "control_sha256": "9b97217249755e9fef92b28e4e2c7a0755fb40a1ab2abc8cd712e0e6b7d4b5db",
        "jobs": {"migrate": "ea630b40d595ec2e058b4915af0963d46c0a981ebac3b78f1e51b8a044c4e4e0",
                 "release": "a2f7ed8513080f7fcb2717184e17b6f8c88fe609896352b986cb1639eeb7dba0",
                 "fleet": "d374059f4cbbf365fab3b436ceedc4aa220d64a1f0a4777ac7056aab92afb285"},
        "calls": {"migrate": "./.github/workflows/whimwren-cloud-production-release.yml",
                  "release": "./.github/workflows/whimwren-cloud-production-release.yml",
                  "fleet": "./.github/workflows/whimwren-fleet-publish.yml"},
    },
}

# Decision 3ba39ac0 (PLAN-cicd-endstate-v3-20261130 1.4, 2.2, 丁′): single-pool placement. The two required-test
# workflows run on pushes to main and the train's staging refs only; their first job, place, answers, from
# scripts/ci/allocation.mjs on main, where every other job runs: hosted for a public repository, the node runners for a
# private one, hosted on clued-train/staging-hosted or whimwren-train/staging-hosted (the train beat's "no node runner
# online" ref; Whimwren rename B7-1c-a reads both names, the write side still pushes the old one). place itself runs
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
SINGLE_POOL_VERDICT_CONDITION = "always() && (needs.place.outputs.run == 'true' || needs.place.outputs.reuse == 'true')"
SINGLE_POOL_VERDICT_NEEDS = re.compile(r"^\[place, ([a-z0-9-]+)\]$")
SINGLE_POOL_PLACE_RUNS_ON = ("${{ (github.event.repository.visibility == 'public' || github.ref == "
                             "'refs/heads/clued-train/staging-hosted' || github.ref == "
                             "'refs/heads/whimwren-train/staging-hosted') && 'ubuntu-slim' || "
                             "fromJSON('[\"self-hosted\",\"Linux\",\"X64\",\"whimwren\",\"pool-general\",\"trust-internal\"]') }}")
SINGLE_POOL_PLACEMENT = {
    # Whimwren rename B7-1c-a: place runs-on 加 whimwren-train/staging-hosted，字节重钉（原 397b1b83… / 7fa2728c…）。
    # Whimwren rename B7 runner labels: place 的节点路由标签 clued → whimwren，字节重钉（原 5c4e761f… / 5a760def…）。
    # Whimwren 改名 B4：place 的实测时长一步同时导出 WHIMWREN_SHARD_WORKFLOW 和旧名，字节重钉（原 7b5f32aa… / ed8cd7be…）。
    "whimwren-required-tests.yml": "70e60ec44e0728b26ec6cdd777d0fc12307eb925c8b9b0ee82a64ec272df6307",
    "whimwren-required-tests-windows.yml": "012c345e2e856a0819042228d30a2d897d9161476aa617cf54571c555ab28f57",
}

# Exact local Source-candidate successors only. The original 42 debt rows,
# six Owner jobs and their historical hashes above remain byte-for-byte intact.
# Matching both the entire workflow and exact predecessor map never activates
# execution; unknown changes still use and fail the original pinned map.
# Whimwren 改名 B7 第 3 步：gitleaks.yml / trivy.yml 的 scan-start 钉住值换成读取方改名那一版（whimwren-scan-start.mjs 只认
# whimwren-work-admission），工作流其余字节不变。gitleaks 的后继条目整份重钉（原 workflow 116e6b20…、作业 ae8cea67…）；
# trivy 新加一条 owner 后继，前驱就是上面 Owner 表里的原字节（历史不改）。
# Whimwren 改名 B4：gitleaks.yml / trivy.yml 准入闸门作业改设 WHIMWREN_ADMISSION_GATE_SOURCE / _WAIT_SECONDS，后继条目整份重钉
# （原 workflow 8f26f681… / 56ae1b34…、successor admission-gate 52b78b69…；执行作业与 predecessor 逐字不动）。
# contract-placement.yml 新加一条 owner 后继：同样改闸门两名，执行作业的自托管标记新旧都设；前驱就是 Owner 表原字节。
# Whimwren 改名 B4（PR-2）：gitleaks / trivy / contract-placement 换成 PR-1 预登记的终版字节；准入工作流去掉
# WHIMWREN_ADMISSION_CLUED_TOKEN 回退、改注释；currentness 的临时目录名 clued-pycache / clued-wrangler-logs 改成 whimwren-*。
# 这五条的 workflow 与 successor 整份重钉（原 workflow 59cd67f7… / 980dcc44… / 8b105a25… / 821c8032… / 7294b9ad…，
# successor admission-gate 243889de…、gitleaks 0773c6a3…、trivy 213562eb…、contract-placement 993e9897…、verify-and-attest 95b4758d…、
# 准入 control 5c053300… 与作业 ce7b2452…）；predecessor 逐字不动。
# Whimwren 改名 B4（第三轮）：gitleaks / trivy / contract-placement 换成第三轮预登记的字节（中继 OIDC 受众与通知标题改
# whimwren-hosted-relay-v1；gitleaks 的标记抽取两种名都认、重钉 trusted base 上的五个值；contract-placement 再定义
# __WHIMWREN_BUILD_SHA__）。三条的 workflow 与 successor 执行作业重钉（原 workflow 4f841a85… / d1b1c8db… / eaad3547…，
# successor gitleaks acadffa8…、trivy ff532fb5…、contract-placement 12c47169…）；successor admission-gate、控制段与 predecessor 逐字不动。
EXACT_SOURCE_CANDIDATE_SUCCESSORS = {'gitleaks.yml': {'kind': 'owner',
                  'source_commit': 'c8c146b4067a32a0ed3a1a6be04dda52a59dd4db',
                  'workflow_sha256': '8a0d579e5951f672beb9ac1517eff5951c05a7649f3fb9d55f84f7dd3153f3c5',
                  'predecessor': {'control_sha256': 'f5b93595feb30ef1f9bf436fce82a08e07e0559ea706bc6af60f26c01483f301',
                                  'jobs': {'admission-gate': '52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2',
                                           'gitleaks-trusted-self-hosted': 'b8dac89af1f63b0528c7b2209e071e4f88919f82fb33562591eaf6b50c0186ea'}},
                  'successor': {'control_sha256': 'f5b93595feb30ef1f9bf436fce82a08e07e0559ea706bc6af60f26c01483f301',
                                'jobs': {'admission-gate': 'dcf31929d2496072aa6a8f6ad257204ab8081189e355c124b0f84ca0076fe806',
                                         'gitleaks-trusted-self-hosted': '2b284968c029fce89b87ba82109b278d6de38d7a69da8754a26061517420d55a'}}},
 'trivy.yml': {'kind': 'owner',
               'workflow_sha256': 'b40a5e73c7e5a6277b398a198aed847cbc0fb440699ae828055c64d6c37786dd',
               'predecessor': {'control_sha256': '7458d438680dcf24af04e6b0843c6e5efcde6dbdc404ca993df40a1c162704da',
                               'jobs': {'admission-gate': '52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2',
                                        'trivy-trusted-self-hosted': '67c881212b4932617134a79cf3e8153de4bf5024b30bbbfa2dd129863b05c9bd'}},
               'successor': {'control_sha256': '7458d438680dcf24af04e6b0843c6e5efcde6dbdc404ca993df40a1c162704da',
                             'jobs': {'admission-gate': 'dcf31929d2496072aa6a8f6ad257204ab8081189e355c124b0f84ca0076fe806',
                                      'trivy-trusted-self-hosted': 'c1e866696456e42abdcf1c42c169bb544d6b0e28ad7a8c28fd1c0b0e99e1f020'}}},
 # Whimwren 改名 B4：闸门作业改设 WHIMWREN_ADMISSION_GATE_SOURCE / _WAIT_SECONDS，执行作业先设 WHIMWREN_AUTOMATION_SELF_HOSTED、
 # 旧名过渡期并存（Owner 表原字节 admission-gate 52b78b69…、contract-placement 59ae7ed2… 不改；控制段不变）。
 'contract-placement.yml': {'kind': 'owner',
                            'workflow_sha256': '9b1ef4ab69cf4f88ae30660eff5ea83cbce5bd668eddb9e94feed8f3f40e3296',
                            'predecessor': {'control_sha256': '9043db3a2c533c54ac60804a543c80ae79f062109d3322e60b58eb50b749542d',
                                            'jobs': {'admission-gate': '52b78b693b432e996505e18a415bb66bc937f0cd04ae69abf336c868d38591d2',
                                                     'contract-placement': '59ae7ed2ee75cbddf7aa192ec0f4917d049ed6eb624e33c16673be82ed449931'}},
                            'successor': {'control_sha256': '9043db3a2c533c54ac60804a543c80ae79f062109d3322e60b58eb50b749542d',
                                          'jobs': {'admission-gate': 'dcf31929d2496072aa6a8f6ad257204ab8081189e355c124b0f84ca0076fe806',
                                                   'contract-placement': '51b8447d7562c6796a41c4aa3f8524a364f1e3a691099a791c3283e6cda289fd'}}},
 # 方案甲（PLAN-9ed84866-release-pins-20261214）：whimwren-cloud-production-release.yml 的精确前驱条目（含前驱字节容忍）
 # 已删除。该工作流由发布源注册表（PUBLISHER_SOURCE_REGISTRY）登记，校验器在运行时读末位 source：字节一致门 +
 # 由 source_yaml 派生的控制/作业哈希；重钉只经 `node scripts/ci/whimwren-publisher-source-pins.mjs --write`。
 # Task ae9796a9（PLAN-ae9796a9-pinned-deb-20261210）：ICU 兼容包改经 scripts/ci/pinned-deb.mjs 按钉住的 SHA-256 取；
 # 遗留债务行逐字不动，控制段不变、作业数不增（verify-and-attest was e0a68828…）。
 # Whimwren rename B4-2：verify-and-attest 在 whimwren-release 环境、读 WHIMWREN_ATTESTATION_DATABASE_URL_V2（was
 # clued-release / CLUED_ATTESTATION_DATABASE_URL_V2；was workflow 386e8673…、job 4b64c8fd…）。predecessor 逐字不动。
 # Whimwren rename B4-1: clued-currentness-post-deploy-attestation.yml -> whimwren-...; workflow 9b309c43… -> 354a6166…, successor control 3e5d2cc2… -> f0cc6583… (name changed); predecessor verbatim.
 # Whimwren 改名 B5-T2 过渡（云端应用目录挪动前后都能跑）：verify-and-attest 先定 CLOUD_APP 再按它进应用目录、取证据文件；predecessor 逐字不动（was workflow 354a6166…、job 98610a87…）。
 # Whimwren 改名 B7 第 3 步：显示名改成 whimwren-currentness-post-deploy-attestation（was workflow c3bacf55…、successor control f0cc6583…；
 # successor 作业与 predecessor 逐字不动）。
 # Whimwren 改名 B7：证据工件名 clued-currentness-attestation-… 改成 whimwren-currentness-attestation-…（was workflow ca756968…、
 # successor job fa9b04f4…；successor control 与 predecessor 逐字不动）。
 'whimwren-currentness-post-deploy-attestation.yml': {'kind': 'legacy',
                                                  'predecessor_commit': 'f163587c6cad935b85d69f9d660ea26e29910239',
                                                  'workflow_sha256': 'd9e3d73e843d73e0ee643d9f0e2950fa49e2608afed12915a44467ca3e9721fa',
                                                  'predecessor': {'control_sha256': '3e5d2cc28b9b03d5a806d76ef8c80175ccbc502da0d6a5ca733c62482fcfb491',
                                                                  'jobs': {'verify-and-attest': 'e0a688288499912e2827283a5f0551ef8de109f5dfc5303b054a55ce852d601f'}},
                                                  'successor': {'control_sha256': '6b6a8410fa42d5a6dea0d53564fc412df8ff592c8f43fb06407b27b1dc0d6ffb',
                                                                'jobs': {'verify-and-attest': 'ca675a581bf820d12c632a8fb8fcbcf5090183798276ed2e9d7261e87c0b4cd3'}}},
 # Task 73ec65dd（PLAN-train-executor-credential-20261205 块 C）：准入工作流加 id-token: write，托管作业凭 GitHub 身份证明
 # 调 Clued；只改权限，两个作业不变、作业数不增（control was 73dc1994…）。
# Task a42e0150：合入结算只归列车 claim_adopt 与 webhook pr_end，clued-work-adopt 作业与 closed 触发删除，债务减一个作业
# （workflow was 19f3c47d…，control was d9d0caee…，clued-work-admission was 250ee13b…：其后的 adopt 注释随作业删去）。
 # Whimwren rename B4-2：clued-work-admission 在 whimwren-admission 环境、读 WHIMWREN_ADMISSION_CLUED_TOKEN 与
 # WHIMWREN_ADMISSION_APP_ID / APP_KEY、vars.WHIMWREN_MERGE_ADMISSION_STATE（was clued-admission / CLUED_*；
 # was workflow 74f8256c…、job ec1bdfaf…）。predecessor 逐字不动。
 # Whimwren rename B7 step 2 (writers post the new names): workflow and job name kooyumi-work-admission ->
 # whimwren-work-admission (was workflow 01afe77c…, control bd993abb…, job c36a41c9…). predecessor verbatim.
 # Whimwren 改名 B7：步骤名 Verify the work claim with Clued … 改成 … with Whimwren …（was workflow e2d78518…、successor job
 # 4823c5eb…；successor control 与 predecessor 逐字不动）。
 # Whimwren 改名 B4（准入令牌）：两处 CLUED_CONTEXT_READ_TOKEN 改读 WHIMWREN_ADMISSION_TOKEN，一个发版内回退到
 # WHIMWREN_ADMISSION_CLUED_TOKEN（was workflow cc11e7b7…、successor job 17c019dc…；successor control 与 predecessor 逐字不动）。
 # Whimwren 改名 B4（环境变量名第三批）：两步都在旧名 CLUED_* 旁边加设新名 WHIMWREN_CONTEXT_READ_TOKEN、
 # WHIMWREN_MERGE_ADMISSION_STATE、WHIMWREN_ADMISSION_APP_ID / _PRIVATE_KEY（was workflow 21f80a39…、successor job fb91c4dc…；
 # successor control 与 predecessor 逐字不动）。
 'whimwren-work-admission.yml': {'kind': 'legacy',
                              'predecessor_commit': '5ceac496f6455c653a28f6fb391aa5c8cb4a7d42',
                              'workflow_sha256': '9af61a9a543515cf9c1a1ee61eff70cec3812983468d85d249b50f0167012728',
                              'predecessor': {'control_sha256': '73dc199492758640c3acbd617248ab849e25c352c34ff2398ecf3f85208ce60f',
                                              'jobs': {'clued-work-admission': '250ee13be77005bc712a753f380ba8a1a58394b39dfdb368e6fa971341e6b392'}},
                              'successor': {'control_sha256': '810c757d8a2e8ef6141b6d141fc3723606686f9a681a913e1c98fc1352610c93',
                                            'jobs': {'clued-work-admission': 'd36d20e59465f53b8a3ddfd9b6a69bfc4e4fd4fd286854c4f6354f150f2b1ba7'}}}}

# Owner Decision bc6fdad1: GitHub treats every check run that carries a
# required check's name as that required check, whatever its integration, so a
# failing hosted run blocks the merge although the ruleset pins App 5368905. No
# Owner-decision hosted executor may carry one of these names, in any branch of
# a dynamic name expression; a job without a name is checked by its job ID.
# Whimwren rename B7 (readers accept both names): the new names of the three renamed checks count as required names too.
REQUIRED_CHECK_NAMES = frozenset({
    "gitleaks", "trivy", "kooyumi-work-admission", "kooyumi-admission-verified",
    "kooyumi-merge-slot", "contract-placement",
    "whimwren-work-admission", "whimwren-admission-verified", "whimwren-merge-slot",
})

# These existing heartbeat arrays contain literal self-hosted/trust-internal
# labels, plus one matrix selector. They cannot fall back to a hosted runner.
# No new dynamic selector or entire expression-based route is admitted.
EXISTING_SELF_HOSTED_MATRIX_ROUTES = {
    "whimwren-ci-runner-heartbeat.yml/windows-route": "[self-hosted, Windows, X64, whimwren, pool-general, trust-internal, cap-python312, \"${{ matrix.site_label }}\"]",
    "whimwren-ci-runner-heartbeat.yml/linux-route": "[self-hosted, Linux, X64, whimwren, pool-general, trust-internal, cap-docker-linux, runtime-wsl2, \"${{ matrix.route_label }}\"]"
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
    # 方案甲 (PLAN-9ed84866-release-pins-20261214): registered workflows take their pins from the publisher source
    # registry at runtime. An unreadable registry fails closed (the drift guard of whimwren-publisher-source-pins.mjs).
    registry_sources = publisher_sources()
    violations: list[dict[str, str]] = []
    records = []
    def reject(file: str, reason: str, job: str | None = None) -> None:
        violations.append({"workflow": file, **({"job": job} if job else {}), "reason": reason})
    # Read after `reject` exists: an unreadable registry records one rejection and leaves the rest of the checks to
    # run as usual (registry_sources stays None, so no registered-source path fires).
    if registry_sources is None:
        reject("<publisher-source-registry>", "publisher source registry unreadable or malformed; restore "
               "scripts/ci/whimwren-production-publisher-sources.json and re-pin with "
               "node scripts/ci/whimwren-publisher-source-pins.mjs --write")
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
        registered = registry_sources.get(filename) if registry_sources else None
        if registered is not None:
            # Byte-identity gate: the file's normalized bytes must equal the registry's final source, else reject.
            if not isinstance(registered.get("source_sha256"), str) or source_hash(text) != registered["source_sha256"]:
                reject(filename, "registered workflow bytes do not match the publisher source registry; re-pin with "
                       "node scripts/ci/whimwren-publisher-source-pins.mjs --write")
                continue
            try:
                registered_control, registered_jobs, _ = split_workflow(registered["source_yaml"])
            except (ValueError, KeyError, TypeError) as error:
                reject(filename, "registered publisher source is not a readable workflow: " + str(error))
                continue
            # The registered bytes feed the existing check paths: jobs listed in LONG_TERM_HOSTED_JOB_RUNNERS are
            # long-term hosted, other routed-hosted jobs are legacy debt; self-hosted jobs need no pin.
            registered_legacy: dict[str, str] = {}
            registered_long_term: dict[str, str] = {}
            for job_id, block in registered_jobs.items():
                kind, _ = classify_route(filename, job_id, job_fields(block))
                if kind == "self-hosted":
                    continue
                if (filename, job_id) in LONG_TERM_HOSTED_JOB_RUNNERS:
                    registered_long_term[job_id] = source_hash(block)
                else:
                    registered_legacy[job_id] = source_hash(block)
            if registered_legacy:
                entry = {"control_sha256": source_hash(registered_control), "jobs": registered_legacy}
                baseline = {**baseline, filename: entry}
            if registered_long_term:
                long_term_entry = {"control_sha256": source_hash(registered_control), "jobs": registered_long_term}
                long_term = {**long_term, filename: long_term_entry}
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
