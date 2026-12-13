import { useEffect, useCallback, useRef } from 'react';
import useStore from '../../store/useStore';
import {
  toChartTime, getSessionBucketStart, isCryptoSymbol, subscribeLiveTick,
  isAppendableTime, compareChartTime, INTERVAL_SLOT_SEC, computeFillSlots,
  getIstDateString, canUpdateLiveCandle, isValidChartTime,
  finalizeActiveBar, isCurrentExchangeCandle, isWithinLivePriceDeviation,
  mergeOverlappingCandle,
} from '../../utils/chartHelpers';
import { updateCachedLiveCandle } from '../../utils/chartDataCache';

/**
 * useLiveTicks — render-free live-tick engine for LiveChartView.
 * Ticks arrive via the 60-FPS live tick bus and are coalesced to at most one
 * candle update per animation frame; every guard (symbol, readiness, spike
 * protection, session bucketing) lives behind imperative refs so the main
 * React tree never re-renders per tick.
 */
export function useLiveTicks({
  symbolRef,
  intervalRef,
  readyRef,
  activeCandleRef,
  liveCandleTimeRef,
  lastVerifiedPriceRef,
  lastTickBucketRef,
  replayIndexRef,
  chartCanvasRef,
  setCandles,
}) {
  const pendingTickRef = useRef({ rafId: null, ltp: null });

  // Applies a verified LTP to the ongoing active candle (or spawns a new
  // session-bucket candle). Called at most once per animation frame from
  // processLiveTick — this is the ONLY hot path, kept free of React state.
  const applyTickToCandle = useCallback((ltp) => {
    const interval = intervalRef.current;
    const selectedSymbol = symbolRef.current;
    const isIntraday = interval !== '1d';
    const isCrypto = isCryptoSymbol(selectedSymbol);
    const nowMs = Date.now();

    // IST Day of Week & Market Time Calculation
    const istDate = new Date(nowMs + (5.5 * 3600 * 1000));
    const istDayOfWeek = istDate.getUTCDay(); // 0 = Sunday, 6 = Saturday
    const isWeekend = istDayOfWeek === 0 || istDayOfWeek === 6;

    // Invariant: Weekend ticks must never generate artificial weekend candles (for NSE equities)
    if (isWeekend && !isCrypto) {
      return;
    }

    const istHours = istDate.getUTCHours();
    const istMinutes = istDate.getUTCMinutes();
    const istTimeMin = istHours * 60 + istMinutes;
    const isMarketHours = istTimeMin >= 555 && istTimeMin <= 930; // 09:15 to 15:30 IST

    // For intraday, ignore ticks outside continuous market hours to prevent isolated night bars (for NSE equities)
    if (isIntraday && !isMarketHours && !isCrypto) {
      return;
    }

    const storeLiveTick = useStore.getState().livePrices?.[selectedSymbol] || {};

    // Publishes a new bucket candle in ascending order, backfilling slots
    // skipped during genuine equity-feed micro-stalls with flat carry-forward
    // bars (volume 0). Crypto gaps require exchange OHLCV, never flat guesses.
    // Equity fills are CONTINUITY-GATED: the previous bucket must have
    // been tick-touched in this session (lastTickBucketRef) — rollovers from
    // seeded bars (history/cache restore, remount, hidden-tab return, full
    // replace) leave an honest gap instead of a fake flat line at a stale
    // price. Daily buckets and oversized skips are never filled
    // (weekends/holidays and real outages must stay visible). Same-time calls
    // only update in place (state updater returns prev → no re-render,
    // render-free hot path kept).
    const emitOrdered = (prevTime, prevClose, newCandle) => {
      const closingCandle = activeCandleRef.current ? { ...activeCandleRef.current } : null;
      const slot = INTERVAL_SLOT_SEC[interval];
      const flat = Number(prevClose);
      const flatOk = isFinite(flat) && flat > 0;
      const continuous = !isCrypto && lastTickBucketRef.current != null
        && prevTime === lastTickBucketRef.current;
      const fills = (slot && flatOk && continuous && prevTime !== newCandle.time)
        ? computeFillSlots(prevTime, newCandle.time, slot, { sameDayOnly: !isCrypto })
            .map((t) => ({ time: t, open: flat, high: flat, low: flat, close: flat, volume: 0 }))
        : [];
      const ordered = [...fills, newCandle];
      for (const c of ordered) {
        // Update the candle already present in the series for low-latency
        // ticks. New bars are committed through setCandles -> setData only;
        // calling series.update() first and immediately replacing the whole
        // dataset can leave Lightweight Charts' hit-test cache on stale rows.
        const updatesExistingBar = prevTime != null && c.time === prevTime;
        const missingActiveAnchor = prevTime == null;
        if (replayIndexRef.current == null && (updatesExistingBar || missingActiveAnchor)) {
          chartCanvasRef.current?.updateActiveCandle(c);
        }
      }
      activeCandleRef.current = newCandle;
      lastTickBucketRef.current = newCandle.time;
      const isRollover = prevTime != null && prevTime !== newCandle.time;
      if (closingCandle && isRollover) {
        updateCachedLiveCandle(selectedSymbol, interval, closingCandle, true);
      }
      updateCachedLiveCandle(selectedSymbol, interval, newCandle, isRollover);
      try {
        setCandles((prev) => {
          if (!Array.isArray(prev)) return prev;
          let out = finalizeActiveBar(prev, closingCandle, newCandle.time);
          let changed = out !== prev;
          for (const c of ordered) {
            if (out.length === 0) { out = [c]; changed = true; continue; }
            const last = out[out.length - 1];
            const lastTime = last.time;
            if (lastTime === c.time) {
              // Overlap protection: merge extremes without mutating historical open.
              out = [...out.slice(0, -1), mergeOverlappingCandle(last, c)];
              changed = true;
              continue;
            }
            // Late bucket vs newer history — drop the whole publish.
            if (!isAppendableTime(lastTime, c.time)) return prev;
            out = [...out, c];
            changed = true;
          }
          return changed ? out : prev;
        });
      } catch {}
    };

    // 1. Direct Live Exchange Candle (e.g. from Binance continuous kline stream).
    // The incoming tick price always wins for close/high/low so sub-second
    // aggTrade ticks move the candle fluidly between exchange kline updates.
    if (isCrypto && isCurrentExchangeCandle(
      storeLiveTick.liveCandle, interval, nowMs, storeLiveTick.liveCandleReceivedAt,
    )) {
      const rawCandle = storeLiveTick.liveCandle;
      const formattedTime = toChartTime(rawCandle.time, isIntraday);
      if (isValidChartTime(formattedTime)) {
        // Guard: never regress activeCandleRef with a stale/out-of-order
        // exchange bar — lightweight-charts `setData` throws
        // "data must be asc ordered by time" if such a bar is appended.
        const curActive = activeCandleRef.current;
        if (curActive && curActive.time !== formattedTime) {
          if (typeof curActive.time !== typeof formattedTime ||
              compareChartTime(curActive.time, formattedTime) > 0) {
            return;
          }
        }
        const o = Number(rawCandle.open);
        const c = ltp;
        // Guard corrupt exchange fields: a missing/NaN open/high/low would
        // otherwise propagate as NaN OHLC into series.update() and poison the
        // PlotList (one frame later: "Value is null" in paint).
        if (!isFinite(o) || o <= 0) return;
        const rawH = Number(rawCandle.high);
        const rawL = Number(rawCandle.low);
        const rawLive = {
          ...rawCandle,
          time: formattedTime,
          open: o,
          high: Math.max(isFinite(rawH) ? rawH : o, o, c),
          low: Math.min(isFinite(rawL) ? rawL : o, o, c),
          close: c,
          volume: Number(rawCandle.volume || 0),
        };
        const liveCandle = (curActive && curActive.time === formattedTime)
          ? mergeOverlappingCandle(curActive, rawLive)
          : rawLive;
        liveCandleTimeRef.current = formattedTime;
        emitOrdered(curActive?.time, curActive?.close, liveCandle);
        return;
      }
    }

    // 2. Synthetic Session Bucketing for Indian Equities / Generic Ticks
    let currentBucketTime = null;
    if (isIntraday) {
      currentBucketTime = getSessionBucketStart(interval, nowMs, isCrypto);
    } else {
      // IST Market Date YYYY-MM-DD for BOTH equity and crypto (backend
      // invariant §1 + fetcher astimezone(_IST)). UTC date would map
      // 00:00–05:30 IST ticks onto yesterday's finalized candle.
      currentBucketTime = getIstDateString(nowMs);
    }

    let active = activeCandleRef.current;
    // Equity candles may only be painted from a verified-live feed — the
    // clock window can't see NSE holidays, so is_live:false (holiday/
    // broker-outage fallback) vetoes it (AGENTS.md §4). Pure helper → unit
    // tested in chartHelpers.test.js.
    const canUpdateCandle = canUpdateLiveCandle({
      isCrypto,
      isMarketHours,
      isLive: storeLiveTick.is_live,
    });

    // Check if ongoing active candle matches the current time bucket
    if (active && active.time === currentBucketTime) {
      // Only mutate ongoing active candle during live market hours, confirmed live ticks, or 24/7 crypto
      if (canUpdateCandle) {
        active.high = Math.max(Number(active.high), ltp);
        active.low = Math.min(Number(active.low), ltp);
        active.close = ltp;
        lastTickBucketRef.current = active.time;
        updateCachedLiveCandle(selectedSymbol, interval, active, false);
        if (replayIndexRef.current == null) chartCanvasRef.current?.updateActiveCandle(active);
      }
    } else if (isValidChartTime(currentBucketTime) && canUpdateCandle) {
      // Guard: drop stale buckets (client clock behind server history, late
      // ticks, or interval-switch races). Appending a time <= active.time
      // would make `candles` non-ascending and crash lightweight-charts
      // `setData` with "data must be asc ordered by time".
      if (active && active.time !== currentBucketTime) {
        if (typeof active.time !== typeof currentBucketTime ||
            compareChartTime(active.time, currentBucketTime) > 0) {
          return;
        }
      }
      // Only spawn a NEW session candle during market hours with verified live ticks or 24/7 crypto.
      // Continuation window = the interval's own slot (1h→3600, 4h→14400) so
      // prevClose carries over on hourly buckets; the old hardcoded 300s broke
      // gap continuity on 1h/4h (open fell back to tick LTP).
      // NOTE: For daily candles, currentBucketTime is a string (YYYY-MM-DD), so
      // isContinuation falls through to `active.time === currentBucketTime` — which
      // is always false here (we're in the else-if branch where they differ).
      // This is correct: daily candles always open at the tick LTP, never prevClose.
      const slotSec = INTERVAL_SLOT_SEC[interval] || 300;
      const isContinuation = active?.time && (
        typeof active.time === 'number' && typeof currentBucketTime === 'number'
          ? (currentBucketTime - active.time) <= slotSec
          : active.time === currentBucketTime
      );
      const prevClose = (isContinuation && active?.close != null) ? Number(active.close) : null;
      const openPrice = (!isIntraday && Number(storeLiveTick.open) > 0)
        ? Number(storeLiveTick.open)
        : (prevClose && !isNaN(prevClose) ? prevClose : ltp);
      const highPrice = Math.max(openPrice, ltp);
      const lowPrice = Math.min(openPrice, ltp);

      const newCandle = {
        time: currentBucketTime,
        open: openPrice,
        high: highPrice,
        low: lowPrice,
        close: ltp,
        // A generic ticker has no per-bucket volume. The verified kline path
        // above supplies real volume when it arrives; never copy an old bar's.
        volume: (!isIntraday && Number(storeLiveTick.volume) > 0)
          ? Number(storeLiveTick.volume)
          : 0,
      };
      // Ordered publish: backfills stall-skipped slots, updates the chart
      // imperatively, and stores the SAME object reference in state so ticks
      // mutate it in place (future recomputes see fresh OHLC, one render
      // per bucket rollover — per-tick path stays render-free).
      emitOrdered(active?.time, active?.close, newCandle);
    }
  }, []);

  // 2. Real-Time Live Tick Processing — render-free path.
  // Ticks arrive via the 60-FPS live tick bus (emitLiveTick) and are applied
  // directly to the chart through imperative refs. React state is NOT touched
  // per tick: pending ticks are coalesced to one update per animation frame,
  // so bursts of ticks can never cause render jank.
  const processLiveTick = useCallback((tick) => {
    if (!tick || tick.price == null || tick.is_live === false || tick.source === 'gold_api') return;
    const ltp = Number(tick.price);
    if (isNaN(ltp) || ltp <= 0) return;

    // Verify tick belongs to currently selected symbol
    const sym = symbolRef.current;
    if (tick.ticker && sym && String(tick.ticker).toUpperCase() !== String(sym).toUpperCase()) return;

    // Do not process ticks until historical data has finished loading
    if (readyRef.current.loading || !readyRef.current.hasCandles) return;

    // Reject every tick more than 20% from the verified reference price.
    const refPrice = lastVerifiedPriceRef.current || ltp;
    if (!isWithinLivePriceDeviation(ltp, refPrice)) return;
    lastVerifiedPriceRef.current = ltp;

    // Coalesce ticks: apply at most one candle update per animation frame
    pendingTickRef.current.ltp = ltp;
    if (pendingTickRef.current.rafId == null) {
      pendingTickRef.current.rafId = requestAnimationFrame(() => {
        pendingTickRef.current.rafId = null;
        applyTickToCandle(pendingTickRef.current.ltp);
      });
    }
  }, [applyTickToCandle]);

  // Subscribe once — refs above keep the handler fresh without re-subscribing
  useEffect(() => {
    const unsub = subscribeLiveTick(processLiveTick);
    return () => {
      unsub();
      if (pendingTickRef.current.rafId != null) {
        cancelAnimationFrame(pendingTickRef.current.rafId);
        pendingTickRef.current.rafId = null;
      }
    };
  }, [processLiveTick]);
}
