"""Exercise first aid with fake Docker/probes and real local locks and receipts."""

import fcntl
import importlib.util
import json
import sys
import tempfile
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/hcb-first-aid.py"
NOW = 1_800_000_000
INCIDENT = NOW - 90
HOST_BOOT = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
UPTIME = 10_000


def stamp(epoch):
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat().replace("+00:00", "Z")


class FirstAidTest(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SCRIPT.is_file(), "No local liveness recovery helper is available")
        spec = importlib.util.spec_from_file_location("hcb_first_aid", SCRIPT)
        self.aid = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = self.aid
        spec.loader.exec_module(self.aid)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = self.aid.Store(self.root / "first-aid")
        self.deploy_lock = self.root / "deploy.lock"
        self.deploy_lock.touch()
        self.boot = self.aid.Boot("a" * 64, "sha256:" + "b" * 64, stamp(NOW - 600))
        self.sample = self.aid.Observation(
            NOW,
            self.boot,
            "running",
            "unhealthy",
            "bot_not_started",
            True,
            False,
            self.aid.HostClock(HOST_BOOT, UPTIME),
            UPTIME - 600,
        )
        self.host = FakeHost(self.sample, self.deploy_lock, self.store)

    def run_aid(self, incident=None, *, expected_boot=None, reconcile=False):
        return self.aid.run_first_aid(
            self.host,
            self.store,
            incident,
            expected_boot=expected_boot or self.host.samples[0].boot,
            reconcile=reconcile,
        )

    def test_decision_rejects_non_process_failures(self):
        cases = [
            ({"health": "ok"}, "healthy"),  # The incident controller may see /ready=503.
            (
                {
                    "process_started": UPTIME - 179,
                    "boot": replace(self.boot, started_at=stamp(NOW - 179)),
                },
                "startup_grace",
            ),
            ({"process_started": None}, "clock_unverified"),
            ({"container_state": "exited"}, "container_not_running"),
            ({"container_state": "restarting"}, "container_not_running"),
            ({"container_state": "paused"}, "container_not_running"),
            ({"maintenance": True}, "maintenance"),
            ({"health": "unexpected_response"}, "liveness_uncertain"),
            ({"health": "timeout"}, "liveness_uncertain"),
            ({"docker_health": "healthy"}, "liveness_uncertain"),
            ({"redis_healthy": False}, "dependency_not_healthy"),
            ({"health": "dependency_error"}, "dependency_not_healthy"),
        ]
        for fields, reason in cases:
            with self.subTest(fields=fields):
                sample = replace(self.sample, **fields)
                self.assertEqual(self.aid.eligibility(sample), reason)
                self.host.samples = [sample]
                self.assertEqual(self.run_aid(INCIDENT).reason, reason)
        self.assertEqual(self.host.restarts, [])
        self.assertFalse(self.store.path.exists())

    def test_default_reports_without_persisting_or_restarting(self):
        outcome = self.run_aid()
        self.assertEqual(
            (outcome.outcome, outcome.reason), ("declined", "explicit_recovery_required")
        )
        self.assertFalse(self.store.path.exists())
        self.assertEqual(self.host.restarts, [])

    def test_shared_deploy_lock_contention_and_missing_lock_decline(self):
        with self.aid.file_lock(self.deploy_lock):
            self.assertEqual(self.run_aid(INCIDENT).reason, "deploy_lock_busy")
        self.deploy_lock.unlink()
        self.assertEqual(self.run_aid(INCIDENT).reason, "deploy_lock_unavailable")
        self.assertFalse(self.deploy_lock.exists())
        self.assertEqual(self.host.restarts, [])

    def test_rechecks_health_and_container_generation_under_deploy_lock(self):
        scenarios = [
            (replace(self.sample, health="ok"), "healthy"),
            (
                replace(self.sample, boot=replace(self.boot, container_id="c" * 64)),
                "identity_changed",
            ),
            (
                replace(self.sample, boot=replace(self.boot, started_at=stamp(NOW - 2))),
                "identity_changed",
            ),
            (
                replace(self.sample, boot=replace(self.boot, image="sha256:" + "c" * 64)),
                "identity_changed",
            ),
        ]
        for updated, reason in scenarios:
            with self.subTest(reason=reason, boot=updated.boot):
                self.host.samples = [self.sample, updated]
                self.assertEqual(self.run_aid(INCIDENT).reason, reason)
        self.assertEqual(self.host.restarts, [])
        self.assertFalse((self.store.path / "receipt.json").exists())

    def test_state_lock_contention_or_corruption_cannot_spend_budget(self):
        self.store.path.mkdir(mode=0o700)
        (self.store.path / "lock").touch(mode=0o600)
        with self.aid.file_lock(self.store.path / "lock"):
            self.assertEqual(self.run_aid(INCIDENT).reason, "state_lock_busy")
        invalid = self.store.path / "receipt.json"
        invalid.write_text('{"incident": 1}')
        invalid.chmod(0o600)
        self.assertEqual(self.run_aid(INCIDENT).reason, "state_unavailable")
        self.assertEqual(invalid.read_text(), '{"incident": 1}')
        self.assertEqual(self.host.restarts, [])

    def test_restart_first_persists_evidence_and_holds_both_locks(self):
        outcome = self.run_aid(INCIDENT)
        self.assertEqual(outcome.outcome, "attempted")
        self.assertEqual(self.host.restarts, [self.boot.container_id])
        self.assertEqual(self.host.receipt_at_restart["command"], "unknown")
        self.assertEqual(self.host.receipt_at_restart["incident"], INCIDENT)
        before = self.host.receipt_at_restart["before"]
        self.assertEqual(
            (before["boot"]["image"], before["health"]), (self.boot.image, "bot_not_started")
        )
        self.assertEqual((self.store.path / "receipt.json").stat().st_mode & 0o777, 0o600)

    def test_cooldown_blocks_a_new_incident_even_after_proven_recovery(self):
        self.run_aid(INCIDENT)
        next_boot = replace(self.boot, started_at=stamp(NOW + 7))
        self.host.samples = [
            replace(
                self.sample,
                checked_at=NOW + 187,
                boot=next_boot,
                health="ok",
                process_started=UPTIME + 7,
            )
        ]
        self.assertEqual(self.run_aid(reconcile=True).outcome, "recovered")
        self.host.samples = [replace(self.host.samples[0], health="bot_not_started")]
        self.assertEqual(self.run_aid(NOW + 186).reason, "cooldown")
        self.host.samples = [replace(self.host.samples[0], checked_at=NOW + 1988)]
        self.assertEqual(self.run_aid(INCIDENT).reason, "incident_budget_used")
        self.assertEqual(self.run_aid(NOW + 1800).outcome, "attempted")
        self.assertEqual(self.host.restarts, [self.boot.container_id, self.boot.container_id])

    def test_forward_wall_clock_jump_cannot_bypass_cooldown(self):
        self.run_aid(INCIDENT)
        self.host.samples = [replace(self.sample, checked_at=NOW + 210, health="ok")]
        self.assertEqual(self.run_aid(reconcile=True).outcome, "recovered")
        self.host.samples = [replace(self.sample, checked_at=NOW + 420)]
        self.host.wall_clock_jump = 3600
        self.assertEqual(self.run_aid(NOW + 4000).reason, "cooldown")
        self.assertEqual(self.host.restarts, [self.boot.container_id])

    def test_clock_jump_cannot_skip_process_startup_grace(self):
        fresh_boot = replace(self.boot, started_at=stamp(NOW - 120))
        self.host.samples = [replace(self.sample, boot=fresh_boot, process_started=UPTIME - 120)]
        self.host.wall_clock_jump = 3600
        self.assertEqual(self.run_aid(INCIDENT).reason, "startup_grace")
        self.assertEqual(self.host.restarts, [])

    def test_unknown_completion_is_not_restarted_on_new_incident(self):
        self.host.restart_result = "unknown"
        self.assertEqual(self.run_aid(INCIDENT).outcome, "pending")
        self.host.samples = [replace(self.sample, checked_at=NOW + 60)]
        self.assertEqual(self.run_aid(INCIDENT).outcome, "pending")
        self.host.samples = [replace(self.sample, checked_at=NOW + 1900)]
        outcome = self.run_aid(NOW + 1899)
        self.assertEqual(
            (outcome.outcome, outcome.reason, outcome.escalate),
            ("declined", "restart_not_observed", True),
        )
        self.assertEqual(self.host.restarts, [self.boot.container_id])

    def test_unknown_completion_reconciles_against_a_real_boot_and_probe(self):
        self.host.restart_result = "unknown"
        self.run_aid(INCIDENT)
        next_boot = replace(self.boot, started_at=stamp(NOW + 5))
        self.host.samples = [
            replace(
                self.sample,
                checked_at=NOW + 184,
                boot=next_boot,
                health="ok",
                process_started=UPTIME + 5,
            )
        ]
        self.assertEqual(self.run_aid().reason, "startup_grace")
        self.host.samples = [
            replace(self.host.samples[0], checked_at=NOW + 185, health="bot_not_started")
        ]
        self.assertTrue(self.run_aid().escalate)
        self.host.samples = [replace(self.host.samples[0], health="ok")]
        outcome = self.run_aid(reconcile=True)
        self.assertEqual((outcome.outcome, outcome.reason), ("recovered", "new_boot_healthy"))
        self.assertEqual(self.host.restarts, [self.boot.container_id])

    def test_identity_change_after_receipt_cancels_before_mutation(self):
        changed = replace(self.sample, boot=replace(self.boot, container_id="c" * 64))
        self.host.samples = [self.sample, self.sample, changed]
        self.assertEqual(self.run_aid(INCIDENT).reason, "identity_changed")
        self.assertEqual(self.host.restarts, [])

    def test_health_recovery_after_receipt_cancels_before_mutation(self):
        self.host.samples = [self.sample, self.sample, replace(self.sample, health="ok")]
        self.assertEqual(self.run_aid(INCIDENT).reason, "healthy")
        self.assertEqual(self.host.restarts, [])

    def test_controller_cannot_authorize_a_different_generation(self):
        self.host.samples = [replace(self.sample, boot=replace(self.boot, container_id="c" * 64))]
        self.assertEqual(self.run_aid(INCIDENT, expected_boot=self.boot).reason, "identity_changed")
        self.assertEqual(self.host.restarts, [])

    def test_continually_young_boots_do_not_extend_reconciliation(self):
        self.run_aid(INCIDENT)
        for elapsed in (100, 250, 360):
            new_boot = replace(self.boot, started_at=stamp(NOW + elapsed - 30))
            self.host.samples = [
                replace(
                    self.sample,
                    checked_at=NOW + elapsed,
                    boot=new_boot,
                    process_started=UPTIME + elapsed - 30,
                )
            ]
            outcome = self.run_aid(reconcile=True)
            self.assertEqual(outcome.outcome, "pending" if elapsed < 360 else "declined")
        self.assertEqual((outcome.reason, outcome.escalate), ("reconciliation_deadline", True))
        self.assertEqual(self.host.restarts, [self.boot.container_id])

    def test_exited_replacement_does_not_get_startup_grace(self):
        self.run_aid(INCIDENT)
        replacement = replace(self.boot, started_at=stamp(NOW + 190))
        self.host.samples = [
            replace(
                self.sample,
                checked_at=NOW + 200,
                boot=replacement,
                container_state="exited",
                process_started=None,
            )
        ]
        outcome = self.run_aid(reconcile=True)
        self.assertEqual(
            (outcome.outcome, outcome.reason, outcome.escalate),
            ("declined", "container_not_running", True),
        )
        self.assertEqual(self.host.restarts, [self.boot.container_id])

    def test_reconciliation_repeats_a_durable_recovery_verdict(self):
        self.run_aid(INCIDENT)
        self.host.samples = [replace(self.sample, checked_at=NOW + 220, health="ok")]
        first = self.run_aid(reconcile=True)
        repeated = self.run_aid(reconcile=True)
        self.assertEqual(
            (first.outcome, repeated.outcome, repeated.incident),
            ("recovered", "recovered", INCIDENT),
        )
        self.assertEqual(self.host.restarts, [self.boot.container_id])

    def test_docker_adapter_only_restarts_the_inspected_bot_id(self):
        host = self.aid.LocalHost(self.store.path)
        host.deploy_lock = self.deploy_lock
        restarted = []
        curl_result = (0, b"ok\n200")
        compose_project = "hypercalinvntrmru"

        def invoke(argv, deadline, *, pass_fds=()):
            if argv[0] == "timeout":
                self.assertEqual(argv[1:3], ("--signal=KILL", "20s"))
                argv = argv[3:]
            else:
                self.assertGreater(deadline, 0)
            if argv[0] == "curl":
                self.assertEqual(argv[-1], "http://127.0.0.1:3001/health")
                return curl_result
            self.assertEqual(argv[:3], ("docker", "--host", "unix:///var/run/docker.sock"))
            if argv[3] == "restart":
                self.assertEqual(len(pass_fds), 1, "Docker child must inherit the deploy lock")
                self.assertEqual(Path(f"/proc/self/fd/{pass_fds[0]}").resolve(), self.deploy_lock)
                restarted.append(argv[4:])
                return 0, b""
            self.assertEqual(argv[3:6], ("inspect", "--type=container", "--format"))
            if argv[-1] == "hypercal-redis":
                return 0, b"/hypercal-redis running healthy\n"
            self.assertEqual(argv[-1], "hypercal-bot")
            self.assertNotIn("Env", argv[6])
            return 0, (
                f"/hypercal-bot {self.boot.container_id} {self.boot.image} "
                f"{self.boot.started_at} 4321 running unhealthy\t{compose_project}\tbot\t"
                '[{"HostIp":"0.0.0.0","HostPort":"3001"}]\t'
                '["CMD","curl","-f","http://localhost:3311/health"]\n'
            ).encode()

        with (
            patch.object(self.aid, "invoke", side_effect=invoke),
            patch.object(self.aid.time, "time", return_value=NOW),
            patch.object(self.aid.time, "sleep"),
            patch.object(self.aid, "host_clock", return_value=self.sample.clock),
            patch.object(self.aid, "process_start", return_value=self.sample.process_started),
        ):

            def recover():
                return self.aid.run_first_aid(host, self.store, INCIDENT, expected_boot=self.boot)

            self.assertEqual(recover().reason, "healthy")
            curl_result = 28, b""
            self.assertEqual(recover().reason, "liveness_uncertain")
            curl_result = 0, b"error\n503"
            self.assertEqual(recover().reason, "dependency_not_healthy")
            curl_result = 0, b"bot not started\n503"
            compose_project = "not-production"
            self.assertEqual(recover().reason, "container_unverified")
            compose_project = "hypercalinvntrmru"
            outcome = recover()
        self.assertEqual(outcome.outcome, "attempted")
        self.assertEqual(restarted, [("--timeout", "10", self.boot.container_id)])

    def test_unrecognized_health_response_is_not_a_restart_signal(self):
        with patch.object(self.aid, "invoke", return_value=(0, b"ai chain down\n503")):
            self.assertEqual(self.aid.local_health(), "unexpected_response")

    def test_curl_connect_error_requires_confirmed_loopback_refusal(self):
        with (
            patch.object(self.aid, "invoke", return_value=(7, b"")),
            patch.object(
                self.aid.socket,
                "create_connection",
                side_effect=[TimeoutError, ConnectionRefusedError],
            ),
        ):
            self.assertEqual(self.aid.local_health(), "probe_unavailable")
            self.assertEqual(self.aid.local_health(), "connection_failed")


class FakeHost:
    def __init__(self, sample, deploy_lock, store):
        self.samples = [sample]
        self.deploy_lock = deploy_lock
        self.store = store
        self.restarts = []
        self.restart_result = "accepted"
        self.receipt_at_restart = None
        self.wall_clock_jump = 0

    def snapshot(self):
        sample = self.samples.pop(0) if len(self.samples) > 1 else self.samples[0]
        return replace(
            sample,
            checked_at=sample.checked_at + self.wall_clock_jump,
            clock=replace(sample.clock, uptime=sample.checked_at - NOW + UPTIME),
        )

    def wait_for_confirmation(self):
        pass  # Production waits between probes; fake observations already encode their sequence.

    def restart(self, container_id, deploy_fd):
        if Path(f"/proc/self/fd/{deploy_fd}").resolve() != self.deploy_lock:
            raise AssertionError("wrong inherited lock")
        for path in (self.deploy_lock, self.store.path / "lock"):
            with path.open("rb") as fd:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                raise AssertionError(f"Restart attempted outside {path.name}")
        self.receipt_at_restart = json.loads((self.store.path / "receipt.json").read_text())
        self.restarts.append(container_id)
        return self.restart_result


if __name__ == "__main__":
    unittest.main()
