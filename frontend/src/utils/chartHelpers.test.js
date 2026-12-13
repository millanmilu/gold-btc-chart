/**
 * Unit tests for the NSE session-anchored live bucket math.
 * Run with: node --test src/utils/chartHelpers.test.js  (Node >= 18, no deps needed)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syncCandlesData } from '../components/chart/canvas/candlesDataSync.js';
import { decimalsForPrice } from '../components/chart/canvas/chartFormat.js';
import { finalizeActiveBar, historyRequestIsCurrent, isWithinLivePriceDeviation, aggregateOneSecondCandles, getBinanceSpotStreamSymbol, mergeOverlappingCandle, mergeCandlesWithOverlapGuard, mergeLiveCandleIntoSeries } from './chartHelpers.js';
import { clearChartCache, getCachedCandles, setCachedCandles, updateCachedLiveCandle } from './chartDataCache.js';
import { getSessionBucketStart, sanitizeSeriesData, sanitizeCandles, isAppendableTime, compareChartTime, isValidChartTime, computeFillSlots, INTERVAL_SLOT_SEC, normalizeInterval, isSupportedInterval, SUPPORTED_INTERVALS, getIstDateString, getBoundedTimeframe, BACKFILL_LEVELS, BACKFILL_TRIGGER_BARS, nextBackfillTimeframe, BACKFILL_CHUNK_LIMIT, BACKFILL_MIN_LIMIT, BACKFILL_MAX_LIMIT, getBackfillChunkLimit, POPULAR_STOCKS, canUpdateLiveCandle, countdownDockRight, shouldRefetchStaleTail, FRESH_TAIL_SOURCES, isCurrentExchangeCandle, findRecentIntradayGap } from './chartHelpers.js';

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const HOUR = 3600;
const DAY = 86400;

describe('history scope guard', () => {
  it('rejects stale timeframe, symbol, refresh and unmounted requests', () => {
    const request = { symbol: 'BTC', interval: '15m', sequence: 5 };
    assert.equal(historyRequestIsCurrent(request, 'BTC', '15m', 5), true);
    assert.equal(historyRequestIsCurrent(request, 'BTC', '1h', 5), false);
    assert.equal(historyRequestIsCurrent(request, 'ETH', '15m', 5), false);
    assert.equal(historyRequestIsCurrent(request, 'BTC', '15m', 6), false);
  });
});

describe('live tick spike protection', () => {
  it('accepts moves up to 20% and rejects larger moves in either direction', () => {
    assert.equal(isWithinLivePriceDeviation(120, 100), true);
    assert.equal(isWithinLivePriceDeviation(80, 100), true);
    assert.equal(isWithinLivePriceDeviation(120.01, 100), false);
    assert.equal(isWithinLivePriceDeviation(79.99, 100), false);
  });

  it('rejects invalid prices and references', () => {
    assert.equal(isWithinLivePriceDeviation(0, 100), false);
    assert.equal(isWithinLivePriceDeviation(100, 0), false);
    assert.equal(isWithinLivePriceDeviation(NaN, 100), false);
    assert.equal(isWithinLivePriceDeviation(100, Infinity), false);
  });
});

describe('live candle finalization', () => {
  it('commits sampled OHLC before rollover without mutating finalized history', () => {
    const historical = { time: 60, open: 100, high: 102, low: 99, close: 101 };
    const seeded = { time: 120, open: 101, high: 101, low: 101, close: 101 };
    const rows = [historical, seeded];
    const active = { time: 120, open: 101, high: 108, low: 98, close: 105, volume: 42 };
    const result = finalizeActiveBar(rows, active, 180);
    assert.strictEqual(result[0], historical);
    assert.deepEqual(result[1], active);
    assert.equal(rows[1].close, 101);
    assert.strictEqual(finalizeActiveBar(rows, active, 120), rows);
    assert.strictEqual(finalizeActiveBar(rows, { ...active, time: 60 }, 180), rows);
    assert.strictEqual(finalizeActiveBar(rows, { ...active, high: NaN }, 180), rows);
  });
});

describe('crypto live candle feed resolution', () => {
  it('uses spot gold feeds for aliases and Binance only for explicit PAXG', () => {
    assert.equal(getBinanceSpotStreamSymbol('BTC'), 'btcusdt');
    assert.equal(getBinanceSpotStreamSymbol('BTCUSDT'), 'btcusdt');
    assert.equal(getBinanceSpotStreamSymbol('PAXG'), 'paxgusdt');
    assert.equal(getBinanceSpotStreamSymbol('PAXGUSDT'), 'paxgusdt');
    assert.equal(getBinanceSpotStreamSymbol('XAUUSD'), null);
    assert.equal(getBinanceSpotStreamSymbol('GOLD'), null);
  });

  it('aggregates 1s OHLCV into a 30s bucket in timestamp order', () => {
    const rows = [
      { time: 121, open: 102, high: 106, low: 100, close: 104, volume: 2 },
      { time: 120, open: 101, high: 103, low: 99, close: 102, volume: 3 },
      { time: 150, open: 200, high: 201, low: 199, close: 200, volume: 5 },
    ];
    assert.deepEqual(aggregateOneSecondCandles(rows, 120), {
      time: 120, open: 101, high: 106, low: 99, close: 104, volume: 5, isClosed: false,
    });
    assert.equal(aggregateOneSecondCandles(rows, 180), null);
    assert.equal(aggregateOneSecondCandles([
      { time: 121, open: 102, high: 103, low: 101, close: 102, volume: 1 },
    ], 120), null, 'a mid-bucket stream start cannot invent the 30s open');
    assert.equal(aggregateOneSecondCandles([
      { time: 120, open: 101, high: 102, low: 100, close: 101, volume: 1 },
      { time: 122, open: 102, high: 103, low: 101, close: 102, volume: 1 },
    ], 120), null, 'a missing 1s bar makes OHLCV incomplete');
    assert.equal(aggregateOneSecondCandles([
      { time: 120, open: 101, high: 102, low: 99, close: 100, volume: 1 },
      { time: 121, open: 100, high: 103, low: 98, close: 102, volume: 1 },
    ], 120).low, 98);
  });
});

/** Epoch seconds for an IST wall-clock time: (y, mo 1-12, d, h, mi, s). */
const istEpochSec = (y, mo, d, h, mi, s = 0) =>
  (Date.UTC(y, mo - 1, d, h, mi, s) - IST_OFFSET_MS) / 1000;

/** Format an epoch-second value back to "YYYY-MM-DD HH:MM:SS IST" for readable assertions. */
const istLabel = (epochSec) =>
  new Date(epochSec * 1000 + IST_OFFSET_MS).toISOString().substring(0, 19).replace('T', ' ');

describe('getSessionBucketStart', () => {
  describe('1h — anchored at 09:15 IST (the ghost-bar regression)', () => {
    it('buckets ticks inside 09:15–10:15 to the 09:15 bar', () => {
      for (const [h, mi] of [[9, 16], [9, 30], [9, 59], [10, 14]]) {
        const got = getSessionBucketStart('1h', istEpochSec(2026, 8, 5, h, mi) * 1000);
        assert.equal(istLabel(got), '2026-08-05 09:15:00', `tick at ${h}:${String(mi).padStart(2, '0')} IST`);
      }
    });

    it('buckets an afternoon tick to the matching :15 bar', () => {
      const got = getSessionBucketStart('1h', istEpochSec(2026, 8, 5, 15, 25) * 1000);
      assert.equal(istLabel(got), '2026-08-05 15:15:00');
    });

    it('keeps post-close ticks on the final 15:15 bar instead of minting a 15:30 bar', () => {
      const got = getSessionBucketStart('1h', istEpochSec(2026, 8, 5, 15, 35) * 1000);
      assert.equal(istLabel(got), '2026-08-05 15:15:00');
      // Regression guard: the naive epoch-hour floor would return 15:30 IST here.
      const naive = Math.floor(istEpochSec(2026, 8, 5, 15, 35) / HOUR) * HOUR;
      assert.notEqual(got, naive, 'naive UTC-hour floor must NOT be used for 1h');
    });

    it('rolls to the next hourly bar only after the full hour elapses', () => {
      const got = getSessionBucketStart('1h', istEpochSec(2026, 8, 5, 10, 45) * 1000);
      assert.equal(istLabel(got), '2026-08-05 10:15:00');
    });
  });

  describe('1m / 5m / 15m — in-session behaviour is unchanged vs the naive epoch grid', () => {
    it('5m', () => {
      const now = istEpochSec(2026, 8, 5, 9, 47, 59) * 1000;
      assert.equal(istLabel(getSessionBucketStart('5m', now)), '2026-08-05 09:45:00');
      assert.equal(getSessionBucketStart('5m', now), Math.floor(now / 1000 / 300) * 300);
    });

    it('15m', () => {
      const now = istEpochSec(2026, 8, 5, 11, 7, 30) * 1000;
      assert.equal(istLabel(getSessionBucketStart('15m', now)), '2026-08-05 11:00:00');
      assert.equal(getSessionBucketStart('15m', now), Math.floor(now / 1000 / 900) * 900);
    });

    it('1m', () => {
      const now = istEpochSec(2026, 8, 5, 10, 5, 30) * 1000;
      assert.equal(istLabel(getSessionBucketStart('1m', now)), '2026-08-05 10:05:00');
      assert.equal(getSessionBucketStart('1m', now), Math.floor(now / 1000 / 60) * 60);
    });

    it('falls back to a 300s bucket for unknown intervals', () => {
      const now = istEpochSec(2026, 8, 5, 10, 5, 30) * 1000;
      assert.equal(getSessionBucketStart('2h', now), getSessionBucketStart('5m', now));
      assert.equal(getSessionBucketStart(undefined, now), getSessionBucketStart('5m', now));
    });
  });

  describe('day & weekend boundaries', () => {
    it('anchors to the current IST day, not the UTC day (Sunday 19:00 UTC = Monday 00:30 IST)', () => {
      // Sunday 2026-08-09 19:00 UTC is Monday 2026-08-10 00:30 IST. The 1h grid is anchored
      // to Monday 09:15 IST, so 00:30 wraps into the preceding bucket: Monday 00:15.
      // (A UTC-day naive anchor would instead produce a Sunday bucket.)
      const got = getSessionBucketStart('1h', Date.UTC(2026, 7, 9, 19, 0, 0));
      assert.equal(istLabel(got), '2026-08-10 00:15:00');
    });

    it('produces consistent results across two consecutive trading days', () => {
      const day1 = getSessionBucketStart('1h', istEpochSec(2026, 8, 5, 10, 30) * 1000);
      const day2 = getSessionBucketStart('1h', istEpochSec(2026, 8, 6, 10, 30) * 1000);
      assert.equal(istLabel(day1), '2026-08-05 10:15:00');
      assert.equal(istLabel(day2), '2026-08-06 10:15:00');
      assert.equal(day2 - day1, DAY, 'identical wall-clock buckets on consecutive days are 24h apart');
    });
  });

  describe('sanitizeSeriesData — asc-order crash regression', () => {
    it('drops malformed chart times before the renderer sees them', () => {
      assert.equal(isValidChartTime('2026-10-07'), true);
      assert.equal(isValidChartTime({ year: 2026, month: 10, day: 7 }), true);
      assert.equal(isValidChartTime('2026-02-30'), false);
      assert.equal(isValidChartTime('2026-10-07 09:15:00'), false);
      assert.deepEqual(sanitizeCandles([
        { time: '2026-02-30', open: 1, high: 1, low: 1, close: 1 },
        { time: '2026-10-07', open: 1, high: 1, low: 1, close: 1 },
      ]).map((c) => c.time), ['2026-10-07']);
    });

    it('reproduces the reported crash: late bucket 1789805400 after 1789805580 is reordered, never descending', () => {
      const prev = 1789805580;
      const late = 1789805400;
      assert.equal(isAppendableTime(prev, late), false, 'stale live bucket must not be appendable');
      const sanitized = sanitizeSeriesData([
        { time: prev, value: 100 },
        { time: late, value: 101 },
      ]);
      assert.deepEqual(sanitized.map((p) => p.time), [late, prev]);
      assert.ok(isAsc(sanitized), 'sanitized output must be ascending');
    });

    it('dedupes by time keeping the last occurrence', () => {
      const out = sanitizeSeriesData([
        { time: 100, value: 1 },
        { time: 100, value: 2 },
        { time: 101, value: 3 },
      ]);
      assert.deepEqual(out, [{ time: 100, value: 2 }, { time: 101, value: 3 }]);
    });

    it('sorts daily YYYY-MM-DD strings ascending', () => {
      const out = sanitizeCandles([
        { time: '2026-09-19', open: 1, high: 1, low: 1, close: 1 },
        { time: '2026-09-17', open: 1, high: 1, low: 1, close: 1 },
        { time: '2026-09-18', open: 1, high: 1, low: 1, close: 1 },
      ]);
      assert.deepEqual(out.map((c) => c.time), ['2026-09-17', '2026-09-18', '2026-09-19']);
    });

    it('drops type-mixed times (numbers vs strings cannot share one series)', () => {
      const out = sanitizeSeriesData([
        { time: 1789805580, value: 1 },
        { time: '2026-09-19', value: 2 },
        { time: 1789805600, value: 3 },
      ]);
      assert.ok(out.every((p) => typeof p.time === 'number'), 'only dominant number type kept');
      assert.ok(isAsc(out));
    });

    it('isAppendableTime requires same type and strict increase', () => {
      assert.equal(isAppendableTime(100, 101), true);
      assert.equal(isAppendableTime(101, 100), false);
      assert.equal(isAppendableTime(100, 100), false);
      assert.equal(isAppendableTime('2026-09-18', '2026-09-19'), true);
      assert.equal(isAppendableTime('2026-09-19', '2026-09-18'), false);
      assert.equal(isAppendableTime(100, '2026-09-19'), false);
      assert.equal(isAppendableTime(null, 100), true);
      assert.equal(isAppendableTime(100, null), false);
    });

    it('compareChartTime orders equal/daily/intraday correctly', () => {
      assert.equal(compareChartTime(100, 100), 0);
      assert.equal(compareChartTime(100, 101), -1);
      assert.equal(compareChartTime('2026-09-18', '2026-09-19'), -1);
    });
  });

  describe('normalizeInterval — unsupported timeframe crash regression', () => {
    it('accepts every backend-served interval', () => {
      for (const iv of ['1s', '30s', '1m', '5m', '15m', '30m', '1h', '4h', '1d']) {
        assert.equal(isSupportedInterval(iv), true);
        assert.equal(normalizeInterval(iv), iv);
      }
      assert.deepEqual(SUPPORTED_INTERVALS, ['1s', '30s', '1m', '5m', '15m', '30m', '1h', '4h', '1d']);
    });

    it('coerces toolbar-only intervals that 422 the backend', () => {
      // 3m/2h/1w/1M used to blank the chart into a dead empty state
      for (const iv of ['3m', '2h', '1w', '1M', '', null, undefined, 'abc']) {
        assert.equal(isSupportedInterval(iv), false);
        assert.ok(isSupportedInterval(normalizeInterval(iv, '1m')), `normalized ${iv}`);
      }
      assert.equal(normalizeInterval('3m', '1m'), '1m');
      assert.equal(normalizeInterval('1W', '1d'), '1d');
    });
  });

  describe('getIstDateString — crypto daily bucket must be IST, never UTC', () => {
    it('maps 00:00–05:30 IST to the NEW IST date (UTC date would be yesterday)', () => {
      // 2026-09-23 02:00 IST = 2026-09-22 20:30 UTC. UTC slice gives 09-22 (wrong).
      const ms = Date.UTC(2026, 8, 22, 20, 30, 0);
      assert.equal(new Date(ms).toISOString().substring(0, 10), '2026-09-22');
      assert.equal(getIstDateString(ms), '2026-09-23');
    });

    it('agrees with UTC date outside the 00:00–05:30 IST window', () => {
      const ms = Date.UTC(2026, 8, 22, 10, 0, 0); // 15:30 IST same day
      assert.equal(getIstDateString(ms), '2026-09-22');
    });

    it('returns null for non-finite input', () => {
      assert.equal(getIstDateString(NaN), null);
      assert.equal(getIstDateString(undefined), null);
    });
  });

  describe('getBoundedTimeframe — default loads stay small (P0 payload)', () => {
    it('maps intervals to bounded lookbacks (never ALL)', () => {
      assert.equal(getBoundedTimeframe('1d'), '2Y');
      assert.equal(getBoundedTimeframe('1m'), '5D');
      assert.equal(getBoundedTimeframe('5m'), '5D');
      assert.equal(getBoundedTimeframe('1s'), '5D');
      assert.equal(getBoundedTimeframe('30s'), '5D');
      assert.equal(getBoundedTimeframe('15m'), '1M');
      assert.equal(getBoundedTimeframe('30m'), '1M');
      assert.equal(getBoundedTimeframe('1h'), '6M');
      assert.equal(getBoundedTimeframe('4h'), '6M');
      for (const tf of ['1d', '1m', '5m', '15m', '30m', '1h', '4h', '1s', '30s']) {
        assert.notEqual(getBoundedTimeframe(tf), 'ALL');
      }
    });
  });

  describe('BACKFILL_LEVELS — left-pan progressive history', () => {
    it('level 0 always equals the bounded default load', () => {
      for (const iv of SUPPORTED_INTERVALS) {
        assert.equal(BACKFILL_LEVELS[iv][0], getBoundedTimeframe(iv), iv);
      }
    });

    it('deepens one level at a time and stops at the end', () => {
      assert.equal(nextBackfillTimeframe('1d', 0), '5Y');
      assert.equal(nextBackfillTimeframe('1d', 1), 'ALL');
      assert.equal(nextBackfillTimeframe('1d', 2), null);
      assert.equal(nextBackfillTimeframe('1m', 0), '1M');
      assert.equal(nextBackfillTimeframe('1m', 1), null);
      assert.equal(nextBackfillTimeframe('1h', 0), '1Y');
      assert.equal(nextBackfillTimeframe('1h', 1), null);
      assert.equal(nextBackfillTimeframe('bogus', 0), '1Y'); // unknown → safe default chain
    });

    it('trigger threshold is a small positive bar count', () => {
      assert.ok(Number.isInteger(BACKFILL_TRIGGER_BARS) && BACKFILL_TRIGGER_BARS >= 80);
    });
  });

  describe('getBackfillChunkLimit — timeframe-aware cursor chunks (no universal count)', () => {
    it('microstructure stays small, intraday pulls thousands, daily pulls years', () => {
      assert.equal(getBackfillChunkLimit('1s'), 300);
      assert.equal(getBackfillChunkLimit('30s'), 500);
      assert.equal(getBackfillChunkLimit('1m'), 3000);
      assert.equal(getBackfillChunkLimit('5m'), 3000);
      assert.equal(getBackfillChunkLimit('15m'), 2000);
      assert.equal(getBackfillChunkLimit('30m'), 2000);
      assert.equal(getBackfillChunkLimit('1h'), 2000);
      assert.equal(getBackfillChunkLimit('4h'), 1500);
      assert.equal(getBackfillChunkLimit('1d'), 1000);
    });

    it('clamps explicit requests into the safe band', () => {
      assert.equal(getBackfillChunkLimit('1m', 10), BACKFILL_MIN_LIMIT);
      assert.equal(getBackfillChunkLimit('1m', 99999), BACKFILL_MAX_LIMIT);
      assert.equal(getBackfillChunkLimit('1h', 750), 750);
      assert.equal(getBackfillChunkLimit('1d', 'bogus'), BACKFILL_CHUNK_LIMIT['1d']);
    });

    it('unknown intervals fall back to a bounded default', () => {
      const got = getBackfillChunkLimit('bogus');
      assert.ok(got >= BACKFILL_MIN_LIMIT && got <= BACKFILL_MAX_LIMIT);
    });
  });

  describe('continuation window uses INTERVAL_SLOT_SEC (not hardcoded 300s)', () => {
    it('1h slot is 3600 so hourly continuity survives', () => {
      assert.equal(INTERVAL_SLOT_SEC['1h'], 3600);
      assert.equal(INTERVAL_SLOT_SEC['4h'], 14400);
      // 1h bucket gap (3600s) must count as continuation
      const gap = 3600;
      assert.ok(gap <= (INTERVAL_SLOT_SEC['1h'] || 300));
      // ...while a 2-slot skip (7200s) must not
      assert.ok(7200 > (INTERVAL_SLOT_SEC['1h'] || 300));
    });
  });

  describe('POPULAR_STOCKS never contains untickable symbols', () => {
    it('excludes NIFTY50 (no universe token, never ticks)', () => {
      assert.ok(!POPULAR_STOCKS.includes('NIFTY50'));
    });
  });

  describe('computeFillSlots — live stall backfill (broken-candles regression)', () => {
    it('fills skipped 1m slots between consecutive buckets', () => {
      // buckets 10:00, then stall, tick at 10:04 -> fill 10:01..10:03
      const t0 = 1789805400;
      assert.deepEqual(
        computeFillSlots(t0, t0 + 4 * 60, INTERVAL_SLOT_SEC['1m'], { sameDayOnly: false }),
        [t0 + 60, t0 + 120, t0 + 180]
      );
    });

    it('returns [] for adjacent buckets, stale buckets, and oversized skips', () => {
      const t0 = 1789805400;
      assert.deepEqual(computeFillSlots(t0, t0 + 60, 60, {}), []);
      assert.deepEqual(computeFillSlots(t0 + 60, t0, 60, {}), []);
      assert.deepEqual(computeFillSlots(t0, t0 + 60 * 60, 60, {}), []); // 59 skips > cap 15
    });

    it('returns [] for non-numeric times and unknown intervals', () => {
      assert.deepEqual(computeFillSlots('2026-09-19', '2026-09-20', 60, {}), []);
      assert.deepEqual(computeFillSlots(100, 200, undefined, {}), []);
      assert.equal(INTERVAL_SLOT_SEC['1d'], undefined);
      assert.equal(INTERVAL_SLOT_SEC['1s'], undefined);
    });

    it('sameDayOnly never bridges NSE overnights (IST)', () => {
      // Friday 15:29 -> Monday 09:16 IST must stay a visible gap
      const friClose = Math.floor(Date.UTC(2026, 7, 7, 9, 59) / 1000);
      const monOpen = Math.floor(Date.UTC(2026, 7, 10, 3, 46) / 1000);
      assert.deepEqual(computeFillSlots(friClose, monOpen, 60, { sameDayOnly: true }), []);
      // ...but fills inside the same session day
      assert.deepEqual(
        computeFillSlots(friClose, friClose + 3 * 60, 60, { sameDayOnly: true }),
        [friClose + 60, friClose + 120]
      );
    });
  });
});

describe('exchange kline freshness for BTC live candles', () => {
  it('accepts a fresh current-minute kline and rejects prior, closed, or stalled klines', () => {
    const now = istEpochSec(2026, 10, 10, 22, 18, 26) * 1000;
    const current = getSessionBucketStart('1m', now, true);
    assert.equal(isCurrentExchangeCandle({ time: current }, '1m', now, now - 2000), true);
    assert.equal(isCurrentExchangeCandle({ time: current - 60 }, '1m', now, now - 2000), false);
    assert.equal(isCurrentExchangeCandle({ time: current, isClosed: true }, '1m', now, now - 2000), false);
    assert.equal(isCurrentExchangeCandle({ time: current }, '1m', now, now - 20000), false);
  });

  it('uses the selected interval and IST daily date', () => {
    const now = istEpochSec(2026, 10, 10, 0, 37) * 1000;
    const hour = getSessionBucketStart('1h', now, true);
    assert.equal(isCurrentExchangeCandle({ time: hour }, '1h', now, now), true);
    assert.equal(isCurrentExchangeCandle({ time: hour }, '1m', now, now), false);
    assert.equal(isCurrentExchangeCandle({ time: '2026-10-10' }, '1d', now, now), true);
    assert.equal(isCurrentExchangeCandle({ time: '2026-10-09' }, '1d', now, now), false);
  });
});

describe('recent crypto candle gap detection', () => {
  it('finds a missed minute near the live edge without treating adjacent bars as a gap', () => {
    const rows = [60, 120, 180, 360, 420].map((time) => ({ time }));
    assert.deepEqual(findRecentIntradayGap(rows, 60), { before: 180, after: 360 });
    assert.equal(findRecentIntradayGap([60, 120, 180].map((time) => ({ time })), 60), null);
    assert.equal(findRecentIntradayGap([{ time: '2026-10-10' }, { time: '2026-10-11' }], 60), null);
  });
});

describe('canUpdateLiveCandle — holiday/fallback tick gating (live 1m candle regression)', () => {
  it('VETOES an is_live:false fallback tick even inside the 09:15–15:30 clock window', () => {
    // Oct 2 2026 = Gandhi Jayanti: weekday, clock says "market hours",
    // but the broadcaster sends verified EOD fallbacks (is_live:false).
    // Regression: this used to mint fake live 1m candles on NSE holidays.
    assert.equal(
      canUpdateLiveCandle({ isCrypto: false, isMarketHours: true, isLive: false }),
      false
    );
  });

  it('allows a confirmed live tick during market hours', () => {
    assert.equal(
      canUpdateLiveCandle({ isCrypto: false, isMarketHours: true, isLive: true }),
      true
    );
  });

  it('allows a confirmed live tick even if the client clock disagrees (tz skew)', () => {
    assert.equal(
      canUpdateLiveCandle({ isCrypto: false, isMarketHours: false, isLive: true }),
      true
    );
  });

  it('keeps legacy clock behavior when the payload has no is_live flag', () => {
    assert.equal(
      canUpdateLiveCandle({ isCrypto: false, isMarketHours: true, isLive: undefined }),
      true
    );
    assert.equal(
      canUpdateLiveCandle({ isCrypto: false, isMarketHours: false, isLive: undefined }),
      false
    );
  });

  it('crypto/gold (24/7) bypass the clock gate but NOT an is_live:false fallback', () => {
    assert.equal(canUpdateLiveCandle({ isCrypto: true, isMarketHours: false, isLive: false }), false);
    assert.equal(canUpdateLiveCandle({ isCrypto: true, isMarketHours: false, isLive: undefined }), true);
    assert.equal(canUpdateLiveCandle({ isCrypto: true, isMarketHours: false, isLive: true }), true);
  });

  it('never paints equity candles outside market hours without a live flag', () => {
    assert.equal(
      canUpdateLiveCandle({ isCrypto: false, isMarketHours: false, isLive: false }),
      false
    );
    assert.equal(
      canUpdateLiveCandle({ isCrypto: false, isMarketHours: false, isLive: undefined }),
      false
    );
  });

  it('is defensive about missing/garbage args', () => {
    assert.equal(canUpdateLiveCandle(), false);
    assert.equal(canUpdateLiveCandle({}), false);
    assert.equal(canUpdateLiveCandle({ isLive: null, isMarketHours: true }), true);
    assert.equal(canUpdateLiveCandle({ isLive: 0, isMarketHours: true }), true); // 0 !== false
  });
});

describe('countdownDockRight — badge docks into the RIGHT price-axis strip', () => {
  it('returns a small right-edge offset (not paneWidth - 56) on a normal chart', () => {
    // Regression: `paneWidth - 56` is a LEFT-style offset; with CSS `right`
    // measured from the RIGHT edge it flung the countdown to the far LEFT.
    const right = countdownDockRight(1200);
    assert.ok(right >= 0 && right <= 4, `expected 0..4, got ${right}`);
    assert.ok(right < 1200 - 56, 'must not be the old paneWidth - 56 left-style value');
  });

  it('centres the 52px badge inside the 60px axis strip (offset 4)', () => {
    assert.equal(countdownDockRight(1200, 52), (60 - 52) / 2);
    assert.equal(countdownDockRight(800), 4);
  });

  it('keeps the badge fully inside tiny panes (never negative / no overflow)', () => {
    assert.equal(countdownDockRight(40, 52), 0); // pane narrower than badge
    assert.equal(countdownDockRight(53, 52), 1);
    assert.equal(countdownDockRight(52, 52), 0);
  });

  it('is defensive about missing/garbage widths', () => {
    assert.equal(countdownDockRight(undefined), 4);
    assert.equal(countdownDockRight(null), 4);
    assert.equal(countdownDockRight(0), 4);
    assert.equal(countdownDockRight(-100), 4);
    assert.equal(countdownDockRight('abc'), 4);
    assert.equal(countdownDockRight(NaN), 4);
  });
});

function isAsc(points) {
  for (let i = 1; i < points.length; i++) {
    if (!(points[i - 1].time < points[i].time)) return false;
  }
  return true;
}

describe('shouldRefetchStaleTail (stale-tail auto-recovery guard)', () => {
  const NOW = istEpochSec(2026, 10, 5, 19, 45);
  const base = { slotSec: 60, nowMs: NOW * 1000, attempts: 0, lastTryMs: 0 };

  it('refetches a 2h-old DB tail on 1m (the warmup-race gap)', () => {
    assert.equal(shouldRefetchStaleTail({
      ...base, tailTime: istEpochSec(2026, 10, 5, 17, 47), source: 'sqlite',
    }), true);
  });

  it('never refetches a vendor-fresh frame even with an old tail', () => {
    for (const source of [...FRESH_TAIL_SOURCES]) {
      assert.equal(shouldRefetchStaleTail({
        ...base, tailTime: istEpochSec(2026, 10, 5, 17, 47), source,
      }), false, source);
    }
  });

  it('does not refetch a current tail (live edge healthy)', () => {
    assert.equal(shouldRefetchStaleTail({
      ...base, tailTime: istEpochSec(2026, 10, 5, 19, 44), source: 'sqlite',
    }), false);
  });

  it('caps at 3 attempts and enforces 60s between tries', () => {
    const stale = { ...base, tailTime: istEpochSec(2026, 10, 5, 17, 47), source: 'sqlite' };
    assert.equal(shouldRefetchStaleTail({ ...stale, attempts: 3 }), false);
    assert.equal(shouldRefetchStaleTail({ ...stale, attempts: 1, lastTryMs: NOW * 1000 - 30000 }), false);
    assert.equal(shouldRefetchStaleTail({ ...stale, attempts: 1, lastTryMs: NOW * 1000 - 61000 }), true);
  });

  it('handles daily IST date tails and null inputs safely', () => {
    assert.equal(shouldRefetchStaleTail({
      ...base, tailTime: '2026-10-02', source: 'sqlite_stale', slotSec: undefined,
    }), true); // Friday tail on Monday — older than the 1-day cap
    assert.equal(shouldRefetchStaleTail({ ...base, tailTime: null, source: 'sqlite' }), false);
    assert.equal(shouldRefetchStaleTail({ ...base, tailTime: NOW - 60, source: null }), false);
    assert.equal(shouldRefetchStaleTail({ ...base, tailTime: NOW - 60, source: 'mystery' }), false);
  });
});


describe('chart history repaint', () => {
  it('anchors the viewport and preserves live OHLC when a prepend and rollover land together', () => {
    const candle = (time) => ({ time, open: 100, high: 101, low: 99, close: 100 });
    const oldRange = { from: 0, to: 2 };
    const ranges = [];
    const painted = [];
    const active = { ...candle(300), high: 115, low: 93, close: 111 };
    const chart = {
      timeScale: () => ({
        getVisibleLogicalRange: () => oldRange,
        setVisibleLogicalRange: (range) => ranges.push(range),
      }),
    };

    syncCandlesData({
      candles: [60, 120, 180, 240, 300].map(candle),
      scope: 'BTC:1m',
      activeCandleRef: { current: active },
      candleSeriesRef: { current: { setData: (rows) => painted.push(...rows) } },
      chartInstanceRef: { current: chart },
      candlesRef: { current: [] },
      candlesMetaRef: { current: { scope: 'BTC:1m', firstTime: 180, lastTime: 240, length: 2 } },
      settingsRef: { current: {} },
      chartTypeRef: { current: 'candlestick' },
      resetLegendRef: { current: () => {} },
      syncSeriesPrecision: () => {},
    });

    assert.deepEqual(ranges, [{ from: 2, to: 4 }]);
    assert.deepEqual(painted.at(-1), active);
    assert.deepEqual(painted.slice(0, -1), [60, 120, 180, 240].map(candle));
  });
});

describe('decimalsForPrice precision rules', () => {
  it('keeps 2 decimals for Spot Gold at any price magnitude', () => {
    assert.equal(decimalsForPrice(3639.01, true, true), 2);
    assert.equal(decimalsForPrice(1850, true, true), 2);
  });

  it('drops decimals for large BTC prices and keeps precision for smaller values', () => {
    assert.equal(decimalsForPrice(91450.25, true, false), 0);
    assert.equal(decimalsForPrice(250.5, true, false), 1);
    assert.equal(decimalsForPrice(12.34, true, false), 2);
  });
});

describe('mergeCandlesWithOverlapGuard & overlap protection', () => {
  it('merges overlapping live active candle into refreshed history without resetting open or narrowing wicks', () => {
    const existing = [
      { time: 1796121600, open: 3610, high: 3615, low: 3608, close: 3612, volume: 10 },
      { time: 1796121660, open: 3612, high: 3622, low: 3605, close: 3618, volume: 25 },
    ];
    const refreshed = [
      { time: 1796121600, open: 3610, high: 3616, low: 3607, close: 3613, volume: 12 },
      { time: 1796121660, open: 3612, high: 3614, low: 3611, close: 3614, volume: 15 },
    ];
    const active = { time: 1796121660, open: 3611, high: 3625, low: 3609, close: 3621, volume: 30 };
    const merged = mergeCandlesWithOverlapGuard(existing, refreshed, { mode: 'history_refresh', activeCandle: active });
    assert.equal(merged.length, 2);
    assert.equal(merged[0].close, 3613); // closed bar uses refreshed authoritative history
    assert.equal(merged[1].open, 3612);  // refreshed open preserved
    assert.equal(merged[1].high, 3625);  // live high preserved/widened
    assert.equal(merged[1].low, 3609);   // refreshed vs active low preserved
    assert.equal(merged[1].close, 3621); // live close wins
    assert.equal(merged[1].volume, 30);
  });

  it('keeps existing bars authoritative on prepend_older overlap and rejects late ticks', () => {
    const existing = [
      { time: 120, open: 100, high: 105, low: 98, close: 104, volume: 5 },
      { time: 180, open: 104, high: 108, low: 103, close: 107, volume: 8 },
    ];
    const olderWithOverlap = [
      { time: 60, open: 95, high: 101, low: 94, close: 100, volume: 3 },
      { time: 120, open: 99, high: 100, low: 99, close: 99, volume: 1 }, // overlaps existing[0]
    ];
    const prepended = mergeCandlesWithOverlapGuard(existing, olderWithOverlap, { mode: 'prepend_older' });
    assert.deepEqual(prepended.map((c) => c.time), [60, 120, 180]);
    assert.equal(prepended[1].open, 100);
    assert.equal(prepended[1].close, 104);

    // Late/overlapping tick strictly older than tail must be ignored; equal-time must merge wicks
    const staleRejected = mergeLiveCandleIntoSeries(prepended, { time: 120, open: 90, high: 91, low: 89, close: 90, volume: 1 });
    assert.equal(staleRejected.length, 3);
    assert.equal(staleRejected[1].close, 104);

    const liveMerged = mergeLiveCandleIntoSeries(prepended, { time: 180, open: 105, high: 112, low: 102, close: 110, volume: 11 });
    assert.equal(liveMerged[2].open, 104);
    assert.equal(liveMerged[2].high, 112);
    assert.equal(liveMerged[2].low, 102);
    assert.equal(liveMerged[2].close, 110);
    assert.equal(mergeOverlappingCandle(existing[0], existing[1]).open, 100);
  });

  it('persists live bar updates into the chart data cache without duplication', () => {
    clearChartCache();
    setCachedCandles('XAUUSD', '1m', [
      { time: 1796121600, open: 3610, high: 3615, low: 3608, close: 3612, volume: 0 },
    ], 'xauusd_biquote');
    updateCachedLiveCandle('XAUUSD', '1m', { time: 1796121600, open: 3611, high: 3618, low: 3609, close: 3616, volume: 0 }, true);
    updateCachedLiveCandle('XAUUSD', '1m', { time: 1796121660, open: 3616, high: 3619, low: 3615, close: 3617, volume: 0 }, true);
    const hit = getCachedCandles('XAUUSD', '1m');
    assert.equal(hit.candles.length, 2);
    assert.equal(hit.candles[0].open, 3610);
    assert.equal(hit.candles[0].high, 3618);
    assert.equal(hit.candles[1].close, 3617);
  });
});
