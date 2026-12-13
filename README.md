# Gold & BTC Pro Chart

Dedicated, high-performance TradingView-style charting terminal focused strictly on **Spot Gold (`XAUUSD` / `GOLD`)** and **Bitcoin (`BTC`)**.

## Included Capabilities
- Real-time live price streaming:
  - **BTC**: Direct client Binance WebSocket (`@ticker` + `@kline`) + backend WebSocket fallback
  - **XAU/USD (Gold Spot)**: Same-feed `biquote.io` live spot quote + candle pipeline (zero futures-basis offset, persistent HTTP keep-alive, SQLite incremental history)
- Full Pro Charting via `lightweight-charts` v4:
  - Candlestick, Hollow, Bar, Line, Area, Baseline chart types
  - `1s`, `30s`, `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `1d` intervals (`1m`–`1d` for spot Gold)
  - Infinite left-pan historical backfill (`?before=...&limit=...`)
  - Full client-side Technical Indicators & Oscillators (SMA, EMA, WMA, HMA, KAMA, ALMA, VWAP, A-VWAP, Supertrend, PSAR, Ichimoku, RSI, MACD, Stoch, StochRSI, CCI, Williams %R, ROC, Momentum, TRIX, ADX, Elder Ray, Bollinger, Keltner, Donchian, ATR, Hist Vol, StdDev, BB Width, Choppiness, MFI, OBV, CMF, Rel Vol, Vol Delta, CVD, Volume Profile VPVR, Pivots, Fibonacci) + safe Pine-inspired Custom Script Editor
  - Full **SMC Pro** institutional overlay (BOS/CHoCH, Order Blocks, FVGs, Liquidity Sweeps, Killzones, MTF Confluence, Setup Levels & Detail Panel)
  - Full **Drawing Tools** suite (Trendlines, Channels, Fib, Gann, Geometric Shapes, Annotations, Ranges, Fixed-Range Volume Profile, Magnet, Object Tree, Undo/Redo, Per-Tool Settings)
  - **Bar Replay** (`Alt+R`, Play/Pause `Space`, Step `←/→`, Jump-to-Bar, Speed `0.5x–10x`)

## Quick Start
```bash
./run_local.sh
# Frontend: http://localhost:5174
# Backend:  http://127.0.0.1:8001
```
