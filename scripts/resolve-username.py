"""
Resolve a Telegram @username to user info via Pyrogram userbot.
Usage: python resolve-username.py <username>
  username may or may not start with @
Output: JSON {"id": 123456, "firstName": "John", "username": "john"} to stdout
Exit code: 0 on success, 2 when Telegram has no such username, 1 when the lookup could not run
Session: data/voice_caller.session
"""

import asyncio
import json
import os
import sqlite3
import sys

from service_session import start_service_session
from telegram_public_profile import resolved_username_profile
from telegram_script_operation import run_logged_script

USERNAME = sys.argv[1].lstrip("@") if len(sys.argv) > 1 else ""

# Telegram's answer for a username nobody holds. Any other failure means "could not check", which
# the bot must not report as "no such person" (#753).
NOT_FOUND_ERRORS = {"UsernameNotOccupied", "UsernameInvalid"}
NOT_FOUND = "not_found"
EXIT_NOT_FOUND = 2

MAX_RETRIES = 3
RETRY_DELAY = 0.5


async def resolve_with_retry(app):
    for attempt in range(MAX_RETRIES):
        try:
            from pyrogram.raw.functions.contacts import ResolveUsername

            # Exact handle ownership must not come from Pyrofork's peer cache.
            resolved = await app.invoke(ResolveUsername(username=USERNAME))
            return resolved_username_profile(resolved, USERNAME) or NOT_FOUND
        except sqlite3.OperationalError as e:
            if "database is locked" in str(e) and attempt < MAX_RETRIES - 1:
                await asyncio.sleep(RETRY_DELAY * (attempt + 1))
                continue
            print(f"ERROR:{type(e).__name__}", file=sys.stderr, flush=True)
            return None
        except Exception as e:  # noqa: BLE001 - classified by exception class name below
            print(f"ERROR:{type(e).__name__}", file=sys.stderr, flush=True)
            return NOT_FOUND if type(e).__name__ in NOT_FOUND_ERRORS else None
    return None


async def main():
    if not USERNAME:
        print("Usage: resolve-username.py <username>", file=sys.stderr)
        sys.exit(1)
    from mtproto_lock import session_lock
    from pyrogram import Client

    api_id = int(os.environ.get("MTPROTO_API_ID", "0"))
    api_hash = os.environ.get("MTPROTO_API_HASH", "")

    with session_lock():
        app = Client("voice_caller", api_id=api_id, api_hash=api_hash, workdir="data")
        await start_service_session(app)
        try:
            result = await resolve_with_retry(app)
            if result == NOT_FOUND:
                sys.exit(EXIT_NOT_FOUND)
            if result is not None:
                print(json.dumps(result), flush=True)
                sys.exit(0)
            else:
                sys.exit(1)
        finally:
            await app.stop()


if __name__ == "__main__":
    run_logged_script("resolve_username", main)
