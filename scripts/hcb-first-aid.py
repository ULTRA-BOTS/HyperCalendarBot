#!/usr/bin/env python3
"""Host-local first aid for the incident controller, not an independent watchdog.

Only a corroborated /health failure on the same running bot generation is
eligible. A durable receipt reserves the sole attempt before Docker is called:
a lost Docker reply can mean the restart is still in progress, not failure.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import socket
import stat
import subprocess
import tempfile
import time
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from pathlib import Path

STARTUP_GRACE = 180
COOLDOWN = 30 * 60
RESTART_TIMEOUT = 20
RECONCILE_LIMIT = 360
BOT = "hypercal-bot"
COMPOSE_PROJECT = "hypercalinvntrmru"
BOOT_ID_PATH = Path("/proc/sys/kernel/random/boot_id")
DOCKER = ("docker", "--host", "unix:///var/run/docker.sock")
DEPLOY_LOCK = Path("/run/lock/odroid-deploy.lock")
STATE_DIR = Path("/var/lib/hcb-first-aid")
ID_PATTERN = re.compile(r"[a-f0-9]{64}")
STAMP_PATTERN = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z")
STATUS_FORMAT = "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}"


@dataclass(frozen=True)
class Boot:
    container_id: str
    image: str
    started_at: str


@dataclass(frozen=True)
class HostClock:
    boot_id: str
    uptime: float

    def since(self, earlier):
        # Across a host reboot, only the current uptime is a proven lower bound.
        return self.uptime - earlier.uptime if self.boot_id == earlier.boot_id else self.uptime


@dataclass(frozen=True)
class Observation:
    checked_at: float
    boot: Boot | None
    container_state: str
    docker_health: str
    health: str
    redis_healthy: bool | None
    maintenance: bool
    clock: HostClock
    process_started: float | None

    @property
    def process_age(self):
        return None if self.process_started is None else self.clock.uptime - self.process_started


@dataclass(frozen=True)
class Outcome:
    outcome: str
    reason: str
    escalate: bool = False
    observation: Observation | None = None
    incident: int | None = None


@dataclass(frozen=True)
class Receipt:
    incident: int
    before: Observation
    command: str = "unknown"
    settled_at: HostClock | None = None
    recovery_reason: str | None = None


class Refusal(Exception):
    """A controlled refusal with a safe diagnostic reason code."""


def boot_from_fields(container_id, image, started_at):
    if not (
        ID_PATTERN.fullmatch(container_id)
        and image.startswith("sha256:")
        and ID_PATTERN.fullmatch(image[7:])
        and STAMP_PATTERN.fullmatch(started_at)
    ):
        raise ValueError("invalid generation")
    datetime.fromisoformat(started_at)
    return Boot(container_id, image, started_at)


def eligibility(sample):
    """None only for a mature, running generation with corroborated process failure."""
    if sample.maintenance:
        return "maintenance"
    if sample.boot is None:
        return "container_unverified"
    if sample.container_state != "running":
        return "container_not_running"
    age = sample.process_age
    if age is None or age < 0:
        return "clock_unverified"
    if sample.health == "ok":
        return "healthy"
    if age < STARTUP_GRACE:
        return "startup_grace"
    if sample.health == "dependency_error":
        return "dependency_not_healthy"
    if (
        sample.health not in ("connection_failed", "bot_not_started")
        or sample.docker_health != "unhealthy"
    ):
        return "liveness_uncertain"
    if not sample.redis_healthy:
        return "dependency_not_healthy"
    return None


def reconcile_replacement(sample, previous, elapsed):
    if sample.container_state != "running":
        return Outcome("declined", "container_not_running", True)
    age = sample.process_age
    if age is None or age < STARTUP_GRACE:
        if elapsed >= RECONCILE_LIMIT:
            return Outcome("declined", "reconciliation_deadline", True)
        return Outcome("pending", "startup_grace")
    if sample.health != "ok":
        return Outcome("declined", "liveness_still_failed", True)
    boot = sample.boot
    same_container = (boot.container_id, boot.image) == (previous.container_id, previous.image)
    reason = "new_boot_healthy" if same_container else "different_generation_healthy"
    return Outcome("recovered", reason)


def reconcile_receipt(sample, receipt):
    """Infer service recovery, not causality, from a later stable local observation."""
    if sample.maintenance:
        return Outcome("declined", "maintenance")
    elapsed = sample.clock.since(receipt.before.clock)
    previous = receipt.before.boot
    if sample.boot and previous and sample.boot != previous:
        return reconcile_replacement(sample, previous, elapsed)
    if elapsed < RESTART_TIMEOUT + STARTUP_GRACE:
        return Outcome("pending", "restart_completion_unconfirmed")
    if eligibility(sample) == "healthy":
        return Outcome("recovered", "health_restored_without_restart_confirmation")
    return Outcome("declined", "restart_not_observed", True)


def decide(sample, receipt, incident):
    if receipt and receipt.settled_at is None:
        return reconcile_receipt(sample, receipt)
    reason = eligibility(sample)
    if reason:
        waiting = reason == "startup_grace"
        escalate = reason not in ("healthy", "startup_grace", "maintenance")
        return Outcome("pending" if waiting else "declined", reason, escalate)
    if incident is None:
        return Outcome("declined", "explicit_recovery_required")
    if not 0 < incident <= sample.checked_at:
        return Outcome("declined", "invalid_incident_time", True)
    if receipt and incident <= receipt.incident:
        return Outcome("declined", "incident_budget_used", True)
    if receipt and sample.clock.since(receipt.settled_at) < COOLDOWN:
        return Outcome("declined", "cooldown", True)
    return None


@contextmanager
def file_lock(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as fd:
        if not stat.S_ISREG(os.fstat(fd.fileno()).st_mode):
            raise OSError("not a regular lock file")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield fd.fileno()


@contextmanager
def recovery_lock(path, scope):
    lock = file_lock(path)
    try:
        fd = lock.__enter__()
    except BlockingIOError:
        raise Refusal(f"{scope}_lock_busy") from None
    except OSError:
        raise Refusal(f"{scope}_lock_unavailable") from None
    try:
        yield fd
    finally:
        lock.__exit__(None, None, None)


def ensure_private(info, file_type):
    if not file_type(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise OSError("unsafe state permissions")


class Store:
    def __init__(self, path):
        self.path = path
        self.receipt = path / "receipt.json"

    def lock(self):
        self.path.mkdir(mode=0o700, exist_ok=True)
        ensure_private(self.path.lstat(), stat.S_ISDIR)
        path = self.path / "lock"
        fd = os.open(path, os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            ensure_private(os.fstat(fd), stat.S_ISREG)
        finally:
            os.close(fd)
        return recovery_lock(path, "state")

    def read(self):
        try:
            ensure_private(self.path.lstat(), stat.S_ISDIR)
            with os.fdopen(
                os.open(self.receipt, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
            ) as fd:
                ensure_private(os.fstat(fd.fileno()), stat.S_ISREG)
                raw = json.loads(fd.read(4096))
        except FileNotFoundError:
            return None
        before = raw.pop("before")
        boot = boot_from_fields(**before.pop("boot"))
        before["clock"] = HostClock(**before["clock"])
        settled = raw.pop("settled_at")
        receipt = Receipt(
            before=Observation(boot=boot, **before),
            settled_at=HostClock(**settled) if settled is not None else None,
            **raw,
        )
        if (
            type(receipt.incident) is not int
            or not valid_clock(receipt.before.clock)
            or (receipt.settled_at is not None and not valid_clock(receipt.settled_at))
            or receipt.command not in ("unknown", "accepted", "cancelled")
            or not 0 < receipt.incident <= receipt.before.checked_at < float("inf")
        ):
            raise ValueError("invalid receipt")
        return receipt

    def write(self, receipt):
        with tempfile.NamedTemporaryFile(
            mode="w", dir=self.path, delete=False, prefix=".receipt-"
        ) as fd:
            temporary = Path(fd.name)
            try:
                json.dump(asdict(receipt), fd)
                fd.flush()
                os.fsync(fd.fileno())
                os.replace(temporary, self.receipt)
                sync_directory(self.path)
                if receipt.command == "unknown" and receipt.settled_at is None:
                    # The state directory itself may have been created by this action.
                    sync_directory(self.path.parent)
            finally:
                temporary.unlink(missing_ok=True)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def valid_clock(clock):
    return bool(re.fullmatch(r"[a-f0-9-]{36}", clock.boot_id)) and 0 <= clock.uptime < float("inf")


def host_clock():
    clock = HostClock(BOOT_ID_PATH.read_text().strip(), time.clock_gettime(time.CLOCK_BOOTTIME))
    if not valid_clock(clock):
        raise ValueError("invalid host clock")
    return clock


def process_start(pid):
    try:
        if not pid.isascii() or not pid.isdecimal() or int(pid) <= 0:
            return None
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return int(fields[19]) / os.sysconf("SC_CLK_TCK")
    except (OSError, IndexError, ValueError):
        # An exiting process cannot prove that its boot grace has elapsed.
        return None


def invoke(argv, timeout, *, pass_fds=()):
    try:
        result = subprocess.run(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            pass_fds=pass_fds,
            env={"PATH": os.defpath, "LC_ALL": "C"},
            check=False,
        )
        return result.returncode, result.stdout
    except subprocess.TimeoutExpired:
        return None, b""
    except OSError:
        return 127, b""


def local_health():
    code, body = invoke(
        (
            "curl",
            "--disable",
            "--noproxy",
            "*",
            "--max-time",
            "3",
            "--max-filesize",
            "64",
            "--silent",
            "--write-out",
            "\n%{http_code}",
            "http://127.0.0.1:3001/health",
        ),
        4,
    )
    if code in (None, 28):
        return "timeout"
    if code == 7:
        try:
            with socket.create_connection(("127.0.0.1", 3001), timeout=0.5):
                return "probe_unavailable"
        except ConnectionRefusedError:
            return "connection_failed"
        except OSError:
            return "probe_unavailable"
    if code == 0:
        return {
            b"ok\n200": "ok",
            b"error\n503": "dependency_error",
            b"bot not started\n503": "bot_not_started",
        }.get(body, "unexpected_response")
    return "probe_unavailable"


class LocalHost:
    deploy_lock = DEPLOY_LOCK

    def __init__(self, state_path):
        self.paused = state_path / "paused"

    def maintenance(self):
        try:
            self.paused.lstat()
        except FileNotFoundError:
            return False
        return True

    def inspect(self):
        fmt = "\t".join(
            (
                "{{.Name}} {{.Id}} {{.Image}} {{.State.StartedAt}} {{.State.Pid}} " + STATUS_FORMAT,
                '{{index .Config.Labels "com.docker.compose.project"}}',
                '{{index .Config.Labels "com.docker.compose.service"}}',
                '{{json (index .NetworkSettings.Ports "3311/tcp")}}',
                "{{json .Config.Healthcheck.Test}}",
            )
        )
        code, result = invoke((*DOCKER, "inspect", "--type=container", "--format", fmt, BOT), 4)
        if code != 0:
            return None, "unknown", "unknown", None
        try:
            identity, project, service, ports, check = result.decode("ascii").strip().split("\t")
            name, container_id, image, started_at, pid, state, health = identity.split()
            if (name, project, service) != ("/" + BOT, COMPOSE_PROJECT, "bot"):
                raise ValueError("unexpected container role")
            if state == "running" and not matches_health_route(ports, check):
                raise ValueError("unexpected health route")
            boot = boot_from_fields(container_id, image, started_at)
        except (ValueError, TypeError, AttributeError, KeyError):
            return None, "unknown", "unknown", None
        return (
            boot,
            state
            if state in ("running", "created", "paused", "restarting", "exited", "dead")
            else "unknown",
            health if health in ("healthy", "unhealthy", "starting", "none") else "unknown",
            process_start(pid) if state == "running" else None,
        )

    def snapshot(self):
        inspected = self.inspect()
        boot, state, docker_health, process_started = inspected
        health, redis_healthy = "not_probed", None
        if boot and state == "running":
            health = local_health()
            if health in ("connection_failed", "bot_not_started") and docker_health == "unhealthy":
                fmt = "{{.Name}} " + STATUS_FORMAT
                code, result = invoke(
                    (*DOCKER, "inspect", "--type=container", "--format", fmt, "hypercal-redis"), 4
                )
                redis_healthy = code == 0 and result.strip() == b"/hypercal-redis running healthy"
            if self.inspect() != inspected:
                boot, state, docker_health, health, process_started = (
                    None,
                    "unknown",
                    "unknown",
                    "identity_unverified",
                    None,
                )
        return Observation(
            time.time(),
            boot,
            state,
            docker_health,
            health,
            redis_healthy,
            self.maintenance(),
            host_clock(),
            process_started,
        )

    def wait_for_confirmation(self):
        time.sleep(5)

    def restart(self, container_id, deploy_fd):
        if not ID_PATTERN.fullmatch(container_id):
            raise ValueError("invalid container id")
        # The independent deadline and inherited flock outlive a killed caller.
        code, _ = invoke(
            (
                "timeout",
                "--signal=KILL",
                f"{RESTART_TIMEOUT}s",
                *DOCKER,
                "restart",
                "--timeout",
                "10",
                container_id,
            ),
            None,
            pass_fds=(deploy_fd,),
        )
        return "accepted" if code == 0 else "unknown"


def matches_health_route(ports, check):
    return json.loads(check) == ["CMD", "curl", "-f", "http://localhost:3311/health"] and any(
        binding["HostIp"] in ("0.0.0.0", "127.0.0.1") and binding["HostPort"] == "3001"
        for binding in json.loads(ports)
    )


def attempt_restart(host, store, first, incident):
    host.wait_for_confirmation()
    with recovery_lock(host.deploy_lock, "deploy") as deploy_fd, store.lock():
        receipt = store.read()
        current = host.snapshot()
        if not current.boot or current.boot != first.boot:
            return Outcome("declined", "identity_changed", True, current, incident)
        verdict = decide(current, receipt, incident)
        if verdict:
            return replace(verdict, observation=current, incident=incident)
        receipt = Receipt(incident, current)
        store.write(receipt)
        verified = host.snapshot()
        refusal = "identity_changed" if verified.boot != current.boot else eligibility(verified)
        if refusal:
            store.write(replace(receipt, command="cancelled", settled_at=verified.clock))
            return Outcome(
                "declined", refusal, refusal not in ("healthy", "maintenance"), verified, incident
            )
        command = host.restart(current.boot.container_id, deploy_fd)
        # Only positive acknowledgement adds information. A failed receipt update cannot undo the reservation.
        if command == "accepted":
            try:
                store.write(replace(receipt, command=command))
            except OSError:
                return Outcome("pending", "receipt_update_failed", True, current, incident)
            return Outcome("attempted", "restart_acknowledged", False, current, incident)
        return Outcome("pending", "restart_completion_unconfirmed", False, current, incident)


def reconcile_state(host, store):
    if not store.path.exists():
        sample = host.snapshot()
        return replace(decide(sample, None, None), observation=sample)
    with store.lock():
        sample, receipt = host.snapshot(), store.read()
        if receipt and receipt.recovery_reason and eligibility(sample) == "healthy":
            return Outcome("recovered", receipt.recovery_reason, False, sample, receipt.incident)
        verdict = decide(sample, receipt, None)
        if receipt and verdict.outcome == "recovered":
            store.write(replace(receipt, settled_at=sample.clock, recovery_reason=verdict.reason))
        if receipt and receipt.settled_at and verdict.reason == "explicit_recovery_required":
            verdict = Outcome("declined", "recurrent_liveness_failure", True)
        return replace(verdict, observation=sample, incident=receipt.incident if receipt else None)


def run_first_aid(host, store, incident=None, *, expected_boot=None, reconcile=False):
    sample = None
    try:
        if reconcile:
            return reconcile_state(host, store)
        sample, receipt = host.snapshot(), store.read()
        verdict = decide(sample, receipt, incident)
        if verdict:
            target = receipt.incident if receipt and receipt.settled_at is None else incident
            return replace(verdict, observation=sample, incident=target)
        if sample.boot != expected_boot:
            return Outcome("declined", "identity_changed", True, sample, incident)
        return attempt_restart(host, store, sample, incident)
    except Refusal as exc:
        return Outcome("declined", str(exc), not str(exc).endswith("_busy"), sample, incident)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        # Never reset corrupt evidence or admit an action when state or maintenance cannot be read.
        return Outcome("declined", "state_unavailable", True, sample, incident)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, epilog="Exit 0 emits one JSON outcome; invalid syntax exits 2."
    )
    action = parser.add_mutually_exclusive_group()
    action.add_argument(
        "--recover",
        type=int,
        metavar="INCIDENT_EPOCH",
        help="one recovery attempt for the controller's confirmed local incident (Unix seconds)",
    )
    action.add_argument(
        "--reconcile", action="store_true", help="record observed recovery without restarting"
    )
    parser.add_argument(
        "--expect-boot",
        nargs=3,
        metavar=("CONTAINER_ID", "IMAGE_DIGEST", "STARTED_AT"),
        help="generation observed by the controller; required with --recover",
    )
    args = parser.parse_args()
    if (args.recover is None) != (args.expect_boot is None):
        parser.error("--expect-boot is required with --recover and is invalid without it")
    try:
        expected_boot = boot_from_fields(*args.expect_boot) if args.expect_boot else None
    except ValueError:
        parser.error(
            "--expect-boot must contain a full ID, image digest and Docker start timestamp"
        )
    if (args.recover is not None or args.reconcile) and os.geteuid() != 0:
        result = Outcome("declined", "host_root_required", True, incident=args.recover)
    else:
        result = run_first_aid(
            LocalHost(STATE_DIR),
            Store(STATE_DIR),
            args.recover,
            expected_boot=expected_boot,
            reconcile=args.reconcile,
        )
    print(json.dumps(asdict(result), separators=(",", ":")))


if __name__ == "__main__":
    main()
