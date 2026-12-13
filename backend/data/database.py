"""Lean SQLite OHLCV persistence for Gold (XAUUSD:SPOT) and Bitcoin (BTC).

Enforces strict invariants:
- Daily candles use strictly 10-char YYYY-MM-DD (IST) keys, never intraday timestamps.
- Intraday candles live in `intraday_candles` keyed by UTC epoch seconds `ts`.
- Every stored candle validates positive prices (> 0) and OHLC bounds.
- Preserves upstream `source` metadata so SMC MTF provenance checks stay valid.
"""

from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from threading import Lock
from typing import Optional

import pandas as pd

_DEFAULT_DB = Path(__file__).resolve().parent / "market.db"
_DB_LOCK = Lock()


def get_db_path() -> str:
    return os.environ.get("MARKET_DB_PATH") or str(_DEFAULT_DB)


@contextmanager
def _conn():
    db_path = get_db_path()
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    with _DB_LOCK:
        con = sqlite3.connect(db_path, timeout=15)
        try:
            con.execute("PRAGMA journal_mode=WAL")
            con.execute("PRAGMA synchronous=NORMAL")
            yield con
            con.commit()
        finally:
            con.close()


def init_db() -> None:
    with _conn() as con:
        con.execute("""
            CREATE TABLE IF NOT EXISTS daily_candles (
                symbol TEXT NOT NULL,
                date TEXT NOT NULL,
                open REAL NOT NULL,
                high REAL NOT NULL,
                low REAL NOT NULL,
                close REAL NOT NULL,
                volume REAL NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'unknown',
                PRIMARY KEY (symbol, date)
            )
        """)
        con.execute("""
            CREATE TABLE IF NOT EXISTS intraday_candles (
                symbol TEXT NOT NULL,
                interval TEXT NOT NULL,
                ts INTEGER NOT NULL,
                open REAL NOT NULL,
                high REAL NOT NULL,
                low REAL NOT NULL,
                close REAL NOT NULL,
                volume REAL NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'unknown',
                PRIMARY KEY (symbol, interval, ts)
            )
        """)
        con.execute("CREATE INDEX IF NOT EXISTS idx_daily_sym_date ON daily_candles (symbol, date)")
        con.execute("CREATE INDEX IF NOT EXISTS idx_intra_sym_iv_ts ON intraday_candles (symbol, interval, ts)")
        # Auto-clean any malformed daily date keys or sub-second corrupt intraday timestamps.
        con.execute("DELETE FROM daily_candles WHERE length(date) != 10")
        con.execute("DELETE FROM intraday_candles WHERE ts < 946684800")


def _clean_ohlcv(df: pd.DataFrame) -> pd.DataFrame:
    if df is None or df.empty:
        return pd.DataFrame()
    out = df.copy()
    for col in ("open", "high", "low", "close"):
        out[col] = pd.to_numeric(out[col], errors="coerce")
    if "volume" not in out:
        out["volume"] = 0.0
    out["volume"] = pd.to_numeric(out["volume"], errors="coerce").fillna(0.0).clip(lower=0.0)
    out = out.dropna(subset=["open", "high", "low", "close"])
    out = out[
        (out["open"] > 0)
        & (out["high"] > 0)
        & (out["low"] > 0)
        & (out["close"] > 0)
        & (out["low"] <= out[["open", "close"]].min(axis=1))
        & (out["high"] >= out[["open", "close"]].max(axis=1))
    ]
    return out


def _normalize_date_column(clean: pd.DataFrame, is_daily: bool) -> pd.DataFrame:
    if clean.empty or "date" not in clean:
        return pd.DataFrame()
    out = clean.copy()
    if is_daily:
        out["date"] = out["date"].astype(str).str.strip()
        out = out[out["date"].str.fullmatch(r"\d{4}-\d{2}-\d{2}")]
    else:
        ts_series = pd.to_numeric(out["date"], errors="coerce")
        need_parse = ts_series.isna()
        if need_parse.any():
            parsed = pd.to_datetime(out.loc[need_parse, "date"], utc=True, errors="coerce")
            ts_series.loc[need_parse] = (
                parsed - pd.Timestamp("1970-01-01", tz="UTC")
            ).dt.total_seconds()
        out["date"] = ts_series
        out = out.dropna(subset=["date"])
        out["date"] = out["date"].astype("int64")
        out = out[out["date"] > 0]
    return out.drop_duplicates(subset=["date"], keep="last").sort_values("date").reset_index(drop=True)


def merge_ohlcv_frames(
    base_df: Optional[pd.DataFrame],
    incoming_df: Optional[pd.DataFrame],
    *,
    is_daily: bool,
    preserve_base_open: bool = True,
    prefer_incoming_on_overlap: bool = False,
    widen_extremes: bool = True,
) -> pd.DataFrame:
    """Safely merge two OHLCV frames with deterministic overlap protection.

    Guarantees:
    - Positive OHLCV values and strict candle bounds (`low <= min(o,c)`, `high >= max(o,c)`).
    - Zero duplicate or out-of-order timestamps.
    - When `prefer_incoming_on_overlap=False` and `widen_extremes=False`, existing
      `base_df` bars strictly win on every overlapping timestamp (archive backfill).
    - When `widen_extremes=True` (live or boundary tail merge), overlapping bars
      preserve `open` (if `preserve_base_open`), widen `high`/`low` extremes, and
      take newer close without erasing historical wicks.
    """
    base = _normalize_date_column(_clean_ohlcv(base_df), is_daily)
    inc = _normalize_date_column(_clean_ohlcv(incoming_df), is_daily)
    if base.empty:
        return inc
    if inc.empty:
        return base

    merged_by_key: dict = {}
    for row in base.itertuples(index=False):
        merged_by_key[row.date] = {
            "date": row.date,
            "open": float(row.open),
            "high": float(row.high),
            "low": float(row.low),
            "close": float(row.close),
            "volume": float(row.volume),
        }

    for row in inc.itertuples(index=False):
        key = row.date
        cur = merged_by_key.get(key)
        inc_o, inc_h, inc_l, inc_c, inc_v = (
            float(row.open), float(row.high), float(row.low), float(row.close), float(row.volume)
        )
        if cur is None:
            merged_by_key[key] = {
                "date": key, "open": inc_o, "high": inc_h, "low": inc_l, "close": inc_c, "volume": inc_v,
            }
            continue

        if not widen_extremes:
            if prefer_incoming_on_overlap:
                merged_by_key[key] = {
                    "date": key, "open": inc_o, "high": inc_h, "low": inc_l, "close": inc_c, "volume": inc_v,
                }
            continue

        op = cur["open"] if preserve_base_open else inc_o
        cl = inc_c if prefer_incoming_on_overlap else cur["close"]
        hi = max(cur["high"], inc_h, op, cl)
        lo = min(cur["low"], inc_l, op, cl)
        vol = max(cur["volume"], inc_v)
        merged_by_key[key] = {
            "date": key, "open": op, "high": hi, "low": lo, "close": cl, "volume": vol,
        }

    keys = sorted(merged_by_key.keys())
    out = pd.DataFrame([merged_by_key[k] for k in keys])
    return out[["date", "open", "high", "low", "close", "volume"]].reset_index(drop=True)


def save_daily_candles(
    symbol: str,
    df: pd.DataFrame,
    source: str = "unknown",
    *,
    merge_existing: bool = False,
) -> int:
    clean = _normalize_date_column(_clean_ohlcv(df), is_daily=True)
    if clean.empty:
        return 0
    rows = [
        (symbol, r.date, float(r.open), float(r.high), float(r.low), float(r.close), float(r.volume), source)
        for r in clean.itertuples(index=False)
    ]
    conflict_sql = (
        """
            ON CONFLICT(symbol, date) DO UPDATE SET
                high=MAX(daily_candles.high, excluded.high, daily_candles.open, excluded.close),
                low=MIN(daily_candles.low, excluded.low, daily_candles.open, excluded.close),
                close=excluded.close,
                volume=MAX(daily_candles.volume, excluded.volume),
                source=CASE WHEN daily_candles.source LIKE 'live%' THEN excluded.source ELSE daily_candles.source END
        """
        if merge_existing
        else """
            ON CONFLICT(symbol, date) DO UPDATE SET
                open=excluded.open, high=excluded.high, low=excluded.low,
                close=excluded.close, volume=excluded.volume, source=excluded.source
        """
    )
    if source == "xauusd_binance_paxg":
        conflict_sql = "ON CONFLICT DO NOTHING"
    with _conn() as con:
        con.executemany(
            f"""
            INSERT INTO daily_candles (symbol, date, open, high, low, close, volume, source)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            {conflict_sql}
            """,
            rows,
        )
    return len(rows)


def load_daily_candles(
    symbol: str,
    *,
    from_date: Optional[str] = None,
    end_date: Optional[str] = None,
    limit: Optional[int] = None,
) -> Optional[pd.DataFrame]:
    clauses = ["symbol = ?"]
    params: list = [symbol]
    if from_date:
        clauses.append("date >= ?")
        params.append(str(from_date)[:10])
    if end_date:
        clauses.append("date <= ?")
        params.append(str(end_date)[:10])
    where = " AND ".join(clauses)
    order = "DESC" if limit else "ASC"
    sql = f"SELECT date, open, high, low, close, volume, source FROM daily_candles WHERE {where} ORDER BY date {order}"
    if limit:
        sql += " LIMIT ?"
        params.append(int(limit))
    with _conn() as con:
        rows = con.execute(sql, params).fetchall()
    if not rows:
        return None
    if limit:
        rows.reverse()
    df = pd.DataFrame(rows, columns=["date", "open", "high", "low", "close", "volume", "source"])
    latest_source = str(df["source"].iloc[-1] or "sqlite")
    out = df[["date", "open", "high", "low", "close", "volume"]].reset_index(drop=True)
    out.attrs["data_source"] = latest_source
    if df["source"].eq("xauusd_binance_paxg").any():
        out.attrs["price_proxy"] = True
    return out


def save_intraday_candles(
    symbol: str,
    interval: str,
    df: pd.DataFrame,
    source: str = "unknown",
    *,
    merge_existing: bool = False,
) -> int:
    clean = _normalize_date_column(_clean_ohlcv(df), is_daily=False)
    if clean.empty:
        return 0
    rows = [
        (symbol, interval, int(r.date), float(r.open), float(r.high), float(r.low), float(r.close), float(r.volume), source)
        for r in clean.itertuples(index=False)
    ]
    conflict_sql = (
        """
            ON CONFLICT(symbol, interval, ts) DO UPDATE SET
                high=MAX(intraday_candles.high, excluded.high, intraday_candles.open, excluded.close),
                low=MIN(intraday_candles.low, excluded.low, intraday_candles.open, excluded.close),
                close=excluded.close,
                volume=MAX(intraday_candles.volume, excluded.volume),
                source=CASE WHEN intraday_candles.source LIKE 'live%' THEN excluded.source ELSE intraday_candles.source END
        """
        if merge_existing
        else """
            ON CONFLICT(symbol, interval, ts) DO UPDATE SET
                open=excluded.open, high=excluded.high, low=excluded.low,
                close=excluded.close, volume=excluded.volume, source=excluded.source
        """
    )
    if source == "xauusd_binance_paxg":
        conflict_sql = "ON CONFLICT DO NOTHING"
    with _conn() as con:
        con.executemany(
            f"""
            INSERT INTO intraday_candles (symbol, interval, ts, open, high, low, close, volume, source)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            {conflict_sql}
            """,
            rows,
        )
    return len(rows)


def get_latest_intraday_ts(symbol: str, interval: str) -> Optional[int]:
    with _conn() as con:
        row = con.execute(
            "SELECT MAX(ts) FROM intraday_candles WHERE symbol = ? AND interval = ?",
            (symbol, interval),
        ).fetchone()
    return int(row[0]) if row and row[0] is not None else None


def load_intraday_candles(
    symbol: str,
    interval: str,
    *,
    from_ts: Optional[int] = None,
    before_ts: Optional[int] = None,
    limit: Optional[int] = None,
    source: Optional[str] = None,
) -> Optional[pd.DataFrame]:
    clauses = ["symbol = ?", "interval = ?"]
    params: list = [symbol, interval]
    if source is not None:
        clauses.append("source = ?")
        params.append(source)
    if from_ts is not None:
        clauses.append("ts >= ?")
        params.append(int(from_ts))
    if before_ts is not None:
        clauses.append("ts < ?")
        params.append(int(before_ts))
    where = " AND ".join(clauses)
    order = "DESC" if limit else "ASC"
    sql = f"SELECT ts, open, high, low, close, volume, source FROM intraday_candles WHERE {where} ORDER BY ts {order}"
    if limit:
        sql += " LIMIT ?"
        params.append(int(limit))
    with _conn() as con:
        rows = con.execute(sql, params).fetchall()
    if not rows:
        return None
    if limit:
        rows.reverse()
    df = pd.DataFrame(rows, columns=["date", "open", "high", "low", "close", "volume", "source"])
    latest_source = str(df["source"].iloc[-1] or "sqlite")
    out = df[["date", "open", "high", "low", "close", "volume"]].reset_index(drop=True)
    out.attrs["data_source"] = latest_source
    if df["source"].eq("xauusd_binance_paxg").any():
        out.attrs["price_proxy"] = True
    return out
