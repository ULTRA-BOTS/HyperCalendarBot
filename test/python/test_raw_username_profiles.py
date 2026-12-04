"""Actual read-only Telegram adapters with synthetic raw RPC boundaries, for CI only."""

import contextlib
import io
import json
import os
import runpy
import sys
import stat
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
SERVICE_ID = 51001
RECIPIENT = 52002
HANDLE = "active_secondary"
PRIVATE = "synthetic-private-profile-field"


def raw_user(**overrides):
    fields = {
        "id": RECIPIENT, "first_name": "Synthetic Person", "username": "primary_person",
        "deleted": False, "phone": PRIVATE, "access_hash": PRIVATE,
        "usernames": [
            types.SimpleNamespace(username=HANDLE, active=True, editable=False),
            types.SimpleNamespace(username="inactive_editable", active=False, editable=True),
        ],
    }
    fields.update(overrides)
    return types.SimpleNamespace(**fields)


def raw_request_module(name):
    module = types.ModuleType(name)
    module.ResolveUsername = lambda **kwargs: types.SimpleNamespace(**kwargs)
    module.GetUsers = lambda **kwargs: types.SimpleNamespace(**kwargs)
    return module


class RawProfileAdapters(unittest.IsolatedAsyncioTestCase):
    async def test_service_handle_lookup_invokes_raw_resolution_and_selects_returned_peer(self):
        namespace = None
        with patch.object(sys, "argv", ["resolve-username.py", HANDLE]):
            namespace = runpy.run_path(str(ROOT / "scripts" / "resolve-username.py"))
        app = types.SimpleNamespace(
            get_users=AsyncMock(side_effect=AssertionError("cached high-level lookup is forbidden")),
            invoke=AsyncMock(return_value=types.SimpleNamespace(
                peer=types.SimpleNamespace(user_id=RECIPIENT),
                users=[raw_user(id=RECIPIENT + 1), raw_user()],
            )),
        )
        with patch.dict(sys.modules, {
            "pyrogram.raw.functions.contacts": raw_request_module("pyrogram.raw.functions.contacts"),
        }):
            result = await namespace["resolve_with_retry"](app)
        self.assertEqual(result, {
            "id": RECIPIENT, "firstName": "Synthetic Person", "username": "primary_person",
            "activeUsernames": [HANDLE], "resolvedUsername": HANDLE,
        })
        self.assertEqual(app.invoke.await_args.args[0].username, HANDLE)
        app.get_users.assert_not_awaited()
        self.assertNotIn(PRIVATE, json.dumps(result))

    async def test_numeric_adapter_reads_raw_active_aliases_without_inheriting_handle_resolution(self):
        app = types.SimpleNamespace(
            connect=AsyncMock(return_value=True),
            get_me=AsyncMock(return_value=types.SimpleNamespace(id=SERVICE_ID)),
            initialize=AsyncMock(), stop=AsyncMock(), disconnect=AsyncMock(),
            resolve_peer=AsyncMock(return_value=types.SimpleNamespace(user_id=RECIPIENT)),
            invoke=AsyncMock(return_value=[raw_user(id=RECIPIENT + 1), raw_user()]),
            get_users=AsyncMock(side_effect=AssertionError("high-level alias rewrite is forbidden")),
        )
        pyrogram = types.ModuleType("pyrogram")
        pyrogram.Client = lambda *args, **kwargs: app
        output = io.StringIO()
        with (
            patch.dict(os.environ, {
                "MTPROTO_SERVICE_USER_ID": str(SERVICE_ID), "MTPROTO_API_ID": "123", "MTPROTO_API_HASH": "synthetic",
            }),
            patch.dict(sys.modules, {
                "pyrogram": pyrogram,
                "pyrogram.raw.functions.users": raw_request_module("pyrogram.raw.functions.users"),
                "mtproto_lock": types.SimpleNamespace(session_lock=contextlib.nullcontext),
            }),
            contextlib.redirect_stdout(output),
        ):
            namespace = runpy.run_path(str(ROOT / "scripts" / "get-user-info.py"))
            await namespace["main"](RECIPIENT)
        result = json.loads(output.getvalue())
        self.assertEqual(result, {
            "id": RECIPIENT, "firstName": "Synthetic Person", "username": "primary_person",
            "activeUsernames": [HANDLE],
        })
        self.assertNotIn("resolvedUsername", result)
        self.assertNotIn(PRIVATE, output.getvalue())
        app.resolve_peer.assert_awaited_once_with(RECIPIENT)
        app.get_users.assert_not_awaited()
        app.stop.assert_awaited_once()


class ReadOnlyCommandLogs(unittest.TestCase):
    def test_log_and_sqlite_umask_are_private_and_failures_reveal_only_the_class(self):
        import telegram_script_operation as operation

        output = io.StringIO()
        observed = {}
        previous = os.umask(0o022)
        try:
            with tempfile.TemporaryDirectory(prefix="synthetic-readonly-log-") as directory:
                real_mkstemp = tempfile.mkstemp

                def private_log(**kwargs):
                    fd, path = real_mkstemp(prefix="command-", suffix=".log", dir=directory)
                    observed["log"] = path
                    return fd, path

                async def fail():
                    path = Path(directory) / "synthetic-session-sidecar"
                    path.write_bytes(b"synthetic")
                    observed["mode"] = stat.S_IMODE(path.stat().st_mode)
                    raise ConnectionError(PRIVATE)

                with (
                    patch.object(operation.tempfile, "mkstemp", side_effect=private_log),
                    contextlib.redirect_stderr(output),
                    self.assertRaises(SystemExit) as raised,
                ):
                    operation.run_logged_script("synthetic_profile", fail)
                self.assertEqual(raised.exception.code, 1)
                path = Path(observed["log"])
                text = path.read_text()
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                self.assertEqual(observed["mode"], 0o600)
                self.assertIn("start operation=synthetic_profile", text)
                self.assertIn("error_type=ConnectionError", text)
                self.assertIn("end operation=synthetic_profile", text)
                self.assertIn("exit=1", text)
                self.assertNotIn(PRIVATE, text + output.getvalue())
                self.assertNotIn("Traceback", output.getvalue())
                self.assertEqual(os.umask(0o022), 0o022)
        finally:
            os.umask(previous)

    def test_log_permission_failure_never_starts_the_profile_operation(self):
        import telegram_script_operation as operation

        main = AsyncMock()
        output = io.StringIO()
        with tempfile.TemporaryDirectory(prefix="synthetic-log-failure-") as directory:
            real_mkstemp = tempfile.mkstemp
            owned = {}

            def private_log(**kwargs):
                fd, path = real_mkstemp(prefix="command-", suffix=".log", dir=directory)
                owned.update(fd=fd, path=path)
                return fd, path

            with (
                patch.object(operation.tempfile, "mkstemp", side_effect=private_log),
                patch.object(operation.os, "fchmod", side_effect=PermissionError(PRIVATE)),
                contextlib.redirect_stderr(output),
                self.assertRaises(SystemExit) as raised,
            ):
                operation.run_logged_script("synthetic_profile", main)
            self.assertEqual(raised.exception.code, 1)
            main.assert_not_called()
            self.assertFalse(Path(owned["path"]).exists())
            with self.assertRaises(OSError):
                os.fstat(owned["fd"])
            self.assertIn("Operational log unavailable: PermissionError", output.getvalue())
            self.assertNotIn(PRIVATE, output.getvalue())
            self.assertNotIn("Traceback", output.getvalue())


if __name__ == "__main__":
    unittest.main()
