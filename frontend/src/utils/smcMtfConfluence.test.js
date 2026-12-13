import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMTFConfluence, aggregateCandles } from './smc/engine/mtfConfluence.js';
import { analyzeMultiTimeframe, resolveMtfFactors } from './smc/engine/mtfAnalyzer.js';
import { aggregateByTime, closedCandles, validateMtfHistory } from './smc/engine/smcTime.js';
import { detectBosChoch } from './marketStructure.js';

function trendCandles(n, from, step, up = true) {
  const out = [];
  let base = from;
  for (let i = 0; i < n; i++) {
    const open = base;
    const close = up ? base + step : base - step;
    out.push({
      time: 1700000000 + i * 3600,
      open, close,
      high: Math.max(open, close) + step * 0.3,
      low: Math.min(open, close) - step * 0.3,
    });
    base = close;
  }
  return out;
}

/** Trending candles with regular pullbacks so fractal swings actually form. */
function staircaseCandles(n, from, step, up = true, cycle = 8, pullback = 0.5) {
  const out = [];
  let base = from;
  for (let i = 0; i < n; i++) {
    const leg = i % cycle < cycle - 2;
    const move = leg ? (up ? step : -step) : (up ? -step * pullback : step * pullback);
    const open = base;
    const close = base + move;
    out.push({
      time: 1700000000 + i * 3600,
      open, close,
      high: Math.max(open, close) + step * 0.3,
      low: Math.min(open, close) - step * 0.3,
    });
    base = close;
  }
  return out;
}

function noiseCandles(n, from, seed = 7) {
  const out = [];
  let base = from;
  let state = seed;
  for (let i = 0; i < n; i++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const drift = ((state / 2147483648) - 0.5) * 30;
    const open = base;
    const close = base + drift;
    out.push({
      time: 1700000000 + i * 3600,
      open, close,
      high: Math.max(open, close) + 8,
      low: Math.min(open, close) - 8,
    });
    base = close;
  }
  return out;
}

test('aggregateCandles builds OHLC groups and drops malformed rows', () => {
  const candles = trendCandles(12, 100, 1, true);
  candles[5].high = NaN;
  const agg = aggregateCandles(candles, 4);
  assert.equal(agg.length, 2); // group 2 (index 4..7) dropped due to NaN high
  assert.equal(agg[0].close, candles[3].close);
  assert.ok(agg[0].high >= Math.max(candles[0].high, candles[1].high));
});

test('uptrend candles produce bullish MTF bias with full alignment', () => {
  const candles = staircaseCandles(200, 80000, 40, true);
  const mtf = analyzeMTFConfluence(candles);
  assert.equal(mtf.bias, 'bullish');
  assert.equal(mtf.alignment, 'bullish');
  // Trend alignment is the dominant component (0.4); perfectly monotonic
  // data produces no HTF swings/zones, so 40 is the honest full-trend score.
  assert.ok(mtf.alignmentScore >= 40, `alignmentScore ${mtf.alignmentScore} should be at least trend-aligned`);
  assert.equal(mtf.components.trend, 1);
});

test('short history returns neutral without crashing', () => {
  const mtf = analyzeMTFConfluence(trendCandles(10, 100, 1, true));
  assert.equal(mtf.bias, 'neutral');
  assert.equal(mtf.alignmentScore, 0);
  assert.deepEqual(mtf.zones, []);
});

test('choppy candles keep bias neutral', () => {
  const mtf = analyzeMTFConfluence(noiseCandles(120, 80000));
  assert.equal(mtf.bias, 'neutral');
  assert.ok(mtf.alignmentScore < 70);
});

test('bearish trend mirrors bias and premium/discount follows range', () => {
  const candles = staircaseCandles(200, 90000, 35, false);
  const mtf = analyzeMTFConfluence(candles);
  assert.equal(mtf.bias, 'bearish');
  if (mtf.premiumDiscount) {
    assert.ok(mtf.premiumDiscount.swingHigh > mtf.premiumDiscount.swingLow);
    assert.ok(['premium', 'discount'].includes(mtf.premiumDiscount.zone));
  }
});

test('timeframe-aware MTF mapping keeps configured 4H/1D semantics on a 5m chart', () => {
  const candles = trendCandles(600, 80000, 40, true);
  const mtf = analyzeMultiTimeframe(candles, { structureTf: '4H', htf: '1D' }, '5m');
  assert.equal(mtf.structureFactor, 48);
  assert.equal(mtf.htfFactor, 288);
  assert.equal(mtf.timeframes.find((frame) => frame.role === 'structure').label, '4H');
  assert.equal(mtf.timeframes.find((frame) => frame.role === 'htf').label, '1D');
});

test('MTF confluence exposes the resolved factors to consumers', () => {
  const candles = trendCandles(600, 80000, 40, true);
  const mtf = analyzeMTFConfluence(candles, { structureTf: '4H', htf: '1D', interval: '5m' });
  assert.equal(mtf.structureFactor, 48);
  assert.equal(mtf.htfFactor, 288);
  assert.equal(mtf.timeframes.find((frame) => frame.role === 'structure').factor, 48);
  assert.equal(mtf.timeframes.find((frame) => frame.role === 'htf').factor, 288);
});

test('dedicated MTF history overrides short-chart aggregation and reports coverage', () => {
  const chart = trendCandles(40, 80000, 10, true);
  const structure = staircaseCandles(24, 80000, 80, true);
  const htf = staircaseCandles(16, 80000, 220, true);
  const mtf = analyzeMTFConfluence(chart, {
    asOf: 1800000000,
    structureTf: '4H',
    htf: '1D',
    interval: '1m',
    mtfCandles: { structure, htf },
  });
  assert.equal(mtf.source, 'dedicated-history');
  assert.equal(mtf.coverage.dedicated, true);
  assert.equal(mtf.coverage.structure, structure.length);
  assert.equal(mtf.coverage.htf, htf.length);
  assert.equal(mtf.coverage.ready, true);
});

test('closed-bar cutoff excludes forming/future HTF candles, including date labels', () => {
  const start = Date.parse('2026-01-01T00:00:00Z') / 1000;
  const candles = trendCandles(12, 100, 1).map((c, i) => ({ ...c, time: start + i * 14400 }));
  assert.equal(closedCandles(candles, '4h', start + 8 * 14400 - 1).length, 7);
  assert.equal(closedCandles(candles, '4h', start + 8 * 14400).length, 8);
  assert.equal(closedCandles([{ time: '2026-01-01' }], '1d', start + 86399).length, 0);
  assert.equal(closedCandles([{ time: '2026-01-01' }], '1d', start + 86400).length, 1);
});

test('timestamp aggregation is stable after left backfill and rejects gaps/downsampling', () => {
  const rows = trendCandles(48, 100, 1).map((c, i) => ({ ...c, time: 1767225600 + i * 3600 }));
  const full = aggregateByTime(rows, '1h', '4h');
  const suffix = aggregateByTime(rows.slice(3), '1h', '4h');
  assert.deepEqual(suffix, full.slice(1));
  assert.deepEqual(aggregateByTime(rows.filter((_, i) => i !== 2), '1h', '4h'), full.slice(1));
  assert.deepEqual(aggregateByTime(rows, '1d', '4h'), []);
  assert.deepEqual(aggregateByTime(rows, '4h', '5h'), []);
});

test('full dedicated frames at a replay cursor equal explicitly truncated frames', () => {
  const chart = trendCandles(20, 100, 1);
  const htf = trendCandles(60, 200, 4);
  const structure = trendCandles(60, 100, 2);
  const cutoff = chart.at(-1).time + 3600;
  const options = { interval: '1h', structureTf: '4h', htf: '1d' };
  const full = analyzeMTFConfluence(chart, { ...options, mtfCandles: { structure, htf } });
  const truncated = analyzeMTFConfluence(chart, { ...options, mtfCandles: {
    structure: closedCandles(structure, '4h', cutoff), htf: closedCandles(htf, '1d', cutoff),
  } });
  assert.deepEqual(full, truncated);
  assert.equal(full.coverage.htf, 0);
  assert.equal(full.bias, 'neutral');
});

test('confirmed BOS/CHoCH identities do not reclassify as future swings arrive', () => {
  const rows = noiseCandles(450, 1000, 11).map((c, i) => ({ ...c,
    high: Math.max(c.open, c.close) + 0.1 + (i % 5) * 0.07,
    low: Math.min(c.open, c.close) - 0.1 - (i % 7) * 0.09,
  }));
  const known = new Map();
  let reversals = 0;
  let continuationsAfterReversal = 0;
  for (let end = 20; end <= rows.length; end++) {
    for (const event of detectBosChoch(rows.slice(0, end), 2)) {
      const key = `${event.time}|${event.direction}|${event.price}`;
      if (known.has(key)) assert.equal(event.type, known.get(key));
      else {
        if (event.type === 'CHoCH') reversals++;
        if (event.type === 'BOS' && reversals) continuationsAfterReversal++;
        known.set(key, event.type);
      }
    }
  }
  assert.ok(reversals > 2);
  assert.ok(continuationsAfterReversal > 2);
});

test('dedicated MTF history never pretends incomplete frames are aligned', () => {
  const chart = trendCandles(80, 80000, 10, true);
  const mtf = analyzeMTFConfluence(chart, {
    structureTf: '4H',
    htf: '1D',
    interval: '1m',
    mtfCandles: { structure: trendCandles(8, 80000, 20, true), htf: [] },
  });
  assert.equal(mtf.source, 'dedicated-history');
  assert.equal(mtf.coverage.ready, false);
  assert.equal(mtf.alignmentScore, 0);
  assert.equal(mtf.bias, 'neutral');
});

test('live MTF data rejects unknown, proxy and stale sources but accepts fresh verified feeds', () => {
  const now = Date.UTC(2026, 9, 10, 12);
  const recentCrypto = [{ time: now / 1000 - 5 * 3600, open: 1, high: 2, low: 1, close: 2 }];
  assert.equal(validateMtfHistory({ candles: recentCrypto, dataSource: 'binance_live' }, '4h', 'BTC', now).ok, true);
  assert.match(validateMtfHistory({ candles: recentCrypto, dataSource: 'binance_proxy_PAXG' }, '4h', 'BTC', now).reason, /unverified source/);
  assert.match(validateMtfHistory({ candles: recentCrypto, dataSource: 'mystery_feed' }, '4h', 'BTC', now).reason, /unverified source/);
  assert.match(validateMtfHistory({ candles: recentCrypto, dataSource: 'binance_crypto' }, '4h', 'GOLD', now).reason, /requires XAU\/USD source/);
  assert.equal(validateMtfHistory({ candles: recentCrypto, dataSource: 'xauusd_yahoo_fx' }, '4h', 'GOLD', now).ok, true);
  assert.equal(validateMtfHistory({ candles: recentCrypto, dataSource: 'xauusd_dukascopy' }, '4h', 'GOLD', now).ok, true);
  assert.equal(validateMtfHistory({ candles: recentCrypto, dataSource: 'xauusd_biquote' }, '4h', 'GOLD', now).ok, true);
  const oldCrypto = [{ ...recentCrypto[0], time: now / 1000 - 20 * 3600 }];
  assert.match(validateMtfHistory({ candles: oldCrypto, dataSource: 'binance_crypto' }, '4h', 'BTC', now).reason, /stale/);
  const weekendStock = [{ ...recentCrypto[0], time: now / 1000 - 80 * 3600 }];
  assert.equal(validateMtfHistory({ candles: weekendStock, dataSource: 'angel_one' }, '4h', 'RELIANCE', now).ok, true);
});

test('higher-timeframe factors never collapse to 1 (no false self-alignment on 4h/1d/1w)', () => {
  // A configured structure/HTF that is not above the chart must report 0
  // (unavailable), not 1 (which would compare the chart against itself).
  assert.equal(resolveMtfFactors('5m', { structureTf: '4H', htf: '1D' }).structureFactor, 48);
  assert.equal(resolveMtfFactors('4h', { structureTf: '4H', htf: '1D' }).structureFactor, 0);
  assert.equal(resolveMtfFactors('4h', { structureTf: '4H', htf: '1D' }).htfFactor, 6);
  assert.equal(resolveMtfFactors('1d', { structureTf: '4H', htf: '1D' }).structureFactor, 0);
  assert.equal(resolveMtfFactors('1d', { structureTf: '4H', htf: '1D' }).htfFactor, 0);
  assert.equal(resolveMtfFactors('1w', { structureTf: '4H', htf: '1D' }).structureFactor, 0);
  assert.equal(resolveMtfFactors('1w', { structureTf: '4H', htf: '1D' }).htfFactor, 0);
  // Unknown source interval keeps the documented compatibility defaults.
  assert.deepEqual(resolveMtfFactors(null, {}), { structureFactor: 4, htfFactor: 16 });

  // Without dedicated frames, a daily chart must not claim alignment from a
  // 1D "higher timeframe" that is the chart itself.
  const daily = trendCandles(300, 80000, 40, true);
  const mtf = analyzeMultiTimeframe(daily, { structureTf: '4H', htf: '1D' }, '1d', null);
  assert.equal(mtf.structureFactor, 0);
  assert.equal(mtf.htfFactor, 0);
  assert.equal(mtf.coverage.ready, false);
  assert.equal(mtf.bias, 'neutral');
  assert.equal(mtf.alignment, 'neutral');
});
