import { useState, useCallback } from 'react';
import api from '../utils/api';
import { aggregateOneSecondCandles, isGoldSymbol, isCryptoSymbol, normalizeInterval } from '../utils/chartHelpers';

export const PAXG_HISTORY_WARNING = 'Some older Gold candles are PAXG estimates.';

export function useStock() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [historyError, setHistoryError] = useState(null);

  const fetchInfo = useCallback(async (ticker) => {
    setLoading(true);
    setError(null);
    try {
      const { data } = await api.get(`/api/stock/${ticker}/info`);
      return data;
    } catch (e) {
      const msg = e.response?.data?.detail || e.message || 'Failed to fetch asset info';
      setError(msg);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchHistory = useCallback(async (ticker, interval = '1d', timeframe = null, opts = null) => {
    setHistoryError(null);
    const cleanInterval = normalizeInterval(interval, '1d');
    const cursorBefore = opts?.before ?? null;
    const cursorLimit = opts?.limit != null ? Math.max(50, Math.min(5000, Math.floor(Number(opts.limit)))) : null;
    let backendDetail = null;

    try {
      const params = { interval: cleanInterval };
      if (timeframe) params.timeframe = timeframe;
      if (cursorBefore != null) params.before = cursorBefore;
      if (cursorLimit != null) params.limit = cursorLimit;
      const { data } = await api.get(`/api/stock/${ticker}/history`, { params });
      if (data && Array.isArray(data.data) && data.data.length > 0
          && (cleanInterval !== '30s' || data.data_source === 'binance_crypto_30s')) {
        return {
          candles: data.data,
          dataSource: data.data_source || 'unknown',
          hasMore: data.has_more ?? null,
          proxyWarning: data.price_proxy ? PAXG_HISTORY_WARNING : null,
        };
      }
      if (data && Array.isArray(data.data) && data.data.length === 0) {
        return { candles: [], dataSource: data.data_source || 'unknown', hasMore: false };
      }
      backendDetail = data?.detail || 'Empty history response';
    } catch (e) {
      backendDetail = e?.response?.data?.detail || e?.message || 'Backend unreachable';
      if (cursorBefore != null && cleanInterval === '1d') {
        setHistoryError(backendDetail);
        throw e;
      }
    }

    // Spot gold must come exclusively from the backend XAU/USD spot adapter.
    if (ticker && isGoldSymbol(ticker)) {
      const msg = `Spot gold history unavailable (${backendDetail || 'XAU/USD source required'})`;
      setHistoryError(msg);
      const err = new Error(msg);
      err.detail = backendDetail;
      throw err;
    }

    // Direct Binance browser fallback for BTC when backend is unreachable.
    if (ticker && isCryptoSymbol(ticker)) {
      try {
        const binanceIvMap = {
          '1s': '1s', '30s': '1s', '1m': '1m', '5m': '5m',
          '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h', '1d': '1d',
        };
        const bIv = binanceIvMap[cleanInterval] || '1d';
        const tfUpper = String(timeframe || '').toUpperCase();
        const tfDays = { '1D': 2, '5D': 7, '1W': 10, '1M': 45, '3M': 120, '6M': 200, '1Y': 370, '2Y': 730, '5Y': 1825 }[tfUpper]
          ?? (cleanInterval === '1d' ? 730 : 7);
        const aggregate30s = cleanInterval === '30s';
        const slotSec = aggregate30s ? 30 : ({ '1s': 1, '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400 }[bIv] || 86400);
        const needed = Math.floor(tfDays * 86400 / slotSec) + 2;
        const cap = cursorLimit ?? needed;
        const rawCap = aggregate30s ? cap * 30 + 29 : cap;
        const maxPages = Math.max(1, Math.min(4, Math.ceil(rawCap / 1000)));
        const pages = [];
        let endTime = null;
        if (cursorBefore != null) {
          const asNum = Number(cursorBefore);
          if (Number.isFinite(asNum) && asNum > 1e9) endTime = Math.floor(asNum * 1000) - 1;
          else {
            const asMs = Date.parse(String(cursorBefore));
            if (Number.isFinite(asMs)) endTime = asMs - 1;
          }
        }
        const signal = AbortSignal.timeout(8000);
        for (let p = 0; p < maxPages; p++) {
          const url = `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${bIv}&limit=${Math.min(1000, rawCap)}`
            + (endTime ? `&endTime=${endTime}` : '');
          const res = await fetch(url, { signal });
          if (!res.ok) break;
          const json = await res.json();
          if (!Array.isArray(json) || json.length === 0) break;
          pages.push(json);
          const got = pages.reduce((n, pg) => n + pg.length, 0);
          if (json.length < 1000 || got >= rawCap) break;
          endTime = json[0][0] - 1;
        }
        const json = pages.length === 1 ? pages[0] : pages.slice().reverse().flat();
        if (Array.isArray(json) && json.length > 0) {
          const sliced = json.slice(-rawCap);
          const isIntraday = cleanInterval !== '1d';
          const candles = sliced.map((k) => {
            const timeMs = k[0];
            const dateVal = isIntraday
              ? Math.floor(timeMs / 1000)
              : new Date(timeMs + 5.5 * 3600 * 1000).toISOString().substring(0, 10);
            return {
              date: dateVal,
              open: parseFloat(k[1]),
              high: parseFloat(k[2]),
              low: parseFloat(k[3]),
              close: parseFloat(k[4]),
              volume: parseFloat(k[5]),
            };
          });
          if (aggregate30s) {
            const groups = new Map();
            for (const { date, ...bar } of candles) {
              const bucket = Math.floor(date / 30) * 30;
              if (!groups.has(bucket)) groups.set(bucket, []);
              groups.get(bucket).push({ time: date, ...bar });
            }
            const bars = [];
            const openBucket = Math.floor(Date.now() / 30000) * 30;
            for (const [bucket, seconds] of groups) {
              if (bucket >= openBucket || seconds.length !== 30) continue;
              const bar = aggregateOneSecondCandles(seconds, bucket);
              if (bar) bars.push({ ...bar, date: bar.time });
            }
            if (bars.length) return { candles: bars.slice(-cap), dataSource: 'binance_live', hasMore: true };
          } else {
            return { candles, dataSource: 'binance_live', hasMore: sliced.length >= cap };
          }
        }
      } catch {}
    }

    const msg = backendDetail
      ? `Failed to load historical candles (${backendDetail})`
      : 'Failed to load historical candles';
    setHistoryError(msg);
    const err = new Error(msg);
    err.detail = backendDetail;
    throw err;
  }, []);

  const preloadStock = useCallback((ticker) => {
    if (!ticker) return;
    api.get(`/api/stock/${ticker}/info`).catch(() => {});
  }, []);

  return { loading, error, historyError, fetchInfo, fetchHistory, preloadStock };
}
