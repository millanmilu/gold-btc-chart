"""Tests for the standalone Gold (XAU/USD) and BTC charting backend."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pandas as pd
import pytest
import anyio.to_thread
import httpx

from backend.data import btc, cache, database, fetcher, live_bars, symbols, xauusd
from backend import main as app_main


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    db_file = tmp_path / "test_market.db"
    monkeypatch.setenv("MARKET_DB_PATH", str(db_file))
    database.init_db()
    cache.clear_cache()
    live_bars.clear_live_bars()
    monkeypatch.setattr(xauusd, "_biquote_cache", None)
    monkeypatch.setattr(xauusd, "_biquote_expires_at", 0.0)
    monkeypatch.setattr(xauusd, "_gold_api_cache", None)
    monkeypatch.setattr(xauusd, "_gold_api_expires_at", 0.0)
    monkeypatch.setattr(xauusd, "_last_verified_quote", None)
    monkeypatch.setattr(xauusd, "_last_verified_at", 0.0)
    monkeypatch.setattr(btc, "_btc_quote_cache", None)
    monkeypatch.setattr(btc, "_btc_quote_expires_at", 0.0)


def test_only_gold_and_btc_are_supported():
    assert symbols.normalize_asset("BTC") == "BTC"
    assert symbols.normalize_asset("BTCUSDT") == "BTC"
    assert symbols.normalize_asset("GOLD") == "XAUUSD"
    assert symbols.normalize_asset("XAUUSD") == "XAUUSD"
    assert symbols.normalize_asset("XAU") == "XAUUSD"
    assert symbols.normalize_asset("RELIANCE") is None
    assert symbols.normalize_asset("GOLDBEES") is None
    assert symbols.normalize_asset("ETH") is None


def test_sqlite_enforces_daily_date_and_ohlc_invariants():
    bad_and_good = pd.DataFrame([
        {"date": "2026-11-29", "open": 3600, "high": 3615, "low": 3590, "close": 3610, "volume": 0},
        {"date": "2026-11-30 10:00:00", "open": 3610, "high": 3620, "low": 3605, "close": 3615, "volume": 0},
        {"date": "2026-12-01", "open": -5, "high": 3620, "low": -10, "close": 3615, "volume": 0},
    ])
    saved = database.save_daily_candles("XAUUSD:SPOT", bad_and_good, source="xauusd_biquote")
    assert saved == 1
    loaded = database.load_daily_candles("XAUUSD:SPOT")
    assert len(loaded) == 1
    assert loaded.iloc[0]["date"] == "2026-11-29"
    assert loaded.attrs["data_source"] == "xauusd_biquote"


def test_biquote_live_quote_parses_full_spot_fields_and_caches(monkeypatch):
    calls = []
    now_iso = datetime.now(timezone.utc).isoformat()
    payload = {
        "symbol": "XAUUSD",
        "bid": 3642.50,
        "ask": 3642.70,
        "mid": 3642.60,
        "high": 3690.00,
        "low": 3610.00,
        "dayDiffPercent": -0.45,
        "stale": False,
        "timestamp": now_iso,
    }

    class FakeResp:
        def raise_for_status(self):
            pass

        def json(self):
            return payload

    def fake_get(url, headers=None, timeout=4):
        calls.append(url)
        return FakeResp()

    monkeypatch.setattr(xauusd._http_session, "get", fake_get)
    q1 = xauusd.fetch_biquote_quote()
    q2 = xauusd.fetch_biquote_quote()
    assert q1 == q2
    assert len(calls) == 1
    assert q1["price"] == 3642.6
    assert q1["day_high"] == 3690.0
    assert q1["day_low"] == 3610.0
    assert q1["change_pct"] == -0.45
    assert q1["source"] == "xauusd_biquote"


def test_biquote_rejects_stale_quotes(monkeypatch):
    old_iso = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    payload = {
        "symbol": "XAUUSD",
        "mid": 3642.60,
        "stale": False,
        "timestamp": old_iso,
    }

    class FakeResp:
        def raise_for_status(self):
            pass

        def json(self):
            return payload

    monkeypatch.setattr(xauusd._http_session, "get", lambda *_a, **_kw: FakeResp())
    assert xauusd.fetch_biquote_quote() is None


def test_xauusd_incremental_tail_avoids_full_refetch(monkeypatch):
    now_ts = int(datetime.now(timezone.utc).timestamp())
    base_ts = (now_ts // 60) * 60 - 600
    seed = pd.DataFrame([
        {
            "date": base_ts + i * 60,
            "open": 3630.0 + i,
            "high": 3632.0 + i,
            "low": 3629.0 + i,
            "close": 3631.0 + i,
            "volume": 0.0,
        }
        for i in range(6)
    ])
    database.save_intraday_candles("XAUUSD:SPOT", "1m", seed, source="xauusd_biquote")

    seen_calls = []
    latest_bar_ts = (now_ts // 60) * 60
    bar_iso = datetime.fromtimestamp(latest_bar_ts, tz=timezone.utc).isoformat()

    def fake_biquote_hist(start, end, interval, *, max_pages=2):
        seen_calls.append((interval, max_pages))
        df = pd.DataFrame([{
            "date": latest_bar_ts,
            "open": 3638.0,
            "high": 3640.0,
            "low": 3637.5,
            "close": 3639.5,
            "volume": 0.0,
        }])
        df.attrs["data_source"] = "xauusd_biquote"
        return df

    monkeypatch.setattr(xauusd, "_fetch_biquote_history", fake_biquote_hist)
    res = xauusd.fetch_xauusd_data(period="7D", interval="1m")
    assert seen_calls == [("1m", 1)]
    assert len(res) == 7
    assert res.iloc[-1]["close"] == 3639.5
    assert res.attrs["data_source"] == "xauusd_biquote"


def test_api_routes_reject_equities_and_serve_gold_btc(monkeypatch):
    sample = pd.DataFrame([
        {"date": 1796054400, "open": 3630.0, "high": 3635.0, "low": 3628.0, "close": 3633.5, "volume": 0.0},
        {"date": 1796054460, "open": 3633.5, "high": 3636.0, "low": 3632.0, "close": 3634.2, "volume": 0.0},
    ])
    sample.attrs["data_source"] = "xauusd_biquote"
    monkeypatch.setattr(app_main, "fetch_history", lambda *a, **kw: sample if a[0] in ("XAUUSD", "BTC") else None)

    async def run_inline(fn, *args, **kwargs):
        return fn(*args)

    # Exercise routing and response serialization without a portal thread.
    monkeypatch.setattr(anyio.to_thread, "run_sync", run_inline)

    async def check_routes():
        transport = httpx.ASGITransport(app=app_main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            assert (await client.get("/api/health")).status_code == 200
            assert (await client.get("/api/stock/RELIANCE/history")).status_code == 404
            assert (await client.get("/api/stock/GOLD/history?interval=1s")).status_code == 422

            response = await client.get("/api/stock/GOLD/history?interval=1m&timeframe=5D")
            assert response.status_code == 200
            body = response.json()
            assert body["data_source"] == "xauusd_biquote"
            assert len(body["data"]) == 2
            assert set(body["data"][0]) == {"date", "open", "high", "low", "close", "volume"}

    asyncio.run(check_routes())


def test_cursor_provider_failure_is_retryable(monkeypatch):
    monkeypatch.setattr(app_main, "fetch_history", lambda *a, **kw: None)
    with pytest.raises(app_main.HTTPException) as error:
        app_main.get_asset_history("BTC", None, interval="1m", before="1796054400")
    assert error.value.status_code == 503


def test_gold_cursor_backfill_uses_scaled_paxg_when_spot_archive_unavailable(monkeypatch):
    end = datetime(2026, 11, 20, tzinfo=timezone.utc)
    day_ms = int(datetime(2026, 11, 18, tzinfo=timezone.utc).timestamp() * 1000)

    def fake_paxg_klines(interval, start, end, *, max_pages=4):
        return [
            [day_ms, 2000.0, 2020.0, 1990.0, 2010.0, 10.0],
            [day_ms + 86400000, 2010.0, 2030.0, 2005.0, 2025.0, 12.0],
        ]

    monkeypatch.setattr(xauusd, "_fetch_biquote_history", lambda *a, **kw: None)
    monkeypatch.setattr(xauusd, "_fetch_dukascopy_history", lambda *a, **kw: None)
    monkeypatch.setattr(xauusd, "_fetch_paxg_klines", fake_paxg_klines)
    monkeypatch.setattr(xauusd, "_paxg_spot_scale", lambda: 1.1)

    result = xauusd.fetch_xauusd_data(period="1500D", interval="1d", end=end)
    assert result is not None and len(result) == 2
    assert result.attrs["data_source"] == "xauusd_binance_paxg"
    assert result.attrs["price_proxy"] is True
    assert result.attrs["has_more"] is True
    row = result.iloc[0]
    assert row["open"] == pytest.approx(2200.0)
    assert row["high"] == pytest.approx(2222.0)
    assert row["low"] == pytest.approx(2189.0)
    assert row["close"] == pytest.approx(2211.0)


def test_gold_paxg_proxy_clips_token_premium_spikes(monkeypatch):
    day_ms = int(datetime(2024, 4, 13, tzinfo=timezone.utc).timestamp() * 1000)
    monkeypatch.setattr(
        xauusd,
        "_fetch_paxg_klines",
        lambda *a, **kw: [[day_ms, 2400.0, 3300.0, 2390.0, 2450.0, 1.0]],
    )
    monkeypatch.setattr(xauusd, "_paxg_spot_scale", lambda: 1.0)

    result = xauusd._fetch_paxg_history(
        pd.Timestamp("2024-04-12", tz="UTC"),
        pd.Timestamp("2024-04-14", tz="UTC"),
        "1d",
    )
    assert result is not None and len(result) == 1
    assert result.iloc[0]["high"] == pytest.approx(2450.0)
    assert result.iloc[0]["low"] == pytest.approx(2390.0)


def test_gold_paxg_proxy_reports_archive_start(monkeypatch):
    first_ms = int(datetime(2020, 8, 28, tzinfo=timezone.utc).timestamp() * 1000)
    monkeypatch.setattr(
        xauusd,
        "_fetch_paxg_klines",
        lambda *a, **kw: [[first_ms, 1930.0, 1940.0, 1920.0, 1935.0, 1.0]],
    )
    monkeypatch.setattr(xauusd, "_paxg_spot_scale", lambda: 1.0)

    result = xauusd._fetch_paxg_history(
        pd.Timestamp("2020-08-20", tz="UTC"),
        pd.Timestamp("2020-09-01", tz="UTC"),
        "1d",
    )
    assert result is not None and len(result) == 1
    assert result.attrs["has_more"] is False


def test_history_window_marks_paxg_cached_archive_start_as_complete():
    start = datetime(2020, 8, 28, tzinfo=timezone.utc)
    rows = pd.DataFrame([
        {
            "date": (start + timedelta(days=i)).date().isoformat(),
            "open": 1930.0 + i,
            "high": 1940.0 + i,
            "low": 1920.0 + i,
            "close": 1935.0 + i,
            "volume": 0.0,
        }
        for i in range(83)
    ])
    database.save_daily_candles("XAUUSD:SPOT", rows, source=xauusd._BINANCE_PAXG_SOURCE)

    out = fetcher.fetch_history_window(
        "XAUUSD", "1d", datetime(2020, 11, 19, tzinfo=timezone.utc), 1000
    )
    assert out is not None and len(out) == 83
    assert out.attrs["data_source"] == xauusd._BINANCE_PAXG_SOURCE
    assert out.attrs["has_more"] is False


def test_history_window_marks_paxg_intraday_archive_start_as_complete():
    first = xauusd._BINANCE_PAXG_FIRST_TS
    rows = pd.DataFrame([
        {
            "date": first + i * 60,
            "open": 1930.0 + i,
            "high": 1940.0 + i,
            "low": 1920.0 + i,
            "close": 1935.0 + i,
            "volume": 0.0,
        }
        for i in range(250)
    ])
    database.save_intraday_candles(
        "XAUUSD:SPOT", "1m", rows, source=xauusd._BINANCE_PAXG_SOURCE
    )

    out = fetcher.fetch_history_window(
        "XAUUSD",
        "1m",
        datetime.fromtimestamp(first + 250 * 60, tz=timezone.utc),
        3000,
    )
    assert out is not None and len(out) == 250
    assert out.attrs["data_source"] == xauusd._BINANCE_PAXG_SOURCE
    assert out.attrs["has_more"] is False


def test_gold_cursor_drops_biquote_boundary_bar_and_uses_paxg(monkeypatch):
    end = datetime(2026, 12, 11, 16, 57, tzinfo=timezone.utc)
    end_ts = int(end.timestamp())

    boundary = pd.DataFrame([{
        "date": end_ts,
        "open": 4200.0,
        "high": 4201.0,
        "low": 4199.0,
        "close": 4200.5,
        "volume": 0.0,
    }])
    boundary.attrs.update(data_source="xauusd_biquote", interval="1m", has_more=True)

    start_ts = end_ts - 100 * 60
    paxg_rows = pd.DataFrame([
        {
            "date": start_ts + i * 60,
            "open": 4100.0 + i,
            "high": 4101.0 + i,
            "low": 4099.0 + i,
            "close": 4100.5 + i,
            "volume": 0.0,
        }
        for i in range(100)
    ])
    paxg_rows.attrs.update(
        data_source="xauusd_binance_paxg",
        interval="1m",
        has_more=True,
        price_proxy=True,
    )

    duka_calls = []
    monkeypatch.setattr(xauusd, "_fetch_biquote_history", lambda *a, **kw: boundary)
    monkeypatch.setattr(xauusd, "_fetch_paxg_history", lambda *a, **kw: paxg_rows)
    monkeypatch.setattr(
        xauusd,
        "_fetch_dukascopy_history",
        lambda *a, **kw: duka_calls.append(1),
    )

    result = xauusd.fetch_xauusd_data(period="7D", interval="1m", end=end)
    assert result is not None and len(result) == 100
    assert result.attrs["data_source"] == "xauusd_binance_paxg"
    assert int(result["date"].iloc[-1]) == end_ts - 60
    assert duka_calls == []


def test_history_window_never_glues_sparse_cached_chunk_onto_fresh_page(monkeypatch):
    now_ts = 1796121600
    sparse_start = now_ts - 10 * 86400
    sparse = pd.DataFrame([
        {
            "date": sparse_start + i * 60,
            "open": 3000.0 + i,
            "high": 3001.0 + i,
            "low": 2999.0 + i,
            "close": 3000.5 + i,
            "volume": 0.0,
        }
        for i in range(120)
    ])
    database.save_intraday_candles("XAUUSD:SPOT", "1m", sparse, source="live_tick")

    calls = []

    def fake_fetch(period, interval, *, end=None):
        calls.append((period, interval, int(end.timestamp())))
        page_start = int(end.timestamp()) - 300 * 60
        df = pd.DataFrame([
            {
                "date": page_start + i * 60,
                "open": 4000.0 + i,
                "high": 4001.0 + i,
                "low": 3999.0 + i,
                "close": 4000.5 + i,
                "volume": 0.0,
            }
            for i in range(300)
        ])
        df.attrs["data_source"] = "xauusd_binance_paxg"
        df.attrs["has_more"] = True
        return df

    monkeypatch.setattr(fetcher, "fetch_xauusd_data", fake_fetch)
    out = fetcher.fetch_history_window(
        "XAUUSD", "1m", datetime.fromtimestamp(now_ts, tz=timezone.utc), 3000
    )
    assert len(out) == 300
    assert int(out["date"].iloc[0]) == now_ts - 300 * 60
    assert int(out["date"].iloc[-1]) == now_ts - 60
    assert out.attrs["data_source"] == "xauusd_binance_paxg"
    assert out.attrs["has_more"] is True
    assert calls == [("7D", "1m", now_ts)]

    # The next left-pan still needs one provider page: only the sparse old
    # chunk sits behind the cursor, so it must not be treated as contiguous.
    out2 = fetcher.fetch_history_window(
        "XAUUSD", "1m", datetime.fromtimestamp(int(out["date"].iloc[0]), tz=timezone.utc), 3000
    )
    assert len(out2) == 300
    assert int(out2["date"].iloc[-1]) == int(out["date"].iloc[0]) - 60


def test_btc_cursor_uses_coinbase_when_binance_unavailable(monkeypatch):
    end = datetime(2026, 12, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(btc, "_fetch_binance_klines", lambda *a, **kw: (_ for _ in ()).throw(OSError("offline")))
    calls = []

    class Response:
        def raise_for_status(self):
            pass

        def json(self):
            return [[int(end.timestamp()) - 60, 99, 102, 100, 101, 5]]

    def get(url, **kwargs):
        calls.append(kwargs["params"])
        return Response()

    monkeypatch.setattr(btc._http_session, "get", get)
    result = btc.fetch_btc_data(interval="1m", end=end, limit=100)
    assert result.attrs["data_source"] == "coinbase_crypto"
    assert result.attrs["has_more"] is True
    assert result.iloc[0]["date"] < int(end.timestamp())
    assert "start" in calls[0] and "end" in calls[0]


def test_ws_fallback_never_broadcasts_stale_unverified_gold(monkeypatch):
    async def run_inline(fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(app_main.asyncio, "to_thread", run_inline)
    monkeypatch.setattr(app_main, "last_verified_spot_close", lambda: None)
    assert asyncio.run(app_main._fallback_payload("GOLD", 0.0)) is None
    assert asyncio.run(app_main._fallback_payload("GOLD", 3639.5))["is_live"] is False


def test_normalize_history_emits_epoch_seconds_regardless_of_pandas_unit():
    ts_sec = 1796121600
    iso = datetime.fromtimestamp(ts_sec, tz=timezone.utc).isoformat()
    raw = pd.DataFrame([{"date": iso, "open": 3630.0, "high": 3635.0, "low": 3628.0, "close": 3632.0, "volume": 0.0}])
    norm = xauusd._normalize_history(raw, "1m", "xauusd_biquote")
    assert norm is not None
    assert int(norm["date"].iloc[0]) == ts_sec
    assert database.save_intraday_candles("XAUUSD:SPOT", "1m", pd.DataFrame([
        {"date": iso, "open": 3630.0, "high": 3635.0, "low": 3628.0, "close": 3632.0, "volume": 0.0},
    ]), source="xauusd_biquote") == 1
    loaded = database.load_intraday_candles("XAUUSD:SPOT", "1m")
    assert int(loaded["date"].iloc[-1]) == ts_sec


def test_sqlite_merge_and_overlap_protection():
    ts0, ts1 = 1796121600, 1796121660
    seed = pd.DataFrame([
        {"date": ts0, "open": 3610.0, "high": 3615.0, "low": 3605.0, "close": 3612.0, "volume": 5.0},
        {"date": ts1, "open": 3612.0, "high": 3620.0, "low": 3610.0, "close": 3618.0, "volume": 10.0},
    ])
    assert database.save_intraday_candles("XAUUSD:SPOT", "1m", seed, source="xauusd_biquote") == 2

    # Partial live bar overlapping ts1 must preserve historical open and never shrink wicks
    partial = pd.DataFrame([
        {"date": ts1, "open": 3615.0, "high": 3625.0, "low": 3614.0, "close": 3622.0, "volume": 4.0},
    ])
    database.save_intraday_candles("XAUUSD:SPOT", "1m", partial, source="live_tick", merge_existing=True)
    loaded = database.load_intraday_candles("XAUUSD:SPOT", "1m")
    assert len(loaded) == 2
    row1 = loaded.iloc[1]
    assert row1["open"] == 3612.0
    assert row1["high"] == 3625.0
    assert row1["low"] == 3610.0
    assert row1["close"] == 3622.0
    assert row1["volume"] == 10.0


def test_live_bars_aggregate_persist_merge_and_block_stale_or_spikes():
    base_ts = 1796121600
    hist_5m = pd.DataFrame([
        {"date": base_ts, "open": 3610.0, "high": 3614.0, "low": 3608.0, "close": 3612.0, "volume": 0.0},
    ])
    database.save_intraday_candles("XAUUSD:SPOT", "5m", hist_5m, source="xauusd_biquote")
    database.save_intraday_candles(
        "XAUUSD:SPOT",
        "1m",
        pd.DataFrame([{"date": base_ts, "open": 3610.0, "high": 3614.0, "low": 3608.0, "close": 3612.0, "volume": 0.0}]),
        source="xauusd_biquote",
    )

    # Ticks in the same 5m bucket (base_ts + 60) and the next 5m bucket (base_ts + 300)
    assert live_bars.record_live_tick("XAUUSD", 3618.0, is_live=True, now_ts=base_ts + 65) is True
    assert live_bars.record_live_tick("XAUUSD", 5500.0, is_live=True, now_ts=base_ts + 70) is False  # >20% spike blocked
    assert live_bars.record_live_tick("XAUUSD", 3620.0, is_live=False, now_ts=base_ts + 75) is False # offline tick blocked
    assert live_bars.record_live_tick("XAUUSD", 3621.0, is_live=True, now_ts=base_ts + 310) is True  # rolls 1m + spawns next 5m
    # Stale/out-of-order tick strictly behind active bucket must be rejected
    assert live_bars.record_live_tick("XAUUSD", 3600.0, is_live=True, now_ts=base_ts + 10) is False

    merged_5m = live_bars.merge_live_into_history("XAUUSD", "5m", hist_5m, now_ts=base_ts + 320)
    assert list(merged_5m["date"]) == [base_ts, base_ts + 300]
    assert merged_5m.iloc[0]["open"] == 3610.0
    assert merged_5m.iloc[0]["high"] == 3618.0
    assert merged_5m.iloc[0]["low"] == 3608.0
    assert merged_5m.iloc[0]["close"] == 3618.0
    assert merged_5m.iloc[1]["close"] == 3621.0

    # Verify 1m bars persisted safely into SQLite without corrupting base_ts open
    saved_1m = database.load_intraday_candles("XAUUSD:SPOT", "1m")
    assert base_ts + 60 in set(int(x) for x in saved_1m["date"])
    assert int(saved_1m.iloc[0]["date"]) == base_ts
    assert saved_1m.iloc[0]["open"] == 3610.0


def test_btc_30s_aggregates_complete_seconds_and_ignores_legacy_cache(monkeypatch):
    start = 1796121600
    legacy = pd.DataFrame([{"date": start, "open": 50, "high": 50,
                            "low": 50, "close": 50, "volume": 1}])
    database.save_intraday_candles("BTC", "30s", legacy, source="binance_crypto")

    def one_second_page(interval, *, limit, end_ms, timeout):
        assert interval == "1s"
        assert end_ms == (start + 90) * 1000 - 1
        return [[(start + i) * 1000, 100 + i, 101 + i, 99 + i, 100 + i, 2]
                for i in range(90) if i != 10]

    monkeypatch.setattr(btc, "_fetch_binance_klines", one_second_page)
    out = fetcher.fetch_history_window("BTC", "30s", datetime.fromtimestamp(start + 90, timezone.utc), 50)
    assert out["date"].tolist() == [start + 30, start + 60]
    assert out.iloc[0][["open", "high", "low", "close", "volume"]].tolist() == [130, 160, 129, 159, 60]
    assert out.attrs["data_source"] == "binance_crypto_30s"


def test_btc_cursor_does_not_skip_missing_minutes_when_provider_fails(monkeypatch):
    start = 1796121600
    rows = pd.DataFrame([
        {"date": start + i * 60, "open": 100, "high": 102,
         "low": 99, "close": 101, "volume": 1}
        for i in [*range(120), *range(130, 140)]
    ])
    database.save_intraday_candles("BTC", "1m", rows, source="binance_crypto")
    monkeypatch.setattr(fetcher, "fetch_btc_data", lambda *args, **kwargs: None)

    adjacent = datetime.fromtimestamp(start + 140 * 60, timezone.utc)
    result = fetcher.fetch_history_window("BTC", "1m", adjacent, 200)
    assert result["date"].tolist() == rows["date"].tail(10).tolist()
    assert result.attrs["has_more"] is True
    assert fetcher.fetch_history_window("BTC", "1m", adjacent + timedelta(minutes=5), 200) is None


def test_cached_gold_proxy_stays_labeled_and_cannot_replace_spot():
    candles = pd.DataFrame([
        {"date": "2026-11-29", "open": 3500, "high": 3501, "low": 3499, "close": 3500, "volume": 0},
        {"date": "2026-11-30", "open": 3500, "high": 3501, "low": 3499, "close": 3500, "volume": 0},
    ])
    database.save_daily_candles("XAUUSD:SPOT", candles.tail(1), source="xauusd_biquote")
    database.save_daily_candles("XAUUSD:SPOT", candles.assign(close=3501), source="xauusd_binance_paxg")
    stored = database.load_daily_candles("XAUUSD:SPOT")
    assert stored.attrs["price_proxy"] is True
    assert stored["close"].tolist() == [3501, 3500]


def test_history_endpoint_etag_changes_when_an_older_bar_is_repaired(monkeypatch):
    frame = pd.DataFrame([
        {"date": "2026-11-29", "open": 3500, "high": 3501, "low": 3499, "close": 3500, "volume": 0},
        {"date": "2026-11-30", "open": 3500, "high": 3501, "low": 3499, "close": 3500, "volume": 0},
    ])
    monkeypatch.setattr(app_main, "fetch_history", lambda *args, **kwargs: frame)
    from starlette.requests import Request
    first = app_main.get_asset_history("XAUUSD", Request({"type": "http", "headers": []}))
    conditional = Request({"type": "http", "headers": [(b"if-none-match", first.headers["etag"].encode())]})
    assert app_main.get_asset_history("XAUUSD", conditional).status_code == 304
    frame.loc[0, "close"] = 3501
    assert app_main.get_asset_history("XAUUSD", conditional).status_code == 200


def test_live_gold_rejects_quote_only_feed(monkeypatch):
    async def run_inline(fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(app_main.asyncio, "to_thread", run_inline)
    monkeypatch.setattr(app_main, "fetch_spot_gold_quote", lambda: {"source": "gold_api", "price": 3500})
    assert asyncio.run(app_main._fetch_canonical_live("XAUUSD")) is None


def test_repair_btc_1m_persists_missing_bars(monkeypatch):
    from backend.scripts import repair_btc_1m

    start = 1796121600
    frame = pd.DataFrame([
        {"date": start + i * 60, "open": 100, "high": 102,
         "low": 99, "close": 101, "volume": 1}
        for i in range(4)
    ])
    database.save_intraday_candles("BTC", "1m", frame.iloc[[0, 3]], source="binance_crypto")

    def fetch_page(*, interval, end, limit):
        assert (interval, int(end.timestamp()), limit) == ("1m", start + 180, 2)
        result = frame.iloc[1:3].copy()
        result.attrs["data_source"] = "binance_crypto"
        return result

    monkeypatch.setattr(repair_btc_1m, "fetch_btc_data", fetch_page)
    assert repair_btc_1m.repair() == 0
    assert repair_btc_1m.missing_windows() == []
