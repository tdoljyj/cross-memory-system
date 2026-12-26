from __future__ import annotations

import importlib.util
import base64
import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from datetime import datetime, timedelta, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def load_module(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


health = load_module("whimwren_ci_health", "scripts/ci/self-hosted/ci_health.py")
transport = load_module("whimwren_ci_health_transport", "scripts/ci/self-hosted/ci_health_transport.py")
analyzer = load_module("whimwren_ci_health_analyzer", "scripts/ci/self-hosted/ci_health_analyze.py")


class WhimwrenCiHealthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.inventory = json.loads(
            (ROOT / "scripts/ci/self-hosted/node-profiles.json").read_text(encoding="utf-8")
        )
        cls.expected, _ = health.build_expectations(cls.inventory)

    def runners(self):
        result = []
        for index, contract in enumerate(self.expected.values(), start=1):
            result.append({
                "id": index,
                "name": contract["name"],
                "os": contract["os"],
                "status": "online",
                "busy": False,
                "labels": [{"name": value} for value in contract["required_labels"]],
            })
        return result

    def test_transport_is_permanently_marked_do_not_merge(self):
        self.assertEqual(transport.DO_NOT_MERGE_LABEL, "do-not-merge")
        self.assertIn("DO NOT MERGE", transport.PR_BODY)
        self.assertIn(transport.TRANSPORT_LABEL, transport.LABEL_SPECS)
        self.assertIn(transport.DO_NOT_MERGE_LABEL, transport.LABEL_SPECS)

    def test_hosted_monitor_and_revocation_schedules_stay_independent(self):
        workflows = ROOT / ".github" / "workflows"
        monitor = (workflows / "whimwren-ci-health.yml").read_text(encoding="utf-8")
        self.assertIn('cron: "17 */6 * * *"', monitor)
        self.assertIn("runs-on: ubuntu-slim", monitor)
        self.assertIn("  pull_request:\n", monitor)
        self.assertIn("  workflow_dispatch:\n", monitor)
        self.assertNotIn("needs:", monitor, "pool loss must not prevent its hosted monitor")

    def report(self, runners=None, jobs=None):
        return health.build_report(
            "tdoljyj/cross-memory-system",
            self.inventory,
            runners if runners is not None else self.runners(),
            jobs or [],
            datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc),
        )

    def slow_job(self, job_id: int, pool: str, minutes: int = 6):
        labels = ["self-hosted", "X64", "whimwren", "pool-general", "trust-internal"]
        if pool == "windows-general-v1":
            labels += ["Windows", "cap-python312"]
        else:
            labels += ["Linux", "cap-docker-linux"]
        created = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc) + timedelta(minutes=job_id)
        return {
            "id": job_id,
            "run_id": 100 + job_id,
            "name": f"job-{job_id}",
            "status": "in_progress",
            "labels": labels,
            "created_at": health.isoformat(created),
            "started_at": health.isoformat(created + timedelta(minutes=minutes)),
        }

    def heartbeat_job(self, job_id: int, runner_name: str, queued: bool = True):
        contract = self.expected[runner_name]
        created = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc) + timedelta(minutes=job_id)
        return {
            "id": job_id,
            "run_id": 500 + job_id,
            "name": f"{health.HEARTBEAT_PREFIX}{runner_name}",
            "status": "queued" if queued else "completed",
            "conclusion": None if queued else "success",
            "runner_name": "" if queued else runner_name,
            "labels": contract["required_labels"],
            "created_at": health.isoformat(created),
            "started_at": health.isoformat(created),
        }

    def test_healthy_four_runner_pool_is_model_free(self):
        report = self.report()
        self.assertEqual(report["status"], "HEALTHY")
        self.assertFalse(report["notify_model"])
        self.assertEqual(report["anomalies"], [])

    def test_one_offline_runner_is_not_pool_failure(self):
        runners = self.runners()
        runners[0]["status"] = "offline"
        report = self.report(runners=runners)
        self.assertEqual(report["status"], "HEALTHY")

    def test_both_windows_runners_offline_is_anomaly(self):
        runners = self.runners()
        for runner in runners:
            if runner["os"] == "Windows":
                runner["status"] = "offline"
        report = self.report(runners=runners)
        self.assertIn("CAPABILITY_POOL_UNAVAILABLE", [item["code"] for item in report["anomalies"]])

    def test_required_label_drift_is_anomaly(self):
        runners = self.runners()
        runners[0]["labels"] = [
            item for item in runners[0]["labels"] if item["name"] != "trust-internal"
        ]
        report = self.report(runners=runners)
        self.assertIn("RUNNER_LABEL_DRIFT", [item["code"] for item in report["anomalies"]])

    def test_secretless_heartbeat_route_can_be_healthy(self):
        jobs = [
            self.heartbeat_job(index, name, queued=False)
            for index, name in enumerate(self.expected, start=1)
        ]
        report = health.build_report(
            "tdoljyj/cross-memory-system",
            self.inventory,
            None,
            jobs,
            datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc),
        )
        self.assertEqual(report["status"], "HEALTHY")
        self.assertFalse(report["notify_model"])
        self.assertEqual(report["observations"]["runners"]["mode"], "exact-label-heartbeat")

    def test_one_job_runner_name_routes_to_its_slot(self):
        name = "whimwren-ci-company-linux-02"
        job = self.heartbeat_job(1, name, queued=False)
        job["runner_name"] = name + "-j1765000000"
        jobs = [self.heartbeat_job(i, n, queued=False) for i, n in enumerate(self.expected, start=2) if n != name] + [job]
        report = health.build_report(
            "tdoljyj/cross-memory-system", self.inventory, None, jobs, datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc))
        codes = [item["code"] for item in report["anomalies"]]
        self.assertNotIn("RUNNER_ROUTE_DRIFT", codes)
        self.assertEqual(report["status"], "HEALTHY")

    def test_a_longer_slot_name_is_still_route_drift(self):
        name = "whimwren-ci-company-linux-02"
        for other in (name + "0-j17", name + "-0", name + "-j", name + "-jx1"):
            job = self.heartbeat_job(1, name, queued=False)
            job["runner_name"] = other
            report = health.build_report(
                "tdoljyj/cross-memory-system", self.inventory, None, [job], datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc))
            self.assertIn("RUNNER_ROUTE_DRIFT", [item["code"] for item in report["anomalies"]], other)

    def test_two_slow_exact_route_probes_notify(self):
        name = "whimwren-ci-company-linux-02"
        jobs = [self.heartbeat_job(1, name), self.heartbeat_job(2, name)]
        report = health.build_report(
            "tdoljyj/cross-memory-system",
            self.inventory,
            None,
            jobs,
            datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc),
        )
        codes = [item["code"] for item in report["anomalies"]]
        self.assertIn("RUNNER_ROUTE_UNAVAILABLE", codes)
        self.assertIn("REPEATED_STARTUP_DELAY", codes)

    def test_single_slow_start_does_not_notify(self):
        report = self.report(jobs=[self.slow_job(1, "windows-general-v1")])
        self.assertEqual(report["status"], "HEALTHY")

    def test_two_slow_starts_in_same_pool_notify(self):
        report = self.report(jobs=[
            self.slow_job(1, "windows-general-v1"),
            self.slow_job(2, "windows-general-v1"),
        ])
        self.assertEqual(report["status"], "ANOMALY")
        self.assertIn("REPEATED_STARTUP_DELAY", [item["code"] for item in report["anomalies"]])

    def test_previous_report_preserves_delay_occurrences(self):
        original = self.report(jobs=[
            self.slow_job(1, "windows-general-v1"),
            self.slow_job(2, "windows-general-v1"),
        ])
        restored_jobs = health.previous_delay_jobs(original)
        restored = self.report(jobs=restored_jobs)
        self.assertEqual(restored["status"], "ANOMALY")
        self.assertIn("REPEATED_STARTUP_DELAY", [item["code"] for item in restored["anomalies"]])

    def test_queued_jobs_ignore_prefilled_started_at(self):
        jobs = [
            self.slow_job(1, "windows-general-v1"),
            self.slow_job(2, "windows-general-v1"),
        ]
        for job in jobs:
            job["status"] = "queued"
            job["started_at"] = job["created_at"]
        report = self.report(jobs=jobs)
        anomaly_details = next(
            item["details"]
            for item in report["anomalies"]
            if item["code"] == "REPEATED_STARTUP_DELAY"
        )
        self.assertTrue(all(item["kind"] == "queued" for item in anomaly_details["jobs"]))

    def routed_job(self, job_id, runner_name, created, started, completed, labels=None, name=None):
        return {
            "id": job_id,
            "run_id": 900 + job_id,
            "name": name or f"job-{job_id}",
            "status": "completed",
            "conclusion": "success",
            "runner_name": runner_name,
            "labels": labels or self.expected[runner_name]["required_labels"],
            "created_at": health.isoformat(created),
            "started_at": health.isoformat(started),
            "completed_at": health.isoformat(completed),
        }

    def secretless_report(self, jobs):
        return health.build_report(
            "tdoljyj/cross-memory-system", self.inventory, None, jobs,
            datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc),
        )

    def slow_entries(self, report):
        pools = report["observations"]["startup_delays"]["slow_occurrences_by_pool"]
        return {entry["job_id"]: entry for entries in pools.values() for entry in entries}

    def test_wait_behind_another_job_is_runner_occupied(self):
        name = "whimwren-ci-company-win-01"
        t0 = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc)
        gate = self.routed_job(
            1, name, t0 - timedelta(minutes=2), t0 - timedelta(minutes=2), t0 + timedelta(minutes=12),
            labels=["self-hosted", "Windows", "X64", "whimwren", "pool-general", "trust-internal", "cap-node24"],
            name="whimwren-g4-database",
        )
        probe = self.routed_job(
            2, name, t0, t0 + timedelta(minutes=12, seconds=4), t0 + timedelta(minutes=12, seconds=14),
            name=f"{health.HEARTBEAT_PREFIX}{name}",
        )
        entry = self.slow_entries(self.secretless_report([gate, probe]))["2"]
        self.assertEqual(entry["wait_cause"], "runner_occupied")
        self.assertEqual(entry["runner_name"], name)
        self.assertEqual([item["name"] for item in entry["occupied_by"]], ["whimwren-g4-database"])

    def test_idle_runner_while_eligible_work_queued_notifies(self):
        idle = "whimwren-ci-company-linux-03"
        busy = "whimwren-ci-company-linux-01"
        t0 = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc)
        generic = ["self-hosted", "Linux", "X64", "whimwren", "pool-general", "trust-internal", "cap-docker-linux"]
        jobs = [
            self.routed_job(1, idle, t0, t0 + timedelta(minutes=40), t0 + timedelta(minutes=41),
                            name=f"{health.HEARTBEAT_PREFIX}{idle}"),
            self.routed_job(2, busy, t0 + timedelta(minutes=5), t0 + timedelta(minutes=13),
                            t0 + timedelta(minutes=14), labels=generic),
            self.routed_job(3, busy, t0 + timedelta(minutes=6), t0 + timedelta(minutes=15),
                            t0 + timedelta(minutes=16), labels=generic),
        ]
        report = self.secretless_report(jobs)
        entry = self.slow_entries(report)["1"]
        self.assertEqual(entry["wait_cause"], "runner_idle_while_work_queued")
        self.assertEqual({str(item["job_id"]) for item in entry["queued_eligible_jobs"]}, {"2", "3"})
        keys = [item["key"] for item in report["anomalies"]]
        self.assertIn(f"runner:{idle}:idle-while-work-queued", keys)

        restored = self.secretless_report(health.previous_delay_jobs(report))
        self.assertIn(f"runner:{idle}:idle-while-work-queued", [item["key"] for item in restored["anomalies"]])
        self.assertEqual(self.slow_entries(restored)["1"]["wait_cause"], "runner_idle_while_work_queued")

    def test_single_queued_eligible_job_does_not_flag_idle_runner(self):
        idle = "whimwren-ci-company-linux-03"
        t0 = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc)
        generic = ["self-hosted", "Linux", "X64", "whimwren", "pool-general", "trust-internal", "cap-docker-linux"]
        jobs = [
            self.routed_job(1, idle, t0, t0 + timedelta(minutes=40), t0 + timedelta(minutes=41),
                            name=f"{health.HEARTBEAT_PREFIX}{idle}"),
            self.routed_job(2, "whimwren-ci-company-linux-01", t0 + timedelta(minutes=5),
                            t0 + timedelta(minutes=13), t0 + timedelta(minutes=14), labels=generic),
            # Another runner's exact route is not work the idle runner could serve.
            self.routed_job(3, "whimwren-ci-company-linux-02", t0, t0 + timedelta(minutes=20),
                            t0 + timedelta(minutes=21), name=f"{health.HEARTBEAT_PREFIX}whimwren-ci-company-linux-02"),
        ]
        report = self.secretless_report(jobs)
        self.assertNotIn("RUNNER_IDLE_WHILE_WORK_QUEUED", [item["code"] for item in report["anomalies"]])

    def test_slow_starts_in_different_pools_do_not_combine(self):
        report = self.report(jobs=[
            self.slow_job(1, "windows-general-v1"),
            self.slow_job(2, "linux-docker-wsl2-v1"),
        ])
        self.assertEqual(report["status"], "HEALTHY")

    def test_old_unexplained_wait_is_corrected_by_recovered_occupation(self):
        name = "whimwren-ci-company-linux-02"
        t0 = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc)
        probe = self.routed_job(2, name, t0, t0 + timedelta(seconds=385), t0 + timedelta(seconds=395))
        probe.update(wait_cause="unexplained", idle_seconds=385)
        occupier = self.routed_job(1, name, t0 - timedelta(minutes=1), t0 - timedelta(minutes=1), t0 + timedelta(seconds=381))
        entry = self.slow_entries(self.report(jobs=[probe, occupier]))["2"]
        self.assertEqual(entry["wait_cause"], "runner_occupied")
        self.assertEqual(entry["idle_seconds"], 4)

    def test_partial_occupation_does_not_explain_a_five_minute_wait(self):
        name = "whimwren-ci-company-linux-02"
        t0 = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc)
        probe = self.routed_job(2, name, t0, t0 + timedelta(seconds=304), t0 + timedelta(seconds=310))
        occupier = self.routed_job(1, name, t0, t0, t0 + timedelta(seconds=5))
        entry = self.slow_entries(self.report(jobs=[probe, occupier]))["2"]
        self.assertEqual(entry["wait_cause"], "unexplained")

    def test_capacity_classification_changes_fingerprint_without_hiding_threshold(self):
        jobs = [self.slow_job(1, "linux-docker-wsl2-v1"), self.slow_job(2, "linux-docker-wsl2-v1")]
        unknown = self.report(jobs=jobs)
        for job in jobs:
            job.update(wait_cause="runner_occupied", idle_seconds=4, occupied_by=[{"job_id": 100}])
        capacity = self.report(jobs=jobs)
        self.assertEqual(capacity["status"], "ANOMALY")
        self.assertTrue(capacity["notify_model"])
        self.assertEqual(capacity["anomalies"][0]["details"]["classification"], "capacity_pressure")
        self.assertEqual(capacity["anomalies"][0]["details"]["severity"], "info")
        self.assertNotEqual(capacity["fingerprint"], unknown["fingerprint"])
        jobs[0]["wait_cause"] = "unexplained"
        mixed = self.report(jobs=jobs)
        self.assertEqual(mixed["anomalies"][0]["details"]["severity"], "warning")

    def test_missing_occupation_details_cannot_be_capacity_only(self):
        jobs = [self.slow_job(1, "linux-docker-wsl2-v1"), self.slow_job(2, "linux-docker-wsl2-v1")]
        for job in jobs:
            job["wait_cause"] = "runner_occupied"
        report = self.report(jobs=jobs)
        self.assertEqual(report["anomalies"][0]["details"]["classification"], "startup_delay_needs_investigation")

    def test_carried_queued_job_keeps_waiting_instead_of_becoming_success(self):
        jobs = [self.slow_job(1, "linux-docker-wsl2-v1"), self.slow_job(2, "linux-docker-wsl2-v1")]
        for job in jobs:
            job.update(status="queued", started_at=job["created_at"])
        report = self.report(jobs=jobs)
        restored = health.previous_delay_jobs(report)
        self.assertTrue(all(job["status"] == "queued" and job["conclusion"] is None for job in restored))
        self.assertTrue(all(entry["kind"] == "queued" for entry in self.slow_entries(self.report(jobs=restored)).values()))

    def test_context_recovery_fetches_old_run_assignment_and_obeys_budget(self):
        calls = []
        old = self.slow_job(1, "linux-docker-wsl2-v1")
        old.update(wait_cause="unexplained", runner_name="")
        class Client:
            def get(self, path, params):
                calls.append((path, params))
                if path.endswith("/actions/runs"):
                    return {"workflow_runs": [{"id": 200}, {"id": 201}, {"id": 202}]}
                return {"jobs": [{"id": old["id"], "runner_name": "whimwren-ci-company-linux-02"}]}
        recovered = health.collect_delay_context_jobs(Client(), "tdoljyj/cross-memory-system", [old], [],
                                                     datetime(2026, 9, 23, tzinfo=timezone.utc), 2)
        self.assertEqual(sum(path.endswith("/jobs") for path, _ in calls), 2)
        self.assertEqual(recovered[0]["runner_name"], "whimwren-ci-company-linux-02")
        self.assertIn("..", next(params["created"] for path, params in calls if path.endswith("/actions/runs")))

    def test_capacity_only_history_does_not_trigger_extra_collection(self):
        class Client:
            def get(self, *_):
                raise AssertionError("capacity-only history must not add requests")
        self.assertEqual(health.collect_delay_context_jobs(Client(), "repo", [{"wait_cause": "runner_occupied"}], [],
                                                         datetime(2026, 9, 23, tzinfo=timezone.utc), 20), [])

    def test_fingerprint_ignores_observation_timestamps(self):
        first = self.report(jobs=[self.slow_job(1, "windows-general-v1"), self.slow_job(2, "windows-general-v1")])
        second = json.loads(json.dumps(first))
        second["observed_at"] = "2026-09-23T05:00:00Z"
        second["anomalies"][0]["details"]["jobs"][0]["delay_seconds"] = 999
        self.assertEqual(
            health.anomaly_fingerprint(first["anomalies"]),
            health.anomaly_fingerprint(second["anomalies"]),
        )

    def test_transport_deduplicates_same_open_anomaly(self):
        report = self.report(jobs=[self.slow_job(1, "windows-general-v1"), self.slow_job(2, "windows-general-v1")])
        self.assertEqual(transport.decide_transport(report, report, "open"), "NOOP")
        self.assertEqual(transport.decide_transport(report, report, "open", True), "UPSERT")

    def test_transport_closes_on_recovery_and_reopens_later(self):
        healthy = self.report()
        anomaly_report = self.report(jobs=[self.slow_job(1, "windows-general-v1"), self.slow_job(2, "windows-general-v1")])
        self.assertEqual(transport.decide_transport(healthy, anomaly_report, "open"), "RECOVER")
        self.assertEqual(transport.decide_transport(anomaly_report, anomaly_report, "closed"), "UPSERT")

    def test_api_fallback_is_explicitly_gpt_6_luna(self):
        self.assertEqual(analyzer.DEFAULT_MODEL, "gpt-6-luna")
        self.assertEqual(
            analyzer.extract_output_text({
                "output": [{"content": [{"type": "output_text", "text": "analysis"}]}]
            }),
            "analysis",
        )


    def inventory_with_extra_linux(self, state: str):
        inventory = json.loads(json.dumps(self.inventory))
        company = next(host for host in inventory["hosts"] if host["site"] == "company")
        extra = company.setdefault("additional_linux_runners", [])
        if not extra:
            extra.append({
                "profile": "linux-docker-wsl2-v1",
                "name": "whimwren-ci-company-linux-02",
                "route_label": "runner-company-linux-02",
                "capabilities": ["cap-docker-linux", "runtime-wsl2"],
            })
        extra[0]["state"] = state
        return inventory, extra[0]

    def test_enrolling_extra_linux_runner_is_known_but_not_required(self):
        inventory, extra = self.inventory_with_extra_linux("enrolling")
        expected, _ = health.build_expectations(inventory)
        self.assertNotIn(extra["name"], expected)
        registered = self.runners() + [{
            "id": 99,
            "name": extra["name"],
            "os": "Linux",
            "status": "online",
            "busy": False,
            "labels": [{"name": "whimwren"}],
        }]
        report = health.build_report(
            "tdoljyj/cross-memory-system", inventory, registered, [],
            datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc),
        )
        self.assertEqual(report["anomalies"], [])

    def test_active_extra_linux_runner_requires_its_route_label(self):
        inventory, extra = self.inventory_with_extra_linux("active")
        expected, pools = health.build_expectations(inventory)
        self.assertIn(extra["name"], expected)
        self.assertIn(extra["route_label"], expected[extra["name"]]["required_labels"])
        self.assertIn("site-company", expected[extra["name"]]["required_labels"])
        self.assertIn(extra["name"], pools["linux-docker-wsl2-v1"])
        without_extra = [runner for runner in self.runners() if runner["name"] != extra["name"]]
        report = health.build_report(
            "tdoljyj/cross-memory-system", inventory, without_extra, [],
            datetime(2026, 9, 23, 4, 0, tzinfo=timezone.utc),
        )
        self.assertIn("RUNNER_MISSING", [item["code"] for item in report["anomalies"]])

    def test_managed_runner_detection_accepts_either_brand_label(self):
        # A runner registered with whimwren alone is still ours (PLAN B7-4b 3.4 item 5, task 2300bcd8).
        for brand in ("clued", "whimwren"):
            registered = self.runners() + [{
                "id": 99,
                "name": "whimwren-ci-other-linux-99",
                "os": "Linux",
                "status": "online",
                "busy": False,
                "labels": [{"name": brand}],
            }]
            report = self.report(runners=registered)
            unexpected = [(item["code"], item["details"].get("runner")) for item in report["anomalies"]]
            self.assertIn(
                ("UNEXPECTED_MANAGED_RUNNER", "whimwren-ci-other-linux-99"),
                unexpected,
                f"a runner labelled {brand} is a managed runner absent from node-profiles.json",
            )
        unmanaged = self.runners() + [{
            "id": 99,
            "name": "some-other-runner",
            "os": "Linux",
            "status": "offline",
            "busy": False,
            "labels": [{"name": "self-hosted"}],
        }]
        report = self.report(runners=unmanaged)
        self.assertNotIn("some-other-runner", [item["details"].get("runner") for item in report["anomalies"]])

    def test_retired_primary_linux_runner_is_known_but_not_expected(self):
        retired = "whimwren-ci-home-linux-01"
        self.assertNotIn(retired, self.expected)
        self.assertIn(retired, health.declared_runner_names(self.inventory))
        # Its registration is kept but stays offline; that is not an anomaly.
        registered = self.runners() + [{
            "id": 99,
            "name": retired,
            "os": "Linux",
            "status": "offline",
            "busy": False,
            "labels": [{"name": "whimwren"}],
        }]
        self.assertEqual(self.report(runners=registered)["anomalies"], [])
        # Leftover queued probes for it never make its route unavailable.
        t0 = datetime(2026, 9, 23, 3, 0, tzinfo=timezone.utc)
        probes = [{
            "id": job_id,
            "run_id": 700 + job_id,
            "name": f"{health.HEARTBEAT_PREFIX}{retired}",
            "status": "queued",
            "conclusion": None,
            "runner_name": "",
            "labels": ["self-hosted", "Linux", "X64", "whimwren", "pool-general", "trust-internal",
                       "cap-docker-linux", "runtime-wsl2", "site-home"],
            "created_at": health.isoformat(t0 + timedelta(minutes=job_id)),
            "started_at": health.isoformat(t0 + timedelta(minutes=job_id)),
        } for job_id in (1, 2)]
        report = self.secretless_report(probes)
        self.assertNotIn(retired, report["observations"]["runners"]["routes"])
        self.assertNotIn("RUNNER_ROUTE_UNAVAILABLE", [item["code"] for item in report["anomalies"]])


class FakeTransportGitHub:
    """Records transport API calls; answers PR lookups from a head-branch -> PRs map."""

    def __init__(self, pulls_by_branch: dict[str, list[dict]], reports_by_branch: dict[str, dict] | None = None):
        self.pulls_by_branch = pulls_by_branch
        self.reports_by_branch = reports_by_branch or {}
        self.calls: list[tuple[str, str, dict | None, dict | None]] = []

    def __call__(self, token: str, api_url: str = "https://api.github.com"):
        return self

    def request(self, method, path, payload=None, params=None, allow_404=False):
        self.calls.append((method, path, payload, params))
        if method == "GET" and path.endswith("/pulls"):
            branch = params["head"].split(":", 1)[1]
            return list(self.pulls_by_branch.get(branch, []))
        if method == "GET" and "/contents/" in path:
            report = self.reports_by_branch.get(params["ref"])
            if report is None:
                return None
            return {"content": base64.b64encode(json.dumps(report).encode("utf-8")).decode("ascii")}
        if method == "GET" and "/labels/" in path:
            return {"name": "existing"}
        if method == "PATCH" and "/pulls/" in path:
            number = int(path.rsplit("/", 1)[1])
            return {"number": number, "state": payload.get("state", "open")}
        if method == "POST" and path.endswith("/pulls"):
            return {"number": 999, "state": "open"}
        return {}


class TransportRenameTests(unittest.TestCase):
    def run_transport(self, fake: FakeTransportGitHub, report: dict, *extra: str) -> dict:
        with tempfile.TemporaryDirectory() as directory:
            report_path = Path(directory) / "report.json"
            report_path.write_text(json.dumps(report), encoding="utf-8")
            argv = ["ci_health_transport.py", "--report", str(report_path), "--repository", "owner/repo", *extra]
            env = {"GITHUB_TOKEN": "test-token"}
            with mock.patch.object(transport, "GitHubClient", fake), \
                    mock.patch.object(sys, "argv", argv), \
                    mock.patch.dict(os.environ, env), \
                    mock.patch.dict(os.environ, {"GITHUB_OUTPUT": ""}), \
                    mock.patch.object(transport, "commit_report") as commit:
                self.assertEqual(transport.main(), 0)
                return {"commit": commit}

    @staticmethod
    def report(schema: str, status: str = "ANOMALY", fingerprint: str = "f" * 64) -> dict:
        return {"schema": schema, "status": status, "fingerprint": fingerprint}

    def test_legacy_constants_keep_the_names_the_external_trigger_watches(self):
        self.assertEqual(transport.LEGACY_TRANSPORT_BRANCH, "automation/clued-ci-health-event")
        self.assertEqual(transport.LEGACY_TRANSPORT_TITLE, "[Clued CI Health] anomaly event transport")
        self.assertEqual(
            transport.LEGACY_LABEL_SPECS[transport.TRANSPORT_LABEL]["description"],
            "Machine-owned Whimwren CI health anomaly transport",
        )
        self.assertTrue(transport.LEGACY_PR_BODY.startswith("<!-- clued-ci-health-event:v1 -->\n"))
        self.assertIn("anomaly transport for Clued CI Health.", transport.LEGACY_PR_BODY)
        self.assertEqual(transport.TRANSPORT_BRANCH, "automation/whimwren-ci-health-event")
        self.assertEqual(transport.TRANSPORT_TITLE, "[Whimwren CI Health] anomaly event transport")
        self.assertTrue(transport.PR_BODY.startswith("<!-- whimwren-ci-health-event:v1 -->\n"))
        self.assertNotIn("Clued", transport.PR_BODY)
        self.assertEqual(
            transport.LABEL_SPECS[transport.TRANSPORT_LABEL]["description"],
            "Machine-owned Whimwren CI health anomaly transport",
        )
        self.assertEqual(set(transport.LABEL_SPECS), set(transport.LEGACY_LABEL_SPECS))

    def test_writer_keeps_the_legacy_schema_and_readers_accept_both(self):
        self.assertEqual(health.SCHEMA, "clued.ci-health-report/v1")
        self.assertEqual(health.WHIMWREN_SCHEMA, "whimwren.ci-health-report/v1")
        both = {"clued.ci-health-report/v1", "whimwren.ci-health-report/v1"}
        self.assertEqual(health.ACCEPTED_SCHEMAS, both)
        self.assertEqual(transport.ACCEPTED_REPORT_SCHEMAS, both)

    def test_transport_accepts_both_report_schemas(self):
        for schema in ("clued.ci-health-report/v1", "whimwren.ci-health-report/v1"):
            fake = FakeTransportGitHub({})
            self.run_transport(fake, self.report(schema, status="HEALTHY"))
            self.assertFalse([call for call in fake.calls if call[0] != "GET"])

    def test_transport_rejects_an_unknown_schema(self):
        fake = FakeTransportGitHub({})
        with self.assertRaisesRegex(RuntimeError, "schema"):
            self.run_transport(fake, self.report("other.ci-health-report/v1"))

    def test_branch_selection_prefers_the_whimwren_pr_when_it_exists(self):
        for state in ("open", "closed"):
            fake = FakeTransportGitHub({
                transport.TRANSPORT_BRANCH: [{"number": 400, "state": state}],
                transport.LEGACY_TRANSPORT_BRANCH: [{"number": 295, "state": "open"}],
            })
            branch, pr = transport.select_transport(fake, "owner/repo", "owner")
            self.assertEqual(branch, transport.TRANSPORT_BRANCH)
            self.assertEqual(pr["number"], 400)

    def test_branch_selection_falls_back_to_the_legacy_pr(self):
        fake = FakeTransportGitHub({transport.LEGACY_TRANSPORT_BRANCH: [{"number": 295, "state": "open"}]})
        branch, pr = transport.select_transport(fake, "owner/repo", "owner")
        self.assertEqual(branch, transport.LEGACY_TRANSPORT_BRANCH)
        self.assertEqual(pr["number"], 295)
        branch, pr = transport.select_transport(FakeTransportGitHub({}), "owner/repo", "owner")
        self.assertEqual((branch, pr), (transport.LEGACY_TRANSPORT_BRANCH, None))

    def test_reopened_legacy_pr_keeps_the_legacy_body(self):
        fake = FakeTransportGitHub({transport.LEGACY_TRANSPORT_BRANCH: [{"number": 295, "state": "closed"}]})
        result = self.run_transport(fake, self.report("whimwren.ci-health-report/v1"))
        patches = [call for call in fake.calls if call[0] == "PATCH" and call[1].endswith("/pulls/295")]
        self.assertEqual(patches[0][2], {"state": "open", "body": transport.LEGACY_PR_BODY})
        self.assertEqual(result["commit"].call_args.args[3], transport.LEGACY_TRANSPORT_BRANCH)
        self.assertFalse([call for call in fake.calls if call[0] == "POST" and call[1].endswith("/pulls")])
        label_reads = [call[1] for call in fake.calls if call[0] == "GET" and "/labels/" in call[1]]
        self.assertEqual(len(label_reads), 2)
        self.assertFalse([call for call in fake.calls if call[0] in {"PATCH", "POST"} and "/labels/" in call[1]])
        self.assertTrue([call for call in fake.calls if call[0] == "POST" and call[1].endswith("/issues/295/labels")])

    def test_new_legacy_pr_is_created_with_the_legacy_title_and_body(self):
        fake = FakeTransportGitHub({})
        self.run_transport(fake, self.report("whimwren.ci-health-report/v1"))
        created = [call[2] for call in fake.calls if call[0] == "POST" and call[1].endswith("/pulls")]
        self.assertEqual(created[0]["head"], transport.LEGACY_TRANSPORT_BRANCH)
        self.assertEqual(created[0]["title"], transport.LEGACY_TRANSPORT_TITLE)
        self.assertEqual(created[0]["body"], transport.LEGACY_PR_BODY)

    def test_whimwren_pr_gets_the_whimwren_body_once_it_exists(self):
        fake = FakeTransportGitHub({transport.TRANSPORT_BRANCH: [{"number": 400, "state": "closed"}]})
        result = self.run_transport(fake, self.report("whimwren.ci-health-report/v1"))
        patches = [call for call in fake.calls if call[0] == "PATCH" and call[1].endswith("/pulls/400")]
        self.assertEqual(patches[0][2], {"state": "open", "body": transport.PR_BODY})
        self.assertEqual(result["commit"].call_args.args[3], transport.TRANSPORT_BRANCH)

    def test_ensure_labels_only_creates_missing_labels(self):
        class Labels:
            def __init__(self):
                self.calls = []

            def request(self, method, path, payload=None, params=None, allow_404=False):
                self.calls.append((method, path, payload))
                if method == "GET" and path.endswith("/do-not-merge"):
                    return {"name": "do-not-merge"}
                return None if method == "GET" else {}

        client = Labels()
        transport.ensure_labels(client, "owner/repo", transport.LEGACY_LABEL_SPECS)
        writes = [call for call in client.calls if call[0] != "GET"]
        self.assertEqual(writes, [("POST", "/repos/owner/repo/labels", {
            "name": transport.TRANSPORT_LABEL,
            **transport.LEGACY_LABEL_SPECS[transport.TRANSPORT_LABEL],
        })])


class TransportReaderTests(unittest.TestCase):
    class Contents:
        def __init__(self, reports: dict[str, dict]):
            self.reports = reports
            self.refs: list[str] = []

        def get(self, path, params=None):
            self.refs.append(params["ref"])
            report = self.reports.get(params["ref"])
            if report is None:
                raise RuntimeError(f"GitHub API GET {path} failed (404): Not Found")
            return {"content": base64.b64encode(json.dumps(report).encode("utf-8")).decode("ascii")}

    def test_reader_falls_back_to_the_legacy_branch(self):
        client = self.Contents({health.LEGACY_TRANSPORT_REF: {"schema": "clued.ci-health-report/v1", "marker": "legacy"}})
        report = health.read_transport_report(client, "owner/repo")
        self.assertEqual(report["marker"], "legacy")
        self.assertEqual(client.refs, ["automation/whimwren-ci-health-event", "automation/clued-ci-health-event"])

    def test_reader_prefers_the_whimwren_branch(self):
        client = self.Contents({
            health.TRANSPORT_REF: {"schema": "whimwren.ci-health-report/v1", "marker": "new"},
            health.LEGACY_TRANSPORT_REF: {"schema": "clued.ci-health-report/v1", "marker": "legacy"},
        })
        self.assertEqual(health.read_transport_report(client, "owner/repo")["marker"], "new")
        self.assertEqual(client.refs, [health.TRANSPORT_REF])

    def test_reader_without_any_report_returns_no_previous_delays(self):
        client = self.Contents({})
        self.assertIsNone(health.read_transport_report(client, "owner/repo"))
        self.assertEqual(health.collect_previous_delay_jobs(client, "owner/repo"), [])

    def test_analyzer_skips_a_healthy_report_of_either_schema(self):
        for schema in ("clued.ci-health-report/v1", "whimwren.ci-health-report/v1"):
            with tempfile.TemporaryDirectory() as directory:
                report_path = Path(directory) / "report.json"
                report_path.write_text(json.dumps({"schema": schema, "status": "HEALTHY"}), encoding="utf-8")
                argv = ["ci_health_analyze.py", "--report", str(report_path), "--output", str(Path(directory) / "out.md")]
                with mock.patch.object(sys, "argv", argv):
                    self.assertEqual(analyzer.main(), 0)


if __name__ == "__main__":
    unittest.main()
