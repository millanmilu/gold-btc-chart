/** Candle timestamps are opening times. Date-only bars retain their IST market
 * labels; UTC next-midnight is a conservative closure bound for these lossy
 * labels (not a conversion of the stored daily trading date). */
export function candleSeconds(time) {
  if (typeof time === 'number') return time > 1e12 ? time / 1000 : time;
  return typeof time === 'string' ? Date.parse(time) / 1000 : NaN;
}

export function intervalSeconds(interval) {
  const match = String(interval || '').toLowerCase().match(/^(\d+)(s|m|h|d|w)$/);
  return match ? Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[match[2]] : NaN;
}

export function closedCandles(candles = [], interval, asOf) {
  const duration = intervalSeconds(interval);
  if (!Number.isFinite(asOf) || !Number.isFinite(duration)) return [];
  return candles.filter((c) => candleSeconds(c.time) + duration <= asOf);
}

/** Same-market, timestamp-aligned complete groups only. Never fabricate a
 * smaller timeframe from larger candles, nor a full bucket across data gaps. */
export function aggregateByTime(candles, sourceInterval, targetInterval) {
  const source = intervalSeconds(sourceInterval);
  const target = intervalSeconds(targetInterval);
  if (!(target >= source) || target % source !== 0) return [];
  if (target === source) return candles;
  const groups = new Map();
  for (const c of candles) {
    if (typeof c.time !== 'number') continue; // date-only/session bars need dedicated history
    const t = candleSeconds(c.time);
    const bucket = Math.floor(t / target) * target;
    const group = groups.get(bucket) || [];
    group.push({ ...c, time: t });
    groups.set(bucket, group);
  }
  return [...groups].flatMap(([time, group]) => {
    if (group.length !== target / source || group.some((c, i) => c.time !== time + i * source)) return [];
    return [{ time, open: group[0].open, close: group.at(-1).close,
      high: Math.max(...group.map((c) => c.high)), low: Math.min(...group.map((c) => c.low)),
      volume: group.reduce((sum, c) => sum + (Number(c.volume) || 0), 0) }];
  });
}

const TRUSTED_MTF_SOURCES = new Set([
  'angel_one', 'sqlite', 'yahoo_finance', 'binance_crypto', 'binance_live',
  'xauusd_yahoo_fx', 'xauusd_dukascopy', 'xauusd_biquote',
]);
const TRUSTED_SPOT_GOLD_SOURCES = new Set([
  'xauusd_yahoo_fx', 'xauusd_dukascopy', 'xauusd_biquote',
]);

/** Reject unknown/proxy/synthetic sources and histories too old to be useful
 * for live context. Equity limits allow weekends/long weekends; 24/7 crypto
 * has a tighter bound. Daily date-only bars are interpreted conservatively. */
export function validateMtfHistory({ candles = [], dataSource = 'unknown' } = {}, interval, symbol, nowMs = Date.now()) {
  const source = String(dataSource || 'unknown').toLowerCase();
  if (!TRUSTED_MTF_SOURCES.has(source)) return { ok: false, reason: `unverified source: ${source}` };
  const isSpotGold = /^(GOLD|XAU|XAUUSD|XAU[A-Z0-9]*)$/i.test(String(symbol || ''));
  if (isSpotGold && !TRUSTED_SPOT_GOLD_SOURCES.has(source)) return { ok: false, reason: `spot gold requires XAU/USD source (received ${source})` };
  if (!Array.isArray(candles) || candles.length === 0) return { ok: false, reason: 'no candles' };
  if (!Number.isFinite(nowMs)) return { ok: false, reason: 'invalid current time' };
  const latestClosed = closedCandles(candles, interval, nowMs / 1000).at(-1);
  if (!latestClosed) return { ok: false, reason: 'no completed candle' };
  const lastClose = candleSeconds(latestClosed.time) + intervalSeconds(interval);
  const ageSeconds = Math.max(0, nowMs / 1000 - lastClose);
  const crypto24x7 = /^(BTC|ETH|PAXG|[A-Z0-9]+USDT)/i.test(String(symbol || ''));
  const maxAgeSeconds = crypto24x7
    ? (interval === '1d' ? 72 : 12) * 3600
    : interval === '1d' ? 10 * 86400 : 96 * 3600;
  if (ageSeconds > maxAgeSeconds) {
    return { ok: false, reason: `stale ${interval} history (${Math.floor(ageSeconds / 3600)}h old)`, ageSeconds, source };
  }
  return { ok: true, ageSeconds, source, lastClose };
}
