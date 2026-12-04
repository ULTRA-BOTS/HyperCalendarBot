"""Read public profile fields for an already known numeric Telegram peer."""

import json
import os
import sys

from service_session import start_service_session
from telegram_public_profile import public_profile
from telegram_script_operation import run_logged_script


async def main(user_id):
    from mtproto_lock import session_lock
    from pyrogram import Client

    if user_id <= 0:
        raise ValueError("Invalid Telegram ID")
    with session_lock():
        app = Client(
            "voice_caller",
            api_id=int(os.environ.get("MTPROTO_API_ID", "0")),
            api_hash=os.environ.get("MTPROTO_API_HASH", ""),
            workdir="data",
        )
        await start_service_session(app)
        try:
            from pyrogram.raw.functions.users import GetUsers

            # Numeric peer resolution preserves the selected ID. Read the raw user:
            # Pyrofork's high-level parser can promote an inactive editable alias.
            peer = await app.resolve_peer(user_id)
            users = await app.invoke(GetUsers(id=[peer]))
            user = next((entry for entry in users if entry.id == user_id), None)
            if user is None:
                raise ValueError("IDENTITY_MISMATCH")
            print(json.dumps(public_profile(user)))
        finally:
            await app.stop()


if __name__ == "__main__":
    run_logged_script("get_user_info", lambda: main(int(sys.argv[1])))
