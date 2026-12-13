"""High-speed Spot Gold (XAU/USD) market-data adapter.

Design priorities:
- Live quote & OHLC candles share the same verified spot CFD feed (`biquote.io`)
  so live ticks never step away from historical candles by futures basis (+$26).
- Persistent HTTP keep-alive Session avoids repeated TLS handshakes.
- Shared 1.5s quote cache serves both XAUUSD and GOLD aliases with 1 request.
- SQLite incremental tail loading cuts warm chart loads from ~15s down to <10ms
  (warm) or ~0.5-1.5s (incremental refresh), with Dukascopy BI5 archive fallback.
"""

from __future__ import annotations

import logging
import lzma
import struct
import time
from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import Optional

import pandas as pd
import requests
from requests.adapters import HTTPAdapter

from .cache import get_cached, set_cached
from .database import load_daily_candles, load_intraday_candles, merge_ohlcv_frames, save_daily_candles, save_intraday_candles

logger = logging.getLogger("goldbtc.xauusd")

_IST = timezone(timedelta(hours=5, minutes=30))
_SPOT_DB_SYMBOL = "XAUUSD:SPOT"

_BIQUOTE_QUOTE_URL = "https://biquote.io/api/XAUUSD"
_BIQUOTE_OHLC_URL = "https://biquote.io/api/XAUUSD/ohlc"
_BIQUOTE_HEADERS = {"User-Agent": "GoldBTCChart/1.0", "Accept": "application/json"}
_BIQUOTE_PAGE_LIMIT = 1000
_BIQUOTE_QUOTE_TTL_SECONDS = 1.5
_SPOT_QUOTE_MAX_AGE_SECONDS = 90

_GOLD_API_PRICE_URL = "https://api.gold-api.com/price/XAU"
_GOLD_API_TTL_SECONDS = 15.0

# Keyless deep archive fallback. Binance's PAXG/USDT market is a physically
# backed gold token quoted 24/7; its candles go back to 2020 and are scaled to
# the spot level so prepended history never leaves a price step at the seam.
_BINANCE_KLINES_URL = "https://api.binance.com/api/v3/klines"
_BINANCE_PAXG_SYMBOL = "PAXGUSDT"
_BINANCE_PAXG_SOURCE = "xauusd_binance_paxg"
_BINANCE_PAXG_FIRST_TS = int(datetime(2020, 8, 28, tzinfo=timezone.utc).timestamp())
_BINANCE_PAXG_INTERVAL = {
    "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m",
    "1h": "1h", "4h": "4h", "1d": "1d",
}
_PAXG_SCALE_TTL_SECONDS = 300.0

_DUKASCOPY_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    ),
    "Referer": "https://www.dukascopy.com/",
    "Origin": "https://www.dukascopy.com",
    "Accept": "*/*",
}
_DUKASCOPY_ATTEMPTS = 2
_DUKASCOPY_TIMEOUT_SECONDS = 5
_DUKASCOPY_DEADLINE_SECONDS = 8
_DUKASCOPY_FALLBACK_DEADLINE_SECONDS = 4
_DUKASCOPY_RETRY_STATUS = {429, 500, 502, 503, 504}

_INTERVAL_SECONDS = {
    "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "4h": 14400, "1d": 86400,
}

# Persistent keep-alive HTTP session shared across quote + OHLC fetches
_http_session = requests.Session()
_http_session.mount("https://", HTTPAdapter(pool_connections=6, pool_maxsize=12))

_quote_lock = Lock()
_biquote_cache: Optional[dict] = None
_biquote_expires_at: float = 0.0
_gold_api_cache: Optional[dict] = None
_gold_api_expires_at: float = 0.0
_last_verified_quote: Optional[dict] = None
_last_verified_at: float = 0.0
_paxg_scale_cache: Optional[float] = None
_paxg_scale_expires_at: float = 0.0
_paxg_scale_lock = Lock()


def _parse_iso_utc(value) -> Optional[datetime]:
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _period_days(period: str) -> int:
    value = str(period or "120D").strip().upper()
    if value in {"ALL", "MAX"}:
        return 9000
    if len(value) > 1 and value[:-1].isdigit():
        mult = {"D": 1, "W": 7, "M": 30, "Y": 365}.get(value[-1])
        if mult:
            return max(1, min(9000, int(value[:-1]) * mult))
    return 120


def _remember_verified_quote(quote: dict) -> None:
    global _last_verified_quote, _last_verified_at
    try:
        if float(quote.get("price", 0)) <= 0:
            return
    except (TypeError, ValueError):
        return
    _last_verified_quote = dict(quote)
    _last_verified_at = time.monotonic()


def get_last_verified_spot_quote(max_age_seconds: float = 900.0) -> Optional[dict]:
    with _quote_lock:
        if _last_verified_quote is None:
            return None
        if time.monotonic() - _last_verified_at > max_age_seconds:
            return None
        return dict(_last_verified_quote)


def fetch_biquote_quote() -> Optional[dict]:
    """Fetch live spot XAU/USD quote from biquote.io (1.5s shared TTL)."""
    global _biquote_cache, _biquote_expires_at
    now = time.monotonic()
    with _quote_lock:
        if _biquote_cache is not None and now < _biquote_expires_at:
            return dict(_biquote_cache)

        try:
            resp = _http_session.get(_BIQUOTE_QUOTE_URL, headers=_BIQUOTE_HEADERS, timeout=4)
            resp.raise_for_status()
            payload = resp.json()
            if not isinstance(payload, dict) or str(payload.get("symbol", "")).upper() != "XAUUSD":
                return None
            if payload.get("stale") is True:
                return None
            updated_at = _parse_iso_utc(payload.get("timestamp"))
            if updated_at is None:
                return None
            age_sec = (datetime.now(timezone.utc) - updated_at).total_seconds()
            if age_sec < -300 or age_sec > _SPOT_QUOTE_MAX_AGE_SECONDS:
                return None

            bid = float(payload.get("bid") or 0.0)
            ask = float(payload.get("ask") or 0.0)
            price = float(payload.get("mid") or 0.0)
            if price <= 0 and bid > 0 and ask > 0:
                price = (bid + ask) / 2.0
            if price <= 0:
                price = float(payload.get("last") or 0.0)
            if price <= 0:
                return None

            day_high = float(payload.get("high") or price)
            day_low = float(payload.get("low") or price)
            day_diff_pct = float(payload.get("dayDiffPercent") or 0.0)
            prev_close = price / (1.0 + day_diff_pct / 100.0) if (1.0 + day_diff_pct / 100.0) > 0 else price
        except (requests.RequestException, KeyError, TypeError, ValueError) as exc:
            logger.debug("biquote XAU/USD quote unavailable: %s", exc)
            return None

        quote = {
            "symbol": "XAU",
            "currency": "USD",
            "price": round(price, 3),
            "bid": round(bid if bid > 0 else price, 3),
            "ask": round(ask if ask > 0 else price, 3),
            "open": round(prev_close, 3),
            "day_high": round(max(day_high, price), 3),
            "day_low": round(min(day_low, price), 3),
            "close": round(prev_close, 3),
            "change_pct": round(day_diff_pct, 4),
            "updated_at": updated_at.isoformat(),
            "source": "xauusd_biquote",
        }
        _biquote_cache = quote
        _biquote_expires_at = time.monotonic() + _BIQUOTE_QUOTE_TTL_SECONDS
        _remember_verified_quote(quote)
        return dict(quote)


def _fetch_biquote_latest_bar_quote() -> Optional[dict]:
    """Secondary spot quote from biquote's 1m live open bar if /api/XAUUSD hiccups."""
    try:
        resp = _http_session.get(
            _BIQUOTE_OHLC_URL,
            params={"interval": "1m", "limit": 2},
            headers=_BIQUOTE_HEADERS,
            timeout=4,
        )
        resp.raise_for_status()
        payload = resp.json()
        bars = payload.get("bars") if isinstance(payload, dict) else None
        if not isinstance(bars, list) or not bars:
            return None
        bar = bars[0]
        stamp = _parse_iso_utc(bar.get("openTime"))
        if stamp is None:
            return None
        age_sec = (datetime.now(timezone.utc) - stamp).total_seconds()
        if age_sec > 180 or age_sec < -120:
            return None
        price = float(bar.get("close") or 0.0)
        if price <= 0:
            return None
        quote = {
            "symbol": "XAU",
            "currency": "USD",
            "price": round(price, 3),
            "bid": round(price, 3),
            "ask": round(price, 3),
            "open": round(float(bar.get("open") or price), 3),
            "day_high": round(float(bar.get("high") or price), 3),
            "day_low": round(float(bar.get("low") or price), 3),
            "close": round(price, 3),
            "change_pct": 0.0,
            "updated_at": stamp.isoformat(),
            "source": "xauusd_biquote_bar",
        }
        with _quote_lock:
            _remember_verified_quote(quote)
        return quote
    except (requests.RequestException, KeyError, TypeError, ValueError):
        return None


def fetch_gold_api_quote() -> Optional[dict]:
    """Fallback quote-only endpoint (tracks futures basis; used only when biquote is down)."""
    global _gold_api_cache, _gold_api_expires_at
    now = time.monotonic()
    with _quote_lock:
        if _gold_api_cache is not None and now < _gold_api_expires_at:
            return dict(_gold_api_cache)
        try:
            resp = _http_session.get(_GOLD_API_PRICE_URL, timeout=4)
            resp.raise_for_status()
            payload = resp.json()
            price = float(payload["price"])
            symbol = str(payload.get("symbol", "")).upper()
            currency = str(payload.get("currency", "")).upper()
            updated_at = _parse_iso_utc(payload.get("updatedAt"))
            if updated_at is None:
                return None
            age_sec = (datetime.now(timezone.utc) - updated_at).total_seconds()
            if symbol != "XAU" or currency != "USD" or price <= 0 or age_sec < -300 or age_sec > 120:
                return None
        except (requests.RequestException, KeyError, TypeError, ValueError):
            return None

        quote = {
            "symbol": symbol,
            "currency": currency,
            "price": round(price, 3),
            "open": round(price, 3),
            "day_high": round(price, 3),
            "day_low": round(price, 3),
            "close": round(price, 3),
            "change_pct": 0.0,
            "updated_at": updated_at.isoformat(),
            "source": "gold_api",
        }
        _gold_api_cache = quote
        _gold_api_expires_at = time.monotonic() + _GOLD_API_TTL_SECONDS
        return dict(quote)


def fetch_spot_gold_quote() -> Optional[dict]:
    """Same-feed spot XAU/USD quote first; biquote 1m bar second; Gold-API only if spot unavailable."""
    return fetch_biquote_quote() or _fetch_biquote_latest_bar_quote() or fetch_gold_api_quote()


def last_verified_spot_close(*, max_age_days: int = 4) -> Optional[dict]:
    quote = get_last_verified_spot_quote()
    if quote:
        return quote
    frame = load_daily_candles(_SPOT_DB_SYMBOL, limit=1)
    if frame is None or frame.empty:
        return None
    last = frame.iloc[-1]
    try:
        close = float(last["close"])
        last_day = pd.Timestamp(str(last["date"])[:10])
    except (KeyError, TypeError, ValueError):
        return None
    if close <= 0 or pd.isna(last_day):
        return None
    age_days = (pd.Timestamp.now(tz="Asia/Kolkata").normalize().tz_localize(None) - last_day).days
    if age_days > max_age_days:
        return None
    return {
        "price": close,
        "open": float(last.get("open", close) or close),
        "day_high": float(last.get("high", close) or close),
        "day_low": float(last.get("low", close) or close),
        "close": close,
        "date": str(last["date"])[:10],
        "source": frame.attrs.get("data_source", "xauusd_biquote"),
    }


def _normalize_history(raw: pd.DataFrame, interval: str, source: str) -> Optional[pd.DataFrame]:
    if raw is None or raw.empty:
        return None
    out = raw.copy()
    out["date"] = pd.to_datetime(out["date"], utc=True, errors="coerce")
    prices = ["open", "high", "low", "close"]
    for col in prices:
        out[col] = pd.to_numeric(out[col], errors="coerce")
    if "volume" not in out:
        out["volume"] = 0.0
    out["volume"] = pd.to_numeric(out["volume"], errors="coerce").fillna(0.0).clip(lower=0.0)
    out = out.replace([float("inf"), -float("inf")], float("nan"))
    out = out.dropna(subset=["date", *prices])
    out = out[
        (out[prices] > 0).all(axis=1)
        & (out["low"] <= out[["open", "close"]].min(axis=1))
        & (out["high"] >= out[["open", "close"]].max(axis=1))
    ]
    out = out.sort_values("date").drop_duplicates("date", keep="last")
    if out.empty:
        return None

    rule = {
        "1m": "1min", "5m": "5min", "15m": "15min", "30m": "30min",
        "1h": "1h", "4h": "4h", "1d": "1D",
    }[interval]
    if interval == "1d":
        out["date"] = out["date"].dt.tz_convert("Asia/Kolkata")
    resample_opts = {} if interval == "1d" else {"origin": "epoch"}
    out = (
        out.set_index("date")
        .resample(rule, **resample_opts)
        .agg({"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"})
        .dropna(subset=prices)
        .reset_index()
    )
    if out.empty:
        return None
    if interval == "1d":
        out["date"] = out["date"].dt.tz_convert("Asia/Kolkata").dt.strftime("%Y-%m-%d")
    else:
        out["date"] = (
            (out["date"].dt.tz_convert("UTC") - pd.Timestamp("1970-01-01", tz="UTC"))
            // pd.Timedelta(seconds=1)
        ).astype("int64")
    out = out[["date", *prices, "volume"]].reset_index(drop=True)
    out.attrs.update(data_source=source, interval=interval)
    return out


def _fetch_biquote_history(
    start: pd.Timestamp,
    end: pd.Timestamp,
    interval: str,
    *,
    max_pages: int = 2,
) -> Optional[pd.DataFrame]:
    rows = []
    seen = set()
    cursor_end = end
    deadline = time.monotonic() + 7
    for _ in range(max_pages):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        params = {
            "interval": interval,
            "limit": _BIQUOTE_PAGE_LIMIT,
            "from": start.isoformat(),
            "to": cursor_end.isoformat(),
        }
        try:
            resp = _http_session.get(_BIQUOTE_OHLC_URL, params=params, headers=_BIQUOTE_HEADERS, timeout=min(4, remaining))
            resp.raise_for_status()
            payload = resp.json()
        except (requests.RequestException, KeyError, TypeError, ValueError) as exc:
            logger.debug("biquote XAU/USD history unavailable (%s): %s", interval, exc)
            break
        bars = payload.get("bars") if isinstance(payload, dict) else None
        if not isinstance(bars, list) or not bars:
            break
        page_stamps = []
        for bar in bars:
            try:
                stamp = pd.Timestamp(bar["openTime"])
                stamp = stamp.tz_localize("UTC") if stamp.tzinfo is None else stamp.tz_convert("UTC")
                if not start <= stamp <= end:
                    continue
                op, hi, lo, cl = (float(bar[k]) for k in ("open", "high", "low", "close"))
                if not all(pd.notna(v) and v > 0 for v in (op, hi, lo, cl)):
                    continue
                if lo > min(op, cl) or hi < max(op, cl):
                    continue
            except (KeyError, TypeError, ValueError):
                continue
            key = stamp.value
            if key in seen:
                continue
            seen.add(key)
            page_stamps.append(stamp)
            rows.append({"date": stamp, "open": op, "high": hi, "low": lo, "close": cl, "volume": 0.0})

        if not page_stamps:
            break
        oldest = min(page_stamps)
        if oldest <= start or len(bars) < _BIQUOTE_PAGE_LIMIT:
            break
        next_end = oldest - pd.Timedelta(seconds=1)
        if next_end >= cursor_end:
            break
        cursor_end = next_end

    if not rows:
        return None
    out = _normalize_history(pd.DataFrame(rows), interval, "xauusd_biquote")
    if out is not None:
        out.attrs["has_more"] = True
    return out


def _fetch_paxg_klines(
    interval: str,
    start: pd.Timestamp,
    end: pd.Timestamp,
    *,
    max_pages: int = 4,
) -> list:
    """Paginated Binance PAXG/USDT klines used as a keyless gold archive."""
    b_interval = _BINANCE_PAXG_INTERVAL.get(interval)
    if not b_interval:
        return []
    start_ms = int(start.timestamp() * 1000)
    end_ms = int(end.timestamp() * 1000)
    if end_ms <= start_ms:
        return []
    slot_ms = _INTERVAL_SECONDS.get(interval, 86400) * 1000
    needed = max(1, (end_ms - start_ms) // slot_ms + 2)
    page_limit = min(1000, needed)

    rows: list = []
    cursor_end = end_ms
    deadline = time.monotonic() + 7
    for _ in range(max(1, max_pages)):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        params = {
            "symbol": _BINANCE_PAXG_SYMBOL,
            "interval": b_interval,
            "endTime": cursor_end - 1,
            "limit": page_limit,
        }
        try:
            resp = _http_session.get(
                _BINANCE_KLINES_URL,
                params=params,
                headers={"User-Agent": "GoldBTCChart/1.0"},
                timeout=min(4, remaining),
            )
            resp.raise_for_status()
            page = resp.json()
        except (requests.RequestException, KeyError, TypeError, ValueError) as exc:
            logger.debug("Binance PAXG history unavailable (%s): %s", interval, exc)
            break
        if not isinstance(page, list) or not page:
            break
        rows.extend(page)
        try:
            oldest = int(page[0][0])
        except (KeyError, TypeError, ValueError, IndexError):
            break
        if len(page) < page_limit or oldest <= start_ms:
            break
        next_end = oldest
        if next_end >= cursor_end:
            break
        cursor_end = next_end
    rows.sort(key=lambda bar: int(bar[0]))
    return rows


def _paxg_spot_scale() -> float:
    """Ratio that lifts PAXG/USDT candles onto the current spot XAU/USD level."""
    global _paxg_scale_cache, _paxg_scale_expires_at
    now = time.monotonic()
    with _paxg_scale_lock:
        if _paxg_scale_cache is not None and now < _paxg_scale_expires_at:
            return _paxg_scale_cache

    scale = 1.0
    anchored = False
    spot_price = 0.0
    spot_day = None
    try:
        quote = get_last_verified_spot_quote()
        if quote:
            spot_price = float(quote.get("price") or 0.0)
            spot_day = datetime.now(timezone.utc).astimezone(_IST).strftime("%Y-%m-%d")
        if spot_price <= 0:
            frame = load_daily_candles(_SPOT_DB_SYMBOL, limit=1)
            if frame is not None and not frame.empty:
                spot_day = str(frame["date"].iloc[-1])[:10]
                spot_price = float(frame["close"].iloc[-1])
        if spot_price > 0 and spot_day:
            anchor = datetime.strptime(spot_day, "%Y-%m-%d").replace(tzinfo=_IST)
            bars = _fetch_paxg_klines(
                "1d",
                pd.Timestamp(anchor - timedelta(days=3)),
                pd.Timestamp(anchor + timedelta(days=1)),
                max_pages=1,
            )
            paxg_close = 0.0
            for bar in bars:
                try:
                    stamp = datetime.fromtimestamp(int(bar[0]) / 1000, tz=timezone.utc).astimezone(_IST)
                    close = float(bar[4])
                except (KeyError, TypeError, ValueError, IndexError):
                    continue
                if stamp.strftime("%Y-%m-%d") <= spot_day and close > 0:
                    paxg_close = close
            if paxg_close > 0:
                ratio = spot_price / paxg_close
                if 0.5 <= ratio <= 1.5:
                    scale = ratio
                    anchored = True
    except Exception as exc:  # pragma: no cover - defensive anchor lookup
        logger.debug("PAXG spot scale unavailable: %s", exc)

    if anchored:
        with _paxg_scale_lock:
            _paxg_scale_cache = scale
            _paxg_scale_expires_at = time.monotonic() + _PAXG_SCALE_TTL_SECONDS
    return scale


def _fetch_paxg_history(
    start: pd.Timestamp,
    end: pd.Timestamp,
    interval: str,
    *,
    max_pages: int = 4,
) -> Optional[pd.DataFrame]:
    """Deep gold archive from Binance PAXG, rescaled to spot XAU/USD."""
    rows = _fetch_paxg_klines(interval, start, end, max_pages=max_pages)
    if not rows:
        return None
    scale = _paxg_spot_scale()
    start_ts = int(start.timestamp())
    end_ts = int(end.timestamp())
    parsed = []
    first_ts = None
    for bar in rows:
        try:
            open_ms = int(bar[0])
            op, hi, lo, cl = (float(bar[i]) for i in (1, 2, 3, 4))
        except (KeyError, TypeError, ValueError, IndexError):
            continue
        stamp_sec = open_ms // 1000
        if not start_ts <= stamp_sec < end_ts:
            continue
        if not all(pd.notna(v) and v > 0 for v in (op, hi, lo, cl)):
            continue
        op, hi, lo, cl = (round(v * scale, 3) for v in (op, hi, lo, cl))
        body_hi = max(op, cl)
        body_lo = min(op, cl)
        # PAXG occasionally prints token-premium spikes far outside its own
        # body (e.g. April 2024). Those are not spot-gold wicks; clip them.
        max_wick = 0.12 if interval == "1d" else 0.08
        if hi > body_hi * (1.0 + max_wick):
            hi = body_hi
        if lo < body_lo * (1.0 - max_wick):
            lo = body_lo
        hi = max(hi, body_hi)
        lo = min(lo, body_lo)
        if interval == "1d":
            date_val = datetime.fromtimestamp(stamp_sec, tz=timezone.utc).astimezone(_IST).strftime("%Y-%m-%d")
        else:
            date_val = stamp_sec
        if first_ts is None or stamp_sec < first_ts:
            first_ts = stamp_sec
        parsed.append({
            "date": date_val, "open": op, "high": hi, "low": lo,
            "close": cl, "volume": 0.0,
        })
    if not parsed:
        return None

    out = (
        pd.DataFrame(parsed)
        .drop_duplicates(subset=["date"], keep="last")
        .sort_values("date")
        .reset_index(drop=True)
    )
    out.attrs["data_source"] = _BINANCE_PAXG_SOURCE
    out.attrs["price_proxy"] = True
    out.attrs["has_more"] = bool(first_ts is not None and first_ts > _BINANCE_PAXG_FIRST_TS)
    return out


def _dukascopy_get(session: requests.Session, url: str, deadline: float):
    last_exc = None
    for attempt in range(_DUKASCOPY_ATTEMPTS):
        if time.monotonic() >= deadline:
            break
        try:
            remaining = max(1.0, deadline - time.monotonic())
            resp = session.get(url, timeout=min(_DUKASCOPY_TIMEOUT_SECONDS, remaining))
            if resp.status_code in _DUKASCOPY_RETRY_STATUS:
                last_exc = requests.HTTPError(f"{resp.status_code} from Dukascopy", response=resp)
                resp.close()
            else:
                return resp
        except (requests.Timeout, requests.ConnectionError) as exc:
            last_exc = exc
        if attempt + 1 < _DUKASCOPY_ATTEMPTS and time.monotonic() < deadline:
            time.sleep(0.4 * (attempt + 1))
    if last_exc is not None:
        raise last_exc
    raise requests.Timeout("Dukascopy archive deadline exceeded")


def _dukascopy_files(start: pd.Timestamp, end: pd.Timestamp, interval: str):
    now = pd.Timestamp.now(tz="UTC")
    if interval in {"1m", "5m", "15m", "30m"}:
        start = max(start, end - pd.Timedelta(days=14))
    cursor = start.floor("D")
    while cursor < min(end, now.floor("D")):
        year_end = pd.Timestamp(year=cursor.year + 1, month=1, day=1, tz="UTC")
        month_end = cursor.normalize().replace(day=1) + pd.offsets.MonthBegin(1)
        if interval == "1d" and cursor.day == cursor.month == 1 and year_end <= min(end, now):
            suffix, next_cursor = f"{cursor.year}/BID_candles_day_1.bi5", year_end
        elif interval in {"1h", "4h", "1d"} and cursor.day == 1 and month_end <= min(end, now):
            suffix = f"{cursor.year}/{cursor.month - 1:02d}/BID_candles_hour_1.bi5"
            next_cursor = month_end
        else:
            suffix = f"{cursor.year}/{cursor.month - 1:02d}/{cursor.day:02d}/BID_candles_min_1.bi5"
            next_cursor = cursor + pd.Timedelta(days=1)
        yield cursor, suffix
        cursor = next_cursor


def _fetch_dukascopy_history(
    start: pd.Timestamp,
    end: pd.Timestamp,
    interval: str,
    *,
    deadline_seconds: Optional[float] = None,
) -> Optional[pd.DataFrame]:
    rows = []
    budget = _DUKASCOPY_DEADLINE_SECONDS if deadline_seconds is None else max(1.0, float(deadline_seconds))
    deadline = time.monotonic() + budget
    files = list(_dukascopy_files(start, end, interval))
    with requests.Session() as session:
        session.headers.update(_DUKASCOPY_HEADERS)
        for base, suffix in reversed(files):
            if time.monotonic() >= deadline:
                break
            try:
                resp = _dukascopy_get(session, f"https://datafeed.dukascopy.com/datafeed/XAUUSD/{suffix}", deadline)
                if resp.status_code == 404 or not resp.content:
                    continue
                resp.raise_for_status()
                raw = lzma.decompress(resp.content)
                for seconds, open_p, close_p, low, high, volume in struct.iter_unpack(">5If", raw):
                    stamp = base + pd.Timedelta(seconds=seconds)
                    if not start <= stamp < end:
                        continue
                    if volume == 0 and open_p == close_p == low == high:
                        continue
                    rows.append({
                        "date": stamp, "open": open_p / 1000, "high": high / 1000,
                        "low": low / 1000, "close": close_p / 1000, "volume": volume,
                    })
            except (requests.RequestException, lzma.LZMAError, struct.error, ValueError) as exc:
                # One missing/rate-limited archive file must not abort the whole
                # backfill page; the per-call deadline still bounds the work.
                logger.debug("Dukascopy XAU/USD unavailable (%s): %s", suffix, exc)
                continue
    if not rows:
        return None
    out = _normalize_history(pd.DataFrame(rows), interval, "xauusd_dukascopy")
    if out is not None:
        out.attrs["price_side"] = "bid"
        first_available = "1999-06-03" if interval == "1d" else "2003-05-05"
        out.attrs["has_more"] = str(out["date"].iloc[0])[:10] > first_available
    return out


def _persist_frame(frame: Optional[pd.DataFrame], interval: str) -> None:
    if frame is None or frame.empty:
        return
    source = str(frame.attrs.get("data_source") or "xauusd_biquote")
    if interval == "1d":
        save_daily_candles(_SPOT_DB_SYMBOL, frame, source=source)
    else:
        save_intraday_candles(_SPOT_DB_SYMBOL, interval, frame, source=source)


def fetch_xauusd_data(
    period: str = "120D",
    interval: str = "15m",
    *,
    end: Optional[datetime] = None,
) -> Optional[pd.DataFrame]:
    """Fetch verified Spot XAU/USD OHLCV with SQLite incremental tail + fast memory cache."""
    interval = str(interval or "15m").strip().lower()
    if interval not in _INTERVAL_SECONDS:
        return None

    is_cursor = end is not None
    cache_key = f"xau_{period}_{interval}_{int(end.timestamp()) if end else 'live'}"
    fresh = get_cached(cache_key)
    if fresh is not None:
        fresh.attrs["cache_status"] = "memory_cache"
        return fresh

    end_ts = pd.Timestamp(end) if end is not None else pd.Timestamp.now(tz="UTC")
    end_ts = end_ts.tz_localize("UTC") if end_ts.tzinfo is None else end_ts.tz_convert("UTC")
    days = _period_days(period)
    start_ts = end_ts - pd.Timedelta(days=days)
    slot_sec = _INTERVAL_SECONDS[interval]

    # Fast SQLite path for live requests
    db_df = None
    if not is_cursor:
        if interval == "1d":
            from_str = start_ts.tz_convert("Asia/Kolkata").strftime("%Y-%m-%d")
            db_df = load_daily_candles(_SPOT_DB_SYMBOL, from_date=from_str)
        else:
            from_epoch = int(start_ts.timestamp())
            db_df = load_intraday_candles(_SPOT_DB_SYMBOL, interval, from_ts=from_epoch)

        if db_df is not None and not db_df.empty and len(db_df) >= 5:
            if interval == "1d":
                latest_str = str(db_df["date"].iloc[-1])[:10]
                today_ist = datetime.now(_IST).strftime("%Y-%m-%d")
                tail_start = pd.Timestamp(latest_str).tz_localize("Asia/Kolkata").tz_convert("UTC") - pd.Timedelta(days=2)
                is_fresh = latest_str >= today_ist
            else:
                latest_ts = int(db_df["date"].iloc[-1])
                gap_sec = int(end_ts.timestamp()) - latest_ts
                is_fresh = gap_sec < slot_sec
                tail_start = pd.Timestamp.fromtimestamp(max(0, latest_ts - slot_sec * 2), tz="UTC")

            if is_fresh:
                ttl = 5 if interval == "1m" else (15 if interval in {"5m", "15m"} else 30)
                set_cached(cache_key, db_df, ttl_seconds=ttl)
                return db_df

            # Incremental tail fetch (1 single HTTP call instead of multi-page full reload)
            tail = _fetch_biquote_history(tail_start, end_ts, interval, max_pages=1)
            if tail is not None and not tail.empty:
                _persist_frame(tail, interval)
                merged = merge_ohlcv_frames(
                    db_df,
                    tail,
                    is_daily=(interval == "1d"),
                    preserve_base_open=True,
                    prefer_incoming_on_overlap=True,
                    widen_extremes=True,
                )
                merged.attrs.update(tail.attrs)
                if db_df.attrs.get("price_proxy"):
                    merged.attrs["price_proxy"] = True
                ttl = 5 if interval == "1m" else (15 if interval in {"5m", "15m"} else 30)
                set_cached(cache_key, merged, ttl_seconds=ttl)
                return merged
            # Serve existing DB frame when live network hiccups
            db_df.attrs.setdefault("data_source", "xauusd_biquote")
            set_cached(cache_key, db_df, ttl_seconds=10)
            return db_df

    # Cold load or cursor backfill
    max_pages = 2 if (not is_cursor and interval in {"1m", "5m"}) else 4
    out = _fetch_biquote_history(start_ts, end_ts, interval, max_pages=max_pages)
    if is_cursor and out is not None and not out.empty:
        # Cursor pages are exclusive. Biquote sometimes returns only the
        # boundary bar exactly at `end` for shallow 1m archives; that bar can
        # never satisfy a left-pan request, so drop it before deciding
        # whether the spot archive actually contributed a page.
        if interval == "1d":
            cursor_date = end_ts.tz_convert(_IST).strftime("%Y-%m-%d")
            keep = out["date"].astype(str).str[:10] < cursor_date
        else:
            keep = pd.to_numeric(out["date"], errors="coerce") < int(end_ts.timestamp())
        trimmed = out[keep].reset_index(drop=True)
        trimmed.attrs.update(out.attrs)
        out = trimmed

    paxg = None
    if is_cursor and (out is None or out.empty or len(out) < 50):
        # PAXG mirrors spot gold 24/7, keeps left-pan pagination working when
        # biquote's short archive ends, and is faster than Dukascopy.
        paxg = _fetch_paxg_history(start_ts, end_ts, interval, max_pages=max_pages)
        if paxg is not None and not paxg.empty:
            if out is None or out.empty:
                out = paxg
            else:
                _persist_frame(out, interval)
                _persist_frame(paxg, interval)
                merged = merge_ohlcv_frames(
                    out,
                    paxg,
                    is_daily=(interval == "1d"),
                    preserve_base_open=True,
                    prefer_incoming_on_overlap=False,
                    widen_extremes=False,
                )
                merged.attrs.update(out.attrs)
                merged.attrs["data_source"] = paxg.attrs.get("data_source", "xauusd_binance_paxg")
                merged.attrs["price_proxy"] = True
                merged.attrs["persisted"] = True
                merged.attrs["has_more"] = paxg.attrs.get("has_more", False)
                out = merged
    if out is None or out.empty:
        if paxg is None:
            paxg = _fetch_paxg_history(start_ts, end_ts, interval, max_pages=max_pages)
        out = paxg
    if out is None or out.empty:
        archive = _fetch_dukascopy_history(start_ts, end_ts, interval, deadline_seconds=_DUKASCOPY_DEADLINE_SECONDS)
        if archive is not None and not archive.empty:
            out = archive
    elif is_cursor and len(out) < 50 and not out.attrs.get("persisted"):
        archive = _fetch_dukascopy_history(start_ts, end_ts, interval, deadline_seconds=_DUKASCOPY_FALLBACK_DEADLINE_SECONDS)
        if archive is not None and not archive.empty:
            _persist_frame(out, interval)
            _persist_frame(archive[~archive["date"].isin(out["date"])], interval)
            merged = merge_ohlcv_frames(
                out,
                archive,
                is_daily=(interval == "1d"),
                preserve_base_open=True,
                prefer_incoming_on_overlap=False,
                widen_extremes=False,
            )
            merged.attrs.update(out.attrs)
            merged.attrs["persisted"] = True
            out = merged

    if out is not None and not out.empty:
        if not out.attrs.get("persisted"):
            _persist_frame(out, interval)
            out.attrs["persisted"] = True
        ttl = 5 if interval == "1m" else (15 if interval in {"5m", "15m"} else 30)
        set_cached(cache_key, out, ttl_seconds=ttl)
        return out

    if db_df is not None and not db_df.empty:
        db_df.attrs.setdefault("data_source", "xauusd_biquote")
        return db_df
    return None
