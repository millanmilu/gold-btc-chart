"""Thread-safe bounded TTL in-memory cache."""

from __future__ import annotations

from datetime import datetime, timedelta
from threading import Lock
from typing import Any, Optional

import pandas as pd

_LOCK = Lock()
_CACHE: dict[str, tuple[Any, datetime]] = {}
DEFAULT_TTL_SECONDS = 60
MAX_ENTRIES = 250


def _prune_unlocked() -> None:
    now = datetime.now()
    expired = [k for k, (_, exp) in _CACHE.items() if now >= exp]
    for k in expired:
        _CACHE.pop(k, None)
    while len(_CACHE) > MAX_ENTRIES:
        oldest_key = next(iter(_CACHE))
        _CACHE.pop(oldest_key, None)


def get_cached(key: str):
    with _LOCK:
        entry = _CACHE.get(key)
        if not entry:
            return None
        val, exp = entry
        if datetime.now() >= exp:
            _CACHE.pop(key, None)
            return None
        return val.copy(deep=True) if isinstance(val, pd.DataFrame) else val


def set_cached(key: str, data: Any, ttl_seconds: Optional[int] = None) -> None:
    ttl = DEFAULT_TTL_SECONDS if ttl_seconds is None else max(1, int(ttl_seconds))
    stored = data.copy(deep=True) if isinstance(data, pd.DataFrame) else data
    with _LOCK:
        _prune_unlocked()
        _CACHE[key] = (stored, datetime.now() + timedelta(seconds=ttl))


def clear_cache() -> None:
    with _LOCK:
        _CACHE.clear()
