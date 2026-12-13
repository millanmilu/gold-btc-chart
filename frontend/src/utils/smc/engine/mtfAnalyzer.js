import { aggregateByTime, candleSeconds, closedCandles, intervalSeconds } from './smcTime.js';

export function timeframeToMinutes(value) {
  const raw = String(value || '').trim().toLowerCase();
  const match = raw.match(/^(\d+(?:\.\d+)?)(s|m|h|d|w)$/);
  if (!match) return NaN;
  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount) || amount <= 0) return NaN;
  return amount * ({ s: 1 / 60, m: 1, h: 60, d: 1440, w: 10080 }[unit]);
}

/** Resolve configured structure/HTF timeframes against the chart interval. */
export function resolveMtfFactors(sourceInterval, mtf = {}) {
  const sourceMinutes = timeframeToMinutes(sourceInterval);
  const structureMinutes = timeframeToMinutes(mtf.structureTf || '4H');
  const htfMinutes = timeframeToMinutes(mtf.htf || '1D');
  if (![sourceMinutes, structureMinutes, htfMinutes].every(Number.isFinite)) {
    // Compatibility path for callers that do not know the source interval.
    return { structureFactor: 4, htfFactor: 16 };
  }
  // A "higher timeframe" must be strictly above the chart interval. A factor
  // collapsed to 1 would compare the chart against itself (false alignment);
  // report 0 instead so consumers can treat that role as unavailable.
  const factor = (targetMinutes) => (targetMinutes > sourceMinutes
    ? Math.round(targetMinutes / sourceMinutes)
    : 0);
  return {
    structureFactor: factor(structureMinutes),
    htfFactor: factor(htfMinutes),
  };
}

function aggregateCandles(candles, factor) {
  // factor 0 (a timeframe that is not above the chart) has no aggregated form.
  if (!Number.isInteger(factor) || factor < 1) return [];
  const aggregated = [];
  for (let i = 0; i + factor <= candles.length; i += factor) {
    const group = candles.slice(i, i + factor);
    const open = Number(group[0]?.open);
    const close = Number(group[group.length - 1]?.close);
    const highs = group.map((candle) => Number(candle.high));
    const lows = group.map((candle) => Number(candle.low));
    if (!Number.isFinite(open) || !Number.isFinite(close)
      || highs.some((value) => !Number.isFinite(value))
      || lows.some((value) => !Number.isFinite(value))) continue;
    aggregated.push({
      time: group[group.length - 1]?.time,
      open,
      close,
      high: Math.max(...highs),
      low: Math.min(...lows),
    });
  }
  return aggregated;
}

function measureTrend(candles) {
  if (candles.length < 8) return { bias: 'neutral', confidence: 0 };
  const end = candles.length - 1;
  const start = Math.max(0, end - 8);
  const netMove = Number(candles[end]?.close) - Number(candles[start]?.close);
  let totalRange = 0;
  for (let i = start + 1; i <= end; i++) {
    const candle = candles[i];
    const previousClose = Number(candles[i - 1]?.close);
    const high = Number(candle?.high);
    const low = Number(candle?.low);
    totalRange += Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
  }
  if (!Number.isFinite(netMove) || !Number.isFinite(totalRange) || totalRange <= 0) {
    return { bias: 'neutral', confidence: 0 };
  }

  const efficiency = Math.abs(netMove) / totalRange;
  if (efficiency < 0.15) return { bias: 'neutral', confidence: Math.round(efficiency * 100) };
  return {
    bias: netMove > 0 ? 'bullish' : 'bearish',
    confidence: Math.min(100, Math.round(efficiency * 100)),
  };
}

export function resolveMtfFrames(candles = [], mtf = {}, sourceInterval = null, suppliedFrames = null) {
  const { structureFactor, htfFactor } = resolveMtfFactors(sourceInterval, mtf);
  const hasDedicated = !!suppliedFrames
    && (Array.isArray(suppliedFrames.structure) || Array.isArray(suppliedFrames.htf));
  const asOf = Number.isFinite(mtf.asOf) ? mtf.asOf
    : candleSeconds(candles.at(-1)?.time) + intervalSeconds(sourceInterval);
  const frame = (role, target, factor) => {
    if (hasDedicated) {
      return closedCandles(Array.isArray(suppliedFrames[role]) ? suppliedFrames[role] : [], target, asOf);
    }
    return sourceInterval ? aggregateByTime(candles, sourceInterval, target) : aggregateCandles(candles, factor);
  };
  const structureCandles = frame('structure', mtf.structureTf || '4H', structureFactor);
  const htfCandles = frame('htf', mtf.htf || '1D', htfFactor);
  return {
    structureFactor,
    htfFactor,
    hasDedicated,
    structureCandles,
    htfCandles,
    coverage: {
      source: hasDedicated ? 'dedicated-history' : 'aggregated-candles',
      dedicated: hasDedicated,
      chart: Array.isArray(candles) ? candles.length : 0,
      structure: structureCandles.length,
      htf: htfCandles.length,
      minimum: 8,
      ready: structureCandles.length >= 8 && htfCandles.length >= 8,
    },
  };
}

export function analyzeMultiTimeframe(candles, mtf = {}, sourceInterval = null, suppliedFrames = null) {
  if (!Array.isArray(candles) || candles.length < 8) {
    return {
      bias: 'neutral', alignment: 'neutral', structure: 'neutral',
      confidence: 0, source: suppliedFrames ? 'dedicated-history' : 'aggregated-candles', timeframes: [],
      coverage: { source: suppliedFrames ? 'dedicated-history' : 'aggregated-candles', dedicated: !!suppliedFrames, chart: 0, structure: 0, htf: 0, minimum: 8, ready: false },
    };
  }

  const { structureFactor, htfFactor, structureCandles, htfCandles, coverage } = resolveMtfFrames(candles, mtf, sourceInterval, suppliedFrames);
  const timeframes = [
    { factor: 1, role: 'chart', label: sourceInterval || 'chart', candles },
    { factor: structureFactor, role: 'structure', label: mtf.structureTf || `${structureFactor}x`, candles: structureCandles },
    { factor: htfFactor, role: 'htf', label: mtf.htf || `${htfFactor}x`, candles: htfCandles },
  ].map(({ candles: frameCandles, ...frame }) => ({
    ...frame,
    ...measureTrend(frameCandles),
  }));
  const structure = timeframes.find((frame) => frame.role === 'structure')?.bias || 'neutral';
  const medium = timeframes.find((frame) => frame.role === 'structure');
  const higher = timeframes.find((frame) => frame.role === 'htf');
  const aligned = medium?.bias !== 'neutral' && medium?.bias === higher?.bias;
  const bias = aligned ? medium.bias : 'neutral';

  return {
    bias,
    alignment: aligned ? bias : medium?.bias !== 'neutral' && higher?.bias !== 'neutral' ? 'mixed' : 'neutral',
    structure,
    confidence: aligned ? Math.round((medium.confidence + higher.confidence) / 2) : 0,
    source: coverage.source,
    sourceInterval: sourceInterval || null,
    structureFactor,
    htfFactor,
    coverage,
    timeframes,
  };
}

export default { analyzeMultiTimeframe, resolveMtfFactors, timeframeToMinutes };
