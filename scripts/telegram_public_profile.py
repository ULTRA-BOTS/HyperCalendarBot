"""Public identity fields from raw Telegram users, without high-level alias rewriting."""

import re

_USERNAME = re.compile(r"^[A-Za-z0-9_]{1,64}$")
_MAX_SAFE_ID = 2**53 - 1


def _active_usernames(user) -> list[str]:
    names = []
    for alias in getattr(user, "usernames", None) or []:
        name = getattr(alias, "username", None)
        if getattr(alias, "active", None) is True and isinstance(name, str) and _USERNAME.fullmatch(name):
            if name not in names:
                names.append(name)
    return names


def resolved_username_profile(resolved, username: str) -> dict | None:
    """Project only the user selected by this exact raw ResolveUsername response."""
    peer_id = getattr(resolved.peer, "user_id", None)
    if peer_id is None:
        return None
    user = next((entry for entry in resolved.users if entry.id == peer_id), None)
    if user is None:
        raise ValueError("Resolved user missing from response")
    if getattr(user, "deleted", False) or not hasattr(user, "first_name"):
        return None
    return public_profile(user, resolved_username=username)


def public_profile(user, *, resolved_username: str | None = None) -> dict:
    """Only actual raw-response aliases are evidence; a primary name is separate metadata."""
    user_id = getattr(user, "id", None)
    if type(user_id) is not int or not 0 < user_id <= _MAX_SAFE_ID:
        raise ValueError("Invalid Telegram user ID")
    result = {"id": user_id, "activeUsernames": []}
    if getattr(user, "deleted", False):
        result["deleted"] = True
        return result
    if not hasattr(user, "first_name"):
        raise ValueError("Telegram user details unavailable")
    first_name = getattr(user, "first_name", None)
    if isinstance(first_name, str):
        result["firstName"] = first_name
    primary = getattr(user, "username", None)
    if isinstance(primary, str) and _USERNAME.fullmatch(primary):
        result["username"] = primary
    result["activeUsernames"] = _active_usernames(user)
    if resolved_username is not None:
        handle = resolved_username.strip().lstrip("@")
        if not _USERNAME.fullmatch(handle):
            raise ValueError("Invalid resolved handle")
        result["resolvedUsername"] = handle
    return result
