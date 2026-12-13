"""High-speed Bitcoin (BTC/USD) market-data adapter via Binance + Coinbase + SQLite."""

from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import Optional

import pandas as pd
import requests
from requests.adapters import HTTPAdapter

from .cache import get_cached, set_cached
from .database import load_daily_candles, load_intraday_candles, merge_ohlcv_frames, save_daily_candles, save_intraday_candles

logger = logging.getLogger("goldbtc.btc")

_IST = timezone(timedelta(hours=5, minutes=30))
_BTC_DB_SYMBOL = "BTC"
_BINANCE_KLINES_URL = "https://api.binance.com/api/v3/klines"
_BINANCE_TICKER_URL = "https://api.binance.com/api/v3/ticker/24hr"
_COINBASE_CANDLES_URL = "https://api.exchange.coinbase.com/products/BTC-USD/candles"
_HEADERS = {"User-Agent": "GoldBTCChart/1.0"}

_SLOT_SEC = {
    "1s": 1, "30s": 30, "1m": 60, "5m": 300, "15m": 900,
    "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400,
}
_BINANCE_MAP = {
    "1s": "1s", "30s": "1s", "1m": "1m", "5m": "5m",
    "15m": "15m", "30m": "30m", "1h": "1h", "4h": "4h", "1d": "1d",
}

_http_session = requests.Session()
_http_session.mount("https://", HTTPAdapter(pool_connections=6, pool_maxsize=12))

_quote_lock = Lock()
_btc_quote_cache: Optional[dict] = None
_btc_quote_expires_at: float = 0.0


def _period_days(period: str, is_intraday: bool) -> int:
    p = str(period or "").upper().strip()
    if p in {"ALL", "MAX", ""}:
        return 45 if is_intraday else 9000
    if p.endswith("D") and p[:-1].isdigit():
        return int(p[:-1])
    if p.endswith("W") and p[:-1].isdigit():
        return int(p[:-1]) * 7
    if p.endswith("M") and p[:-1].isdigit():
        return int(p[:-1]) * 30
    if p.endswith("Y") and p[:-1].isdigit():
        return int(p[:-1]) * 365
    return 5 if is_intraday else 730


def fetch_btc_live_ticker() -> Optional[dict]:
    """Fetch 24h live BTC/USDT stats from Binance (1s shared cache)."""
    global _btc_quote_cache, _btc_quote_expires_at
    now = time.monotonic()
    with _quote_lock:
        if _btc_quote_cache is not None and now < _btc_quote_expires_at:
            return dict(_btc_quote_cache)
        try:
            resp = _http_session.get(
                _BINANCE_TICKER_URL,
                params={"symbol": "BTCUSDT"},
                headers=_HEADERS,
                timeout=3,
            )
            resp.raise_for_status()
            data = resp.json()
            ltp = float(data.get("lastPrice", 0.0))
            if ltp <= 0:
                return None
            open_p = float(data.get("openPrice", ltp) or ltp)
            high_p = float(data.get("highPrice", ltp) or ltp)
            low_p = float(data.get("lowPrice", ltp) or ltp)
            prev_c = float(data.get("prevClosePrice", open_p) or open_p)
            vol = float(data.get("volume", 0.0) or 0.0)
            chg_pct = float(data.get("priceChangePercent", 0.0) or 0.0)
        except (requests.RequestException, TypeError, ValueError) as exc:
            logger.debug("Binance BTC ticker unavailable: %s", exc)
            return None

        quote = {
            "ticker": "BTC",
            "company_name": "Bitcoin (BTC / USD)",
            "current_price": ltp,
            "open": open_p,
            "day_high": high_p,
            "day_low": low_p,
            "close": prev_c,
            "change_pct": chg_pct,
            "volume": vol,
            "is_live": True,
            "source": "binance_crypto",
        }
        _btc_quote_cache = quote
        _btc_quote_expires_at = time.monotonic() + 1.0
        return dict(quote)


def _klines_to_df(klines: list, is_intraday: bool) -> pd.DataFrame:
    rows = []
    for k in klines:
        open_ms = int(k[0])
        if is_intraday:
            date_val = open_ms // 1000
        else:
            dt = datetime.fromtimestamp(open_ms / 1000.0, tz=timezone.utc).astimezone(_IST)
            date_val = dt.strftime("%Y-%m-%d")
        op, hi, lo, cl, vol = float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5])
        if op <= 0 or hi <= 0 or lo <= 0 or cl <= 0:
            continue
        rows.append({
            "date": date_val,
            "open": op,
            "high": max(hi, op, cl),
            "low": min(lo, op, cl),
            "close": cl,
            "volume": max(0.0, vol),
        })
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(rows).drop_duplicates(subset=["date"], keep="last").sort_values("date").reset_index(drop=True)
    return df


def _fetch_binance_klines(
    b_interval: str,
    *,
    limit: int = 1000,
    start_ms: Optional[int] = None,
    end_ms: Optional[int] = None,
    timeout: float = 5.0,
) -> list:
    params: dict = {"symbol": "BTCUSDT", "interval": b_interval, "limit": min(1000, max(1, int(limit)))}
    if start_ms is not None:
        params["startTime"] = int(start_ms)
    if end_ms is not None:
        params["endTime"] = int(end_ms)
    resp = _http_session.get(_BINANCE_KLINES_URL, params=params, headers=_HEADERS, timeout=timeout)
    resp.raise_for_status()
    data = resp.json()
    if not isinstance(data, list):
        raise ValueError("Invalid Binance kline response")
    return data


_BTC_30S_SOURCE = "binance_crypto_30s"


def _aggregate_30s(frame: pd.DataFrame) -> pd.DataFrame:
    if frame.empty:
        return frame
    buckets = frame["date"] // 30 * 30
    out = frame.groupby(buckets).agg(
        open=("open", "first"), high=("high", "max"), low=("low", "min"),
        close=("close", "last"), volume=("volume", "sum"), seconds=("date", "size"),
    )
    # Only publish fully observed bars. Live ticks own the open bucket.
    current_bucket = int(time.time()) // 30 * 30
    closed = out["seconds"].eq(30) & (out.index < current_bucket)
    return out.loc[closed].drop(columns="seconds").reset_index()


def fetch_btc_data(
    period: str = "ALL",
    interval: str = "1d",
    *,
    end: Optional[datetime] = None,
    limit: Optional[int] = None,
) -> Optional[pd.DataFrame]:
    interval_clean = str(interval or "1d").lower().strip()
    if interval_clean not in _BINANCE_MAP:
        return None

    is_intraday = interval_clean != "1d"
    b_interval = _BINANCE_MAP[interval_clean]
    is_cursor = end is not None
    cache_key = f"btc_{period}_{interval_clean}_{int(end.timestamp()) if end else 'live'}_{limit or ''}"
    fresh = get_cached(cache_key)
    if fresh is not None:
        fresh.attrs["cache_status"] = "memory_cache"
        return fresh

    # 1. SQLite fast path + incremental tail for live requests
    db_df = None
    if not is_cursor and interval_clean != "30s":
        if not is_intraday:
            days = _period_days(period, False)
            from_str = (datetime.now(_IST) - timedelta(days=days)).strftime("%Y-%m-%d")
            db_df = load_daily_candles(_BTC_DB_SYMBOL, from_date=None if days >= 9000 else from_str)
            if db_df is not None and len(db_df) >= 30:
                latest_date = str(db_df["date"].iloc[-1])[:10]
                today_str = datetime.now(_IST).strftime("%Y-%m-%d")
                if latest_date >= today_str:
                    set_cached(cache_key, db_df, ttl_seconds=30)
                    return db_df
                try:
                    start_dt = datetime.strptime(latest_date, "%Y-%m-%d").replace(tzinfo=_IST)
                    inc = _fetch_binance_klines("1d", limit=1000, start_ms=int(start_dt.timestamp() * 1000))
                    delta_df = _klines_to_df(inc, is_intraday=False)
                    if not delta_df.empty:
                        save_daily_candles(_BTC_DB_SYMBOL, delta_df, source="binance_crypto")
                        combined = merge_ohlcv_frames(
                            db_df,
                            delta_df,
                            is_daily=False if is_intraday else True,
                            preserve_base_open=True,
                            prefer_incoming_on_overlap=True,
                            widen_extremes=True,
                        )
                        combined.attrs["data_source"] = "binance_crypto"
                        set_cached(cache_key, combined, ttl_seconds=30)
                        return combined
                except Exception as exc:
                    logger.debug("BTC daily incremental fetch failed: %s", exc)
                    return db_df
        else:
            req_days = _period_days(period, True)
            req_from_ts = int((datetime.now(timezone.utc) - timedelta(days=req_days)).timestamp())
            db_df = load_intraday_candles(_BTC_DB_SYMBOL, interval_clean, from_ts=req_from_ts)
            if db_df is not None and len(db_df) >= 10:
                oldest_ts = int(db_df["date"].iloc[0])
                latest_ts = int(db_df["date"].iloc[-1])
                now_ts = int(datetime.now(timezone.utc).timestamp())
                tol = {"1s": 3, "30s": 30, "1m": 60, "5m": 240, "15m": 600, "30m": 1200, "1h": 2400, "4h": 7200}.get(interval_clean, 60)
                if (oldest_ts - req_from_ts <= 3600
                        and not db_df["date"].diff().gt(_SLOT_SEC[interval_clean]).any()):
                    if now_ts - latest_ts < tol:
                        ttl = 2 if interval_clean in {"1s", "30s"} else (8 if interval_clean == "1m" else 25)
                        set_cached(cache_key, db_df, ttl_seconds=ttl)
                        return db_df
                    if now_ts - latest_ts < 86400 * 2:
                        try:
                            inc = _fetch_binance_klines(b_interval, limit=1000, start_ms=latest_ts * 1000)
                            delta_df = _klines_to_df(inc, is_intraday=True)
                            if not delta_df.empty:
                                save_intraday_candles(_BTC_DB_SYMBOL, interval_clean, delta_df, source="binance_crypto")
                                combined = merge_ohlcv_frames(
                                    db_df,
                                    delta_df,
                                    is_daily=False,
                                    preserve_base_open=True,
                                    prefer_incoming_on_overlap=True,
                                    widen_extremes=True,
                                )
                                combined.attrs["data_source"] = "binance_crypto"
                                ttl = 2 if interval_clean in {"1s", "30s"} else (8 if interval_clean == "1m" else 25)
                                set_cached(cache_key, combined, ttl_seconds=ttl)
                                return combined
                        except Exception as exc:
                            logger.debug("BTC intraday incremental failed: %s", exc)
                            return db_df

    # 2. Paginated Binance klines fetch (bounded pages; allow 8 pages so 5D/1m covers 7200 bars and hits SQLite cache)
    slot = _SLOT_SEC.get(interval_clean, 86400)
    needed = int(limit) if limit else (int(_period_days(period, is_intraday) * 86400 / slot) + 2)
    raw_needed = needed * 30 + 29 if interval_clean == "30s" else needed
    max_pages = max(1, min(8, -(-raw_needed // 1000)))
    deadline = time.monotonic() + 10
    raw_all: list = []
    binance_empty = False
    end_ms = (int(end.timestamp() * 1000) - 1) if end is not None else None
    for _ in range(max_pages):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            page = _fetch_binance_klines(
                b_interval, limit=min(1000, raw_needed - len(raw_all)),
                end_ms=end_ms, timeout=min(5, remaining),
            )
        except Exception as exc:
            logger.debug("Binance klines page failed: %s", exc)
            break
        if not page:
            binance_empty = not raw_all
            break
        raw_all.extend(page)
        if len(page) < 1000 or len(raw_all) >= raw_needed:
            break
        end_ms = int(page[0][0]) - 1

    df = _klines_to_df(raw_all, is_intraday=is_intraday)
    source = _BTC_30S_SOURCE if interval_clean == "30s" else "binance_crypto"
    if interval_clean == "30s":
        df = _aggregate_30s(df)
    if not df.empty:
        if len(df) > needed:
            df = df.iloc[-needed:].reset_index(drop=True)
        df.attrs["data_source"] = source
        df.attrs["has_more"] = True
        if not is_intraday:
            save_daily_candles(_BTC_DB_SYMBOL, df, source="binance_crypto")
            set_cached(cache_key, df, ttl_seconds=30)
        else:
            save_intraday_candles(_BTC_DB_SYMBOL, interval_clean, df, source=source)
            ttl = 2 if interval_clean in {"1s", "30s"} else (8 if interval_clean == "1m" else 25)
            set_cached(cache_key, df, ttl_seconds=ttl)
        return df

    # 3. Coinbase public fallback
    coinbase_empty = False
    coinbase_supported = interval_clean in {"1m", "5m", "15m", "1h", "1d"}
    if coinbase_supported:
        try:
            gran = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600, "1d": 86400}[interval_clean]
            params = {"granularity": gran}
            if end is not None:
                # Coinbase accepts at most 300 candles per bounded request.
                params["end"] = end.astimezone(timezone.utc).isoformat()
                params["start"] = (end - timedelta(seconds=gran * 300)).astimezone(timezone.utc).isoformat()
            resp = _http_session.get(_COINBASE_CANDLES_URL, params=params, headers=_HEADERS, timeout=5)
            resp.raise_for_status()
            cb = resp.json()
            coinbase_empty = isinstance(cb, list) and not cb
            if isinstance(cb, list) and cb:
                cb_klines = [[int(k[0]) * 1000, k[3], k[2], k[1], k[4], k[5]] for k in reversed(cb)]
                cb_df = _klines_to_df(cb_klines, is_intraday=is_intraday)
                if not cb_df.empty:
                    cb_df.attrs["data_source"] = "coinbase_crypto"
                    cb_df.attrs["has_more"] = True
                    return cb_df
        except Exception as exc:
            logger.debug("Coinbase fallback failed: %s", exc)

    if is_cursor and binance_empty and (coinbase_empty or not coinbase_supported):
        exhausted = pd.DataFrame()
        exhausted.attrs.update(has_more=False, data_source="binance_crypto")
        return exhausted

    if db_df is not None and not db_df.empty:
        db_df.attrs.setdefault("data_source", "binance_crypto")
        return db_df
    return None
