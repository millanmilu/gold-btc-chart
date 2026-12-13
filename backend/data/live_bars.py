"""In-memory + SQLite live-tick bar accumulator with overlap & spike protection.

Captures verified live ticks from WebSocket/quote polling into 1m intraday bars
and IST daily bars, flushes them safely into SQLite (`merge_existing=True`), and
merges them cleanly onto historical OHLCV frames without creating duplicates or
mutating closed historical candles.
"""

from __future__ import annotations

import math
import time
from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import Dict, Optional

import pandas as pd

from .database import (
    get_latest_intraday_ts,
    merge_ohlcv_frames,
    save_daily_candles,
    save_intraday_candles,
)

_IST = timezone(timedelta(hours=5, minutes=30))
_SLOT_SECONDS = {
    "1m": 60,
    "5m": 300,
    "15m": 900,
    "30m": 1800,
    "1h": 3600,
    "4h": 14400,
}
_MAX_LIVE_1M_BARS = 240
_FLUSH_INTERVAL_SEC = 10.0
_SPIKE_MAX_PCT = 0.20

_lock = Lock()
_live_1m: Dict[str, dict[int, dict]] = {}
_live_daily: Dict[str, dict] = {}
_last_price: Dict[str, float] = {}
_last_flush_at: Dict[str, float] = {}


def _db_symbol(canonical: str) -> str:
    return "XAUUSD:SPOT" if canonical == "XAUUSD" else "BTC"


def clear_live_bars() -> None:
    """Reset in-memory live bars (used by isolated test fixtures)."""
    with _lock:
        _live_1m.clear()
        _live_daily.clear()
        _last_price.clear()
        _last_flush_at.clear()


def _valid_positive(value) -> Optional[float]:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) and n > 0 else None


def _passes_spike_guard(canonical: str, price: float) -> bool:
    ref = _last_price.get(canonical)
    if ref is None or ref <= 0:
        return True
    return abs(price - ref) / ref <= _SPIKE_MAX_PCT


def _persist_live_bar_1m(canonical: str, bar: dict) -> None:
    db_sym = _db_symbol(canonical)
    ts = int(bar["date"])
    latest_ts = get_latest_intraday_ts(db_sym, "1m")
    # Overlap protection: never let live-tick flushes overwrite older historical 1m bars.
    if latest_ts is not None and ts < latest_ts:
        return
    frame = pd.DataFrame([bar])
    save_intraday_candles(db_sym, "1m", frame, source="live_tick", merge_existing=True)


def _persist_live_daily(canonical: str, bar: dict) -> None:
    db_sym = _db_symbol(canonical)
    frame = pd.DataFrame([bar])
    save_daily_candles(db_sym, frame, source="live_tick", merge_existing=True)


def record_live_tick(
    canonical: str,
    price,
    *,
    day_open=None,
    day_high=None,
    day_low=None,
    day_volume=None,
    is_live: bool = True,
    now_ts: Optional[int] = None,
    persist: bool = True,
) -> bool:
    """Aggregate a verified live tick into active 1m + IST daily bars and persist safely."""
    if not is_live or canonical not in ("XAUUSD", "BTC"):
        return False
    ltp = _valid_positive(price)
    if ltp is None:
        return False

    epoch_sec = int(now_ts if now_ts is not None else time.time())
    if epoch_sec <= 0:
        return False
    bucket_1m = (epoch_sec // 60) * 60
    day_key = datetime.fromtimestamp(epoch_sec, tz=timezone.utc).astimezone(_IST).strftime("%Y-%m-%d")

    rollover_to_save: Optional[dict] = None
    active_1m_snapshot: Optional[dict] = None
    daily_snapshot: Optional[dict] = None
    should_flush = False

    with _lock:
        if not _passes_spike_guard(canonical, ltp):
            return False
        _last_price[canonical] = ltp

        # 1. Update 1m bars in memory
        bars = _live_1m.setdefault(canonical, {})
        if bars:
            prev_ts = max(bars.keys())
            if bucket_1m < prev_ts:
                # Overlap / stale timestamp protection: never regress behind latest bucket.
                return False
            if bucket_1m > prev_ts:
                rollover_to_save = dict(bars[prev_ts])
        cur = bars.get(bucket_1m)
        if cur is None:
            open_1m = bars[max(bars.keys())]["close"] if bars else ltp
            # Only bridge prev close when adjacent (<= 1m gap); otherwise open at tick.
            if bars and bucket_1m - max(bars.keys()) > 60:
                open_1m = ltp
            cur = {
                "date": bucket_1m,
                "open": float(open_1m),
                "high": max(float(open_1m), ltp),
                "low": min(float(open_1m), ltp),
                "close": ltp,
                "volume": 0.0,
            }
            bars[bucket_1m] = cur
        else:
            cur["high"] = max(float(cur["high"]), ltp)
            cur["low"] = min(float(cur["low"]), ltp)
            cur["close"] = ltp

        if len(bars) > _MAX_LIVE_1M_BARS:
            for old_key in sorted(bars.keys())[:-_MAX_LIVE_1M_BARS]:
                bars.pop(old_key, None)

        # 2. Update IST daily bar
        d_op = _valid_positive(day_open)
        d_hi = _valid_positive(day_high)
        d_lo = _valid_positive(day_low)
        d_vol = float(day_volume) if day_volume is not None and math.isfinite(float(day_volume)) and float(day_volume) >= 0 else 0.0

        cur_day = _live_daily.get(canonical)
        if cur_day is None or cur_day["date"] < day_key:
            base_o = d_op or ltp
            cur_day = {
                "date": day_key,
                "open": base_o,
                "high": max(base_o, ltp, d_hi or ltp),
                "low": min(base_o, ltp, d_lo or ltp),
                "close": ltp,
                "volume": d_vol,
            }
            _live_daily[canonical] = cur_day
        elif cur_day["date"] == day_key:
            cur_day["high"] = max(float(cur_day["high"]), ltp, d_hi or ltp)
            cur_day["low"] = min(float(cur_day["low"]), ltp, d_lo or ltp)
            cur_day["close"] = ltp
            cur_day["volume"] = max(float(cur_day["volume"]), d_vol)

        mono_now = time.monotonic()
        if persist and (mono_now - _last_flush_at.get(canonical, 0.0) >= _FLUSH_INTERVAL_SEC or rollover_to_save is not None):
            _last_flush_at[canonical] = mono_now
            active_1m_snapshot = dict(cur)
            daily_snapshot = dict(cur_day)
            should_flush = True

    if persist:
        if rollover_to_save is not None:
            _persist_live_bar_1m(canonical, rollover_to_save)
        if should_flush and active_1m_snapshot is not None:
            _persist_live_bar_1m(canonical, active_1m_snapshot)
        if should_flush and daily_snapshot is not None:
            _persist_live_daily(canonical, daily_snapshot)
    return True


def _aggregate_live_intraday(bars_1m: list[dict], slot_sec: int, min_bucket_ts: int, max_bucket_ts: int) -> pd.DataFrame:
    grouped: dict[int, dict] = {}
    for b in sorted(bars_1m, key=lambda x: x["date"]):
        bucket = (int(b["date"]) // slot_sec) * slot_sec
        if bucket < min_bucket_ts or bucket > max_bucket_ts:
            continue
        cur = grouped.get(bucket)
        if cur is None:
            grouped[bucket] = {
                "date": bucket,
                "open": float(b["open"]),
                "high": float(b["high"]),
                "low": float(b["low"]),
                "close": float(b["close"]),
                "volume": float(b.get("volume", 0.0) or 0.0),
            }
        else:
            cur["high"] = max(cur["high"], float(b["high"]), float(b["close"]))
            cur["low"] = min(cur["low"], float(b["low"]), float(b["close"]))
            cur["close"] = float(b["close"])
            cur["volume"] += float(b.get("volume", 0.0) or 0.0)
    if not grouped:
        return pd.DataFrame()
    return pd.DataFrame([grouped[k] for k in sorted(grouped.keys())])


def merge_live_into_history(
    canonical: str,
    interval: str,
    hist_df: Optional[pd.DataFrame],
    *,
    now_ts: Optional[int] = None,
) -> Optional[pd.DataFrame]:
    """Merge live accumulated ticks/candles onto saved historical OHLCV with overlap protection."""
    if hist_df is None or hist_df.empty or canonical not in ("XAUUSD", "BTC"):
        return hist_df

    iv = str(interval or "1d").lower().strip()
    epoch_sec = int(now_ts if now_ts is not None else time.time())

    with _lock:
        bars_1m = [dict(v) for v in _live_1m.get(canonical, {}).values()]
        live_day = dict(_live_daily[canonical]) if canonical in _live_daily else None

    if iv == "1d":
        if not live_day:
            return hist_df
        last_hist_date = str(hist_df["date"].iloc[-1])[:10]
        # Overlap protection: never let live ticks mutate finalized historical dates.
        if live_day["date"] < last_hist_date:
            return hist_df
        last_hist_close = _valid_positive(hist_df["close"].iloc[-1])
        if last_hist_close and abs(live_day["close"] - last_hist_close) / last_hist_close > _SPIKE_MAX_PCT:
            return hist_df
        merged = merge_ohlcv_frames(
            hist_df,
            pd.DataFrame([live_day]),
            is_daily=True,
            preserve_base_open=True,
            prefer_incoming_on_overlap=True,
            widen_extremes=True,
        )
        merged.attrs.update(hist_df.attrs)
        return merged

    slot = _SLOT_SECONDS.get(iv)
    if not slot or not bars_1m:
        return hist_df

    try:
        last_hist_ts = int(hist_df["date"].iloc[-1])
        last_hist_close = float(hist_df["close"].iloc[-1])
    except (TypeError, ValueError):
        return hist_df

    current_bucket = (epoch_sec // slot) * slot
    # Never overwrite closed historical bars strictly older than the tail bucket.
    min_bucket = (last_hist_ts // slot) * slot
    live_df = _aggregate_live_intraday(bars_1m, slot, min_bucket, current_bucket)
    if live_df.empty:
        return hist_df

    # Guard against merging stale/outlier spikes relative to latest history close.
    live_df = live_df[
        (live_df["close"] > 0)
        & ((live_df["close"] - last_hist_close).abs() / max(last_hist_close, 1e-9) <= _SPIKE_MAX_PCT)
    ]
    if live_df.empty:
        return hist_df

    merged = merge_ohlcv_frames(
        hist_df,
        live_df,
        is_daily=False,
        preserve_base_open=True,
        prefer_incoming_on_overlap=True,
        widen_extremes=True,
    )
    merged.attrs.update(hist_df.attrs)
    return merged
