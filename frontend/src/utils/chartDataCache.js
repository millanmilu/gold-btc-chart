/**
 * Hybrid memory + persistent browser OHLCV cache with overlap protection.
 *
 * Keeps the last good candles per symbol+interval both in an in-memory Map
 * (instant route/timeframe switches) and in localStorage (instant paint across
 * full page reloads before background network/live sync catches up).
 */

import { mergeLiveCandleIntoSeries, sanitizeCandles } from './chartHelpers.js';

const cache = new Map(); // key -> { candles, dataSource, ts, bytes }
const MAX_ENTRIES = 6;
const MAX_PERSIST_BARS = 600;
const STORAGE_PREFIX = 'goldbtc_hist_v1:';
const MAX_BYTES = 30 * 1024 * 1024;
const BYTES_PER_CANDLE = 160;
const lastPersistAt = new Map();

function hasStorage() {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function entryBytes(candles) {
  return (Array.isArray(candles) ? candles.length : 0) * BYTES_PER_CANDLE;
}

function compactCandle(c) {
  return {
    time: c.time,
    open: Number(c.open),
    high: Number(c.high),
    low: Number(c.low),
    close: Number(c.close),
    volume: Number(c.volume) || 0,
  };
}

function persistToStorage(key, candles, dataSource, proxyWarning) {
  if (!hasStorage() || !Array.isArray(candles) || candles.length === 0) return;
  try {
    const tail = candles.slice(-MAX_PERSIST_BARS).map(compactCandle);
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${key}`,
      JSON.stringify({ candles: tail, dataSource, proxyWarning, ts: Date.now() }),
    );
  } catch {
    // Prune older stored history slots on storage quota pressure, then retry once.
    try {
      const staleKeys = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith(STORAGE_PREFIX) && k !== `${STORAGE_PREFIX}${key}`) staleKeys.push(k);
      }
      staleKeys.forEach((k) => window.localStorage.removeItem(k));
    } catch {}
  }
}

function readFromStorage(key) {
  if (!hasStorage()) return null;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.candles) || parsed.candles.length === 0) return null;
    const clean = sanitizeCandles(parsed.candles);
    if (!clean.length) return null;
    return {
      candles: clean,
      dataSource: parsed.dataSource || 'local_storage',
      proxyWarning: parsed.proxyWarning || null,
      ts: Number(parsed.ts) || Date.now(),
      bytes: entryBytes(clean),
    };
  } catch {
    return null;
  }
}

function evictIfNeeded() {
  while (cache.size > MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
  let total = 0;
  for (const v of cache.values()) total += v.bytes || 0;
  while (total > MAX_BYTES && cache.size > 1) {
    const oldest = cache.keys().next().value;
    const evicted = cache.get(oldest);
    total -= evicted?.bytes || 0;
    cache.delete(oldest);
  }
}

export function clearChartCache() {
  cache.clear();
  lastPersistAt.clear();
  if (hasStorage()) {
    try {
      const toRemove = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith(STORAGE_PREFIX)) toRemove.push(k);
      }
      toRemove.forEach((k) => window.localStorage.removeItem(k));
    } catch {}
  }
}

export function cacheKey(symbol, interval) {
  const iv = interval === '30s' ? '30s-aggregated' : (interval || '1d');
  return `${String(symbol || '').toUpperCase()}__${iv}`;
}

export function getCachedCandles(symbol, interval) {
  try {
    const key = cacheKey(symbol, interval);
    const hit = cache.get(key);
    if (hit && Array.isArray(hit.candles) && hit.candles.length > 0) return hit;
    const disk = readFromStorage(key);
    if (disk) {
      cache.set(key, disk);
      evictIfNeeded();
      return disk;
    }
  } catch {}
  return null;
}

export function setCachedCandles(symbol, interval, candles, dataSource = 'cache', proxyWarning = null) {
  try {
    if (!Array.isArray(candles) || candles.length === 0) return;
    const key = cacheKey(symbol, interval);
    cache.set(key, {
      candles,
      dataSource,
      proxyWarning,
      ts: Date.now(),
      bytes: entryBytes(candles),
    });
    evictIfNeeded();
    persistToStorage(key, candles, dataSource, proxyWarning);
    lastPersistAt.set(key, Date.now());
  } catch {}
}

/**
 * Persist a rolled/live candle update into the cached history safely (overlap
 * protected via mergeLiveCandleIntoSeries) with throttled localStorage writes.
 */
export function updateCachedLiveCandle(symbol, interval, liveCandle, forcePersist = false) {
  try {
    if (!liveCandle) return;
    const key = cacheKey(symbol, interval);
    const hit = cache.get(key) || readFromStorage(key);
    if (!hit || !Array.isArray(hit.candles) || hit.candles.length === 0) return;
    const nextCandles = mergeLiveCandleIntoSeries(hit.candles, liveCandle);
    const entry = {
      candles: nextCandles,
      dataSource: hit.dataSource || 'live',
      proxyWarning: hit.proxyWarning,
      ts: Date.now(),
      bytes: entryBytes(nextCandles),
    };
    cache.set(key, entry);
    const now = Date.now();
    if (forcePersist || now - (lastPersistAt.get(key) || 0) >= 5000) {
      persistToStorage(key, nextCandles, entry.dataSource, entry.proxyWarning);
      lastPersistAt.set(key, now);
    }
  } catch {}
}
