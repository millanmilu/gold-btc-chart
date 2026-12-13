"""Unified market data dispatcher for Gold (XAU/USD) and Bitcoin (BTC)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Optional

import pandas as pd

from .btc import _BTC_30S_SOURCE, fetch_btc_data, fetch_btc_live_ticker
from .database import (
    load_daily_candles,
    load_intraday_candles,
    merge_ohlcv_frames,
    save_daily_candles,
    save_intraday_candles,
)
from .live_bars import merge_live_into_history
from .symbols import GOLD_INTERVALS, SUPPORTED_INTERVALS, is_btc_ticker, is_gold_ticker, normalize_asset
from .xauusd import (
    _BINANCE_PAXG_FIRST_TS,
    _BINANCE_PAXG_SOURCE,
    fetch_spot_gold_quote,
    fetch_xauusd_data,
    last_verified_spot_close,
)

_IST = timezone(timedelta(hours=5, minutes=30))
_PAXG_FIRST_DATE = pd.Timestamp(
    datetime.fromtimestamp(_BINANCE_PAXG_FIRST_TS, tz=timezone.utc).date()
)


def _paxg_archive_reached(interval: str, oldest, source, slot_sec: int) -> bool:
    """True when a PAXG-sourced page already contains the deepest proxy bar."""
    if str(source or "") != _BINANCE_PAXG_SOURCE:
        return False
    try:
        if interval == "1d":
            return (pd.Timestamp(str(oldest)[:10]) - _PAXG_FIRST_DATE).days <= 4
        return int(oldest) <= _BINANCE_PAXG_FIRST_TS + max(2 * slot_sec, 120)
    except (TypeError, ValueError):
        return False


TIMEFRAME_TO_PERIOD = {
    "1D": "2D",
    "5D": "7D",
    "1W": "10D",
    "1M": "45D",
    "3M": "120D",
    "6M": "200D",
    "1Y": "370D",
    "2Y": "730D",
    "5Y": "1825D",
    "ALL": "ALL",
    "MAX": "ALL",
}

CURSOR_CHUNK_LIMITS = {
    "1s": 300, "30s": 500, "1m": 2000, "5m": 2000,
    "15m": 2000, "30m": 2000, "1h": 2000, "4h": 1500, "1d": 1000,
}


def cursor_chunk_limit(interval: str, requested: Optional[int] = None) -> int:
    iv = str(interval or "").lower().strip()
    default = CURSOR_CHUNK_LIMITS.get(iv, 2000)
    if requested is None:
        return default
    try:
        n = int(requested)
    except (TypeError, ValueError):
        return default
    return max(50, min(5000, n))


def parse_cursor_before(before) -> Optional[datetime]:
    """Parse epoch seconds or ISO/IST timestamp into a UTC-aware datetime."""
    if before is None:
        return None
    s = str(before).strip()
    if not s:
        return None
    try:
        ts = float(s)
        if ts > 1e9:
            return datetime.fromtimestamp(ts, tz=timezone.utc)
    except (TypeError, ValueError, OverflowError, OSError):
        pass
    try:
        iso = s.replace(" ", "T")
        if iso.endswith("Z"):
            iso = iso[:-1] + "+00:00"
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_IST)
        return dt.astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def default_period_for_interval(interval: str, timeframe: Optional[str]) -> str:
    if timeframe:
        tf = str(timeframe).upper().strip()
        if tf in TIMEFRAME_TO_PERIOD:
            return TIMEFRAME_TO_PERIOD[tf]
    iv = str(interval or "1d").lower().strip()
    if iv == "1d":
        return "730D"
    if iv in {"1s", "30s", "1m", "5m"}:
        return "7D"
    if iv in {"15m", "30m"}:
        return "45D"
    return "200D"


def fetch_history(
    ticker: str,
    interval: str = "1d",
    timeframe: Optional[str] = None,
    *,
    before=None,
    limit: Optional[int] = None,
) -> Optional[pd.DataFrame]:
    canonical = normalize_asset(ticker)
    if canonical is None:
        return None

    iv = str(interval or "1d").lower().strip()
    allowed = GOLD_INTERVALS if canonical == "XAUUSD" else SUPPORTED_INTERVALS
    if iv not in allowed:
        return None

    if before is not None:
        before_dt = parse_cursor_before(before)
        if before_dt is None:
            return None
        want = cursor_chunk_limit(iv, limit)
        return fetch_history_window(canonical, iv, before_dt, want)

    period = default_period_for_interval(iv, timeframe)
    df = (
        fetch_xauusd_data(period=period, interval=iv)
        if canonical == "XAUUSD"
        else fetch_btc_data(period=period, interval=iv)
    )
    # The live feed owns quote I/O. History can respond using its current snapshot.
    if df is None or df.empty:
        return df
    return merge_live_into_history(canonical, iv, df)


def _btc_contiguous_tail(frame: pd.DataFrame, slot_sec: int) -> pd.DataFrame:
    if frame.empty:
        return frame
    dates = frame["date"]
    steps = (pd.to_datetime(dates).diff().dt.total_seconds()
             if slot_sec == 86400 else dates.diff())
    gaps = steps.gt(slot_sec).to_numpy().nonzero()[0]
    return frame.iloc[gaps[-1]:] if len(gaps) else frame


def fetch_history_window(
    canonical: str,
    interval: str,
    before_dt: datetime,
    limit: int,
) -> Optional[pd.DataFrame]:
    db_sym = "XAUUSD:SPOT" if canonical == "XAUUSD" else "BTC"
    slot_sec = {"1s": 1, "30s": 30, "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
                "1h": 3600, "4h": 14400, "1d": 86400}[interval]
    stored = None
    if interval == "1d":
        before_str = (before_dt.astimezone(_IST).date() - timedelta(days=1)).isoformat()
        stored = load_daily_candles(db_sym, end_date=before_str, limit=limit)
        if stored is not None and canonical == "BTC":
            stored = _btc_contiguous_tail(stored, slot_sec)
        if stored is not None and len(stored) >= min(limit, 60):
            try:
                latest_stored = pd.Timestamp(str(stored["date"].iloc[-1])[:10])
                max_gap_days = 4 if canonical == "XAUUSD" else 0
                contiguous = (pd.Timestamp(before_str) - latest_stored).days <= max_gap_days
            except (TypeError, ValueError):
                contiguous = False
            if contiguous:
                stored.attrs["has_more"] = not _paxg_archive_reached(
                    interval,
                    stored["date"].iloc[0],
                    stored.attrs.get("data_source"),
                    slot_sec,
                )
                return stored
    else:
        before_ts = int(before_dt.timestamp())
        stored = load_intraday_candles(
            db_sym, interval, before_ts=before_ts, limit=limit,
            source=_BTC_30S_SOURCE if interval == "30s" else None,
        )
        if stored is not None and canonical == "BTC":
            stored = _btc_contiguous_tail(stored, slot_sec)
        if stored is not None and len(stored) >= min(limit, 100):
            try:
                contiguous = before_ts - int(stored["date"].iloc[-1]) <= (slot_sec if canonical == "BTC" else max(2 * slot_sec, 120))
            except (TypeError, ValueError):
                contiguous = False
            if contiguous:
                stored.attrs["has_more"] = not _paxg_archive_reached(
                    interval,
                    stored["date"].iloc[0],
                    stored.attrs.get("data_source"),
                    slot_sec,
                )
                return stored

    days = max(7, int(limit * slot_sec / 86400 * 1.5) + 3)

    if canonical == "XAUUSD":
        fetched = fetch_xauusd_data(period=f"{days}D", interval=interval, end=before_dt)
    else:
        fetched = fetch_btc_data(period=f"{days}D", interval=interval, end=before_dt, limit=limit)

    if fetched is None or fetched.empty:
        if fetched is not None and fetched.attrs.get("has_more") is False and (stored is None or stored.empty):
            return fetched
        if stored is not None and not stored.empty:
            if canonical == "BTC":
                latest = stored["date"].iloc[-1]
                adjacent = latest == before_str if interval == "1d" else before_ts - int(latest) <= slot_sec
                if not adjacent:
                    return None
            # An unavailable provider is not proof that the archive has ended.
            stored.attrs["has_more"] = True
            return stored
        return None

    # Persist freshly fetched historical archive slice into SQLite, then merge
    # cleanly without overlap duplicates. A sparse cached slice that does not
    # touch the fresh page must not be glued onto it (that would paint a hole).
    src = str(fetched.attrs.get("data_source") or "archive")
    base = stored
    if base is not None and not base.empty:
        try:
            if interval == "1d":
                touches = (
                    pd.Timestamp(str(fetched["date"].iloc[0])[:10])
                    - pd.Timestamp(str(base["date"].iloc[-1])[:10])
                ).days <= (4 if canonical == "XAUUSD" else 2)
            else:
                touches = int(fetched["date"].iloc[0]) - int(base["date"].iloc[-1]) <= max(2 * slot_sec, 120)
        except (TypeError, ValueError, IndexError):
            touches = False
        if not touches:
            base = None

    if interval == "1d":
        if not fetched.attrs.get("persisted"):
            save_daily_candles(db_sym, fetched, source=src)
        combined = merge_ohlcv_frames(base, fetched, is_daily=True, preserve_base_open=True, prefer_incoming_on_overlap=False, widen_extremes=False)
        before_str = (before_dt.astimezone(_IST).date() - timedelta(days=1)).isoformat()
        eligible = combined[combined["date"].astype(str) <= before_str]
        win = eligible.tail(limit).reset_index(drop=True)
    else:
        if not fetched.attrs.get("persisted"):
            save_intraday_candles(db_sym, interval, fetched, source=src)
        combined = merge_ohlcv_frames(base, fetched, is_daily=False, preserve_base_open=True, prefer_incoming_on_overlap=False, widen_extremes=False)
        before_ts = int(before_dt.timestamp())
        eligible = combined[pd.to_numeric(combined["date"], errors="coerce") < before_ts]
        win = eligible.tail(limit).reset_index(drop=True)

    if canonical == "BTC":
        win = _btc_contiguous_tail(win, slot_sec)
    if win.empty:
        return None
    win.attrs.update(fetched.attrs)
    if base is not None and base.attrs.get("price_proxy"):
        win.attrs["price_proxy"] = True
    # Older rows beyond this page, or a still-paginating provider, mean the
    # archive has not ended even when the provider reached its own first bar.
    # A PAXG page that already contains the proxy's deepest bar is the end.
    exhausted = _paxg_archive_reached(
        interval, win["date"].iloc[0], win.attrs.get("data_source"), slot_sec
    )
    win.attrs["has_more"] = bool(
        not exhausted
        and (
            len(eligible) > len(win)
            or fetched.attrs.get("has_more", False)
            or len(win) >= limit
        )
    )
    return win


def fetch_asset_info(ticker: str) -> Optional[dict]:
    canonical = normalize_asset(ticker)
    if canonical is None:
        return None
    if canonical == "XAUUSD":
        quote = fetch_spot_gold_quote() or last_verified_spot_close()
        if not quote:
            return None
        price = float(quote["price"])
        return {
            "ticker": str(ticker).upper().strip(),
            "canonical": "XAUUSD",
            "company_name": "Gold Spot / US Dollar (XAU/USD)",
            "current_price": price,
            "open": float(quote.get("open", price) or price),
            "day_high": float(quote.get("day_high", price) or price),
            "day_low": float(quote.get("day_low", price) or price),
            "close": float(quote.get("close", price) or price),
            "change_pct": float(quote.get("change_pct", 0.0) or 0.0),
            "volume": 0.0,
            "currency": "USD",
            "exchange": "COMMODITY",
            "source": quote.get("source", "xauusd_biquote"),
            "is_live": quote.get("source", "").startswith("xauusd_biquote"),
        }

    btc = fetch_btc_live_ticker()
    if btc:
        btc = dict(btc)
        btc["ticker"] = str(ticker).upper().strip()
        btc["canonical"] = "BTC"
        btc["currency"] = "USD"
        btc["exchange"] = "CRYPTO"
        return btc
    return None


__all__ = [
    "cursor_chunk_limit",
    "default_period_for_interval",
    "fetch_asset_info",
    "fetch_btc_live_ticker",
    "fetch_history",
    "fetch_spot_gold_quote",
    "is_btc_ticker",
    "is_gold_ticker",
    "normalize_asset",
]
