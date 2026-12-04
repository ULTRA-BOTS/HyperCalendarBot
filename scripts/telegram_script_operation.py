"""Private bounded operational logs for read-only Telegram command entrypoints."""

import asyncio
import os
import sys
import tempfile
import time
from collections.abc import Awaitable, Callable


def run_logged_script(operation: str, main: Callable[[], Awaitable[None]]) -> None:
    """Keep stdout for JSON; never log arguments, payloads or exception text."""
    fd = None
    path = None
    try:
        fd, path = tempfile.mkstemp(prefix="hypercal-" + operation + "-", suffix=".log", dir="/tmp")
        os.fchmod(fd, 0o600)
    except OSError as error:
        if fd is not None:
            os.close(fd)
        if path is not None:
            try:
                os.unlink(path)
            except OSError:
                pass
        print(f"Operational log unavailable: {type(error).__name__}", file=sys.stderr, flush=True)
        raise SystemExit(1) from None
    previous_mask = os.umask(0o077)
    exit_code = 0
    try:
        with os.fdopen(fd, "w") as audit:
            print(f"Started operation={operation} log={path}", file=sys.stderr, flush=True)
            audit.write(f"start operation={operation} at={time.time_ns()}\n")
            audit.flush()
            try:
                asyncio.run(main())
            except SystemExit as error:
                exit_code = error.code if isinstance(error.code, int) else 1
                raise
            except Exception as error:
                exit_code = 1
                audit.write(f"error_type={type(error).__name__}\n")
                print(f"Operation failed: {type(error).__name__}", file=sys.stderr, flush=True)
                raise SystemExit(1) from None
            finally:
                audit.write(f"end operation={operation} at={time.time_ns()} exit={exit_code}\n")
                audit.flush()
    except OSError as error:
        exit_code = 1
        print(f"Operational log failed: {type(error).__name__}", file=sys.stderr, flush=True)
        raise SystemExit(1) from None
    finally:
        os.umask(previous_mask)
        print(f"Finished operation={operation} exit={exit_code} log={path}", file=sys.stderr, flush=True)
