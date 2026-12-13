/**
 * StockOracle Pro - Chart Utility Functions & Constants
 * Extracted from LiveChartView.jsx for reuse.
 */

export function historyRequestIsCurrent(request, symbol, interval, sequence) {
  return request.sequence === sequence && request.symbol === symbol && request.interval === interval;
}

export function isWithinLivePriceDeviation(price, referencePrice) {
  const value = Number(price);
  const reference = Number(referencePrice);
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(reference) || reference <= 0
  ) return false;
  return Math.abs(value - reference) / reference <= 0.2;
}

/** Commit the just-finished live bar before appending its successor. Never
 * revisit a historical bar that is no longer the dataset's active tail. */
export function finalizeActiveBar(candles, active, nextTime) {
  const last = candles?.at(-1);
  if (!last || !active || last.time !== active.time || typeof nextTime !== typeof last.time || nextTime <= last.time) return candles;
  const { open, high, low, close } = active;
  if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)
    || low > Math.min(open, close) || high < Math.max(open, close)) return candles;
  return [...candles.slice(0, -1), { ...last, ...active }];
}

export function parseNum(val) {
  if (val == null) return NaN;
  if (typeof val === 'number') return isNaN(val) ? NaN : val;
  const n = Number(String(val).replace(/,/g, ''));
  return isNaN(n) ? NaN : n;
}

// ── Lightweight 60-FPS Live Tick Bus (Bypasses React render cycles for TradingView smoothness) ──
const liveTickListeners = new Set();

export const subscribeLiveTick = (listener) => {
  liveTickListeners.add(listener);
  return () => liveTickListeners.delete(listener);
};

export const emitLiveTick = (tick) => {
  liveTickListeners.forEach((fn) => {
    try {
      fn(tick);
    } catch (_) {}
  });
};

export function toChartTime(dateStr, isIntraday) {
  if (!dateStr) return null;
  if (typeof dateStr === 'number') {
    const ms = dateStr > 1000000000000 ? dateStr : dateStr * 1000;
    if (!isIntraday) {
      // Daily buckets are IST (backend invariant §1) — never UTC.
      // getIstDateString is the single source (hoisted, defined below).
      return getIstDateString(ms);
    }
    return Math.floor(ms / 1000);
  }
  const str = String(dateStr).trim();
  if (!isIntraday) return str.substring(0, 10);

  let normalized = str.replace(' ', 'T');
  // Indian market equity intraday timestamps without offset are strictly in IST (+05:30)
  if (!normalized.includes('+') && !normalized.includes('Z') && !normalized.endsWith('-00:00')) {
    normalized = `${normalized}+05:30`;
  }

  const ms = Date.parse(normalized);
  if (isNaN(ms)) return null;
  return Math.floor(ms / 1000);
}

export function addBusinessDays(dateStr, days) {
  if (!dateStr) return '';
  const cleanStr = String(dateStr).split('T')[0].trim();
  const parts = cleanStr.split('-').map(Number);
  if (parts.length < 3 || parts.some(isNaN)) {
    return dateStr;
  }
  const [year, month, day] = parts;
  const d = new Date(Date.UTC(year, month - 1, day));
  let added = 0;
  while (added < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  return d.toISOString().split('T')[0];
}

export function isGoldSymbol(symbol) {
  if (!symbol) return false;
  const s = String(symbol).toUpperCase().trim();
  return s === 'XAUUSD' || s === 'GOLD' || s === 'PAXG' || s.startsWith('XAU') || s.startsWith('PAXG');
}

/** Resolve the direct Binance spot stream for a crypto symbol. Spot XAU/USD
 * aliases are intentionally excluded; only explicit PAXG requests use the
 * tokenized gold stream. */
export function getBinanceSpotStreamSymbol(symbol) {
  const s = String(symbol || '').toUpperCase().trim();
  if (!s || (isGoldSymbol(s) && !s.startsWith('PAXG'))) return null;
  if (s.startsWith('PAXG')) return 'paxgusdt';
  return s.endsWith('USDT') ? s.toLowerCase() : 'btcusdt';
}

/** Aggregate Binance 1s klines into the selected 30s crypto candle. */
export function aggregateOneSecondCandles(candles, bucketStart) {
  if (!Array.isArray(candles) || !Number.isFinite(bucketStart)) return null;
  const rows = candles
    .filter((c) => c && Number.isFinite(Number(c.time)) && Math.floor(Number(c.time) / 30) * 30 === bucketStart)
    .sort((a, b) => Number(a.time) - Number(b.time));
  if (!rows.length) return null;
  // A partial first second or a feed gap makes the aggregate's open/extremes/
  // volume incomplete. Leave the ordinary tick path in control for that bar.
  if (Number(rows[0].time) !== bucketStart
    || rows.some((c, i) => i > 0 && Number(c.time) !== Number(rows[i - 1].time) + 1)) return null;
  const parsed = rows.map((c) => ({
    open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close),
    volume: Number(c.volume) || 0,
  }));
  if (parsed.some((c) => ![c.open, c.high, c.low, c.close].every((n) => Number.isFinite(n) && n > 0)
    || c.low > Math.min(c.open, c.close) || c.high < Math.max(c.open, c.close))) return null;
  return {
    time: bucketStart,
    open: parsed[0].open,
    high: Math.max(...parsed.map((c) => c.high)),
    low: Math.min(...parsed.map((c) => c.low)),
    close: parsed.at(-1).close,
    volume: parsed.reduce((sum, c) => sum + c.volume, 0),
    isClosed: false,
  };
}

export function isCryptoSymbol(symbol) {
  if (!symbol) return false;
  const s = String(symbol).toUpperCase().trim();
  if (isGoldSymbol(s)) return true;
  return s === 'BTC' || s.startsWith('BTC') || s.includes('BITCOIN') || s.includes('ETH') || s.endsWith('USDT');
}

// NIFTY50 removed: not in stock_universe (no token/company_info/daily rows),
// so it could never tick and only added backend load + log noise.
// BANKNIFTY kept (universe member) even without price rows yet.
// Cap kept at 50 in useWebSocket.sendSubscription (backend invariant §4).
export const POPULAR_STOCKS = ['BTC', 'XAUUSD', 'GOLD'];

export const INTERVALS = [
  { label: '1s (1 sec)', value: '1s' },
  { label: '30s (30 sec)', value: '30s' },
  { label: '1m (1 min)', value: '1m' },
  { label: '5m (5 min)', value: '5m' },
  { label: '15m (15 min)', value: '15m' },
  { label: '30m (30 min)', value: '30m' },
  { label: '1H (1 hour)', value: '1h' },
  { label: '4H (4 hours)', value: '4h' },
  { label: '1D (Daily)', value: '1d' },
];

/**
 * Intervals the full stack actually supports (backend /history 422s anything
 * else, bucket math + slot-fill only know these grids). The toolbar used to
 * offer 3m/2h/1w/1M too — selecting one blanked the chart into a dead empty
 * state (backend 422 → Binance-daily fallback parsed as intraday → every row
 * dropped → no candles, live ticks ignored forever). Never offer those.
 */
export const SUPPORTED_INTERVALS = ['1s', '30s', '1m', '5m', '15m', '30m', '1h', '4h', '1d'];

export function isSupportedInterval(iv) {
  const raw = String(iv || '').trim();
  if (/^\d+[MW]$/.test(raw)) return false; // monthly/weekly ('1M','1W') — not minutes
  return SUPPORTED_INTERVALS.includes(raw.toLowerCase());
}

/** Coerces any interval (incl. stale persisted values like '3m') to a supported one. */
export function normalizeInterval(iv, fallback = '1m') {
  const raw = String(iv || '').trim();
  // Monthly/weekly shorthands ('1M', '1W') must NEVER collapse to minutes.
  if (/^\d+[MW]$/.test(raw)) return validFallback(fallback);
  if (SUPPORTED_INTERVALS.includes(raw)) return raw;
  const clean = raw.toLowerCase();
  if (SUPPORTED_INTERVALS.includes(clean)) return clean;
  return validFallback(fallback);
}

function validFallback(fallback) {
  const fb = String(fallback || '').toLowerCase();
  return SUPPORTED_INTERVALS.includes(fb) ? fb : '1m';
}

/**
 * TradingView-style number-key timeframe quick switch.
 * Digits accumulate ("1" → 1m, "15" → 15m); a trailing h/d picks the unit
 * ("1h" → 1h, "4h" → 4h, "d" → 1d); "60"/"240" are minute aliases for 1h/4h.
 * Returns the timeframe value or null when the buffer matches nothing.
 * Only covers toolbar timeframes (1s/30s stay dropdown-only by design).
 */
const TF_QUICK_SWITCH = [
  { value: '1m', num: '1', unit: 'm' },
  { value: '5m', num: '5', unit: 'm' },
  { value: '15m', num: '15', unit: 'm' },
  { value: '30m', num: '30', unit: 'm' },
  { value: '1h', num: '1', unit: 'h' },
  { value: '4h', num: '4', unit: 'h' },
  { value: '1d', num: '1', unit: 'd' },
];

export function resolveTimeframeBuffer(buf) {
  const raw = String(buf || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'h') return '1h';
  if (raw === 'd') return '1d';
  const m = raw.match(/^(\d{1,3})([hmd])?$/);
  if (!m) return null;
  const [, num, suf] = m;
  if (!suf && num === '60') return '1h';
  if (!suf && num === '240') return '4h';
  const opts = TF_QUICK_SWITCH.filter((o) => o.num === num);
  if (!opts.length) return null;
  if (!suf || suf === 'm') return (opts.find((o) => o.unit === 'm') || opts[0]).value;
  const hit = opts.find((o) => o.unit === suf);
  if (hit) return hit.value;
  if (suf === 'd') return '1d';
  if (suf === 'h') return (TF_QUICK_SWITCH.find((o) => o.unit === 'h') || {}).value || null;
  return null;
}

export const SIG = {
  buy:  { label: '▲ BUY',  color: '#10B981', bg: 'rgba(16,185,129,0.10)', border: 'rgba(16,185,129,0.28)' },
  sell: { label: '▼ SELL', color: '#EF5350', bg: 'rgba(239,83,80,0.10)',  border: 'rgba(239,83,80,0.28)' },
  hold: { label: '◆ HOLD', color: '#F59E0B', bg: 'rgba(245,158,11,0.10)', border: 'rgba(245,158,11,0.28)' },
};

/**
 * Slim right price-axis width (px). Kept as a single source of truth so the
 * lightweight-charts price scale (`minimumWidth` below + Volume/Oscillator
 * panes) and the DrawingTools SVG overlay reserve the exact same strip —
 * drawings then end at the plot edge instead of bleeding over the axis.
 */
export const PRICE_AXIS_WIDTH = 60;

export const CHART_OPTIONS = {
  layout: {
    background: { type: 'solid', color: 'transparent' },
    textColor: '#787B86',
    fontFamily: "'Trebuchet MS', Roboto, Ubuntu, sans-serif",
    fontSize: 11,
  },
  grid: {
    vertLines: { color: '#1E222D' },
    horzLines: { color: '#1E222D' },
  },
  crosshair: {
    mode: 0, // CrosshairMode.Normal
    vertLine: { color: '#787B86', width: 1, style: 2, labelBackgroundColor: '#363C4E' },
    horzLine: { color: '#787B86', width: 1, style: 2, labelBackgroundColor: '#363C4E' },
  },
  rightPriceScale: {
    borderColor: '#2A2E39',
    textColor: '#787B86',
    scaleMargins: { top: 0.08, bottom: 0.16 },
    autoScale: true,
    alignLabels: true,
    minimumWidth: PRICE_AXIS_WIDTH, // Strict pixel alignment across main chart and stacked panes
  },
  timeScale: {
    borderColor: '#2A2E39',
    textColor: '#787B86',
    timeVisible: false,
    secondsVisible: false,
    shiftVisibleRangeOnNewBar: true,
    lockVisibleTimeRangeOnResize: true, // Prevents zoom jitter when panes appear/disappear or on resize
    rightOffset: 12,
    barSpacing: 9,
    minBarSpacing: 0.5,
    allowBoldLabels: true,
  },
  handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
  handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
  kineticScroll: { touch: true, mouse: true },
};

export const CANDLE_STYLE = {
  upColor: '#26A69A',
  downColor: '#EF5350',
  borderVisible: true,
  borderUpColor: '#26A69A',
  borderDownColor: '#EF5350',
  wickVisible: true,
  wickUpColor: '#26A69A',
  wickDownColor: '#EF5350',
};

/**
 * Compare two lightweight-charts times (UTCTimestamp number, 'YYYY-MM-DD'
 * string, or {year,month,day} BusinessDay object). Returns -1/0/1.
 * Mixed types are ordered deterministically (numbers < strings < objects)
 * so callers can detect a type-mix and filter it out.
 */
export function compareChartTime(a, b) {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  const ta = typeof a;
  const tb = typeof b;
  if (ta === tb) {
    if (ta === 'number') return a < b ? -1 : a > b ? 1 : 0;
    if (ta === 'string') return a < b ? -1 : a > b ? 1 : 0;
    // BusinessDay objects {year,month,day}
    const sa = `${a.year}-${String(a.month).padStart(2, '0')}-${String(a.day).padStart(2, '0')}`;
    const sb = `${b.year}-${String(b.month).padStart(2, '0')}-${String(b.day).padStart(2, '0')}`;
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  const rank = (t) => (t === 'number' ? 0 : t === 'string' ? 1 : 2);
  return rank(ta) < rank(tb) ? -1 : 1;
}

// Candle and indicator arrays are normalized and sorted before rendering.
export function findChartPointAtTime(points, time) {
  if (!points?.length || time == null) return undefined;
  const dateKey = (t) => typeof t === 'object' && t !== null
    ? `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`
    : t;
  const key = dateKey(time);
  let low = 0;
  let high = points.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const point = points[mid];
    const order = compareChartTime(dateKey(point.time), key);
    if (order === 0) return point;
    if (order < 0) low = mid + 1;
    else high = mid - 1;
  }
  return undefined;
}

/**
 * Lightweight Charts only accepts finite epoch seconds or valid BusinessDay
 * values. A malformed date string can survive ordinary sorting and later make
 * the renderer look up a missing plot row, surfacing as `Value is null` during
 * candlestick paint.
 */
export function isValidChartTime(time) {
  if (typeof time === 'number') return Number.isFinite(time) && time >= 0;
  let year;
  let month;
  let day;
  if (typeof time === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(time);
    if (!match) return false;
    [, year, month, day] = match.map(Number);
  } else if (time && typeof time === 'object') {
    year = Number(time.year);
    month = Number(time.month);
    day = Number(time.day);
  } else {
    return false;
  }
  if (![year, month, day].every(Number.isInteger) || year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day;
}

/**
 * Sanitize an array of {time, ...} points for lightweight-charts `setData`,
 * which throws "Assertion failed: data must be asc ordered by time" on any
 * out-of-order or duplicate timestamp.
 *
 * Guarantees:
 * - drops entries with missing time
 * - drops type-mixed times (keeps only the dominant type: the type of the
 *   first valid entry; mixing BusinessDay strings with UTCTimestamps in one
 *   series is rejected by the library)
 * - sorts strictly ascending by time
 * - dedupes by time, keeping the LAST occurrence (freshest live update wins)
 *
 * Returns a NEW array; never mutates the input.
 */
export function sanitizeSeriesData(points) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const valid = points.filter((p) => p && isValidChartTime(p.time));
  if (valid.length === 0) return [];
  const dominantType = typeof valid[0].time;
  const sameType = valid.filter((p) => typeof p.time === dominantType);
  const sorted = [...sameType].sort((a, b) => compareChartTime(a.time, b.time));
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || compareChartTime(sorted[i].time, sorted[i - 1].time) !== 0) {
      out.push(sorted[i]);
    } else {
      out[out.length - 1] = sorted[i];
    }
  }
  return out;
}

/**
 * Sanitize OHLC candles for `setData`. Sorts ascending, dedupes by time
 * (last wins), and enforces a single time type like sanitizeSeriesData.
 */
export function sanitizeCandles(candles) {
  return sanitizeSeriesData(candles);
}

/**
 * Returns true if `nextTime` is safe to append after `prevTime` in a
 * lightweight-charts series: same type and strictly greater.
 * Used by the live-tick hot path to drop stale/late buckets instead of
 * appending an out-of-order bar that would crash `setData`.
 */
export function isAppendableTime(prevTime, nextTime) {
  if (nextTime == null || nextTime === '') return false;
  if (prevTime == null || prevTime === '') return true;
  if (typeof prevTime !== typeof nextTime) return false;
  return compareChartTime(prevTime, nextTime) < 0;
}

/**
 * Uniform bucket sizes (seconds) for slot-fillable intraday intervals.
 * Sub-minute intervals (1s/30s) and daily are intentionally absent —
 * their gaps are expected microstructure, not broken candles.
 */
export const INTERVAL_SLOT_SEC = {
  '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400,
};

/** Max skipped slots to backfill in one go (beyond this = real outage, leave the gap). */
export const MAX_LIVE_FILL_SLOTS = 15;

/**
 * History-frame freshness contract (stale-tail auto-recovery).
 *
 * The backend tags every /history frame (`data_source`): live-vendor frames
 * ('binance_crypto', 'angel_one') prove freshness; fallback frames ('sqlite',
 * 'sqlite_stale', 'memory_cache', 'crypto_seed', anything unknown) may carry
 * a truncated tail — e.g. a chart load racing backend warmup while live ticks
 * keep building the current bucket (the visible "candle gap" that survives
 * until a manual refresh). Pure helper so the guard is unit-testable.
 */
export const FRESH_TAIL_SOURCES = new Set([
  'binance_crypto',
  'binance_live',
  'xauusd_biquote',
  'xauusd_dukascopy',
  'xauusd_yahoo_fx',
]);

export const STALE_TAIL_MAX_ATTEMPTS = 3;
export const STALE_TAIL_RETRY_MS = 60000;

export function shouldRefetchStaleTail({ tailTime, source, slotSec, nowMs, attempts = 0, lastTryMs = 0 }) {
  if (tailTime == null || source == null) return false;
  if (FRESH_TAIL_SOURCES.has(String(source))) return false; // vendor proved freshness
  if (Number(attempts) >= STALE_TAIL_MAX_ATTEMPTS) return false;
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return false;
  if (Number(lastTryMs) > 0 && now - Number(lastTryMs) < STALE_TAIL_RETRY_MS) return false;
  let tailMs;
  if (typeof tailTime === 'number' && Number.isFinite(tailTime)) {
    tailMs = tailTime * 1000; // intraday chart times are epoch seconds
  } else {
    // Daily tails are IST calendar dates — the bar covers its whole day.
    const parsed = Date.parse(`${String(tailTime).slice(0, 10)}T00:00:00+05:30`);
    if (!Number.isFinite(parsed)) return false;
    tailMs = parsed + 86400000;
  }
  const slot = Number(slotSec) > 0 ? Number(slotSec) : 300;
  const thresholdMs = Math.min(Math.max(slot * 3, 120), 86400) * 1000;
  return now - tailMs > thresholdMs;
}

const IST_OFFSET_SEC = 5.5 * 3600;

/**
 * IST calendar date (YYYY-MM-DD) for a wall-clock timestamp.
 * Single source of truth for daily buckets — crypto AND equity both use IST
 * (AGENTS.md §5 + backend fetcher astimezone(_IST)). Never use
 * `new Date(ms).toISOString().slice(0,10)` (UTC) for daily buckets: between
 * 00:00–05:30 IST the UTC date is yesterday and live ticks would overwrite
 * the previous day's finalized candle instead of opening a new bar.
 */
export function getIstDateString(nowMs) {
  const ms = Number(nowMs);
  if (!isFinite(ms)) return null;
  return new Date(ms + 5.5 * 3600 * 1000).toISOString().substring(0, 10);
}

/**
 * Bounded initial-history lookback per interval so default load stays small.
 * Backend `days_map` already serves these timeframes; 'ALL' (7k+ daily rows,
 * ~10MB / 71 cols) is only for explicit deep-history requests.
 *  - 1d       → 2Y   (~500 daily bars, full indicator warmup)
 *  - 1m/5m    → 5D   (intraday capacity, no SQLite bloat)
 *  - 15m/30m  → 1M
 *  - 1h/4h    → 6M
 *  - 1s/30s   → 5D   (microstructure, never backfilled)
 */
export function getBoundedTimeframe(interval) {
  const iv = String(interval || '').toLowerCase();
  if (iv === '1d') return '2Y';
  if (iv === '1m' || iv === '5m' || iv === '1s' || iv === '30s') return '5D';
  if (iv === '15m' || iv === '30m') return '1M';
  if (iv === '1h' || iv === '4h') return '6M';
  return '6M';
}

/** Viewportapse left edge ke itne bars ke andar aaye to older-data backfill trigger hota hai. */
export const BACKFILL_TRIGGER_BARS = 120;

/**
 * Timeframe-aware cursor chunk sizes: candles fetched per older-history
 * request (`?before=<oldest>&limit=<n>`). Kabhi ek universal count nahi —
 * microstructure chhota, intraday hazaaron me, daily saal-bhar. Backend
 * `CURSOR_CHUNK_LIMITS` (fetcher.py) ka mirror — dono ek saath badlo.
 */
export const BACKFILL_CHUNK_LIMIT = {
  '1s': 300, '30s': 500,
  '1m': 3000, '5m': 3000, '15m': 2000, '30m': 2000,
  '1h': 2000, '4h': 1500, '1d': 1000,
};
export const BACKFILL_MIN_LIMIT = 50;
export const BACKFILL_MAX_LIMIT = 5000;

/** Resolve per-request candle count for older-history loads (clamped). */
export function getBackfillChunkLimit(interval, requested = null) {
  const iv = String(interval || '').toLowerCase();
  const def = BACKFILL_CHUNK_LIMIT[iv] ?? 2000;
  if (requested == null) return def;
  const n = Number(requested);
  if (!Number.isFinite(n)) return def;
  return Math.max(BACKFILL_MIN_LIMIT, Math.min(BACKFILL_MAX_LIMIT, Math.floor(n)));
}

/**
 * Progressive history depth per interval (left-pan infinite scroll).
 * Index 0 === getBoundedTimeframe() (default fast load); panning left deepens
 * one level at a time (2Y → 5Y → ALL). Levels stop where the backend stops
 * serving deeper windows — exhaustion is detected when a deeper fetch adds no
 * older bars (a remount with deep-cached data may cost one redundant fetch
 * before self-marking exhausted).
 */
export const BACKFILL_LEVELS = {
  '1d': ['2Y', '5Y', 'ALL'],
  '1m': ['5D', '1M'], '5m': ['5D', '1M'], '1s': ['5D', '1M'], '30s': ['5D', '1M'],
  '15m': ['1M', '3M'], '30m': ['1M', '3M'],
  '1h': ['6M', '1Y'], '4h': ['6M', '1Y'],
};

/**
 * Next deeper timeframe after `level` (0-based index into BACKFILL_LEVELS),
 * or null when fully deep / unknown interval.
 */
export function nextBackfillTimeframe(interval, level) {
  const levels = BACKFILL_LEVELS[String(interval || '').toLowerCase()] || BACKFILL_LEVELS['1h'];
  const next = Number(level) + 1;
  return next < levels.length ? levels[next] : null;
}

/**
 * Intermediate slot times between two published buckets (exclusive).
 * Used to backfill bars skipped during feed stalls so the series stays
 * slot-complete. Returns [] when nothing should be filled:
 * non-numeric times, unknown interval, no skip, oversized skip, or
 * (sameDayOnly) slots spanning IST calendar days (never bridge NSE
 * overnights/weekends — those gaps must stay visible).
 */
export function computeFillSlots(prevTime, nextTime, slotSec, { maxFill = MAX_LIVE_FILL_SLOTS, sameDayOnly = false } = {}) {
  if (typeof prevTime !== 'number' || typeof nextTime !== 'number') return [];
  if (!slotSec || slotSec <= 0 || !isFinite(slotSec)) return [];
  const skipped = Math.round((nextTime - prevTime) / slotSec) - 1;
  if (skipped < 1 || skipped > maxFill) return [];
  if (sameDayOnly) {
    const dayOf = (t) => new Date((t + IST_OFFSET_SEC) * 1000).toISOString().substring(0, 10);
    if (dayOf(prevTime) !== dayOf(nextTime)) return [];
  }
  const out = [];
  for (let k = 1; k <= skipped; k++) out.push(prevTime + slotSec * k);
  return out;
}

/** Most recent short hole in a continuous intraday exchange series. */
export function findRecentIntradayGap(candles, slotSec, lookback = 80, maxMissing = MAX_LIVE_FILL_SLOTS) {
  if (!Array.isArray(candles) || candles.length < 2 || !Number.isFinite(slotSec) || slotSec <= 0) return null;
  for (let i = candles.length - 1; i >= Math.max(1, candles.length - lookback); i--) {
    const before = candles[i - 1]?.time;
    const after = candles[i]?.time;
    if (typeof before !== 'number' || typeof after !== 'number') continue;
    const delta = after - before;
    if (delta > slotSec * 1.5 && delta <= slotSec * (maxMissing + 1)) return { before, after };
  }
  return null;
}

/**
 * Start time (epoch seconds) of the live intraday bucket containing `now`, aligned to the
 * NSE session grid: each trading session's first bar begins at 09:15 IST, so live buckets
 * are anchored at 09:15 + k*bucketSize per day (09:15/10:15/… for 1h).
 *
 * @param {string} interval  '1s' | '30s' | '1m' | '5m' | '15m' | '30m' | '1h' | '4h'
 * @param {number} nowMs     timestamp in milliseconds
 * @returns {number} bucket start as an epoch-seconds timestamp
 */
export function getSessionBucketStart(interval, nowMs, isCrypto = false) {
  const bucketSize = ({
    '1s': 1,
    '30s': 30,
    '1m': 60,
    '5m': 300,
    '15m': 900,
    '30m': 1800,
    '1h': 3600,
    '4h': 14400,
  })[interval] || 60;

  const nowSec = Math.floor(nowMs / 1000);

  if (isCrypto) {
    return Math.floor(nowSec / bucketSize) * bucketSize;
  }

  if (interval === '4h') {
    // 4h sessions: 09:15 and 13:15 IST
    const DAY = 86400;
    const IST_OFFSET = 5.5 * 3600;
    const dayStartSec = Math.floor((nowSec + IST_OFFSET) / DAY) * DAY - IST_OFFSET;
    const morningStart = dayStartSec + (9 * 3600 + 15 * 60); // 09:15 IST
    const afternoonStart = dayStartSec + (13 * 3600 + 15 * 60); // 13:15 IST
    return nowSec >= afternoonStart ? afternoonStart : morningStart;
  }

  const DAY = 86400;
  const IST_OFFSET = 5.5 * 3600; // seconds (UTC + 05:30)
  // Epoch second of 09:15 IST on the current IST day
  const anchor = Math.floor((nowSec + IST_OFFSET) / DAY) * DAY - IST_OFFSET + (9 * 3600 + 15 * 60);
  const bucketStart = anchor + Math.floor((nowSec - anchor) / bucketSize) * bucketSize;

  return bucketStart;
}

/** Only a fresh exchange kline for the current bucket may supply live OHLCV.
 * Ticker messages can continue after kline delivery stalls; reusing that old
 * kline would keep repainting yesterday's/minutes-old candle. */
export function isCurrentExchangeCandle(candle, interval, nowMs, receivedAtMs) {
  if (!candle || candle.isClosed) return false;
  const received = Number(receivedAtMs);
  if (!Number.isFinite(received) || received <= 0 || nowMs - received > 15000 || received > nowMs + 1000) return false;
  const time = toChartTime(candle.time, interval !== '1d');
  const expected = interval === '1d'
    ? getIstDateString(nowMs)
    : getSessionBucketStart(interval, nowMs, true);
  return time != null && time === expected;
}

/**
 * May a live equity/crypto tick mutate or spawn a chart candle?
 *
 * The clock window alone (09:15–15:30 IST) can't see NSE holidays — Gandhi
 * Jayanti etc. fall INSIDE those hours on a normal weekday — and the backend
 * broadcaster keeps sending verified EOD fallbacks flagged `is_live:false`
 * during holidays/broker outages. An explicit `is_live:false` therefore
 * VETOES the clock gate (and the 24/7 crypto/gold bypass) so no fake candles
 * are painted (AGENTS.md §4: no fake rates; fallback/weekend ticks must never
 * mint candles).
 *
 * @param {Object}  p
 * @param {boolean} p.isCrypto     24/7 market → clock window is irrelevant
 * @param {boolean} p.isMarketHours client clock says 09:15–15:30 IST (weekday)
 * @param {boolean|undefined} p.isLive backend's is_market_open()/live-fetch verdict
 * @returns {boolean}
 */
export function canUpdateLiveCandle({ isCrypto = false, isMarketHours = false, isLive = undefined } = {}) {
  // A payload flagged is_live:false is a verified close replay, never a fresh
  // tick, so it must not mutate or spawn a candle for ANY asset class —
  // crypto/gold included. The gold fallback broadcast used to replay a
  // months-old legacy close (is_live:false) and painted a ~13% live-edge spike
  // because 24/7 markets bypassed every gate.
  if (isLive === false) return false; // holiday/outage fallback — asset class is irrelevant
  if (isCrypto) return true;
  if (isLive === true) return true;
  return !!isMarketHours; // payload without the flag → legacy clock behavior
}

/**
 * CSS `right` offset (px) that docks the candle-countdown badge into the slim
 * RIGHT price-axis strip, centred inside PRICE_AXIS_WIDTH.
 *
 * Pitfall this guards: a CSS `right` value is measured from the container's
 * RIGHT edge, so it must be a small number (≈4). Computing `paneWidth - 56`
 * instead — a LEFT-style offset — flung the badge to the far LEFT of the
 * chart (its right edge landed 56px from the left edge).
 *
 * @param {number} paneWidth  chart container width in px (incl. price axis)
 * @param {number} badgeWidth countdown badge width in px (default 52)
 * @returns {number} right offset in px, clamped so the badge stays inside
 */
export function countdownDockRight(paneWidth, badgeWidth = 52) {
  const pane = Number(paneWidth);
  if (!Number.isFinite(pane) || pane <= 0) return 4;
  // Centre the badge within the 60px axis strip → (60 - 52) / 2 = 4, and
  // never let it overflow the container's left edge on tiny panes.
  const centred = Math.max(0, (PRICE_AXIS_WIDTH - badgeWidth) / 2);
  return Math.max(0, Math.min(centred, pane - badgeWidth));
}

function isValidOhlcCandle(c) {
  if (!c || !isValidChartTime(c.time)) return false;
  const o = Number(c.open);
  const h = Number(c.high);
  const l = Number(c.low);
  const cl = Number(c.close);
  if (![o, h, l, cl].every((n) => Number.isFinite(n) && n > 0)) return false;
  return l <= Math.min(o, cl) && h >= Math.max(o, cl);
}

/**
 * Merge two candles representing the SAME timestamp without overwriting the
 * opening price or narrowing high/low extremes.
 */
export function mergeOverlappingCandle(baseBar, liveBar) {
  if (!isValidOhlcCandle(baseBar)) return isValidOhlcCandle(liveBar) ? { ...liveBar } : baseBar;
  if (!isValidOhlcCandle(liveBar)) return { ...baseBar };
  const open = Number(baseBar.open);
  const close = Number(liveBar.close);
  const high = Math.max(Number(baseBar.high), Number(liveBar.high), open, close);
  const low = Math.min(Number(baseBar.low), Number(liveBar.low), open, close);
  const volume = Math.max(Number(baseBar.volume) || 0, Number(liveBar.volume) || 0);
  return { ...baseBar, ...liveBar, time: baseBar.time, open, high, low, close, volume };
}

/**
 * Merge saved historical candles with incoming history/live candles with strict
 * overlap protection:
 *  - 'history_refresh': incoming history fills [first..tail], older left-pan prefix
 *    and newer live-tail (> tail) are preserved, and an active live candle at the
 *    exact tail timestamp merges OHLC extremes instead of resetting wicks.
 *  - 'prepend_older': existing/live bars strictly win on every overlapping timestamp.
 *  - 'live_merge': combines bars ascending while widening extremes on timestamp overlap.
 */
export function mergeCandlesWithOverlapGuard(existing, incoming, { mode = 'history_refresh', activeCandle = null } = {}) {
  const safeExisting = sanitizeCandles(Array.isArray(existing) ? existing.filter(isValidOhlcCandle) : []);
  const safeIncoming = sanitizeCandles(Array.isArray(incoming) ? incoming.filter(isValidOhlcCandle) : []);

  if (mode === 'prepend_older') {
    if (safeExisting.length === 0) return safeIncoming;
    const oldest = safeExisting[0].time;
    const olderOnly = safeIncoming.filter((c) => typeof c.time === typeof oldest && compareChartTime(c.time, oldest) < 0);
    const tail = safeExisting[safeExisting.length - 1];
    const tailMerged = activeCandle && activeCandle.time === tail.time && isValidOhlcCandle(activeCandle)
      ? mergeOverlappingCandle(tail, activeCandle)
      : tail;
    return sanitizeCandles([...olderOnly, ...safeExisting.slice(0, -1), tailMerged]);
  }

  if (mode === 'live_merge') {
    const byTime = new Map();
    for (const c of safeExisting) byTime.set(c.time, c);
    for (const c of safeIncoming) {
      const cur = byTime.get(c.time);
      byTime.set(c.time, cur ? mergeOverlappingCandle(cur, c) : c);
    }
    return sanitizeCandles(Array.from(byTime.values()));
  }

  // Default: 'history_refresh'
  if (safeIncoming.length === 0) return safeExisting;
  const firstTime = safeIncoming[0].time;
  const tailTime = safeIncoming[safeIncoming.length - 1].time;

  const prefix = safeExisting.filter((c) => typeof c.time === typeof firstTime && compareChartTime(c.time, firstTime) < 0);
  const existingAtTail = safeExisting.find((c) => typeof c.time === typeof tailTime && compareChartTime(c.time, tailTime) === 0);
  const liveAtTail = activeCandle && typeof activeCandle.time === typeof tailTime && compareChartTime(activeCandle.time, tailTime) === 0
    ? activeCandle
    : existingAtTail;

  const body = safeIncoming.slice(0, -1);
  let tailBar = safeIncoming[safeIncoming.length - 1];
  if (liveAtTail && isValidOhlcCandle(liveAtTail)) {
    tailBar = mergeOverlappingCandle(tailBar, liveAtTail);
  }

  const liveTail = safeExisting.filter((c) => typeof c.time === typeof tailTime && compareChartTime(c.time, tailTime) > 0);
  const activeTail = activeCandle && isValidOhlcCandle(activeCandle)
    && typeof activeCandle.time === typeof tailTime
    && compareChartTime(activeCandle.time, tailTime) > 0
    ? [activeCandle]
    : [];

  return sanitizeCandles([...prefix, ...body, tailBar, ...liveTail, ...activeTail]);
}

/**
 * Guarded single live-candle merge against an existing sorted series:
 * rejects stale bars older than the tail, merges matching timestamps without
 * wiping open/wicks, and appends strictly newer bars cleanly.
 */
export function mergeLiveCandleIntoSeries(candles, liveCandle) {
  if (!isValidOhlcCandle(liveCandle)) return candles;
  if (!Array.isArray(candles) || candles.length === 0) return [liveCandle];
  const last = candles[candles.length - 1];
  if (!last || typeof last.time !== typeof liveCandle.time) return candles;
  const cmp = compareChartTime(liveCandle.time, last.time);
  if (cmp < 0) return candles; // overlap protection: reject late bar behind finalized history
  if (cmp === 0) {
    return [...candles.slice(0, -1), mergeOverlappingCandle(last, liveCandle)];
  }
  return [...candles, liveCandle];
}
