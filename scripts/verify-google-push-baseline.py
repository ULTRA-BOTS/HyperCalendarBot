#!/usr/bin/env python3
"""Temporary GH-692 proof in the established isolated PR CI job; remove after retaining evidence."""
from __future__ import annotations

import datetime
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile
import time

BASE = "60b853c9a678b93d4fe1163c5ea847aab9ba4fdb"
TEST = "test/services/google/push-version.test.ts"
CASE = "an edit during create stays pending and updates the same confirmed Google copy"
LOG = logging.getLogger("hcb-692-baseline")
evidence_dir: Path | None = None


def checked(label: str, args: list[str], *, strip: bool = True) -> str:
    started = time.monotonic()
    LOG.info("Starting %s", label)
    result = subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    LOG.info("Finished %s: exit=%s elapsed=%.3fs", label, result.returncode, time.monotonic() - started)
    if result.returncode:
        LOG.error("%s output:\n%s", label, result.stdout)
        raise subprocess.CalledProcessError(result.returncode, args, result.stdout)
    return result.stdout.strip() if strip else result.stdout


def git(*args: str) -> str:
    return checked("Git " + " ".join(args), ["git", *args])


def restore_source() -> None:
    git("restore", "--source=HEAD", "--worktree", "--", "src")
    git("diff", "--exit-code", "HEAD", "--", "src")
    if git("status", "--porcelain", "--untracked-files=all", "--", "src"):
        raise SystemExit("Source has tracked or untracked leftovers after restoration")


def interrupted(number: int, _frame: object) -> None:
    LOG.warning("Signal %s interrupted replay; restoring current source", number)
    raise SystemExit(128 + number)


def record_candidate_checkout(metadata: dict[str, object], head: str, base: str) -> None:
    checkout = git("rev-parse", "HEAD")
    # Raw headers retain the merge parents even when actions/checkout fetched a shallow commit.
    headers = git("cat-file", "-p", "HEAD").split("\n\n", 1)[0].splitlines()
    parents = [line.removeprefix("parent ") for line in headers if line.startswith("parent ")]
    metadata["candidate_checkout"] = checkout
    metadata["candidate_tree"] = git("rev-parse", "HEAD^{tree}")
    metadata["candidate_source_tree"] = git("rev-parse", "HEAD:src")
    metadata["candidate_parents"] = parents
    metadata["workflow_base_commit"] = base
    metadata["workflow_checkout_commit"] = os.environ.get("GITHUB_SHA")
    metadata["checkout_is_pr_head"] = checkout == head
    if checkout == head:
        metadata["candidate_relationship"] = "literal_pr_head"
    elif parents == [base, head]:
        metadata["candidate_relationship"] = "pull_request_merge_of_event_base_and_head"
    else:
        raise SystemExit("Cannot prove the checkout is the PR head or its expected GitHub merge")


def verify_candidate(metadata: dict[str, object]) -> str:
    head = os.environ.get("PR_HEAD_SHA", "")
    base = os.environ.get("PR_BASE_SHA", "")
    if re.fullmatch(r"[0-9a-f]{40}", head) is None or re.fullmatch(r"[0-9a-f]{40}", base) is None:
        raise SystemExit("PR head and base identities must be supplied by the established workflow")
    git("diff", "--exit-code", "HEAD", "--", "src")
    if git("status", "--porcelain", "--untracked-files=all", "--", "src"):
        raise SystemExit("Source must be clean before replay")
    record_candidate_checkout(metadata, head, base)
    committed_test = checked("Read committed public fixture", ["git", "show", f"HEAD:{TEST}"], strip=False)
    committed_test_hash = hashlib.sha256(committed_test.encode()).hexdigest()
    working_test_hash = hashlib.sha256(Path(TEST).read_bytes()).hexdigest()
    metadata["committed_test_sha256"] = committed_test_hash
    metadata["working_test_sha256_before"] = working_test_hash
    if working_test_hash != committed_test_hash:
        raise SystemExit("Public fixture differs from the committed candidate checkout")
    metadata["candidate_inputs_sha256"] = {
        name: hashlib.sha256(Path(name).read_bytes()).hexdigest()
        for name in [
            "package.json", "bun.lock", "bunfig.toml",
            "test/helpers/google-push-ack-receipt.ts", "test/helpers/google-sync-mocks.ts",
        ]
    }
    return committed_test_hash


def fetch_baseline(metadata: dict[str, object]) -> None:
    metadata["stage"] = "fetch_baseline"
    git("fetch", "--no-tags", "--depth=1", "origin", BASE)
    if git("rev-parse", f"{BASE}^{{commit}}") != BASE:
        raise SystemExit("Exact baseline commit missing")
    metadata["baseline_source_tree"] = git("rev-parse", f"{BASE}:src")
    baseline_paths = set(git("ls-tree", "-r", "--name-only", BASE, "--", "src").splitlines())
    candidate_paths = set(git("ls-tree", "-r", "--name-only", "HEAD", "--", "src").splitlines())
    baseline_only = sorted(baseline_paths - candidate_paths)
    metadata["baseline_only_source_paths"] = baseline_only
    # Refuse before mutation rather than introduce untracked files that restore cannot remove.
    if baseline_only:
        raise SystemExit("Baseline has source files absent from the candidate; this bounded proof refuses to introduce them")


def run_baseline_case(metadata: dict[str, object], captured: dict[str, str]) -> None:
    metadata["baseline_outcome"] = "running"
    LOG.info("Running the single public contract baseline case: %s; limit=90s", CASE)
    began = time.monotonic()
    try:
        result = subprocess.run(
            ["bun", "test", TEST, "--test-name-pattern", CASE],
            text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=90,
            env={**os.environ, "NO_COLOR": "1", "FORCE_COLOR": "0"},
        )
    except subprocess.TimeoutExpired as error:
        partial = error.stdout or ""
        output = partial.decode(errors="replace") if isinstance(partial, bytes) else partial
        captured["output"] = output
        metadata["baseline_outcome"] = "timeout"
        metadata["baseline_timeout_seconds"] = 90
        LOG.error("Baseline exceeded 90s; actual outcome is timeout, not expected regression proof. Partial output:\n%s", output)
        raise
    output = result.stdout
    captured["output"] = output
    metadata["baseline_exit_code"] = result.returncode
    metadata["baseline_elapsed_seconds"] = time.monotonic() - began
    LOG.info("Baseline exit=%s elapsed=%.3fs", result.returncode, metadata["baseline_elapsed_seconds"])
    text = re.sub(r"\x1b\[[0-9;]*m", "", output)
    expected_failure = (
        result.returncode != 0
        and re.search(r"Expected:\s*\"pending_push\"", text) is not None
        and re.search(r"Received:\s*\"synced\"", text) is not None
        and re.search(r"\b1 fail\b", text) is not None
        and re.search(r"\b0 pass\b", text) is not None
        and any("(fail)" in line and CASE in line for line in text.splitlines())
    )
    metadata["expected_behavior_failure"] = expected_failure
    metadata["baseline_outcome"] = "expected_behavior_failure" if expected_failure else "unexpected_result"
    LOG.info("Baseline output:\n%s", text)
    if not expected_failure:
        raise SystemExit("Baseline did not fail specifically because the old acknowledgement settled a later edit")


def restore_and_record(
    evidence: Path,
    metadata: dict[str, object],
    output: str,
    replay_started: bool,
    committed_test_hash: str | None,
) -> None:
    (evidence / "baseline-red.log").write_text(output)
    try:
        if replay_started:
            LOG.info("Restoring candidate source before the ordinary full suite")
            restore_source()
            metadata["candidate_source_restored"] = True
    except BaseException as error:
        metadata["restore_error"] = type(error).__name__ + ": " + str(error)
        raise
    finally:
        after_hash = hashlib.sha256(Path(TEST).read_bytes()).hexdigest() if Path(TEST).exists() else None
        metadata["working_test_sha256_after"] = after_hash
        metadata["fixture_matches_committed_candidate"] = committed_test_hash is not None and after_hash == committed_test_hash
        metadata["source_replay_started"] = replay_started
        metadata["output_sha256"] = hashlib.sha256(output.encode()).hexdigest()
        (evidence / "manifest.json").write_text(json.dumps(metadata, indent=2) + "\n")


def main(log_path: Path) -> None:
    global evidence_dir
    LOG.info("Validating the established GitHub PR CI environment")
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("GITHUB_EVENT_NAME") != "pull_request":
        raise SystemExit("Run this temporary proof only in the established GitHub PR CI job")

    # Create retained diagnostics before Git checks or fetch can fail.
    evidence = Path(os.environ["RUNNER_TEMP"]) / "hcb-692-baseline"
    evidence.mkdir(mode=0o700, exist_ok=False)
    evidence_dir = evidence
    metadata: dict[str, object] = {
        "baseline": BASE,
        "baseline_scope": "src only; dependencies, configuration, helpers and public fixture are from the candidate checkout",
        "pull_request_head": os.environ.get("PR_HEAD_SHA"),
        "run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
        "test": TEST,
        "case": CASE,
        "execution_log": str(log_path),
        "baseline_outcome": "not_started",
        "candidate_source_restored": False,
        "stage": "preflight",
    }
    captured = {"output": ""}
    replay_started = False
    committed_test_hash: str | None = None
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        committed_test_hash = verify_candidate(metadata)

        fetch_baseline(metadata)

        metadata["stage"] = "replay"
        (evidence / "source-replay-started").write_text("Only the isolated CI checkout's src tree is temporarily replaced.\n")
        replay_started = True
        git("restore", f"--source={BASE}", "--worktree", "--", "src")
        git("diff", "--exit-code", BASE, "--", "src")
        run_baseline_case(metadata, captured)
    except BaseException as error:
        metadata["failure_type"] = type(error).__name__
        metadata["failure_message"] = str(error)
        raise
    finally:
        restore_and_record(evidence, metadata, captured["output"], replay_started, committed_test_hash)
    if not metadata["fixture_matches_committed_candidate"]:
        raise SystemExit("Public contract fixture changed during replay")
    LOG.info("Verified precise src-only baseline defect and clean restored candidate; ordinary full CI suite follows")


def run() -> None:
    os.umask(0o077)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    log_dir = Path(tempfile.mkdtemp(prefix=f"hcb-692-baseline-{stamp}-", dir="/tmp"))
    log_path = log_dir / "execution.log"
    formatter = logging.Formatter("%(asctime)sZ %(levelname)s %(message)s")
    formatter.converter = time.gmtime
    LOG.setLevel(logging.INFO)
    for handler in [logging.StreamHandler(), logging.FileHandler(log_path, mode="x")]:
        handler.setFormatter(formatter)
        LOG.addHandler(handler)
    started = time.monotonic()
    exit_code = 0
    LOG.info("Started baseline verification. Execution log: %s", log_path)
    try:
        main(log_path)
    except BaseException as error:
        exit_code = error.code if isinstance(error, SystemExit) and isinstance(error.code, int) else 1
        LOG.exception("Baseline verification failed: %s", type(error).__name__)
        raise
    finally:
        LOG.info("Completed baseline verification: exit=%s elapsed=%.3fs. Execution log: %s",
                 exit_code, time.monotonic() - started, log_path)
        if evidence_dir is not None:
            try:
                shutil.copyfile(log_path, evidence_dir / "execution.log")
            except OSError:
                LOG.exception("Could not copy the execution log to the retained CI artifact; original log is %s", log_path)
                if exit_code == 0:
                    raise


if __name__ == "__main__":
    run()
