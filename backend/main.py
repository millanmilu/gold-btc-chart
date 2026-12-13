"""Gold & BTC Pro Chart — Lean, High-Speed FastAPI + WebSocket Server."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import time
from contextlib import asynccontextmanager, suppress
from typing import Dict, List, Optional

import pandas as pd
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, Response

from backend.data.btc import fetch_btc_live_ticker
from backend.data.database import init_db, load_daily_candles
from backend.data.fetcher import (
    TIMEFRAME_TO_PERIOD,
    cursor_chunk_limit,
    fetch_asset_info,
    fetch_history,
    parse_cursor_before,
)
from backend.data.live_bars import record_live_tick
from backend.data.symbols import GOLD_INTERVALS, SUPPORTED_INTERVALS, normalize_asset, search_assets
from backend.data.xauusd import fetch_spot_gold_quote, last_verified_spot_close

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-8s %(name)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("goldbtc.main")

DEFAULT_TICKERS = ["BTC", "XAUUSD", "GOLD"]
_FETCH_TIMEOUT = 5.0
_FAILURE_COOLDOWN = 8.0


class ConnectionManager:
    def __init__(self):
        self.connections: Dict[WebSocket, set[str]] = {}

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.connections[websocket] = set(DEFAULT_TICKERS)

    def disconnect(self, websocket: WebSocket):
        self.connections.pop(websocket, None)

    def subscribe(self, websocket: WebSocket, tickers: list):
        if websocket in self.connections:
            cleaned = {
                str(t).upper().strip()
                for t in tickers
                if isinstance(t, str) and normalize_asset(t) is not None
            }
            self.connections[websocket] = cleaned or set(DEFAULT_TICKERS)

    async def broadcast(self, message: dict):
        ticker = message.get("ticker", "")
        dead = []
        for ws, subs in list(self.connections.items()):
            if ticker not in subs:
                continue
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect(ws)

    @property
    def active_connections(self) -> List[WebSocket]:
        return list(self.connections.keys())


manager = ConnectionManager()


def _build_ws_payload(ticker: str, info: dict, *, is_live: bool = True) -> Optional[dict]:
    try:
        ltp = float(info.get("current_price") or info.get("price") or 0.0)
        if not math.isfinite(ltp) or ltp <= 0:
            return None
        day_open = float(info.get("open") or ltp)
        day_high = float(info.get("day_high") or ltp)
        day_low = float(info.get("day_low") or ltp)
        prev_close = float(info.get("close") or day_open)
        chg_pct = float(info.get("change_pct") or 0.0)
        vol = float(info.get("volume") or 0.0)
        return {
            "ticker": ticker,
            "price": round(ltp, 2),
            "open": round(day_open, 2),
            "high": round(max(day_high, ltp), 2),
            "low": round(min(day_low, ltp), 2),
            "close": round(prev_close, 2),
            "change_pct": round(chg_pct, 3),
            "volume": round(vol, 4),
            "source": info.get("source", "live"),
            "is_live": is_live,
        }
    except (TypeError, ValueError):
        return None


async def _fetch_canonical_live(canonical: str) -> Optional[dict]:
    if canonical == "XAUUSD":
        quote = await asyncio.wait_for(asyncio.to_thread(fetch_spot_gold_quote), timeout=_FETCH_TIMEOUT)
        if not quote or not str(quote.get("source", "")).startswith("xauusd_biquote"):
            return None
        return {
            "current_price": quote["price"],
            "open": quote.get("open", quote["price"]),
            "day_high": quote.get("day_high", quote["price"]),
            "day_low": quote.get("day_low", quote["price"]),
            "close": quote.get("close", quote["price"]),
            "change_pct": quote.get("change_pct", 0.0),
            "volume": 0.0,
            "source": quote.get("source", "xauusd_biquote"),
        }
    if canonical == "BTC":
        return await asyncio.wait_for(asyncio.to_thread(fetch_btc_live_ticker), timeout=_FETCH_TIMEOUT)
    return None


async def _fallback_payload(ticker: str, cached_price: float = 0.0) -> Optional[dict]:
    canonical = normalize_asset(ticker)
    if canonical is None:
        return None
    if cached_price > 0:
        return {
            "ticker": ticker,
            "price": round(cached_price, 2),
            "open": round(cached_price, 2),
            "high": round(cached_price, 2),
            "low": round(cached_price, 2),
            "close": round(cached_price, 2),
            "change_pct": 0.0,
            "volume": 0.0,
            "is_live": False,
        }
    if canonical == "XAUUSD":
        spot = await asyncio.to_thread(last_verified_spot_close)
        if spot:
            return _build_ws_payload(ticker, spot, is_live=False)
        return None
    hist = await asyncio.to_thread(load_daily_candles, "BTC", limit=1)
    if hist is not None and not hist.empty:
        row = hist.iloc[-1]
        close = float(row.get("close") or 0.0)
        if close > 0:
            return _build_ws_payload(
                ticker,
                {
                    "current_price": close,
                    "open": float(row.get("open") or close),
                    "day_high": float(row.get("high") or close),
                    "day_low": float(row.get("low") or close),
                    "close": close,
                    "change_pct": 0.0,
                },
                is_live=False,
            )
    return None


async def websocket_price_broadcast_loop():
    prices_cache: Dict[str, float] = {}
    fallback_last_sent: Dict[str, float] = {}
    cooldowns: Dict[str, float] = {}

    while True:
        cycle_start = time.monotonic()
        try:
            if manager.active_connections:
                subscribed: set[str] = set()
                for subs in manager.connections.values():
                    subscribed.update(subs)
                if not subscribed:
                    subscribed = set(DEFAULT_TICKERS)

                # Group aliases by canonical family (1 upstream fetch serves XAUUSD + GOLD)
                by_family: Dict[str, list[str]] = {}
                for ticker in subscribed:
                    fam = normalize_asset(ticker)
                    if fam:
                        by_family.setdefault(fam, []).append(ticker)

                now_ts = time.monotonic()
                due_families = [
                    fam for fam in by_family
                    if now_ts - cooldowns.get(fam, 0.0) >= _FAILURE_COOLDOWN
                ]

                async def _run_family(fam: str):
                    try:
                        info = await _fetch_canonical_live(fam)
                        return fam, info, None
                    except Exception as exc:
                        return fam, None, exc

                delivered_tickers: set[str] = set()
                tasks = [asyncio.create_task(_run_family(fam)) for fam in due_families]
                for fut in asyncio.as_completed(tasks):
                    fam, info, err = await fut
                    if err is not None:
                        cooldowns[fam] = time.monotonic()
                    if info:
                        record_live_tick(
                            fam,
                            info.get("current_price") or info.get("price"),
                            day_open=info.get("open"),
                            day_high=info.get("day_high"),
                            day_low=info.get("day_low"),
                            day_volume=info.get("volume"),
                            is_live=True,
                        )
                        for ticker in by_family.get(fam, []):
                            payload = _build_ws_payload(ticker, info, is_live=True)
                            if payload:
                                delivered_tickers.add(ticker)
                                prices_cache[ticker] = payload["price"]
                                await manager.broadcast(payload)

                # Throttled fallback (1/30s) when live fetch returned nothing
                for ticker in subscribed:
                    if ticker in delivered_tickers:
                        continue
                    if time.monotonic() - fallback_last_sent.get(ticker, 0.0) < 30.0:
                        continue
                    fb = await _fallback_payload(ticker, prices_cache.get(ticker, 0.0))
                    if fb:
                        await manager.broadcast(fb)
                        fallback_last_sent[ticker] = time.monotonic()
        except Exception as exc:
            logger.warning("WebSocket broadcast error: %s", exc)

        elapsed = time.monotonic() - cycle_start
        await asyncio.sleep(max(0.2, 1.0 - elapsed))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    task = asyncio.create_task(websocket_price_broadcast_loop())
    try:
        yield
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


app = FastAPI(title="Gold & BTC Pro Chart API", version="1.0.0", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _df_to_records(df: pd.DataFrame) -> list[dict]:
    records = []
    for row in df.itertuples(index=False):
        op, hi, lo, cl, vol = float(row.open), float(row.high), float(row.low), float(row.close), float(getattr(row, "volume", 0.0) or 0.0)
        if not all(math.isfinite(x) and x > 0 for x in (op, hi, lo, cl)):
            continue
        dt_val = row.date
        if isinstance(dt_val, (int, float)) and not isinstance(dt_val, bool):
            date_out = int(dt_val)
        else:
            date_out = str(dt_val)
        records.append({
            "date": date_out,
            "open": round(op, 2),
            "high": round(hi, 2),
            "low": round(lo, 2),
            "close": round(cl, 2),
            "volume": round(vol, 4) if math.isfinite(vol) and vol >= 0 else 0.0,
        })
    return records


@app.get("/api/health")
def health():
    return {"status": "ok", "service": "gold-btc-chart", "assets": ["BTC", "XAUUSD"]}


@app.get("/api/stocks/search")
def search_symbols(query: str = ""):
    return search_assets(query)


@app.get("/api/stock/{ticker}/info")
def get_asset_info(ticker: str):
    if normalize_asset(ticker) is None:
        raise HTTPException(status_code=404, detail=f"Unsupported symbol '{ticker}'. Only BTC and GOLD/XAUUSD are supported.")
    info = fetch_asset_info(ticker)
    if not info:
        raise HTTPException(status_code=503, detail=f"Live quote temporarily unavailable for '{ticker}'.")
    return info


@app.get("/api/stock/{ticker}/history")
def get_asset_history(
    ticker: str,
    request: Request,
    timeframe: Optional[str] = None,
    interval: str = "1d",
    before: Optional[str] = None,
    limit: Optional[int] = None,
):
    canonical = normalize_asset(ticker)
    if canonical is None:
        raise HTTPException(status_code=404, detail=f"Unsupported symbol '{ticker}'. Only BTC and GOLD/XAUUSD are supported.")

    iv = str(interval or "1d").lower().strip()
    if iv not in SUPPORTED_INTERVALS:
        raise HTTPException(status_code=422, detail=f"Invalid interval '{interval}'.")
    if canonical == "XAUUSD" and iv not in GOLD_INTERVALS:
        raise HTTPException(status_code=422, detail=f"Spot Gold supports intervals: {', '.join(GOLD_INTERVALS)}.")

    if timeframe and timeframe.upper() not in TIMEFRAME_TO_PERIOD:
        raise HTTPException(status_code=422, detail=f"Invalid timeframe '{timeframe}'.")

    if before is not None and parse_cursor_before(before) is None:
        raise HTTPException(status_code=422, detail="Invalid history cursor.")

    df = fetch_history(canonical, interval=iv, timeframe=timeframe, before=before, limit=limit)

    if before is not None:
        exhausted = df is not None and df.empty and df.attrs.get("has_more") is False
        if not exhausted and (df is None or df.empty):
            raise HTTPException(status_code=503, detail=f"Older market history unavailable for '{ticker}'. Please retry.")
        records = [] if exhausted else _df_to_records(df)
        src = df.attrs.get("data_source", "unknown")
        want = cursor_chunk_limit(iv, limit)
        has_more = bool(df.attrs.get("has_more", len(records) >= want))
        return JSONResponse(
            content={"data": records, "data_source": src, "has_more": has_more,
                     "price_proxy": bool(df.attrs.get("price_proxy") or src == "xauusd_binance_paxg")},
            headers={"X-Data-Source": src, "Cache-Control": "max-age=60"},
        )

    if df is None or df.empty:
        raise HTTPException(status_code=503, detail=f"Market history unavailable for '{ticker}'.")

    records = _df_to_records(df)
    src = df.attrs.get("data_source", "unknown")
    response = JSONResponse(
        content={"data": records, "data_source": src,
                 "price_proxy": bool(df.attrs.get("price_proxy") or src == "xauusd_binance_paxg")},
        headers={"X-Data-Source": src, "Cache-Control": "max-age=5, stale-while-revalidate=15"},
    )
    etag = f'"{hashlib.sha256(response.body).hexdigest()[:16]}"'
    response.headers["ETag"] = etag
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": response.headers["Cache-Control"]})
    return response


@app.websocket("/ws/prices")
async def websocket_endpoint(websocket: WebSocket):
    await manager.connect(websocket)
    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
                if isinstance(msg, dict) and isinstance(msg.get("subscribe"), list):
                    manager.subscribe(websocket, msg["subscribe"])
                elif isinstance(msg, dict) and msg.get("type") == "ping":
                    await websocket.send_json({"type": "pong"})
            except Exception:
                pass
    except WebSocketDisconnect:
        pass
    finally:
        manager.disconnect(websocket)
