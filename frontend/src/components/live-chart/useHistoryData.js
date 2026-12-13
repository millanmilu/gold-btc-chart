import { useEffect, useCallback, useRef, useState } from 'react';
import { getCachedCandles, setCachedCandles } from '../../utils/chartDataCache';
import {
  mergeCandlesWithOverlapGuard, compareChartTime, getBoundedTimeframe, getBackfillChunkLimit,
  INTERVAL_SLOT_SEC, shouldRefetchStaleTail,
  historyRequestIsCurrent, findRecentIntradayGap, isCryptoSymbol, isGoldSymbol,
  getSessionBucketStart,
} from '../../utils/chartHelpers';
import { formatHistoryCandles } from './format';
import { PAXG_HISTORY_WARNING } from '../../hooks/useStock';

/**
 * useHistoryData — history loading & left-pan backfill engine for
 * LiveChartView. Candle/loading/error state itself stays in the component;
 * this hook owns the loaders, the cursor-based backfill and the lifecycle
 * effects that keep them fresh (tab-return reload, hidden-tab gap guard,
 * error auto-clear).
 */
export function useHistoryData({
  symbol,
  interval,
  fetchHistory,
  candles,
  setCandles,
  loading,
  setLoading,
  error,
  setError,
  setProxyWarning,
  setBackfillStatus,
  activeCandleRef,
  liveCandleTimeRef,
  lastVerifiedPriceRef,
  lastTickBucketRef,
  symbolRef,
  intervalRef,
  readyRef,
  replayIndexRef,
}) {
  // Left-pan backfill needs the current candle array inside a stable callback.
  const liveCandlesRef = useRef([]);
  liveCandlesRef.current = candles;

  // Request-id guard: quick symbol/interval switches must not let a stale
  // history response overwrite the current symbol's candles (which would
  // also resolve that symbol's drawings against the wrong candle set).
  const historySeqRef = useRef(0);
  const loadedScopeRef = useRef(null);
  const [loadedScope, setLoadedScope] = useState(null);

  // Stale-tail bookkeeping for the auto-recovery guard below: the FETCHED
  // frame's tail (before the live-tail merge) + backend freshness tag.
  const historyMetaRef = useRef({ key: null, tailTime: null, source: null, attempts: 0, lastTry: 0 });
  const gapRepairRef = useRef({ key: null, signature: null, attempts: 0, lastTry: 0, inflight: false });

  // Cursor state belongs to the loaded scope and is replaced on a scope change.
  const backfillRef = useRef(null);
  const backfillEndTimerRef = useRef(null);

  // Tab-return guard: if the user comes back (browser tab or app view) to an
  // empty chart that is not already loading, reload once.
  const candlesLenRef = useRef(0);
  candlesLenRef.current = candles.length;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  // Fill-continuity invalidation: while the tab is hidden, rAF never fires so
  // ticks can't touch buckets. On return after a long gap, the next rollover
  // must NOT backfill the absence with flat bars (fake price line) — the gap
  // stays honestly visible. Short hides (<60s) keep micro-stall bridging.
  const hiddenAtRef = useRef(null);

  // 1. Fetch & Staged Historical Data Loading
  // Instant restore: the in-memory cache (same JS session) paints the last
  // good candles synchronously on remount (app-view switches), then the
  // network refresh replaces them — the chart never sits blank.
  // Bounded lookback (1d→2Y, 1m/5m→5D, 15m/30m→1M, 1h/4h→6M) keeps default
  // loads to hundreds of bars instead of 7k+ rows / ~10 MB ('ALL' only for
  // explicit deep-history callers).
  // Seeds live-tick refs from the newest candle so ticks can attach even
  // before the enriched frame arrives (shared by slim paint + full replace).
  // When a live bucket is already tracked, its fresher OHLC is preserved.
  const seedLiveRefs = useCallback((candles) => {
    if (!Array.isArray(candles) || candles.length === 0) return;
    const last = candles[candles.length - 1];
    const live = activeCandleRef.current;
    if (live?.time === last.time && lastTickBucketRef.current === last.time && Number(live.close) > 0) {
      activeCandleRef.current = {
        ...last,
        open: live.open ?? last.open,
        high: Math.max(Number(last.high), Number(live.high), Number(live.close)),
        low: Math.min(Number(last.low), Number(live.low), Number(live.close)),
        close: live.close,
        volume: live.volume || last.volume,
      };
      lastVerifiedPriceRef.current = Number(live.close);
    } else {
      lastVerifiedPriceRef.current = last.close;
      activeCandleRef.current = { ...last };
    }
  }, [activeCandleRef, lastTickBucketRef, lastVerifiedPriceRef]);

  const loadHistory = useCallback(async (symbol, iv) => {
    const seq = ++historySeqRef.current;
    const alive = () => historySeqRef.current === seq;
    const scope = `${symbol}__${iv}`;
    const sameScope = loadedScopeRef.current === scope;
    if (!sameScope) {
      liveCandlesRef.current = [];
      backfillRef.current = null;
    }
    setBackfillStatus((status) => status?.kind === 'loading' ? null : status);
    const markLoaded = () => {
      loadedScopeRef.current = scope;
      setLoadedScope(scope);
    };

    const cached = getCachedCandles(symbol, iv);
    if (cached && !sameScope) {
      setCandles(cached.candles);
      liveCandlesRef.current = cached.candles;
      markLoaded();
      setLoading(false);
      const lastCached = cached.candles[cached.candles.length - 1];
      if (lastCached) {
        lastVerifiedPriceRef.current = lastCached.close;
        activeCandleRef.current = { ...lastCached };
      }
    } else if (!sameScope || liveCandlesRef.current.length === 0) {
      setLoading(true);
      setCandles([]);
    }
    setError(null);
    const cachedWarning = cached?.proxyWarning || (cached?.dataSource === 'xauusd_binance_paxg' ? PAXG_HISTORY_WARNING : null);
    setProxyWarning(cachedWarning);
    // Switching scopes starts with seeded bars only. A same-scope refresh
    // keeps continuity for a bucket that has already received live ticks.
    if (!sameScope) lastTickBucketRef.current = null;
    if (!cached && !sameScope) {
      activeCandleRef.current = null;
      liveCandleTimeRef.current = null;
      lastVerifiedPriceRef.current = null;
    }

    const isIntraday = iv !== '1d';
    const timeframe = getBoundedTimeframe(iv);

    try {
      const res = await fetchHistory(symbol, iv, timeframe);
      if (!alive()) return;
      const rawCandles = res?.candles || [];
      const proxyWarning = res?.proxyWarning || cachedWarning;
      setProxyWarning(proxyWarning);

      if (!Array.isArray(rawCandles) || rawCandles.length === 0) {
        if (!getCachedCandles(symbol, iv)) {
          setCandles([]);
          setError('No data available for this symbol/interval');
        }
        setLoading(false);
        return;
      }

      // Shared formatter (initial load + backfills produce identical shapes).
      const deduplicated = formatHistoryCandles(rawCandles, isIntraday);

      if (deduplicated.length === 0) return;
      const tailTime = deduplicated.at(-1).time;
      const active = activeCandleRef.current;
      const hasCurrentFrame = loadedScopeRef.current === scope;
      const mergeFrame = (existing) => mergeCandlesWithOverlapGuard(
        existing,
        deduplicated,
        { mode: 'history_refresh', activeCandle: active },
      );
      const merged = mergeFrame(liveCandlesRef.current);
      seedLiveRefs(merged);
      const seeded = activeCandleRef.current;
      if (seeded && merged.at(-1)?.time === seeded.time) {
        merged[merged.length - 1] = seeded;
      }

      // A rollover may be queued in React before the corresponding render
      // updates liveCandlesRef. Merge against the queued bars as well.
      setCandles((previous) => {
        if (!hasCurrentFrame) return merged;
        const next = mergeFrame(previous);
        if (seeded && next.at(-1)?.time === seeded.time) next[next.length - 1] = seeded;
        return next;
      });
      liveCandlesRef.current = merged;
      markLoaded();
      setCachedCandles(symbol, iv, merged, res?.dataSource || 'history', proxyWarning);

      // Record the fetched frame's tail for the stale-tail guard: a fallback
      // source (DB/memory/seed) with an old tail means the load raced backend
      // warmup — the 30s timer below silently refetches until healed.
      const metaKey = `${String(symbol).toUpperCase()}__${iv}`;
      const prevMeta = historyMetaRef.current || {};
      historyMetaRef.current = {
        key: metaKey,
        tailTime,
        source: res?.dataSource || null,
        attempts: prevMeta.key === metaKey ? (Number(prevMeta.attempts) || 0) : 0,
        lastTry: prevMeta.key === metaKey ? (Number(prevMeta.lastTry) || 0) : 0,
      };
    } catch (err) {
      if (!alive()) return;
      // Never blank a visible chart on a failed refresh — keep the cached
      // (or slim-painted) candles and surface the error badge only.
      const hadCached = getCachedCandles(symbol, iv);
      if (!hadCached) setCandles([]);
      else setLoading(false);
      setError(err?.message || 'Failed to load stock history');
    } finally {
      if (alive()) setLoading(false);
    }
  }, [
    fetchHistory, seedLiveRefs, activeCandleRef, lastTickBucketRef, lastVerifiedPriceRef,
    liveCandleTimeRef, setBackfillStatus, setCandles, setError, setLoading, setProxyWarning,
  ]);

  // A crypto stream can miss complete minute buckets while the ticker keeps
  // arriving. Fetch the recent OHLCV window from a verified exchange source
  // and replace any overlapping bars; never invent flat candles for the gap.
  const repairRecentCryptoGap = useCallback(async (sym, iv, sequence, gap, slot) => {
    const repairState = gapRepairRef.current;
    try {
      const limit = Math.min(1000, Math.round((gap.after - gap.before) / slot) - 1);
      const res = await fetchHistory(sym, iv, null, { before: gap.after, limit });
      if (historySeqRef.current !== sequence || symbolRef.current !== sym || intervalRef.current !== iv) return;
      if (!['binance_crypto', 'binance_live', 'coinbase_crypto'].includes(res?.dataSource)) return;
      const fresh = formatHistoryCandles(res.candles, true)
        .filter((c) => c.time > gap.before && c.time < gap.after);
      if (fresh.length === 0) return;
      const currentTime = getSessionBucketStart(iv, Date.now(), true);
      const active = activeCandleRef.current;
      const current = active?.time === currentTime
        ? active
        : fresh.find((c) => c.time === currentTime);
      const closedFresh = fresh.filter((c) => c.time < currentTime);
      const existing = Array.isArray(liveCandlesRef.current) ? liveCandlesRef.current : [];
      const repaired = mergeCandlesWithOverlapGuard(
        existing,
        closedFresh,
        { mode: 'history_refresh', activeCandle: current },
      );
      setCandles(repaired);
      liveCandlesRef.current = repaired;
      setCachedCandles(sym, iv, repaired, res.dataSource);
    } catch {
      // Leave the visible gap honest; retry is bounded by the timer below.
    } finally {
      if (gapRepairRef.current === repairState) repairState.inflight = false;
    }
  }, [fetchHistory]);

  // Load history on symbol or interval change
  useEffect(() => {
    setBackfillStatus(null); // stale loading/end/error pill must not linger
    loadHistory(symbol, interval);
    return () => { historySeqRef.current += 1; };
  }, [symbol, interval, loadHistory]);

  // Flash a transient "No more historical data" pill (non-intrusive, auto-clear).
  const flashBackfillEnd = useCallback(() => {
    setBackfillStatus({ kind: 'end' });
    if (backfillEndTimerRef.current) {
      try { clearTimeout(backfillEndTimerRef.current); } catch {}
    }
    backfillEndTimerRef.current = setTimeout(() => {
      setBackfillStatus((s) => (s && s.kind === 'end' ? null : s));
      backfillEndTimerRef.current = null;
    }, 4000);
  }, []);
  useEffect(() => () => {
    if (backfillEndTimerRef.current) {
      try { clearTimeout(backfillEndTimerRef.current); } catch {}
    }
  }, []);

  // Cursor-based older history: user panned to the loaded left edge → request
  // the previous window (`?before=<oldest loaded>&limit=<chunk>`) and PREPEND
  // it (live edge untouched, so the active candle never flickers). Zoom,
  // crosshair and visible position are preserved by ChartCanvas (prepend
  // shifts the logical range by the prepended bar count). Older pages are
  // exclusive and single-flight per symbol+interval. Errors surface a
  // retryable pill instead of the chart error badge.
  const handleNeedOlderData = useCallback(async (force = false) => {
    if (readyRef.current.loading || !readyRef.current.hasCandles) return;
    if (replayIndexRef.current != null) return; // replay cursor owns the surface
    const symbol = symbolRef.current;
    const iv = intervalRef.current;
    if (!symbol || !iv || loadedScopeRef.current !== `${symbol}__${iv}`) return;
    const loaded = liveCandlesRef.current;
    const oldest = loaded[0]?.time;
    if (oldest == null) return;
    const request = { symbol, interval: iv, sequence: historySeqRef.current };
    const current = () => historyRequestIsCurrent(request, symbolRef.current, intervalRef.current, historySeqRef.current);
    let st = backfillRef.current;
    if (!st || st.sequence !== request.sequence) {
      st = { sequence: request.sequence, inflight: false, exhausted: false, failedBefore: null };
      backfillRef.current = st;
    }
    if (st.inflight || (!force && (st.exhausted || st.failedBefore === oldest))) return;
    const limit = getBackfillChunkLimit(iv);
    st.inflight = true;
    st.failedBefore = null;
    setBackfillStatus({ kind: 'loading' });
    try {
      const res = await fetchHistory(symbol, iv, null, { before: oldest, limit });
      if (!current()) return;
      if (replayIndexRef.current != null) {
        setBackfillStatus(null);
        return;
      }
      const formatted = formatHistoryCandles(res?.candles || [], iv !== '1d');
      const before = liveCandlesRef.current;
      if (before.length === 0) return;
      const olderOnly = formatted.filter((c) => typeof c.time === typeof oldest
        && compareChartTime(c.time, oldest) < 0);
      if (olderOnly.length === 0) {
        st.exhausted = true;
        flashBackfillEnd();
        return;
      }

      // Existing/live bars strictly own every overlapping timestamp on left-pan prepend.
      const prepend = (existing) => mergeCandlesWithOverlapGuard(
        existing,
        olderOnly,
        { mode: 'prepend_older', activeCandle: activeCandleRef.current },
      );
      const merged = prepend(before);
      liveCandlesRef.current = merged;
      setCandles(prepend);
      const proxyWarning = res?.proxyWarning || getCachedCandles(symbol, iv)?.proxyWarning;
      if (proxyWarning) setProxyWarning(proxyWarning);
      setCachedCandles(symbol, iv, merged, res?.dataSource || 'history-cursor', proxyWarning);
      // A provider may return a bounded partial page while older data remains.
      if (res?.hasMore === false || (res?.hasMore !== true && olderOnly.length < limit)) {
        st.exhausted = true;
        setBackfillStatus(null);
        flashBackfillEnd();
      } else {
        setBackfillStatus(null);
      }
    } catch {
      // A failed edge stays retryable without firing repeatedly during a drag.
      if (!current()) return;
      if (replayIndexRef.current != null) {
        setBackfillStatus(null);
        return;
      }
      st.failedBefore = oldest;
      setBackfillStatus({ kind: 'error' });
    } finally {
      st.inflight = false;
    }
  }, [
    fetchHistory, flashBackfillEnd, activeCandleRef, intervalRef, readyRef, replayIndexRef,
    setBackfillStatus, setCandles, setProxyWarning, symbolRef,
  ]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (loadingRef.current || candlesLenRef.current > 0) return;
      loadHistory(symbolRef.current, intervalRef.current);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [loadHistory]);

  useEffect(() => {
    const onVisChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
      } else if (hiddenAtRef.current != null) {
        if (Date.now() - hiddenAtRef.current > 60000) {
          lastTickBucketRef.current = null;
        }
        hiddenAtRef.current = null;
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => document.removeEventListener('visibilitychange', onVisChange);
  }, []);

  // Stale-tail auto-recovery: a truncated history load (chart raced backend
  // warmup → DB-only tail) otherwise survives forever because live ticks only
  // append and backfill only pans left. Every 30s on a visible tab, compare
  // the fetched tail against wall clock; silently reload (live tail + viewport
  // preserved by loadHistory) until healed or attempts exhaust. Skipped during
  // replay and while a load is already in flight.
  useEffect(() => {
    const id = setInterval(() => {
      try {
        if (document.visibilityState !== 'visible') return;
        if (replayIndexRef.current != null) return;
        if (loadingRef.current) return;
        const sym = symbolRef.current;
        const iv = intervalRef.current;
        if (!sym || !iv) return;
        const meta = historyMetaRef.current;
        if (!meta || meta.key !== `${String(sym).toUpperCase()}__${iv}`) return;
        const loaded = liveCandlesRef.current;
        if (!Array.isArray(loaded) || loaded.length === 0) return;
        const slot = INTERVAL_SLOT_SEC[iv];
        if (slot && isCryptoSymbol(sym) && !isGoldSymbol(sym)) {
          const gap = findRecentIntradayGap(loaded, slot, loaded.length, Number.POSITIVE_INFINITY);
          if (gap) {
            const key = `${sym}__${iv}`;
            const signature = `${gap.before}:${gap.after}`;
            const repair = gapRepairRef.current;
            if (repair.key !== key || repair.signature !== signature) {
              if (repair.inflight) return;
              gapRepairRef.current = { key, signature, attempts: 0, lastTry: repair.key === key ? repair.lastTry : 0, inflight: false };
            }
            const state = gapRepairRef.current;
            const now = Date.now();
            if (!state.inflight && state.attempts < 3 && now - state.lastTry >= 60000) {
              state.attempts += 1;
              state.lastTry = now;
              state.inflight = true;
              repairRecentCryptoGap(sym, iv, historySeqRef.current, gap, slot);
              return;
            }
          }
        }
        if (!shouldRefetchStaleTail({
          tailTime: meta.tailTime, source: meta.source, slotSec: slot,
          nowMs: Date.now(), attempts: meta.attempts, lastTryMs: meta.lastTry,
        })) return;
        meta.attempts = (Number(meta.attempts) || 0) + 1;
        meta.lastTry = Date.now();
        loadHistory(sym, iv);
      } catch (_) {}
    }, 30000);
    return () => clearInterval(id);
  }, [loadHistory, repairRecentCryptoGap]);

  // Error badge auto-clears after 12s so one failed refresh doesn't stick forever.
  useEffect(() => {
    if (!error) return undefined;
    const id = setTimeout(() => setError(null), 12000);
    return () => clearTimeout(id);
  }, [error]);

  return { loadHistory, handleNeedOlderData, historyReady: loadedScope === `${symbol}__${interval}` && !loading };
}
