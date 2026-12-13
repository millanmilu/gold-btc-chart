"""Strict symbol normalization and discovery for Gold (XAU/USD) and BTC only."""

from __future__ import annotations

from typing import Optional

GOLD_TICKERS = {"XAUUSD", "GOLD", "XAU"}
BTC_TICKERS = {"BTC", "BTCUSD", "BTCUSDT", "BITCOIN"}
SUPPORTED_INTERVALS = ("1s", "30s", "1m", "5m", "15m", "30m", "1h", "4h", "1d")
GOLD_INTERVALS = ("1m", "5m", "15m", "30m", "1h", "4h", "1d")

ASSET_CATALOG = [
    {
        "ticker": "BTC",
        "name": "Bitcoin / US Dollar (BTC/USD)",
        "exchange": "CRYPTO",
        "currency": "USD",
        "intervals": list(SUPPORTED_INTERVALS),
    },
    {
        "ticker": "XAUUSD",
        "name": "Gold Spot / US Dollar (XAU/USD)",
        "exchange": "COMMODITY",
        "currency": "USD",
        "intervals": list(GOLD_INTERVALS),
    },
    {
        "ticker": "GOLD",
        "name": "Gold Spot (XAU/USD Alias)",
        "exchange": "COMMODITY",
        "currency": "USD",
        "intervals": list(GOLD_INTERVALS),
    },
]


def is_gold_ticker(ticker: str) -> bool:
    t = str(ticker or "").upper().strip()
    return t in GOLD_TICKERS or t.startswith("XAU")


def is_btc_ticker(ticker: str) -> bool:
    t = str(ticker or "").upper().strip()
    return t in BTC_TICKERS or t.startswith("BTC")


def normalize_asset(ticker: str) -> Optional[str]:
    """Return canonical family ('XAUUSD' or 'BTC'), or None if unsupported."""
    t = str(ticker or "").upper().strip()
    if is_gold_ticker(t):
        return "XAUUSD"
    if is_btc_ticker(t):
        return "BTC"
    return None


def search_assets(query: str = "") -> list[dict]:
    q = str(query or "").upper().strip()
    if not q:
        return list(ASSET_CATALOG)
    return [
        item for item in ASSET_CATALOG
        if q in item["ticker"] or q in item["name"].upper() or q in item["exchange"]
    ]
